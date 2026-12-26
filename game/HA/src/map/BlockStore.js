/**
 * 0.5m 体素方块系统（增量稀疏存储）。
 * - 每块 { ix, iy, iz, mat, hp, maxHp, feature, hidden, bridge }；世界坐标覆盖 [i*0.5, (i+1)*0.5)。
 * - 只是增量数据：只存被建筑/桥/隐藏掩体/玩家改动过的体素，未存储处就是纯地形。
 * - 纯视觉装饰（草/树外观）不在 BlockStore 里，挂在 decor 列表；挂在方块上的装饰随父块一起删除。
 * - 不做结构坍塌：悬空块保留。
 */
export const BLOCK_CELL = 0.5;
export const STEP_HEIGHT = 0.5;
export const CROUCH_CLEARANCE = 1.0;   // 2 块 = 1.0m，可蹲下通过
export const STAND_CLEARANCE = 1.8;    // 站高 1.8m；4 块 = 2.0m 可站立通过

export const DEFAULT_MATERIALS = {
  concrete: { label: '混凝土', hp: 420, color: '#8c8678', destroyable: true },
  brick: { label: '砖石', hp: 260, color: '#8a5f4d', destroyable: true },
  metal: { label: '金属', hp: 720, color: '#5c6a73', destroyable: true },
  sandbag: { label: '沙袋', hp: 150, color: '#8d7d5c', destroyable: true },
  wood: { label: '木材', hp: 180, color: '#7a5c42', destroyable: true },
  rock: { label: '岩石', hp: 900, color: '#6f6a62', destroyable: true },
  rubble: { label: '废墟', hp: 120, color: '#6b665e', destroyable: true },
  bridge: { label: '桥面', hp: 1200, color: '#8a8377', destroyable: true },
  tower: { label: '塔楼', hp: 640, color: '#77716a', destroyable: true },
  container: { label: '货柜', hp: 320, color: '#4f5f6a', destroyable: true },
  indestructible: { label: '不可破坏', hp: 999999, color: '#555555', destroyable: false }
};

export class BlockStore {
  constructor(opts = {}) {
    if (typeof opts === 'number') opts = {};
    this.cell = opts.cell || BLOCK_CELL;
    this.materials = { ...DEFAULT_MATERIALS, ...(opts.materials || {}) };
    this.featureMaterial = opts.featureMaterial || {};
    this.groundAt = typeof opts.groundAt === 'function' ? opts.groundAt : null;
    this.blocks = new Map();          // "ix,iy,iz" -> block
    this.columns = new Map();         // "ix,iz" -> Set(iy)
    this.featureColumns = new Map();  // feature.id -> Set("ix,iy,iz")
    this.version = 0;
    this.lastDamage = null;
    this.onBlockRemoved = opts.onBlockRemoved || null; // ({x,y,z,block}) => void
  }

  key(ix, iy, iz) { return ix + ',' + iy + ',' + iz; }
  colKey(ix, iz) { return ix + ',' + iz; }
  cellOf(x, y, z) {
    return { ix: Math.floor(x / this.cell), iy: Math.floor(y / this.cell), iz: Math.floor(z / this.cell) };
  }
  material(mat) { return this.materials[mat] || this.materials.concrete; }

  /** 写一个方块（同位置覆盖）。 */
  addBlock(ix, iy, iz, opts = {}) {
    const mat = opts.mat || 'concrete';
    const mdef = this.material(mat);
    const k = this.key(ix, iy, iz);
    const prev = this.blocks.get(k);
    if (prev?.feature) this._untagFeature(prev.feature, k);
    const block = {
      ix, iy, iz, mat,
      hp: opts.hp ?? mdef.hp,
      maxHp: opts.maxHp ?? opts.hp ?? mdef.hp,
      destroyable: opts.destroyable ?? mdef.destroyable !== false,
      feature: opts.feature || null,
      hidden: !!opts.hidden,
      bridge: !!opts.bridge
    };
    this.blocks.set(k, block);
    let col = this.columns.get(this.colKey(ix, iz));
    if (!col) { col = new Set(); this.columns.set(this.colKey(ix, iz), col); }
    col.add(iy);
    if (block.feature) this._tagFeature(block.feature, k);
    this.version++;
    return block;
  }

  _tagFeature(feature, k) {
    if (!feature) return;
    const id = typeof feature === 'string' ? feature : feature.id;
    if (!id) return;
    let set = this.featureColumns.get(id);
    if (!set) { set = new Set(); this.featureColumns.set(id, set); }
    set.add(k);
  }

