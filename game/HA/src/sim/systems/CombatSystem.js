import { clamp, dist2, yawTo } from '../../core/math.js';
import { activeWeapon, ammoTotal, bodyProfile } from '../components/index.js';
import { applyDamage, applySuppression } from '../Damage.js';
import { targetCover } from './CoverSystem.js';
import { emitGunshot, canSeeEntity } from './PerceptionSystem.js';
import { barkIf } from '../Bark.js';
import { spawnProjectile } from './ProjectileSystem.js';
import { tierOf } from './ActivationSystem.js';

export function combatUpdate(world, dt) {
  for (const entity of world.entities.values()) {
    if (!entity.alive) continue;
    if (!entity.get('weapon') || !entity.get('ai')) continue;
    if (entity.get('team')?.faction !== 'player' && tierOf(entity) === 'cold') continue;
    updateCombat(world, entity, dt);
  }
}

function updateCombat(world, entity, dt) {
  const w = activeWeapon(entity);
  const ai = entity.get('ai');
  const tr = entity.get('transform');
  const health = entity.get('health');
  if (!w || !ai || !tr) return;

  w.cooldown = Math.max(0, w.cooldown - dt);
  if (w.def.builtin && w.def.energyRegen) {
    w.energy = Math.min(w.def.energyMax ?? 100, (w.energy ?? 0) + w.def.energyRegen * dt);
  }
  if (health?.downed || health?.empStun > 0 || ai.treating) {
    ai.trigger = false;
    w.state = 'idle';
    return;
  }
  if (entity.get('medical')?.canFight === false) {
    ai.trigger = false;
    return;
  }

  if (w.state === 'reloading') {
    w.reloadTimer -= dt;
    if (w.reloadTimer <= 0) finishReload(world, entity, w);
    return;
  }
  if (w.state === 'switching') {
    w.reloadTimer -= dt;
    if (w.reloadTimer <= 0) w.state = 'idle';
    return;
  }
  if (w.state === 'inter-burst') {
    w.interTimer -= dt;
    if (w.interTimer <= 0) { w.state = 'idle'; w.aimTime = Math.max(w.aimTime, 0.15); }
    return;
  }

  if (w.broken) {
    if (!switchWeapon(world, entity)) { ai.noAmmo = true; ai.trigger = false; }
    return;
  }
  if (w.def.builtin && (w.energy ?? 0) <= 0) {
    ai.trigger = false;
    ai.noAmmo = true;
    return;
  }
  if (!w.def.builtin && w.mag <= 0) {
    if (!startReload(world, entity)) {
      if (!switchWeapon(world, entity)) {
        ai.noAmmo = true;
        ai.trigger = false;
        barkIf(world, entity, 'noammo', 12);
      }
    }
    return;
  }

  const target = ai.targetId ? world.get(ai.targetId) : null;
  if (!target || !target.alive || !target.get('health') ||
      target.get('team')?.faction === entity.get('team')?.faction) {
    if (target) ai.targetId = null;
    ai.trigger = false;
    w.aimTime = Math.max(0, w.aimTime - dt * 0.6);
    return;
  }
  const tt = target.get('transform');
  if (!tt) { ai.trigger = false; return; }
  // 敌方单位不能越过视野锥/遮挡开火；玩家仍可按数据链概略位置压制。
  if (entity.get('team')?.faction !== 'player' && !canSeeEntity(world, entity, target)) {
    ai.targetId = null;
    ai.targetVisible = false;
    ai.trigger = false;
    return;
  }
  const dist = dist2(tr.x, tr.z, tt.x, tt.z);
  if (dist > w.def.range) { ai.trigger = false; w.aimTime = Math.max(0, w.aimTime - dt * 0.5); return; }
  const los = world.mapService.losCached(tr.x, tr.y + bodyProfile(entity).eye, tr.z, tt.x, tt.y + bodyProfile(target).eye, tt.z);
  ai.targetVisible = los;
  if (!los) {
    ai.trigger = false;
    w.aimTime = Math.max(0, w.aimTime - dt * 0.7);
    return;
  }
  ai.targetSeenAt = world.time;

  if (!ai.directControl) tr.yaw = turnToward(tr.yaw, yawTo(tt.x - tr.x, tt.z - tr.z), dt * 6);
  const wantFire = ai.trigger || ai.forceFire;
  if (!wantFire) {
    w.aimTime = Math.max(0, w.aimTime - dt * 0.4);
    return;
  }

  const aimNeed = aimTimeFor(w, entity, dist);
  w.aimTime = Math.min(aimNeed + 0.5, w.aimTime + dt * (1 + (ai.skill || 0) * 0.5));
  if (w.aimTime < aimNeed) return;

  if (w.cooldown > 0) return;

  const mode = ai.fireMode || w.mode || 'burst';
  if (mode === 'auto') {
    fireOnce(world, entity, target, w);
    w.cooldown = w.def.cooldown;
  } else if (mode === 'single' || w.def.burst <= 1) {
    fireOnce(world, entity, target, w);
    w.cooldown = Math.max(w.def.cooldown, w.def.class === 'sniper' ? w.def.cooldown : w.def.cooldown);
  } else {
    // 三连/点射
    if (w.state !== 'bursting') {
      w.state = 'bursting';
      w.burstLeft = Math.min(w.def.burst || 3, w.mag);
      w.burstTimer = 0;
    }
    w.burstTimer -= dt;
    if (w.burstTimer <= 0) {
      fireOnce(world, entity, target, w);
      w.burstLeft--;
      if (w.burstLeft <= 0 || w.mag <= 0) {
        w.state = 'inter-burst';
        w.interTimer = 0.5 - Math.min(0.2, (ai.skill || 0) * 0.2);
      } else {
        w.burstTimer = w.def.cooldown;
      }
    }
  }
}

