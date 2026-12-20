import { clamp } from '../../core/math.js';
import { killEntity, downEntity, healPart } from '../Damage.js';

/**
 * 医疗系统：血容 BL、血细胞浓度 PBC、血氧 PO、血压分支、AP 因子、疼痛、失血/止血、治疗物品。
 * 数值与公式来自 Human/医疗系统设计.md。
 */
export function medicalUpdate(world, dt) {
  for (const entity of world.entities.values()) {
    if (!entity.alive) continue;
    const health = entity.get('health');
    if (!health) continue;

    if (health.empStun > 0) {
      health.empStun = Math.max(0, health.empStun - dt);
      if (health.empStun === 0) {
        world.eventBus.emit('notify', { text: `${entity.get('team').name} 重启完成`, kind: 'info' });
      }
    }

    if (health.kind !== 'clone') {
      if (health.regen > 0) {
        for (const p of Object.values(health.parts)) {
          if (p.hp < p.max) {
            const add = Math.min(p.max - p.hp, health.regen * dt);
            p.hp += add;
            health.total += add;
          }
        }
      }
      continue;
    }

    const med = entity.get('medical');
    if (!med) continue;
    updateMedical(world, entity, med, health, dt);
  }
}

function updateMedical(world, entity, med, health, dt) {
  const C = world.config.medical.constants;
  const T = world.config.medical.thresholds;

  let loss = 0;
  let stop = C.baseStopB;
  for (const w of med.wounds) {
    loss += Math.max(0, w.bleed * w.lossMul - w.lossFlat);
    stop += w.stopAdd;
  }
  if (health.parts.legL?.disabled || health.parts.legR?.disabled) loss += 0.02;
  if (health.downed) loss += 0.03;

  if (med.BL > med.B * 1.1) loss *= 1.3;
  else if (med.BL < med.B * 0.9) loss *= 0.8;

  if (med.active['止血剂'] > 0) stop *= 2.0;
  if (med.active['促凝剂'] > 0) stop += 0.55;
  if (health.downed) stop *= 0.5;

  med.lossB = loss;
  med.stopB = stop;
  // 止血只能抵消失血，不能凭空补充血容
  med.BL = clamp(med.BL - Math.max(0, loss - stop) * dt, 0, med.B * 1.5);

  const PO = med.BL * med.PBC;
  if (PO < 1.2 * med.B && med.PBC < 1.2) med.PBC += C.pbcGain * dt;
  if (med.PBC < 1.0) med.PBC += C.pbcGain * dt;
  if (PO > 1.05 * med.B && med.PBC > 1.05) med.PBC -= C.pbcDecay * dt;
  med.PBC = clamp(med.PBC, 0.5, 1.6);
  med.PO = med.BL * med.PBC;

  const ratio = med.BL / med.B;
  if (ratio >= 0.9 && ratio <= 1.1) med.bpState = 'normal';
  else if (ratio >= T.hypotensionSevere && ratio < 0.9) med.bpState = 'hypotensionMild';
  else if (ratio < T.hypotensionSevere) med.bpState = 'hypotension';
  else if (ratio > 1.1 && ratio <= T.hypertensionMild) med.bpState = 'hypertensionMild';
  else med.bpState = 'hypertension';

  const bp = world.config.medical.bpEffects[med.bpState];
  med.canFight = bp.canFight && !health.downed;

  let pain = 0;
  for (const w of med.wounds) pain += w.pain;
  for (const p of Object.values(health.parts)) {
    if (p.max > 0) pain += (1 - p.hp / p.max) * 12;
  }
  med.painMod = (med.painMod || 0) - Math.sign(med.painMod || 0) * Math.min(Math.abs(med.painMod || 0), 1.2 * dt);
  med.pain = clamp(pain + (med.painMod || 0), 0, 160);
  if (med.pain > 90) med.canFight = false;

  med.AP = clamp(med.AP - C.apDecay * dt, 0, C.apMax);
  const apFactor = med.AP / C.apMax;
  med.accuracyMul = bp.accuracy * (1 - apFactor * 0.45) * (1 - clamp(med.pain / 160, 0, 1) * 0.35);
  med.moraleMul = bp.morale - apFactor * 0.25;

  if (med.AP >= C.apCollapse && !health.downed) {
    downEntity(world, entity, null, 'AP 因子崩溃');
  }

  for (const k of Object.keys(med.active)) {
    if (med.active[k] > 0) med.active[k] = Math.max(0, med.active[k] - dt);
  }
  for (const k of Object.keys(med.cooldowns)) {
    if (med.cooldowns[k] > 0) med.cooldowns[k] = Math.max(0, med.cooldowns[k] - dt);
  }

  for (let i = med.wounds.length - 1; i >= 0; i--) {
    const w = med.wounds[i];
    if (w.large) continue;
    if (stop >= loss * 0.9 && w.severity > 0) {
      w.severity -= C.naturalHeal * dt * (1 + (world.session?.upgrades?.medical || 0) * 0.15);
      if (w.treated) healPart(world, entity, w.part, 2.5 * dt);
      if (w.severity <= 0.02) med.wounds.splice(i, 1);
    }
  }

  if (med.treatTimer > 0) {
    med.treatTimer -= dt;
    if (med.treatTimer <= 0) finishTreatment(world, entity, med);
  }

  if (health.downed) {
    health.downedTimer -= dt;
    if (med.BL <= 0.05 * med.B || health.downedTimer <= 0) {
      killEntity(world, entity, null, '失血');
      return;
    }
  } else if (med.BL < 0.45 * med.B) {
    downEntity(world, entity, null, '低血容');
  } else if (med.BL <= 0.02 * med.B) {
    killEntity(world, entity, null, '失血');
    return;
  }

  const env = world.session?.environment;
  if (env && env.oxygen < 0.35 && !health.armor?.sealed) {
    med.stamina = clamp(med.stamina - 6 * dt, 0, 100);
    if (med.stamina <= 0) {
      med.BL = Math.max(0, med.BL - 0.02 * dt);
      health.total = Math.max(0, health.total - 2.0 * dt);
      if (health.total <= 0) killEntity(world, entity, null, '缺氧');
    }
  }
}

