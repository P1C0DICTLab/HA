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
    this.squadCaptains = new Map();
    this.commandQueue = [];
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
    this.perfStats = new Map();
    this.logLines = [];
    this._tickCache = new Map();
    this._obsByFaction = new Map(); // 阵营 -> (目标 id -> 最新敌方目击观察)
    this._knowledgeCursor = 0;
  }

  /** 每个模拟 tick 开始时清空；同 tick 内复用 queryTeam/querySquad 等结果，避免重复全表扫描。 */
  clearTickCache() { this._tickCache.clear(); }

  spawn(entity) {
    this._tickCache.clear();
    if (!entity.id) entity.id = 'E' + (this._nextId++);
    entity.world = this;
    entity.createdAt = this.time;
    this.entities.set(entity.id, entity);
    return entity;
  }

  remove(id) { this._tickCache.clear(); this.entities.delete(id); }

  get(id) { return this.entities.get(id); }

  query(fn) {
    const out = [];
    for (const e of this.entities.values()) if (e.alive && fn(e)) out.push(e);
    return out;
  }

  queryTeam(faction) {
    const k = 'qt:' + faction;
    let v = this._tickCache.get(k);
    if (!v) {
      v = this.query(e => e.get('team')?.faction === faction && !!e.get('unit'));
      this._tickCache.set(k, v);
    }
    return v;
  }

  querySquad(squadId, faction = null) {
    const k = 'qs:' + squadId + ':' + (faction || '');
    let v = this._tickCache.get(k);
    if (!v) {
      v = this.query(e => {
        const t = e.get('team');
        return t && t.squadId === squadId && (!faction || t.faction === faction);
      });
      this._tickCache.set(k, v);
    }
    return v;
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
      const before = this.dataLine.length;
      this.dataLine = this.dataLine.filter(o => o.timestamp >= cut);
      const removed = before - this.dataLine.length;
      if (removed > 0) this._knowledgeCursor = Math.max(0, this._knowledgeCursor - removed);
    }
    if (this.dataLine.length > 4096) {
      const removed = this.dataLine.length - 4096;
      this.dataLine.splice(0, removed);
      this._knowledgeCursor = Math.max(0, this._knowledgeCursor - removed);
    }
  }

  addObservation(obs) {
    this.dataLine.push(obs);
    if (obs.type === 'enemy' && obs.target && obs.sourceFaction) {
      let byTarget = this._obsByFaction.get(obs.sourceFaction);
      if (!byTarget) { byTarget = new Map(); this._obsByFaction.set(obs.sourceFaction, byTarget); }
      const prev = byTarget.get(obs.target);
      if (!prev || prev.timestamp <= obs.timestamp) byTarget.set(obs.target, obs);
    }
    if (this.dataLine.length > 4096) {
      const removed = this.dataLine.length - 4096;
      this.dataLine.splice(0, removed);
      this._knowledgeCursor = Math.max(0, this._knowledgeCursor - removed);
    }
  }

  know(entity, now, ttl = 6) {
    const k = this.playerKnowledge.get(entity.id);
    return k && (now - k.time) <= ttl;
  }

  updateKnowledge() {
    const line = this.dataLine;
    if (this._knowledgeCursor > line.length) this._knowledgeCursor = 0;
    // 数据链按时间追加且只从头部裁剪：每 tick 只处理新追加的尾部观察，避免反复遍历数千条旧记录。
    for (let i = this._knowledgeCursor; i < line.length; i++) {
      const o = line[i];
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
    this._knowledgeCursor = line.length;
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

  squadMembers(squadId) {
    const k = 'sm:' + squadId;
    let v = this._tickCache.get(k);
    if (!v) {
      v = this.querySquad(squadId, 'player').filter(e => !e.get('health')?.downed);
      this._tickCache.set(k, v);
    }
    return v;
  }

  squadCaptain(squadId) {
    const members = this.squadMembers(squadId);
    if (!members.length) return null;
    const ck = 'sc:' + squadId;
    if (this._tickCache.has(ck)) return this._tickCache.get(ck);
    let captain = this.get(this.squadCaptains.get(squadId));
    if (!captain || !captain.alive || captain.get('health')?.downed || captain.get('team')?.squadId !== squadId) {
      captain = members[0];
      this.squadCaptains.set(squadId, captain.id);
    }
    this._tickCache.set(ck, captain);
    return captain;
  }

  squadReceiver(squadId) {
    const k = 'sr:' + squadId;
    if (this._tickCache.has(k)) return this._tickCache.get(k);
    const members = this.squadMembers(squadId);
    let out = null;
    if (members.length) {
      const localRadio = members.find(e =>
        e.get('unit')?.def?.role === 'radio' && e.get('unit')?.def?.comms?.receiver && !e.get('health')?.downed);
      if (localRadio) out = { entity: localRadio, relay: false, degraded: false };
      else {
        // 没有 IRI-4 时仍可指挥，但只能走低速备用链路；附近 IRI-4 可作中继。
        const relay = this.nearbyReceiver(members, 'radio');
        if (relay) out = { entity: relay, relay: true, degraded: false };
        else {
          const captain = this.squadCaptain(squadId);
          out = captain && !captain.get('health')?.downed
            ? { entity: captain, relay: false, captain: true, degraded: true }
            : null;
        }
      }
    }
    this._tickCache.set(k, out);
    return out;
  }

  nearbyReceiver(members, role = null) {
    const cx = members.reduce((s, e) => s + e.get('transform').x, 0) / members.length;
    const cz = members.reduce((s, e) => s + e.get('transform').z, 0) / members.length;
    for (const e of this.queryTeam('player')) {
      if (members.includes(e) || e.get('health')?.downed) continue;
      const def = e.get('unit')?.def;
      if (!def?.comms?.receiver) continue;
      if (role && def.role !== role) continue;
      const tr = e.get('transform');
      if (tr && Math.hypot(tr.x - cx, tr.z - cz) <= 60) return e;
    }
    return null;
  }

  squadLinkDelay(squadId) {
    const receiver = this.squadReceiver(squadId);
    if (!receiver) return Infinity;
    if (receiver.degraded) {
      let hash = 0;
      for (const ch of String(squadId)) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
      return 5 + (Math.abs(hash) % 51) / 10;
    }
    const comms = receiver.entity.get('unit')?.def?.comms || {};
    let delay = comms.delay ?? 0.3;
    if (receiver.relay) delay += 0.3;
    const env = this.session?.environment || {};
    if (env.interference || env.underground) delay += 0.5;
    return delay;
  }

  squadHasLink(squadId) {
    return !!this.squadReceiver(squadId);
  }

  squadHasRadio(squadId) {
    return this.squadHasLink(squadId);
  }

  squadCommander(squadId) {
    const k = 'scm:' + squadId;
    if (this._tickCache.has(k)) return this._tickCache.get(k);
    const cmdr = this.querySquad(squadId, 'player').find(e => e.get('unit')?.def?.role === 'commander' && !e.get('health')?.downed) || null;
    this._tickCache.set(k, cmdr);
    return cmdr;
  }
}