function aimTimeFor(w, entity, dist) {
  const ai = entity.get('ai');
  const cls = w.def.class;
  let base = cls === 'sniper' || cls === 'laserSniper' ? 1.1 : (cls === 'mg' ? 0.7 : 0.45);
  base *= 1 - (ai.skill || 0) * 0.25;
  base *= 1 - Math.min(0.4, (ai.weaponSkill || 0) * 0.08);
  if (dist > w.def.preferredRange * 2) base *= 1.25;
  if (entity.get('medical')?.pain > 60) base *= 1.3;
  return base;
}

/** 玩家克隆体使用各自的基础命中参数；敌人仍使用全局基准值。 */
export function baseAccuracyFor(shooter, acc) {
  const def = shooter.get('unit')?.def || {};
  const isPlayer = shooter.get('team')?.faction === 'player';
  return isPlayer && Number.isFinite(def.accuracy) ? def.accuracy : acc.base;
}

export function hitChance(world, shooter, target, w, dist) {
  const ai = shooter.get('ai') || {};
  const def = shooter.get('unit')?.def || {};
  const acc = world.config.sim.accuracy;
  const envCfg = world.config.sim.environment || {};
  const isPlayer = shooter.get('team')?.faction === 'player';
  const med = shooter.get('medical');

  // ① 基础命中：玩家克隆体用自身 accuracy（保底 0.88，避免高难度下“描边”）；敌人沿用全局 base。
  let base = baseAccuracyFor(shooter, acc);
  if (!Number.isFinite(base)) base = acc.base;
  if (isPlayer) base = Math.max(base, 0.88);

  // ② 交战修正：距离衰减 + 掩体 + 瞄准进度。
  const pref = w.def.preferredRange || 100;
  let rangeMul = (w.def.stability || 1) * (def.stability || 1);
  if (dist > pref) {
    const t = clamp((dist - pref) / Math.max(1, w.def.range - pref), 0, 1);
    rangeMul *= 1 - t * acc.rangeFalloff;
  } else if (dist < pref * 0.35) {
    rangeMul *= 0.9;
  }
  const cover = targetCover(world, target, shooter);
  rangeMul *= 1 - cover * acc.coverPenalty;
  const aimRatio = clamp((w.aimTime || 0) / Math.max(0.01, aimTimeFor(w, shooter, dist)), 0.3, 1.2);
  rangeMul *= 0.75 + 0.25 * Math.min(1, aimRatio);

  // ③ 状态系数：移动/冲刺/蹲/压制/手伤/医疗/目标移动/体型合并为一个乘区。
  let stateMul = 1;
  const tr = shooter.get('transform');
  const speed = Math.hypot(tr?.vx || 0, tr?.vz || 0);
  if (speed > 0.5) stateMul *= 1 - acc.movePenalty * (isPlayer ? 0.6 : 1);
  if (ai.sprint) stateMul *= 1 - acc.sprintPenalty * (isPlayer ? 0.7 : 1);
  if (ai.stance === 'crouch') stateMul *= 1 + acc.crouchBonus;
  if (ai.suppression > 0) stateMul *= 1 - (ai.suppression / 100) * acc.suppressionPenalty;
  if (ai.handDisabled) stateMul *= 0.65;
  if (ai.treating) stateMul *= 0.3;
  if (med) stateMul *= med.accuracyMul;
  const body = bodyProfile(target);
  stateMul *= clamp(body.radius / 0.3, 0.65, 1.8) * (0.55 + 0.45 * clamp(body.height / 1.8, 0.45, 1.5));
  const ttr = target.get('transform');
  if (ttr) {
    const tSpeed = Math.hypot(ttr.vx || 0, ttr.vz || 0);
    if (tSpeed > 1) stateMul *= 0.9;
  }

  // ④ 环境：沙暴命中惩罚与画面同源（读取 sim.environment.sandstormAccuracyPenalty，修复此前读错字段导致 NaN 永不命中的 bug）。
  const sand = world.session?.environment?.sandstorm || 0;
  let envMul = 1;
  if (sand > 0.05) envMul *= 1 - (envCfg.sandstormAccuracyPenalty ?? 0.35) * sand;

  const pelletMul = w.def.pellets > 1 ? 0.85 : 1;
  const rankAccMul = isPlayer && ai.rank ? 1 + ai.rank * (world.config.economy?.cloneXp?.rankAccuracyPerLevel ?? 0.02) : 1;
  let chance = base * rangeMul * stateMul * envMul * pelletMul * rankAccMul;
  if (!Number.isFinite(chance)) chance = acc.minChance;
  if (isPlayer) chance = clamp(chance, 0.3, acc.maxChance);
  else chance = clamp(chance, acc.minChance, acc.maxChance);
  return chance;
}