/**
 * 开始使用医疗物品。targetEntity 用于医疗兵给队友治疗。
 */
export function startTreatment(world, entity, itemName, partKey = null, targetEntity = null) {
  const med = entity.get('medical');
  const inv = entity.get('inventory');
  if (!med || !inv) return { ok: false, reason: '无法治疗' };
  const def = world.config.medical.treatments[itemName];
  if (!def) return { ok: false, reason: '没有该医疗物品' };
  if (!Number.isFinite(med.treatTimer)) med.treatTimer = 0;
  if ((inv.items[itemName] || 0) <= 0) return { ok: false, reason: `没有${itemName}` };
  if ((med.cooldowns[itemName] || 0) > 0) return { ok: false, reason: `${itemName} 冷却中` };
  if (med.treatTimer > 0) return { ok: false, reason: '正在治疗' };
  const target = targetEntity || entity;
  const tmed = target.get('medical');
  if (!tmed) return { ok: false, reason: '目标无法治疗' };
  if (target === entity && target.get('health')?.downed) return { ok: false, reason: '倒地状态无法自救' };
  if (def.maxAp !== undefined && tmed.AP > def.maxAp) return { ok: false, reason: 'AP 因子过高，无法使用' };
  const systemic = !!def.stopMul || (!!def.stopAdd && !!def.duration);
  const wound = def.applies ? (partKey
    ? tmed.wounds.find(w => w.part === partKey)
    : tmed.wounds.find(w => !w.bandaged)) : null;
  if (def.applies && !wound && !systemic) return { ok: false, reason: '没有需要处理的创口' };
  if (wound?.bandaged) return { ok: false, reason: '该创口已经处理' };
  if (wound?.large && !def.applies.includes('large')) return { ok: false, reason: '该物品对大创口无效' };
  const useTime = def.useTime * (1 - clamp(med.skill || 0, 0, 1) * 0.3);
  med.treatTimer = useTime;
  med.treatItem = itemName;
  med.treatPart = wound?.part || partKey || null;
  med.treatTargetId = target.id;
  inv.items[itemName]--;
  if (inv.items[itemName] <= 0) delete inv.items[itemName];
  if (def.cooldown) med.cooldowns[itemName] = def.cooldown;
  entity.get('ai').treating = true;
  return { ok: true, time: useTime };
}

