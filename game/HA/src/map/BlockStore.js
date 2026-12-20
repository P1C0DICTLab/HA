/**
 * 世界块增量储存。最小单位为 1m×0.125m×1m：
 * 每 1m×1m 列记录一个 0.125m 量化的顶面高度与所属建筑。
 */
export class BlockStore {
  constructor(verticalStep = 0.125) {
    this.verticalStep = verticalStep;
    this.columns = new Map(); // key -> { h, feature, hp }
    this.featureColumns = new Map();
  }
  key(ix, iz) { return ix + ',' + iz; }

  addColumn(ix, iz, top, feature = null) {
    const h = Math.round(top / this.verticalStep) * this.verticalStep;
    const k = this.key(ix, iz);
    this.columns.set(k, { h, feature });
    if (feature) {
      let set = this.featureColumns.get(feature.id);
      if (!set) { set = new Set(); this.featureColumns.set(feature.id, set); }
      set.add(k);
    }
  }

  addBox(x, z, w, d, baseY, height, feature = null) {
    const x0 = Math.floor(x - w / 2), x1 = Math.ceil(x + w / 2);
    const z0 = Math.floor(z - d / 2), z1 = Math.ceil(z + d / 2);
    for (let iz = z0; iz < z1; iz++) {
      for (let ix = x0; ix < x1; ix++) {
        this.addColumn(ix, iz, baseY + height, feature);
      }
    }
  }

  addRing(x, z, radius, thickness, baseY, height, feature = null) {
    const r2 = radius * radius;
    const inner = (radius - thickness) * (radius - thickness);
    for (let iz = Math.floor(z - radius); iz <= Math.ceil(z + radius); iz++) {
      for (let ix = Math.floor(x - radius); ix <= Math.ceil(x + radius); ix++) {
        const dx = ix + 0.5 - x, dz = iz + 0.5 - z;
        const dd = dx * dx + dz * dz;
        if (dd <= r2 && dd >= inner) this.addColumn(ix, iz, baseY + height, feature);
      }
    }
  }

  topAt(x, z) {
    const c = this.columns.get(this.key(Math.floor(x), Math.floor(z)));
    return c ? c.h : null;
  }
  hasColumn(x, z) { return this.columns.has(this.key(Math.floor(x), Math.floor(z))); }

  solidAt(x, z, y) {
    const c = this.columns.get(this.key(Math.floor(x), Math.floor(z)));
    return !!c && y < c.h;
  }

  removeFeature(feature) {
    const set = this.featureColumns.get(feature.id);
    if (!set) return;
    for (const k of set) this.columns.delete(k);
    this.featureColumns.delete(feature.id);
  }

  damageSphere(x, y, z, radius, damage) {
    const r = Math.max(1, radius);
    const hits = new Map();
    for (let iz = Math.floor(z - r); iz <= Math.ceil(z + r); iz++) {
      for (let ix = Math.floor(x - r); ix <= Math.ceil(x + r); ix++) {
        const d = Math.hypot(ix + 0.5 - x, iz + 0.5 - z);
        if (d > r) continue;
        const k = this.key(ix, iz);
        const c = this.columns.get(k);
        if (!c || !c.feature) continue;
        const topDist = Math.abs(c.h - y);
        if (topDist > r * 1.2 + 2) continue;
        const f = c.feature;
        hits.set(f, (hits.get(f) || 0) + damage * (1 - d / r) * 0.1);
      }
    }
    for (const [f, dmg] of hits) {
      f.hp -= dmg;
      if (f.hp <= 0) this.removeFeature(f);
    }
    return [...hits.keys()].filter(f => f.hp <= 0);
  }

  buildBlockedGrid(cellSize, size, half, isBaseBlocked) {
    const n = Math.ceil(size / cellSize);
    const grid = new Uint8Array(n * n);
    for (let gz = 0; gz < n; gz++) {
      for (let gx = 0; gx < n; gx++) {
        const x = -half + (gx + 0.5) * cellSize;
        const z = -half + (gz + 0.5) * cellSize;
        const top = this.topAt(x, z);
        let blocked = 0;
        if (top !== null) {
          const base = isBaseBlocked ? isBaseBlocked(x, z) : 0;
          if (top > (base || 0) + 0.9) blocked = 1;
        }
        grid[gz * n + gx] = blocked;
      }
    }
    return { grid, n, cellSize, half };
  }
}
