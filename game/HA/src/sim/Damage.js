import { clamp, weightedPick } from '../core/math.js';
import { barkIf } from './Bark.js';
import { wakeEntity } from './systems/ActivationSystem.js';

export const DAMAGE_TYPES = ['physical', 'burn', 'impact', 'emp'];
export const PART_NAMES = {
  head: '头部', chest: '躯干', abdomen: '腹部',
  handL: '左手', handR: '右手', legL: '左腿', legR: '右腿',
  wingL: '左翅', wingR: '右翅'
};

const WOUND_FOR_TYPE = {
  physical: ['graze', 'bullet', 'bulletDeep'],
  burn: ['burn', 'burn'],
  impact: ['blunt', 'shrapnel', 'shrapnel'],
  emp: ['burn']
};

/** 防护值是受伤系数：0.9 表示承受 90% 伤害，0.4 表示承受 40% 伤害。 */
export function protectionFor(def, type) {
  const idx = DAMAGE_TYPES.indexOf(type);
  return def?.protection?.[idx] ?? 0.9;
}

export function partMultiplier(part, data) {
  const d = data.sim.damage;
  if (part === 'head') return d.headMultiplier;
  if (part === 'chest') return d.chestMultiplier;
  if (part === 'abdomen') return d.abdomenMultiplier;
  return d.limbMultiplier;
}

export function choosePart(world, target, opts = {}) {
  const health = target.get('health');
  if (!health) return 'chest';
  if (opts.part && health.parts[opts.part] && health.parts[opts.part].max > 0) return opts.part;
  const weights = [];
  const base = world.config.sim.damage.partHitWeights;
  for (const [part, p] of Object.entries(health.parts)) {
    if (p.max <= 0) continue;
    let w = base[part] ?? 0.05;
    if (p.disabled) w *= 0.4;
    if (opts.preferCenter) {
      if (part === 'chest' || part === 'abdomen') w *= 1.8;
      if (part === 'head') w *= 1.4;
    }
    weights.push({ v: part, w });
  }
  return weightedPick(world.rng, weights);
}

export function addWound(world, entity, part, amount, type, opts = {}) {
  const med = entity.get('medical');
  if (!med || !Number.isFinite(amount)) return;
  const table = world.config.medical.wounds;
  const choices = WOUND_FOR_TYPE[type] || ['bullet'];
  let kind;
  if (opts.wound) kind = opts.wound;
  else if (type === 'physical') {
    if (amount >= 180) kind = 'bulletDeep';
    else if (amount >= 45) kind = 'bullet';
    else kind = 'graze';
  } else {
    kind = choices[Math.floor(world.rng.next() * choices.length)];
  }
  const def = table[kind] || table.bullet;
  const severityScale = clamp(amount / 120, 0.35, 2.2);
  med.wounds.push({
    part, kind, type,
    severity: clamp(def.severity * severityScale, 0.05, 1.2),
    bleed: def.bleed * severityScale,
    pain: def.pain * severityScale,
    large: !!def.large,
    treated: false, bandaged: false,
    stopAdd: 0, lossMul: 1, lossFlat: 0,
    created: world.time
  });
  med.pain = clamp(med.pain + def.pain * severityScale * 0.8, 0, 160);
}

export function applySuppression(world, target, amount) {
  const ai = target.get('ai');
  if (!ai) return;
  if (target.get('team')?.faction !== 'player') wakeEntity(world, target, 8);
  ai.suppression = clamp(ai.suppression + amount, 0, 100);
  if (ai.suppression >= world.config.ai.suppression.threshold) {
    ai.morale = clamp(ai.morale - amount * world.config.ai.suppression.moralePenalty, 0, 100);
  }
}

