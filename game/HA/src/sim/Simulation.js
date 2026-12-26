// Simulation.js — 系统调度器
export class Simulation {
  constructor(world) {
    this.world = world;
    this.systems = [];
  }
  addSystem(sys) { this.systems.push(sys); return this; }

  /** 单步推进（40 tick 固定步长），并记录每个系统的耗时统计。 */
  tick(dt) {
    this.world.tick++;
    this.world.time += dt;
    this.world.clearTickCache?.();
    if (!this.world.perfStats) this.world.perfStats = new Map();
    const now = () => (globalThis.performance?.now?.() ?? Date.now());
    this.world.pathService?.beginTick?.(this.world.config.sim?.pathNodeBudget || 12000);
    for (const sys of this.systems) {
      const name = sys.name || 'anonymous';
      const t0 = now();
      sys(this.world, dt);
      const ms = now() - t0;
      let rec = this.world.perfStats.get(name);
      if (!rec) {
        rec = { name, count: 0, total: 0, min: Infinity, max: 0, last: 0, samples: [] };
        this.world.perfStats.set(name, rec);
      }
      rec.count++;
      rec.total += ms;
      rec.last = ms;
      rec.min = Math.min(rec.min, ms);
      rec.max = Math.max(rec.max, ms);
      rec.samples.push(ms);
      if (rec.samples.length > 120) rec.samples.shift();
    }
  }
}