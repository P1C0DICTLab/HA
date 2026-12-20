// World.js — 全局世界状态
import { Entity } from './Entity.js';
import { EventBus } from './EventBus.js';

export class World {
  constructor() {
    this.entities = new Map();
    this._nextId = 1;
    this.mapService = null;
    this.dataLine = [];
    this.activeRays = [];
    this._rayId = 0;
    this.eventBus = new EventBus();
    this.tick = 0;
    this.time = 0;
  }

  spawn(entity) {
    if (!entity.id) entity.id = 'E' + (this._nextId++);
    this.entities.set(entity.id, entity);
    return entity;
  }

  remove(id) { this.entities.delete(id); }

  query(fn) {
    const out = [];
    for (const e of this.entities.values()) {
      if (e.alive && fn(e)) out.push(e);
    }
    return out;
  }

  pruneDataLine(now, ttl) {
    this.dataLine = this.dataLine.filter(o => (now - o.timestamp) <= ttl);
    if (this.dataLine.length > 4096) {
      this.dataLine.splice(0, this.dataLine.length - 4096);
    }
  }
}