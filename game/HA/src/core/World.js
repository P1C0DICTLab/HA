import { Entity } from './Entity.js';
import { EventBus } from './EventBus.js';
import { Rng } from './Rng.js';

export class World {
  constructor(config = {}) {
    this.config = config;
    this.entities = new Map();
    this._nextId = 1;
    this.mapService = null;
    this.pathService = null;
    this.dataLine = [];
    this.activeRays = [];
    this.effects = [];
    this.projectiles = [];
    this.fireZones = [];
    this.playerKnowledge = new Map();
    this.eventBus = new EventBus();
    this.squadOrders = new Map();
    this.artillery = { cooldown: 0, missions: [] };
    this.tick = 0;
    this.time = 0;
    this.paused = false;
    this.rng = new Rng(config.seed || 1337);
    this.mission = null;
    this.session = null;
    this.directControl = null;
    this.losCache = new Map();
    this.stats = { shots: 0, hits: 0, kills: 0, playerKills: 0, damage: 0, explosions: 0 };
    this.logLines = [];
  }

  spawn(entity) {
    if (!entity.id) entity.id = 'E' + (this._nextId++);
    entity.world = this;
    entity.createdAt = this.time;
    this.entities.set(entity.id, entity);
    return entity;
  }

  remove(id) { this.entities.delete(id); }

  get(id) { return this.entities.get(id); }

  query(fn) {
    const out = [];
    for (const e of this.entities.values()) if (e.alive && fn(e)) out.push(e);
    return out;
  }

  queryTeam(faction) {
    return this.query(e => e.get('team')?.faction === faction && !!e.get('unit'));
  }

  querySquad(squadId, faction = null) {
    return this.query(e => {
      const t = e.get('team');
      return t && t.squadId === squadId && (!faction || t.faction === faction);
    });
  }

  alivePlayers() { return this.queryTeam('player'); }
  aliveEnemies(faction = null) {
    return this.query(e => {
      const t = e.get('team');
      return t && !!e.get('unit') && t.faction !== 'player' && (!faction || t.faction === faction);
    });
  }

  pruneDataLine(now, ttl) {
    const cut = now - ttl;
    if (this.dataLine.length && this.dataLine[0].timestamp < cut) {
      this.dataLine = this.dataLine.filter(o => o.timestamp >= cut);
    }
    if (this.dataLine.length > 4096) this.dataLine.splice(0, this.dataLine.length - 4096);
  }

  addObservation(obs) {
    this.dataLine.push(obs);
    if (this.dataLine.length > 4096) this.dataLine.splice(0, this.dataLine.length - 4096);
  }

  know(entity, now, ttl = 6) {
    const k = this.playerKnowledge.get(entity.id);
    return k && (now - k.time) <= ttl;
  }

  updateKnowledge() {
    const ttl = this.config.sim?.dataLine?.observationTTL || 6;
    for (const o of this.dataLine) {
      if (o.type !== 'enemy') continue;
      if (o.sourceFaction !== 'player') continue;
      const target = this.entities.get(o.target);
      if (!target || !target.alive) continue;
      const prev = this.playerKnowledge.get(o.target);
      if (!prev || prev.time < o.timestamp) {
        this.playerKnowledge.set(o.target, {
          time: o.timestamp, x: o.position.x, y: o.position.y, z: o.position.z,
          type: o.targetType || target.get('team')?.role || '?', confidence: o.confidence || 1
        });
      }
    }
  }

  notify(text, kind = 'info') {
    this.eventBus.emit('notify', { text, kind, time: this.time });
  }

  log(text) {
    this.logLines.push({ t: this.time, text });
    if (this.logLines.length > 200) this.logLines.shift();
    this.eventBus.emit('log', text);
  }

  rayEffect(ray) {
    this.activeRays.push({ id: ++this._nextId, startMs: performance.now(), ...ray });
    if (this.activeRays.length > 600) this.activeRays.splice(0, 200);
  }

  addEffect(effect) {
    this.effects.push({ id: ++this._nextId, t: 0, ...effect });
    if (this.effects.length > 500) this.effects.splice(0, 150);
  }

  getSquadMembers(squadId, faction = 'player') {
    return this.querySquad(squadId, faction);
  }

  squadHasRadio(squadId) {
    return this.querySquad(squadId, 'player').some(e => {
      const u = e.get('unit');
      return u?.def?.radio && !e.get('health')?.downed;
    });
  }

  squadCommander(squadId) {
    return this.querySquad(squadId, 'player').find(e => e.get('unit')?.def?.role === 'commander') || null;
  }
}