function fireOnce(world, entity, target, w) {
  const def = w.def;
  const tr = entity.get('transform');
  const tt = target.get('transform');
  const ai = entity.get('ai');
  if (!tr || !tt) return;
  if (!def.builtin && w.mag <= 0) return;
  if (def.builtin) {
    if ((w.energy ?? 0) < (def.energyCost ?? 0)) return;
    w.energy -= def.energyCost ?? 0;
  } else {
    w.mag--;
    w.durability -= 1 + (def.class === 'mg' ? 0.5 : 0);
    if (w.durability <= 0) {
      w.broken = true;
      world.eventBus.emit('notify', { text: `${entity.get('team').name} 的${def.name}损坏`, kind: 'warn' });
    }
  }
  world.stats.shots++;
  const dist = dist2(tr.x, tr.z, tt.x, tt.z);
  const muzzle = muzzlePos(tr, def);
  const teamColor = entity.get('team').faction === 'player' ? 0x8fd8ff : 0xff8a6a;

  if (def.projectile) {
    spawnProjectile(world, {
      kind: def.projectile,
      x: muzzle.x, y: muzzle.y, z: muzzle.z,
      targetX: tt.x, targetY: tt.y + 1.0, targetZ: tt.z,
      speed: def.projectile === 'rocket' ? 55 : 22,
      owner: entity,
      blast: def.blast,
      color: teamColor
    });
    world.rayEffect({
      x1: muzzle.x, y1: muzzle.y, z1: muzzle.z,
      x2: muzzle.x + (tt.x - muzzle.x) * 0.1,
      y2: muzzle.y + 0.2, z2: muzzle.z + (tt.z - muzzle.z) * 0.1,
      durationMs: 90, color: 0xffd27a, kind: 'muzzle'
    });
    emitGunshot(world, entity, def);
    if (world.eventBus?.emit) {
      world.eventBus.emit('weaponFire', {
        entity, name: def.name, faction: entity.get('team')?.faction,
        x: muzzle.x, z: muzzle.z, y: muzzle.y
      });
    }
    return;
  }

  const pellets = def.pellets || 1;
  let hits = 0;
  const chance = hitChance(world, entity, target, w, dist);
  let damage = def.damage;
  if (def.builtin && def.requiresCatalyst) {
    const hasCatalyst = (entity.get('inventory')?.items?.['催化剂'] || 0) > 0;
    w.catalyst = hasCatalyst;
    damage *= hasCatalyst ? (def.catalystDamage ?? 1) : (def.noCatalystDamage ?? 0.5);
  }
  for (let i = 0; i < pellets; i++) {
    if (world.rng.next() < chance) {
      hits++;
      world.stats.hits++;
      applyDamage(world, target, damage, def.damageType, entity, {
        part: ai.aimPart || null,
        armorPierce: def.penetration || 1
      });
      world.addEffect({ kind: 'blood', x: tt.x, y: tt.y + 1.1, z: tt.z, color: 0xaa2222, life: 0.45 });
    } else {
      applySuppression(world, target, world.config.ai.suppression.nearMiss);
      const miss = missPoint(world, tt, dist);
      world.addEffect({ kind: 'impact', x: miss.x, y: miss.y, z: miss.z, color: 0xc9b58a, life: 0.35 });
    }
  }
  if (hits === 0) {
    // 附近单位也被流弹压制
    for (const e of world.query(q => q !== entity && q.get('team')?.faction !== entity.get('team')?.faction)) {
      const et = e.get('transform');
      if (et && dist2(et.x, et.z, tt.x, tt.z) < 7) applySuppression(world, e, world.config.ai.suppression.nearMiss * 0.5);
    }
  }

  const end = hits > 0 ? { x: tt.x, y: tt.y + 1.2, z: tt.z } : missPoint(world, tt, dist);
  const isLaser = def.beam;
  world.rayEffect({
    x1: muzzle.x, y1: muzzle.y, z1: muzzle.z,
    x2: end.x, y2: end.y, z2: end.z,
    durationMs: isLaser ? 120 : 150,
    color: isLaser ? (entity.get('team').faction === 'player' ? 0x7dff9a : 0xff6a9a) : teamColor,
    kind: isLaser ? 'laser' : 'bullet'
  });
  world.addEffect({
    kind: 'muzzle', x: muzzle.x, y: muzzle.y, z: muzzle.z,
    color: isLaser ? 0x7dff9a : 0xffd27a, life: 0.08
  });
  emitGunshot(world, entity, def);
  if (world.eventBus?.emit) {
    world.eventBus.emit('weaponFire', {
      entity, name: def.name, faction: entity.get('team')?.faction,
      x: muzzle.x, z: muzzle.z, y: muzzle.y
    });
  }
  if (hits > 0) barkIf(world, entity, 'engage', 18);
  if (w.def.builtin && (w.energy ?? 0) <= 0) {
    ai.trigger = false;
    ai.noAmmo = true;
    return;
  }
  if (!w.def.builtin && w.mag <= 0) {
    if (!startReload(world, entity)) {
      if (!switchWeapon(world, entity)) ai.noAmmo = true;
    }
  }
}

