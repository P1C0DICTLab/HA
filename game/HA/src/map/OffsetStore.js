/** 地形增量储存：火炮、爆炸造成的地形变化。1m 网格，最近邻采样。 */
export class OffsetStore {
  constructor() {
    this.cells = new Map();
  }
  key(ix, iz) { return ix + ',' + iz; }
  addDelta(ix, iz, d) {
    const k = this.key(ix, iz);
    const v = (this.cells.get(k) || 0) + d;
    this.cells.set(k, Math.max(-12, Math.min(4, v)));
  }
  heightAt(x, z) {
    const ix = Math.floor(x), iz = Math.floor(z);
    return this.cells.get(this.key(ix, iz)) || 0;
  }
  addCrater(x, z, radius, depth) {
    const r = Math.max(1, radius);
    for (let iz = Math.floor(z - r); iz <= Math.ceil(z + r); iz++) {
      for (let ix = Math.floor(x - r); ix <= Math.ceil(x + r); ix++) {
        const d = Math.hypot(ix + 0.5 - x, iz + 0.5 - z);
        if (d > r) continue;
        const t = 1 - d / r;
        let delta = -depth * Math.pow(t, 1.4);
        if (d > r * 0.72) delta += depth * 0.18 * Math.sin((d - r * 0.72) / (r * 0.28) * Math.PI);
        this.addDelta(ix, iz, delta);
      }
    }
  }
  flattenRect(x1, z1, x2, z2, delta) {
    for (let iz = Math.floor(Math.min(z1, z2)); iz < Math.max(z1, z2); iz++) {
      for (let ix = Math.floor(Math.min(x1, x2)); ix < Math.max(x1, x2); ix++) {
        this.addDelta(ix, iz, delta);
      }
    }
  }
  carveChannel(points, width, depth) {
    for (const p of points) {
      const r = width / 2;
      for (let iz = Math.floor(p.z - r); iz <= Math.ceil(p.z + r); iz++) {
        for (let ix = Math.floor(p.x - r); ix <= Math.ceil(p.x + r); ix++) {
          const d = Math.hypot(ix + 0.5 - p.x, iz + 0.5 - p.z);
          if (d > r) continue;
          const t = 1 - d / r;
          this.addDelta(ix, iz, -depth * (0.35 + 0.65 * t));
        }
      }
    }
  }
  serialize() { return [...this.cells.entries()]; }
  load(entries) { this.cells = new Map(entries); }
}