function finishTreatment(world, entity, med) {
  const def = world.config.medical.treatments[med.treatItem];
  const item = med.treatItem;
  const target = med.treatTargetId ? world.get(med.treatTargetId) : entity;
  const treatPart = med.treatPart;
  med.treatTimer = 0;
  med.treatItem = null;
  med.treatTargetId = null;
  med.treatPart = null;
  entity.get('ai').treating = false;
  if (!def || !target) return;
  const tmed = target.get('medical');
  if (!tmed) return;

  if (def.inject !== undefined) {
    const N = def.inject;
    const NPBC = def.npbc ?? 0;
    tmed.PBC = ((tmed.BL * tmed.PBC) + (N * NPBC)) / (tmed.BL + N);
    tmed.BL += N;
    tmed.PO = tmed.BL * tmed.PBC;
    if (tmed.downed && tmed.BL >= tmed.B * 0.4) reviveEntity(world, target, entity);
    return;
  }
  if (def.stopMul) { tmed.active[item] = def.duration || 15; return; }
  if (def.stopAdd && def.duration) { tmed.active[item] = def.duration || 15; return; }
  const wound = treatPart ? tmed.wounds.find(w => w.part === treatPart && !w.bandaged) : null;
  if (wound) {
    if (def.stopAdd) wound.stopAdd += def.stopAdd;
    if (def.lossMul) wound.lossMul *= def.lossMul;
    if (def.lossFlat) wound.lossFlat += def.lossFlat;
    wound.bandaged = true;
    wound.treated = true;
    if (def.heal && wound.kind !== 'amputate') {
      const part = target.get('health')?.parts?.[wound.part];
      if (part) healPart(world, target, wound.part, part.max * def.heal);
    }
  }
  if (def.pain) tmed.painMod = clamp((tmed.painMod || 0) + def.pain, -90, 40);
  if (def.ap) tmed.AP = clamp(tmed.AP + def.ap, 0, 100);
  if (def.stamina) tmed.stamina = clamp(tmed.stamina + def.stamina * 100, 0, 100);
  if (tmed.downed && tmed.BL >= tmed.B * 0.4) reviveEntity(world, target, entity);
}

export function reviveEntity(world, entity, medic = null) {
  const health = entity.get('health');
  const med = entity.get('medical');
  if (!health || !med || !health.downed) return false;
  if (med.BL < med.B * 0.4) return false;
  health.downed = false;
  health.downedTimer = 0;
  med.downed = false;
  med.BL = Math.max(med.BL, med.B * 0.55);
  med.AP = Math.min(med.AP, (world.config.medical.constants.apCollapse || 80) * 0.55);
  if (health.parts.abdomen) {
    health.parts.abdomen.hp = Math.max(health.parts.abdomen.hp, health.parts.abdomen.max * 0.15);
  }
  health.total = Object.values(health.parts).reduce((n, p) => n + p.hp, 0);
  const ai = entity.get('ai');
  if (ai) { ai.state = 'idle'; ai.morale = Math.max(ai.morale, 35); }
  world.eventBus.emit('notify', { text: `${entity.get('team').name} 被救起`, kind: 'good' });
  return true;
}
