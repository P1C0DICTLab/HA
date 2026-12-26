/**
 * 地图查询接口，对齐 Human/地图部分.md：
 * GetHeightAt / GetHeightInRect / CanConnectPoints。
 * 高度 = 解析地形 + 增量 offset；建筑/桥梁由 BlockStore 与 feature 提供。
 */
export class MapService {
  constructor(opts) {
    Object.assign(this, opts);
    this.blocks = opts.blocks;
    this.offsets = opts.offsets;
    this.hf = opts.heightField;
    this.features = opts.features || [];
    this.featureById = new Map(this.features.map(f => [f.id, f]));
    this.roadCells = opts.roadCells || new Set();
    this.fieldCells = opts.fieldCells || new Set();
    this.swampCells = opts.swampCells || new Set();
    this.bridgeCells = opts.bridgeCells || new Map();
    this.decor = opts.decor || [];
    this.losCache = new Map();
  }

  key(ix, iz) { return ix + ',' + iz; }

  /** 原始地形高度（不含建筑/桥面） */
  terrainHeightAt(x, z) {
    return this.hf.sample(x, z) + this.offsets.heightAt(x, z);
  }

  /** 列剖面（0.5m 体素）：步行面 = 从地面连续堆叠的顶面；clear = 头顶到最低悬空块底面的净空。 */
  surfaceInfo(x, z) {
    if (!this.inBounds(x, z)) return { surface: 0, clear: 0, groundY: 0, blocks: 0, outOfBounds: true };
    const terrain = this.terrainHeightAt(x, z);
    const b = this.bridgeCells.get(this.key(Math.floor(x), Math.floor(z)));
    const base = b !== undefined ? Math.max(terrain, b) : terrain;
    const info = this.blocks && this.blocks.columnInfo
      ? this.blocks.columnInfo(x, z, base)
      : { surface: base, clear: Infinity, groundY: base, blocks: 0 };
    if (b !== undefined) {
      // 桥面：可以站在桥上，桥下净空不影响桥面行走
      info.surface = Math.max(info.surface, base);
      info.clear = Math.max(info.clear === Infinity ? 0 : info.clear, 2.0);
      if (info.clear < 2.0) info.clear = 2.0;
    }
    return info;
  }

  /** GetHeightAt(x,z) → 可行走地面高度（含桥面与连续堆叠的方块顶面） */
  getHeightAt(x, z) {
    return this.surfaceInfo(x, z).surface;
  }

  /** 顶面高度（含建筑） */
  getSurfaceHeightAt(x, z) {
    const g = this.getHeightAt(x, z);
    const top = this.blocks.topAt(x, z);
    return top !== null ? Math.max(g, top) : g;
  }

  /** GetHeightInRect：从(min x~max x, min z~max z) 左到右、上到下 */
  getHeightInRect(x1, z1, x2, z2, step = 5) {
    const out = [];
    const x0 = Math.min(x1, x2), x3 = Math.max(x1, x2);
    const z0 = Math.min(z1, z2), z3 = Math.max(z1, z2);
    for (let z = z0; z < z3; z += step) {
      for (let x = x0; x < x3; x += step) out.push(this.getHeightAt(x, z));
    }
    return out;
  }

  /** 不含方块的地表高度（地形 + 桥面），用于坡度判断与剖面基准。 */
  baseHeightAt(x, z) {
    const g = this.terrainHeightAt(x, z);
    const b = this.bridgeCells.get(this.key(Math.floor(x), Math.floor(z)));
    return b !== undefined ? Math.max(g, b) : g;
  }

  /** 地形坡度只看地表（不含方块），避免一面墙把旁边整排格子判成陡坡。 */
  slopeAt(x, z) {
    const h = this.baseHeightAt(x, z);
    const hx = this.baseHeightAt(x + 1, z);
    const hz = this.baseHeightAt(x, z + 1);
    return Math.max(Math.abs(hx - h), Math.abs(hz - h));
  }

  waterDepth(x, z) {
    if (this.isBridge(x, z)) return 0;
    return Math.max(0, this.waterLevel - this.terrainHeightAt(x, z));
  }
  isWater(x, z) { return this.waterDepth(x, z) > 0.08; }
  isDeepWater(x, z) { return this.waterDepth(x, z) > 0.9; }
  isBridge(x, z) { return this.bridgeCells.has(this.key(Math.floor(x), Math.floor(z))); }
  isRoad(x, z) { return this.roadCells.has(this.key(Math.floor(x), Math.floor(z))); }
  isField(x, z) { return this.fieldCells.has(this.key(Math.floor(x), Math.floor(z))); }
  isSwamp(x, z) { return this.swampCells.has(this.key(Math.floor(x), Math.floor(z))); }

  inBounds(x, z) {
    return x >= -this.half && x < this.half && z >= -this.half && z < this.half;
  }

