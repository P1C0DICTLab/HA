// Simulation.js — 系统调度器
export class Simulation {
  constructor(world) {
    this.world = world;
    this.systems = [];
  }
  addSystem(sys) { this.systems.push(sys); return this; }

  /** 单步推进（40 tick 固定步长） */
  tick(dt) {
    this.world.tick++;
    this.world.time += dt;
    for (const sys of this.systems) sys(this.world, dt);
  }
}