function missPoint(world, tt, dist) {
  const spread = 1.5 + dist * 0.015;
  const x = tt.x + (world.rng.next() - 0.5) * spread * 2;
  const z = tt.z + (world.rng.next() - 0.5) * spread * 2;
  return { x, y: world.mapService.getHeightAt(x, z) + world.rng.range(0.4, 2.0), z };
}

function muzzlePos(tr, def) {
  const f = { x: Math.sin(tr.yaw), z: Math.cos(tr.yaw) };
  const r = { x: Math.cos(tr.yaw), z: -Math.sin(tr.yaw) };
  return {
    x: tr.x + f.x * 0.8 + r.x * 0.25,
    y: tr.y + 1.42,
    z: tr.z + f.z * 0.8 + r.z * 0.25
  };
}

export function startReload(world, entity) {
  const w = activeWeapon(entity);
  const inv = entity.get('inventory');
  if (!w || !inv || w.def.builtin) return false;
  if (w.state === 'reloading') return true;
  if (w.mag >= w.def.mag) return false;
  const reserve = inv.ammo[w.def.ammo] || 0;
  if (reserve <= 0) return false;
  const skill = entity.get('ai')?.skill || 0.5;
  w.state = 'reloading';
  const weaponSkill = entity.get('ai')?.weaponSkill || 0;
  w.reloadTimer = w.def.reload * (1 - skill * 0.22) * (1 - Math.min(0.4, weaponSkill * 0.08));
  w.burstLeft = 0;
  w.aimTime = 0;
  barkIf(world, entity, 'reload', 10);
  return true;
}

