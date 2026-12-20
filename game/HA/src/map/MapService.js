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
    this.losCache = new Map();
  }

  key(ix, iz) { return ix + ',' + iz; }

  /** 原始地形高度（不含建筑/桥面） */
  terrainHeightAt(x, z) {
    return this.hf.sample(x, z) + this.offsets.heightAt(x, z);
  }

  /** GetHeightAt(x,z) → 可行走地面高度（含桥面） */
  getHeightAt(x, z) {
    const b = this.bridgeCells.get(this.key(Math.floor(x), Math.floor(z)));
    const g = this.terrainHeightAt(x, z);
    return b !== undefined ? Math.max(g, b) : g;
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

  slopeAt(x, z) {
    const h = this.getHeightAt(x, z);
    const hx = this.getHeightAt(x + 1, z);
    const hz = this.getHeightAt(x, z + 1);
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

  isBlocked(x, z, opts = {}) {
    if (!this.inBounds(x, z)) return true;
    if (this.isDeepWater(x, z) && !opts.swim) return true;
    const top = this.blocks.topAt(x, z);
    const ground = this.getHeightAt(x, z);
    if (top !== null && top > ground + 0.85) return true;
    if (!opts.ignoreSlope && this.slopeAt(x, z) > 1.35) return true;
    if (this.isSwamp(x, z) && !opts.swamp) return false;
    return false;
  }

  isSolidAt(x, y, z) {
    if (!this.inBounds(x, z)) return true;
    const terrain = this.terrainHeightAt(x, z);
    if (y < terrain) return true;
    const top = this.blocks.topAt(x, z);
    if (top !== null && y < top) return true;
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