  _untagFeature(feature, k) {
    const id = typeof feature === 'string' ? feature : feature?.id;
    if (!id) return;
    const set = this.featureColumns.get(id);
    if (!set) return;
    set.delete(k);
    if (!set.size) this.featureColumns.delete(id);
  }

  blockAtCell(ix, iy, iz) { return this.blocks.get(this.key(ix, iy, iz)) || null; }
  blockAt(x, y, z) {
    const c = this.cellOf(x, y, z);
    return this.blockAtCell(c.ix, c.iy, c.iz);
  }

  _featureMat(feature, opts) {
    if (opts.mat) return opts.mat;
    if (feature) {
      if (this.featureMaterial[feature.kind]) return this.featureMaterial[feature.kind];
      if (this.materials[feature.kind]) return feature.kind;
    }
    return 'concrete';
  }

  _groundSample(cx, cz, fallback) {
    if (!this.groundAt) return fallback;
    const g = this.groundAt(cx, cz);
    return Number.isFinite(g) ? g : fallback;
  }

  /**
   * 实心长方体（以 0.5m 对齐）。默认自动补地基：每列从地面（0.5m 网格向下取整）一直填到顶面，
   * 这样建筑落在不平地面上也不会悬空。桥面/楼板传 { foundation: false }。
   */
  addBox(x, z, w, d, baseY, height, feature = null, opts = {}) {
    const cs = this.cell;
    const mat = this._featureMat(feature, opts);
    const ix0 = Math.floor((x - w / 2) / cs);
    const ix1 = Math.ceil((x + w / 2) / cs) - 1;
    const iz0 = Math.floor((z - d / 2) / cs);
    const iz1 = Math.ceil((z + d / 2) / cs) - 1;
    const iyTop = Math.max(Math.ceil((baseY + height) / cs) - 1, Math.floor(baseY / cs));
    const iyBase = Math.floor(baseY / cs);
    const foundation = opts.foundation !== false;
    const hp = opts.hp || null;
    let n = 0;
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const cx = (ix + 0.5) * cs, cz = (iz + 0.5) * cs;
        const colGround = foundation ? Math.floor(this._groundSample(cx, cz, baseY) / cs) : iyBase;
        const iy0 = Math.min(iyBase, colGround);
        for (let iy = iy0; iy <= iyTop; iy++) {
          const isFoundation = iy < iyBase;
          this.addBlock(ix, iy, iz, {
            mat, feature, hidden: !!opts.hidden, bridge: !!opts.bridge,
            hp: isFoundation ? (opts.foundationHp ?? hp ?? Math.max(180, this.material(mat).hp * 0.6)) : (hp ?? undefined),
            destroyable: opts.destroyable
          });
          n++;
        }
      }
    }
    return n;
  }

  addRing(x, z, radius, thickness, baseY, height, feature = null, opts = {}) {
    const r2 = radius * radius;
    const inner = Math.max(0, radius - thickness) ** 2;
    const cs = this.cell;
    for (let iz = Math.floor((z - radius) / cs); iz <= Math.ceil((z + radius) / cs); iz++) {
      for (let ix = Math.floor((x - radius) / cs); ix <= Math.ceil((x + radius) / cs); ix++) {
        const cx = (ix + 0.5) * cs, cz = (iz + 0.5) * cs;
        const dd = (cx - x) ** 2 + (cz - z) ** 2;
        if (dd <= r2 && dd >= inner) {
          this.addBox(cx, cz, cs, cs, baseY, height, feature, opts);
        }
      }
    }
  }

  /** 旧 1m 列接口：按 0.5m 体素填充到 top。 */
  addColumn(ix, iz, top, feature = null, opts = {}) {
    const cs = this.cell;
    const x = (ix + 0.5) * (opts.legacyCell || 1);
    const z = (iz + 0.5) * (opts.legacyCell || 1);
    for (let dx = 0; dx < 2; dx++) for (let dz = 0; dz < 2; dz++) {
      const bx = Math.floor(x / cs) + dx, bz = Math.floor(z / cs) + dz;
      const gy = this.groundAt ? this.groundAt((bx + 0.5) * cs, (bz + 0.5) * cs) : top - 1;
      const iy0 = opts.foundation === false ? Math.floor(top / cs) - 1 : Math.floor(gy / cs);
      const iy1 = Math.ceil(top / cs) - 1;
      for (let iy = iy0; iy <= iy1; iy++) {
        this.addBlock(bx, iy, bz, { mat: opts.mat, feature, hidden: opts.hidden, bridge: opts.bridge });
      }
    }
  }

  /** 预制建筑（JSON）：layers 由顶层到底层；palette 字符→材质；'.' 为空格。 */
  addPrefab(prefab, x, z, opts = {}) {
    if (!prefab || !Array.isArray(prefab.layers)) return 0;
    const cs = this.cell;
    const palette = prefab.palette || {};
    const rows = prefab.layers;
    const H = rows.length;
    const D = rows[0]?.length || 0;
    const W = rows[0]?.[0]?.length || 0;
    const iyBottom = Math.floor((opts.baseY ?? this._groundSample(x, z, 0)) / cs);
    let n = 0;
    for (let ly = 0; ly < H; ly++) {
      const layer = rows[ly];
      const iy = iyBottom + (H - 1 - ly);
      for (let dz = 0; dz < D; dz++) {
        const row = layer[dz] || '';
        for (let dx = 0; dx < W; dx++) {
          const ch = row[dx];
          if (!ch || ch === '.' || ch === ' ') continue;
          const mat = palette[ch] || opts.mat || 'concrete';
          const bx = Math.floor((x - (W * cs) / 2) / cs) + dx;
          const bz = Math.floor((z - (D * cs) / 2) / cs) + dz;
          this.addBlock(bx, iy, bz, { mat, feature: opts.feature || null, hidden: !!opts.hidden });
          n++;
        }
      }
    }
    return n;
  }

  /** 某 (x,z) 所在 0.5m 列的最高方块顶面（世界 y），无方块返回 null。 */
  topAt(x, z) {
    const cs = this.cell;
    const col = this.columns.get(this.colKey(Math.floor(x / cs), Math.floor(z / cs)));
    if (!col || !col.size) return null;
    let maxIy = -Infinity;
    for (const iy of col) if (iy > maxIy) maxIy = iy;
    return (maxIy + 1) * cs;
  }

  hasColumn(x, z) {
    const cs = this.cell;
    const col = this.columns.get(this.colKey(Math.floor(x / cs), Math.floor(z / cs)));
    return !!(col && col.size);
  }

  solidAt(x, y, z) {
    const cs = this.cell;
    const b = this.blockAtCell(Math.floor(x / cs), Math.floor(y / cs), Math.floor(z / cs));
    return !!b;
  }

  /**
   * 列剖面：
   *  - surface：从地面起连续可踩踏的顶面（含 0.5m 台阶、隐藏方块、桥面）；
   *  - ceiling：surface 之上最低的悬空方块底面；clear = ceiling - surface（无遮挡为 Infinity）；
   *  - groundY：传入的地面高度。
   * 站立通过需要 clear ≥ 1.8；下蹲通过需要 clear ≥ 1.0；3 块（1.5m）只能蹲，1 块（0.5m）不可过。
   */
  columnInfo(x, z, groundY = 0) {
    const cs = this.cell;
    const col = this.columns.get(this.colKey(Math.floor(x / cs), Math.floor(z / cs)));
    if (!col || !col.size) return { surface: groundY, clear: Infinity, groundY, blocks: 0 };
    const iys = Array.from(col).sort((a, b) => a - b);
    let surface = groundY;
    for (const iy of iys) {
      const b = this.blocks.get(this.key(Math.floor(x / cs), iy, Math.floor(z / cs)));
      if (!b) continue;
      const bottom = iy * cs, top = bottom + cs;
      if (b.bridge) { if (top > surface) surface = top; continue; }
      if (bottom <= surface + STEP_HEIGHT + 1e-6) {
        if (top > surface) surface = top;
      }
    }
    let ceiling = Infinity;
    for (const iy of iys) {
      const b = this.blocks.get(this.key(Math.floor(x / cs), iy, Math.floor(z / cs)));
      if (!b || b.bridge) continue;
      const bottom = iy * cs;
      if (bottom > surface + 1e-6 && bottom < ceiling) ceiling = bottom;
    }
    const clear = ceiling === Infinity ? Infinity : Math.max(0, ceiling - surface);
    return { surface, clear, groundY, blocks: iys.length };
  }

  /** 仅在 [y1,y2] 高度范围内是否有实心体素（视线/射线用）。 */
  solidInSpan(x, z, y1, y2) {
    const cs = this.cell;
    const ix = Math.floor(x / cs), iz = Math.floor(z / cs);
    const col = this.columns.get(this.colKey(ix, iz));
    if (!col || !col.size) return false;
    const a = Math.min(y1, y2), b = Math.max(y1, y2);
    for (const iy of col) {
      const bottom = iy * cs, top = bottom + cs;
      if (top > a && bottom < b) return true;
    }
    return false;
  }

  removeBlock(ix, iy, iz, reason = 'removed') {
    const k = this.key(ix, iy, iz);
    const b = this.blocks.get(k);
    if (!b) return null;
    this.blocks.delete(k);
    const ck = this.colKey(ix, iz);
    const col = this.columns.get(ck);
    if (col) { col.delete(iy); if (!col.size) this.columns.delete(ck); }
    if (b.feature) this._untagFeature(b.feature, k);
    this.version++;
    if (this.onBlockRemoved) {
      try {
        this.onBlockRemoved({
          x: (ix + 0.5) * this.cell, y: (iy + 0.5) * this.cell, z: (iz + 0.5) * this.cell,
          block: b, reason
        });
      } catch { /* 回调异常不影响破坏流程 */ }
    }
    return b;
  }

  removeFeature(feature) {
    const id = typeof feature === 'string' ? feature : feature?.id;
    const set = this.featureColumns.get(id);
    if (!set) return 0;
    const keys = Array.from(set);
    let n = 0;
    for (const k of keys) {
      const [ix, iy, iz] = k.split(',').map(Number);
      if (this.removeBlock(ix, iy, iz, 'feature')) n++;
    }
    this.featureColumns.delete(id);
    if (feature && typeof feature === 'object') feature.destroyed = true;
    return n;
  }

  /** 球形扣血：逐体素按距离衰减扣 hp，hp≤0 删除方块；返回被彻底摧毁的 feature 列表（兼容旧调用）。 */
  damageSphere(x, y, z, radius, damage, opts = {}) {
    const cs = this.cell;
    const r = Math.max(cs, radius);
    const ix0 = Math.floor((x - r) / cs), ix1 = Math.floor((x + r) / cs);
    const iz0 = Math.floor((z - r) / cs), iz1 = Math.floor((z + r) / cs);
    const iy0 = Math.floor((y - r) / cs), iy1 = Math.floor((y + r) / cs);
    const removed = [];
    const touchedFeatures = new Set();
    const hitBlocks = [];
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        for (let iy = iy0; iy <= iy1; iy++) {
          const b = this.blockAtCell(ix, iy, iz);
          if (!b) continue;
          const bx = (ix + 0.5) * cs, by = (iy + 0.5) * cs, bz = (iz + 0.5) * cs;
          const d = Math.hypot(bx - x, by - y, bz - z);
          if (d > r) continue;
          hitBlocks.push({ ix, iy, iz, d, block: b });
        }
      }
    }
    hitBlocks.sort((a, b) => a.d - b.d);
    for (const h of hitBlocks) {
      const b = h.block;
      if (b.destroyable === false) continue;
      const falloff = Math.max(0.1, 1 - h.d / r);
      const dmg = damage * falloff;
      b.hp -= dmg;
      if (b.feature) touchedFeatures.add(b.feature);
      if (b.hp <= 0) {
        this.removeBlock(h.ix, h.iy, h.iz, opts.reason || 'damage');
        removed.push({ ix: h.ix, iy: h.iy, iz: h.iz, mat: b.mat, x: (h.ix + 0.5) * cs, y: (h.iy + 0.5) * cs, z: (h.iz + 0.5) * cs, feature: b.feature });
      }
    }
    const destroyedFeatures = [];
    for (const f of touchedFeatures) {
      if (!f || typeof f !== 'object') continue;
      const id = f.id;
      const set = this.featureColumns.get(id);
      if (!set || !set.size) {
        f.destroyed = true;
        f.hp = 0;
        destroyedFeatures.push(f);
      } else if (typeof f.hp === 'number') {
        f.hp = Math.min(f.hp, set.size * 10);
      }
    }
    this.lastDamage = { removed, destroyedFeatures, hitCount: hitBlocks.length };
    return destroyedFeatures;
  }

  /** 可渲染（非隐藏）方块列表，供渲染层构建 InstancedMesh。 */
  visibleBlocks() {
    const out = [];
    for (const b of this.blocks.values()) if (!b.hidden) out.push(b);
    return out;
  }

  buildBlockedGrid(cellSize, size, half, isBaseBlocked) {
    const n = Math.ceil(size / cellSize);
    const grid = new Uint8Array(n * n);
    for (let gz = 0; gz < n; gz++) {
      for (let gx = 0; gx < n; gx++) {
        const x = -half + (gx + 0.5) * cellSize;
        const z = -half + (gz + 0.5) * cellSize;
        const base = isBaseBlocked ? isBaseBlocked(x, z) : 0;
        const info = this.columnInfo(x, z, base || 0);
        const wall = info.surface > (base || 0) + STEP_HEIGHT + 1e-6;
        grid[gz * n + gx] = (wall || info.clear < CROUCH_CLEARANCE - 0.01) ? 1 : 0;
      }
    }
    return { grid, n, cellSize, half };
  }
}