function finishReload(world, entity, w) {
  const inv = entity.get('inventory');
  if (!inv || w.def.builtin) { w.state = 'idle'; return; }
  const reserve = inv.ammo[w.def.ammo] || 0;
  const take = Math.min(w.def.mag - w.mag, reserve);
  w.mag += take;
  inv.ammo[w.def.ammo] = Math.max(0, reserve - take);
  w.state = 'idle';
  w.aimTime = Math.max(w.aimTime, 0.2);
}

export function switchWeapon(world, entity, slot = null) {
  const w = entity.get('weapon');
  const inv = entity.get('inventory');
  if (!w || !inv) return false;
  const order = slot ? [slot, slot === 'primary' ? 'sidearm' : 'primary'] : ['sidearm', 'primary'];
  for (const s of order) {
    const ws = w[s];
    if (!ws || ws.broken) continue;
    const has = ws.def.builtin || ws.mag > 0 || (inv.ammo[ws.def.ammo] || 0) > 0;
    if (!has) continue;
    if (w.active === s) return true;
    w.active = s;
    ws.state = 'switching';
    ws.reloadTimer = 0.45;
    ws.aimTime = 0;
    barkIf(world, entity, 'reload', 8);
    return true;
  }
  return false;
}

export function reloadOrSwitch(world, entity) {
  if (!startReload(world, entity)) switchWeapon(world, entity);
}

function turnToward(cur, target, maxDelta) {
  let d = target - cur;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return cur + clamp(d, -maxDelta, maxDelta);
}

export function weaponAmmoSummary(entity) {
  const w = entity.get('weapon');
  const inv = entity.get('inventory');
  if (!w) return '';
  const aw = activeWeapon(entity);
  if (!aw) return '无武器';
  if (aw.def.builtin) return `${aw.def.name} 电量 ${Math.round(aw.energy ?? 0)}%${aw.catalyst ? ' · 催化' : ''}`;
  const reserve = inv?.ammo?.[aw.def.ammo] || 0;
  return `${aw.def.name} ${aw.mag}/${reserve}`;
}