  /**
   * 站立/放置点是否不可用：深水、陡坡，或 0.5m 方块堆到超过 1 个台阶（0.5m）高度，或净空不足蹲高。
   * 单个 0.5m 台阶不算 blocked（单位可自动迈上去）。
   */
  isBlocked(x, z, opts = {}) {
    if (!this.inBounds(x, z)) return true;
    if (this.isDeepWater(x, z) && opts.swim === false) return true; // 默认允许游泳通过深水
    const bridge = this.isBridge(x, z);
    if (!opts.ignoreSlope && !bridge && this.slopeAt(x, z) > 5.6) return true; // 坡度 ≤ 80° 仍可缓慢攀爬（tan80°≈5.67）
    const info = this.surfaceInfo(x, z);
    const ground = this.terrainHeightAt(x, z);
    if (!bridge && info.surface > ground + 0.55) return true; // 墙/堆叠方块（>0.5m 台阶）
    if ((info.clear ?? Infinity) < 0.99) return true;         // 净空不足最低蹲高
    if (this.isSwamp(x, z) && !opts.swamp) return false;
    return false;
  }

  isSolidAt(x, y, z) {
    if (!this.inBounds(x, z)) return true;
    const terrain = this.terrainHeightAt(x, z);
    if (y < terrain) return true;
    if (this.blocks && this.blocks.solidAt && this.blocks.solidAt(x, y, z)) return true;
    return false;
  }

  /** CanConnectPoints：沿射线步进检测地形/建筑遮挡 */
  canConnectPoints(x1, y1, z1, x2, y2, z2, opts = {}) {
    const dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.01) return true;
    // 远距离射线用更粗的步长；狙击视角 1.3km 时不再逐 2m 采样。
    const step = opts.step || (dist > 600 ? 4 : dist > 240 ? 3 : 2);
    const steps = Math.max(1, Math.ceil(dist / step));
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      if (this.isSolidAt(x1 + dx * t, y1 + dy * t, z1 + dz * t)) return false;
    }
    return true;
  }

  /** 缓存版 LOS（短 TTL），供感知与战斗使用 */
  losCached(x1, y1, z1, x2, y2, z2, ttl = 0.35) {
    const key = `${Math.round(x1)},${Math.round(z1)},${Math.round(x2)},${Math.round(z2)}`;
    const now = performance.now() / 1000;
    const c = this.losCache.get(key);
    if (c && now - c.t < ttl) return c.v;
    const v = this.canConnectPoints(x1, y1, z1, x2, y2, z2);
    this.losCache.set(key, { v, t: now });
    if (this.losCache.size > 16000) {
      let n = 0;
      for (const k of this.losCache.keys()) {
        this.losCache.delete(k);
        if (++n >= 4000) break;
      }
    }
    return v;
  }

  raycast(x1, y1, z1, x2, y2, z2, step = 1) {
    const dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
    const dist = Math.hypot(dx, dy, dz);
    const steps = Math.max(1, Math.ceil(dist / step));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = x1 + dx * t, y = y1 + dy * t, z = z1 + dz * t;
      if (this.isSolidAt(x, y, z)) return { x, y, z, t, hit: true };
    }
    return { x: x2, y: y2, z: z2, t: 1, hit: false };
  }

  nearestWaterDistance(x, z, maxR = 200) {
    if (this.isWater(x, z)) return 0;
    for (let r = 4; r <= maxR; r += 4) {
      for (let a = 0; a < 16; a++) {
        const ang = a / 16 * Math.PI * 2;
        if (this.isWater(x + Math.cos(ang) * r, z + Math.sin(ang) * r)) return r;
      }
    }
    return Infinity;
  }

  findOpenPoint(rng, margin = 40, tries = 400) {
    for (let i = 0; i < tries; i++) {
      const x = rng.range(-this.half + margin, this.half - margin);
      const z = rng.range(-this.half + margin, this.half - margin);
      if (!this.isBlocked(x, z) && !this.isWater(x, z) && this.slopeAt(x, z) < 0.8) return { x, z };
    }
    return { x: 0, z: 0 };
  }

  colorAt(x, z) {
    const b = this.biomeDef;
    const water = this.isWater(x, z);
    if (water) return b.water;
    if (this.isRoad(x, z)) return '#8b857a';
    if (this.isBridge(x, z)) return '#8b857a';
    if (this.isSwamp(x, z)) return '#4b5a3c';
    if (this.isField(x, z)) return '#7d7a45';
    const h = this.getHeightAt(x, z);
    const t = Math.max(0, Math.min(1, (h - this.waterLevel) / 14));
    if (this.slopeAt(x, z) > 0.7) return b.rock;
    if (t < 0.18) return b.dirt;
    return b.grass;
  }
}