export function applyDamage(world, target, amount, type = 'physical', source = null, opts = {}) {
  if (world.god && target?.isPlayer?.()) return { killed: false, damage: 0 };
  if (!target || !target.alive || !Number.isFinite(amount) || amount <= 0) return { killed: false, damage: 0 };
  if (target.get('team')?.faction !== 'player') wakeEntity(world, target, 10);
  const health = target.get('health');
  const unit = target.get('unit');
  if (!health || !unit) return { killed: false, damage: 0 };
  const def = unit.def;
  const data = world.config;

  const part = choosePart(world, target, opts);
  const partData = health.parts[part];
  if (!partData) return { killed: false, damage: 0 };

  const protection = protectionFor(def, type);
  const armorReduction = (health.armor?.reduction || 0) * data.sim.damage.armorReductionWeight;
  const combined = protection * (1 - armorReduction);
  let dmg = amount * combined * partMultiplier(part, data);

  if (type === 'emp' && health.kind === 'robot') {
    if (world.rng.next() < data.sim.damage.empDisableChance) {
      health.empStun = Math.max(health.empStun, 2.5);
    }
  }
  if (opts.armorPierce) dmg *= 1 + (opts.armorPierce - 1) * 0.35;

  const before = partData.hp;
  partData.hp = Math.max(0, partData.hp - dmg);
  const actual = before - partData.hp;
  health.total = Math.max(0, health.total - actual);
  health.lastDamage = world.time;
  health.lastAttacker = source ? source.id : null;

  if (health.kind === 'clone' && target.get('medical')) {
    addWound(world, target, part, amount, type, opts);
  }

  if (source) {
    world.stats.damage += actual;
    if (source.get('team')?.faction === 'player') {
      world.stats.playerDamage = (world.stats.playerDamage || 0) + actual;
    }
  }

  applySuppression(world, target, data.ai.suppression.hit * (type === 'impact' ? 1.6 : 1));

  if (partData.hp <= 0 && !partData.disabled) {
    partData.disabled = true;
    const ai = target.get('ai');
    if (health.kind === 'clone') {
      addWound(world, target, part, 400, 'physical', { wound: 'amputate' });
    }
    if (ai) {
      if (part === 'legL' || part === 'legR') ai.legDisabled = true;
      if (part === 'handL' || part === 'handR') ai.handDisabled = true;
      if (part === 'wingL' || part === 'wingR') ai.wingDisabled = true;
    }
    if (source) world.eventBus.emit('partLost', { target, part, source });
  }

  if ((part === 'head' || part === 'chest') && partData.hp <= 0) {
    killEntity(world, target, source, part);
    return { killed: true, damage: actual, part };
  }
  if (part === 'abdomen' && partData.hp <= 0 && !health.downed) {
    downEntity(world, target, source, '腹部重创');
  }

  if (source && source.get('team')?.faction === 'player') {
    world.eventBus.emit('hit', { target, part, amount: actual, source });
  }
  return { killed: false, damage: actual, part };
}

export function downEntity(world, target, source = null, reason = '失血') {
  const health = target.get('health');
  if (!health || health.downed || health.kind !== 'clone') return;
  health.downed = true;
  health.downedTimer = world.config.medical.constants.downedBleedOut;
  const ai = target.get('ai');
  if (ai) {
    ai.state = 'downed';
    ai.targetId = null;
    ai.moveTarget = null;
    ai.path = null;
    ai.trigger = false;
  }
  const tr = target.get('transform');
  if (tr) { tr.vx = 0; tr.vz = 0; }
  world.eventBus.emit('downed', { entity: target, source, reason });
  if (target.isPlayer()) world.notify(`${target.get('team')?.name || '克隆体'} 倒地：${reason}`, 'bad');
  const med = target.get('medical');
  if (med) med.downed = true;
}

export function killEntity(world, target, source = null, part = null) {
  if (!target.alive) return;
  target.alive = false;
  const health = target.get('health');
  if (health) health.alive = false;
  const ai = target.get('ai');
  if (ai) { ai.trigger = false; ai.targetId = null; ai.path = null; }
  world.stats.kills++;
  if (source?.get('team')?.faction === 'player') {
    world.stats.playerKills++;
    awardXP(world, source, target.get('unit')?.def?.xp || 40);
  }
  const targetTeam = target.get('team');
  world.eventBus.emit('entityDied', { entity: target, source, part, faction: targetTeam?.faction });
  if (source) barkIf(world, source, 'kill', 4);
  world.remove(target.id);
}

export function awardXP(world, entity, amount) {
  const ai = entity.get('ai');
  if (!ai || !entity.isPlayer()) return;
  ai.xp += amount;
  const thresholds = world.config.ai.xp.rankThresholds;
  let rank = 0;
  for (let i = 1; i < thresholds.length; i++) if (ai.xp >= thresholds[i]) rank = i;
  if (rank > ai.rank) {
    ai.rank = rank;
    ai.skill = Math.min(1, ai.skill + 0.05);
    world.eventBus.emit('notify', { text: `${entity.get('team').name} 晋升至 ${rank} 级`, kind: 'xp' });
  }
}

export function healPart(world, entity, part, amount) {
  const h = entity.get('health');
  if (!h || !h.parts[part]) return;
  const p = h.parts[part];
  const add = Math.min(amount, p.max - p.hp);
  p.hp += add;
  h.total += add;
  if (p.hp > 0) p.disabled = false;
  const ai = entity.get('ai');
  if (ai) {
    if (!h.parts.legL?.disabled && !h.parts.legR?.disabled) ai.legDisabled = false;
    if (!h.parts.handL?.disabled && !h.parts.handR?.disabled) ai.handDisabled = false;
    if (!h.parts.wingL?.disabled && !h.parts.wingR?.disabled) ai.wingDisabled = false;
  }
}

export function entitySummary(entity) {
  const h = entity.get('health');
  const med = entity.get('medical');
  if (!h) return '';
  if (med) {
    return `BL ${med.BL.toFixed(1)}/${med.B.toFixed(1)}L · PBC ${med.PBC.toFixed(2)} · AP ${med.AP.toFixed(0)} · 痛 ${med.pain.toFixed(0)}`;
  }
  return `完整度 ${(h.total / h.maxTotal * 100).toFixed(0)}%`;
}
