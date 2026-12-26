/**
 * 0.5m 体素方块系统（增量稀疏存储，v2 重写对齐与批量写入）。
 *
 * 坐标约定（全部严格对齐到 0.5m 世界网格）：
 * - 体素 (ix, iy, iz) 精确覆盖世界空间 [ix*cs, (ix+1)*cs) × [iy*cs, (iy+1)*cs) × [iz*cs, (iz+1)*cs)；
 * - 所有批量接口（addBox / addBoxCells / addRing / addPrefab / addColumn）都只写整数格，
 *   不会再出现“同一块被相邻 addBox/addRing 重复覆盖、墙厚 1.0/1.5m 忽厚忽薄、角部重叠”的问题；
 * - 批量写入默认 skip 已存在方块（overwrite=false），避免后写的地基/相邻结构覆盖前一个结构的血量、材质和 feature 归属；
 * - 只存被建筑/桥/隐藏掩体/玩家改动过的体素，未存储处就是纯地形；不做结构坍塌。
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
    this.onBlockRemoved = opts.onBlockRemoved || null;
  }

  key(ix, iy, iz) { return ix + ',' + iy + ',' + iz; }
  colKey(ix, iz) { return ix + ',' + iz; }
  cellOf(x, y, z) {
    const cs = this.cell;
    return { ix: Math.floor(x / cs), iy: Math.floor(y / cs), iz: Math.floor(z / cs) };
  }
  material(mat) { return this.materials[mat] || this.materials.concrete; }
  /** 世界 x 所在体素列（严格 floor）。 */
  ixAt(x) { return Math.floor(x / this.cell); }
  izAt(z) { return Math.floor(z / this.cell); }
  /** 以格数计的长方体跨度：保证覆盖精确的整数格，中心最多偏移 0.25m（上游对齐后偏移为 0）。 */
  spanCells(center, size) {
    const cs = this.cell;
    const count = Math.max(1, Math.round(size / cs));
    const i0 = Math.round((center - (count * cs) / 2) / cs);
    return { i0, i1: i0 + count - 1, count };
  }
  cellCenter(ix) { return (ix + 0.5) * this.cell; }

  /** 写一个方块（同位置覆盖，供玩家改动/单个写入使用）。 */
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
    const ck = this.colKey(ix, iz);
    let col = this.columns.get(ck);
    if (!col) { col = new Set(); this.columns.set(ck, col); }
    col.add(iy);
    if (block.feature) this._tagFeature(block.feature, k);
    this.version++;
    return block;
  }

  /** 批量内部写入：已存在且 overwrite=false 时跳过，不覆盖原方块的血量/材质/feature。 */
  _put(ix, iy, iz, opts, overwrite) {
    if (!overwrite && this.blocks.has(this.key(ix, iy, iz))) return false;
    this.addBlock(ix, iy, iz, opts);
    return true;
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
  _groundCell(cx, cz, fallbackY) {
    const g = this._groundSample(cx, cz, fallbackY);
    return Math.floor((Number.isFinite(g) ? g : fallbackY) / this.cell);
  }

  /** 按列写入竖直区间 [iy0, iy1]（含端点）。opts.foundation 为 true 时自动从地面补到 iy0-1。 */
  addColumnCells(ix, iz, iy0, iy1, feature = null, opts = {}) {
    const cs = this.cell;
    const mat = this._featureMat(feature, opts);
    const overwrite = opts.overwrite === true;
    const foundation = opts.foundation === true;
    const a = Math.min(iy0, iy1), b = Math.max(iy0, iy1);
    const hp = opts.hp || null;
    let n = 0;
    let start = a;
    if (foundation) {
      const colGround = this._groundCell(this.cellCenter(ix), this.cellCenter(iz), a * cs);
      start = Math.min(a, colGround);
    }
    for (let iy = start; iy <= b; iy++) {
      const isFoundation = iy < a;
      const hpVal = isFoundation
        ? (opts.foundationHp ?? hp ?? Math.max(180, this.material(mat).hp * 0.6))
        : (hp ?? undefined);
      if (this._put(ix, iy, iz, {
        mat, feature,
        hidden: !!opts.hidden,
        bridge: !!opts.bridge, hp: hpVal, destroyable: opts.destroyable
      }, overwrite)) n++;
    }
    return n;
  }

  /** 仅补地基：从地形填入到 baseIy-1（不碰 baseIy 及以上）。 */
  ensureFoundation(ix, iz, baseIy, feature = null, opts = {}) {
    const cs = this.cell;
    const mat = this._featureMat(feature, opts);
    const colGround = this._groundCell(this.cellCenter(ix), this.cellCenter(iz), baseIy * cs);
    let n = 0;
    for (let iy = colGround; iy < baseIy; iy++) {
      const hpVal = opts.hp ?? Math.max(180, this.material(mat).hp * 0.6);
      if (this._put(ix, iy, iz, { mat, feature, hidden: !!opts.hidden, hp: hpVal, destroyable: opts.destroyable }, opts.overwrite === true)) n++;
    }
    return n;
  }

  /** 按格坐标写长方体：ix0..ix1 / iz0..iz1 为闭区间格子；baseIy 为底面格号；hCells 为竖直格数。 */
  addBoxCells(ix0, iz0, ix1, iz1, baseIy, hCells, feature = null, opts = {}) {
    const cs = this.cell;
    const mat = this._featureMat(feature, opts);
    const h = Math.max(1, Math.round(hCells));
    const iyTop = baseIy + h - 1;
    const overwrite = opts.overwrite === true;
    const foundation = opts.foundation !== false;
    const hp = opts.hp || null;
    let n = 0;
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        let iy0 = baseIy;
        if (foundation) {
          const colGround = this._groundCell(this.cellCenter(ix), this.cellCenter(iz), baseIy * cs);
          iy0 = Math.min(baseIy, colGround);
        }
        for (let iy = iy0; iy <= iyTop; iy++) {
          const isFoundation = iy < baseIy;
          const hpVal = isFoundation
            ? (opts.foundationHp ?? hp ?? Math.max(180, this.material(mat).hp * 0.6))
            : (hp ?? undefined);
          if (this._put(ix, iy, iz, {
            mat, feature, hidden: !!opts.hidden, bridge: !!opts.bridge,
            hp: hpVal, destroyable: opts.destroyable
          }, overwrite)) n++;
        }
      }
    }
    return n;
  }

  /**
   * 实心长方体（世界坐标，自动对齐到 0.5m 格）。
   * 返回实际写入格数；默认不会覆盖已有方块（overwrite:true 才覆盖）。
   */
  addBox(x, z, w, d, baseY, height, feature = null, opts = {}) {
    const cs = this.cell;
    const sx = this.spanCells(x, w), sz = this.spanCells(z, d);
    const iyBase = Math.floor(baseY / cs + 1e-9);
    const hCells = Math.max(1, Math.ceil(height / cs - 1e-6));
    return this.addBoxCells(sx.i0, sz.i0, sx.i1, sz.i1, iyBase, hCells, feature, opts);
  }

  /** 圆环/圆筒（单次遍历格心，垂直按列写入；不会再因为逐格 addBox 造成互相覆盖或厚度翻倍）。 */
  addRing(x, z, radius, thickness, baseY, height, feature = null, opts = {}) {
    const cs = this.cell;
    const rOut = Math.max(cs, radius);
    const rIn = Math.max(0, rOut - Math.max(cs * 0.5, thickness));
    const rOut2 = rOut * rOut, rIn2 = rIn * rIn;
    const baseIy = Math.floor(baseY / cs + 1e-9);
    const hCells = Math.max(1, Math.ceil(height / cs - 1e-6));
    const ix0 = Math.floor((x - rOut) / cs), ix1 = Math.floor((x + rOut) / cs);
    const iz0 = Math.floor((z - rOut) / cs), iz1 = Math.floor((z + rOut) / cs);
    let n = 0;
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const dx = this.cellCenter(ix) - x, dz = this.cellCenter(iz) - z;
        const dd = dx * dx + dz * dz;
        if (dd > rOut2 || dd < rIn2) continue;
        n += this.addColumnCells(ix, iz, baseIy, baseIy + hCells - 1, feature, { ...opts, foundation: opts.foundation !== false });
      }
    }
    return n;
  }

  /** 旧 1m 列接口：按 0.5m 体素填充到 top（对齐到格，不覆盖已有）。 */
  addColumn(ix, iz, top, feature = null, opts = {}) {
    const cs = this.cell;
    const legacy = opts.legacyCell || 1;
    const x = (ix + 0.5) * legacy;
    const z = (iz + 0.5) * legacy;
    const bx0 = Math.floor((x - legacy / 2) / cs), bz0 = Math.floor((z - legacy / 2) / cs);
    const cells = Math.max(1, Math.round(legacy / cs));
    const iyTop = Math.ceil(top / cs - 1e-6) - 1;
    let n = 0;
    for (let dx = 0; dx < cells; dx++) for (let dz = 0; dz < cells; dz++) {
      const bx = bx0 + dx, bz = bz0 + dz;
      n += this.addColumnCells(bx, bz, iyTop, iyTop, feature, { ...opts, foundation: opts.foundation !== false });
    }
    return n;
  }

  /** 预制建筑（JSON）：layers 由顶层到底层；palette 字符→材质；'.' 为空格。锚点对齐网格。 */
  addPrefab(prefab, x, z, opts = {}) {
    if (!prefab || !Array.isArray(prefab.layers) || !prefab.layers.length) return 0;
    const cs = this.cell;
    const palette = prefab.palette || {};
    const rows = prefab.layers;
    const H = rows.length;
    const D = Array.isArray(rows[0]) ? rows[0].length : 0;
    const W = rows.reduce((m, layer) => Math.max(m, ...(Array.isArray(layer) ? layer.map(r => (typeof r === 'string' ? r.length : 0)) : [0])), 0);
    const baseY = opts.baseY ?? this._groundSample(x, z, 0);
    const iyBottom = Math.floor(baseY / cs + 1e-9);
    const ix0 = Math.round((x - (W * cs) / 2) / cs);
    const iz0 = Math.round((z - (D * cs) / 2) / cs);
    const overwrite = opts.overwrite === true;
    let n = 0;
    for (let ly = 0; ly < H; ly++) {
      const layer = rows[ly];
      if (!Array.isArray(layer)) continue;
      const iy = iyBottom + (H - 1 - ly);
      for (let dz = 0; dz < D; dz++) {
        const row = layer[dz] || '';
        for (let dx = 0; dx < W; dx++) {
          const ch = row[dx];
          if (!ch || ch === '.' || ch === ' ') continue;
          const mat = palette[ch] || opts.mat || 'concrete';
          const bx = ix0 + dx, bz = iz0 + dz;
          if (opts.foundation) this.ensureFoundation(bx, bz, iyBottom, opts.feature || null, { mat, overwrite });
          if (this._put(bx, iy, bz, { mat, feature: opts.feature || null, hidden: !!opts.hidden }, overwrite)) n++;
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
   *  - ceiling：surface 之上最低的悬空方块底面；clear = ceiling - surface（无遮挡为 Infinity）。
   */
  columnInfo(x, z, groundY = 0) {
    const cs = this.cell;
    const ix = Math.floor(x / cs), iz = Math.floor(z / cs);
    const col = this.columns.get(this.colKey(ix, iz));
    if (!col || !col.size) return { surface: groundY, clear: Infinity, groundY, blocks: 0 };
    // 单方块列快速路径（散落方块/矮掩体等占绝大多数，避免 Array.from+sort 与两次循环分配）。
    if (col.size === 1) {
      let iy = 0;
      for (const v of col) { iy = v; break; }
      const b = this.blocks.get(ix + ',' + iy + ',' + iz);
      if (!b) return { surface: groundY, clear: Infinity, groundY, blocks: 0 };
      const bottom = iy * cs, top = bottom + cs;
      if (b.bridge) return { surface: Math.max(groundY, top), clear: Infinity, groundY, blocks: 1 };
      const surface = bottom <= groundY + STEP_HEIGHT + 1e-6 ? Math.max(groundY, top) : groundY;
      const ceiling = bottom > surface + 1e-6 ? bottom : Infinity;
      return { surface, clear: ceiling === Infinity ? Infinity : Math.max(0, ceiling - surface), groundY, blocks: 1 };
    }
    const iys = Array.from(col).sort((a, b) => a - b);
    const baseKey = ix + ',';
    let surface = groundY;
    // 第一遍：可踩踏表面（桥梁直接抬升；普通方块需与当前 surface 高差 ≤1 台阶才能逐级踏上）
    for (let i = 0; i < iys.length; i++) {
      const iy = iys[i];
      const b = this.blocks.get(baseKey + iy + ',' + iz);
      if (!b) continue;
      const bottom = iy * cs, top = bottom + cs;
      if (b.bridge) { if (top > surface) surface = top; continue; }
      if (bottom <= surface + STEP_HEIGHT + 1e-6) {
        if (top > surface) surface = top;
      } else if (bottom < surface + 1e-6) {
        if (top > surface) surface = top;
      }
    }
    // 第二遍：surface 上方最低悬空块底面 = 头顶净空
    let ceiling = Infinity;
    for (let i = 0; i < iys.length; i++) {
      const iy = iys[i];
      const b = this.blocks.get(baseKey + iy + ',' + iz);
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

  /** 可渲染（非隐藏、非地基填充）方块列表，供渲染层构建 InstancedMesh。 */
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