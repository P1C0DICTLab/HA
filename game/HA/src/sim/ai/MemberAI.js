import { clamp, dist2 } from '../../core/math.js';
import { activeWeapon, bodyProfile } from '../components/index.js';
import { setMoveTarget, stopMovement } from '../systems/MovementSystem.js';
import { findCover, updateCoverState } from '../systems/CoverSystem.js';
import { startReload, switchWeapon } from '../systems/CombatSystem.js';
import { bark, barkIf } from '../Bark.js';
import { startTreatment, reviveEntity } from '../systems/MedicalSystem.js';
import { throwExplosive } from '../systems/ProjectileSystem.js';
import { recentTargets } from '../systems/DataLineSystem.js';
import { canSeeEntity } from '../systems/PerceptionSystem.js';

/** 单个成员的战术决策：目标、掩体、压制、弹药、医疗、指令。 */
export function memberAI(world, entity, dt) {
  const ai = entity.get('ai');
  const tr = entity.get('transform');
  const def = entity.get('unit')?.def;
  const health = entity.get('health');
  if (!ai || !tr || !def || !health) return;
  if (health.downed) {
    ai.trigger = false;
    ai.moveTarget = null;
    ai.path = null;
    barkIf(world, entity, 'downed', 30);
    return;
  }
  if (health.empStun > 0) { ai.trigger = false; return; }
  if (ai.directControl) return;

  // 先处理落在身边的爆炸物：暂时放弃射击，横向脱离爆区后再恢复决策。
  if (avoidIncomingExplosive(world, entity)) return;

  const isPlayer = entity.get('team').faction === 'player';
  const squadId = entity.get('team').squadId;
  // 以小队最新命令为准：新命令在通讯延迟期间会覆盖旧 order，避免成员继续执行旧命令。
  const squadOrder = isPlayer ? world.squadOrders.get(squadId) : null;
  const rawOrder = squadOrder || ai.order || null;
  const pendingOrder = !!rawOrder && world.time < (rawOrder.arriveAt || 0);
  const order = rawOrder && !pendingOrder ? rawOrder : null;
  const radioOK = !isPlayer || world.squadHasLink(squadId);

  if (ai.treating) { ai.trigger = false; return; }

  // 自主/强制后撤：先脱离交战，不被目标获取逻辑拉回
  if (ai.orderType === 'retreat' && ai.moveTarget) {
    ai.trigger = false;
    ai.sprint = true;
    ai.stance = 'run';
    ensureMove(world, entity, ai.moveTarget.x, ai.moveTarget.z, { urgent: true });
    return;
  }

  updateMorale(world, entity, ai, dt);
  ai.suppression = Math.max(0, ai.suppression - world.config.ai.suppression.decay * dt);
  updateCoverState(world, entity);
  if (ai.fireMode === 'auto' && ai.suppressUntil && world.time > ai.suppressUntil) ai.fireMode = null;

  let target = ai.targetId ? world.get(ai.targetId) : null;
  // 敌方单位不能靠数据链隔墙/越锥锁定：已丢失视野的目标必须重新搜索。
  // 玩家单位仍可依据 IRI-3 数据链保留概略目标，再由 LOS 决定能否开火。
  if (!isPlayer && target && !enemyTargetAllowed(world, entity, target)) {
    const lost = posOf(target);
    ai.investigate = { x: lost.x, z: lost.z, until: world.time + 12 };
    ai.targetId = null;
    ai.targetVisible = false;
    target = null;
  }
  if (!target || !target.alive) {
    target = acquireTarget(world, entity);
    ai.targetId = target?.id || null;
    if (target) ai.targetPos = posOf(target);
  }
  const tt = target?.get('transform');
  const dist = tt ? dist2(tr.x, tr.z, tt.x, tt.z) : Infinity;
  const w = activeWeapon(entity);
  const los = tt ? world.mapService.losCached(tr.x, tr.y + bodyProfile(entity).eye, tr.z, tt.x, tt.y + bodyProfile(target).eye, tt.z) : false;
  ai.targetVisible = los;
  if (los && target) ai.targetSeenAt = world.time;

  if (isPlayer && !radioOK && !ai.autonomous) {
    ai.autonomous = true;
    bark(world, entity, 'orderDenied', {}, true);
  }

  const ammo = ammoState(entity);
  ai.noAmmo = !ammo.any;
  // 玩家显式移动命令（强制/后撤/撤离 或 无弹药时的移动/急行军/攻击移动）优先级最高：
  // 先于医疗、士气、被压制状态处理，保证打光弹药或被打压时仍按要求移动。
  const moveOrder = order && ['move', 'march', 'force', 'attackMove', 'retreat', 'extract'].includes(order.type);
  const priorityMove = moveOrder && (!ammo.any || ['force', 'retreat', 'extract'].includes(order.type));
  const explicitMoveOrder = isPlayer && radioOK && !!moveOrder;
  if (isPlayer && radioOK && priorityMove) {
    const handled = handleOrder(world, entity, order, target, tt, dist, los, dt);
    if (handled) return;
  }
  if (def.role === 'medic' && isPlayer && tryMedic(world, entity, dt)) {
    ai.trigger = false;
    return;
  }
  if (!ammo.any) {
    ai.noAmmo = true;
    ai.trigger = false;
    barkIf(world, entity, 'noammo', 14);
    // 防守命令下不要因为没弹就擅自离开阵地；仍然据守/找掩体。
    if (isPlayer && radioOK && order && ['hold', 'cover'].includes(order.type)) {
      handleOrder(world, entity, order, target, tt, dist, los, dt);
      return;
    }
    retreatFromCombat(world, entity, order, 25);
    return;
  }
  if (w && w.mag === 0 && !w.def.builtin && target) {
    if (ai.coverQuality < 0.3) seekCover(world, entity, [target]);
  }

  const moraleCfg = world.config.ai.morale;
  // 玩家明确下达的移动类命令不被士气崩溃/压制反射覆盖（仍会边打边走/找掩体，但不会原地蹲死或擅自逃跑）。
  if (!explicitMoveOrder) {
    if (ai.morale < moraleCfg.breakThreshold || ai.suppression > world.config.ai.suppression.panicThreshold) {
      ai.moraleState = 'panic';
      ai.trigger = false;
      barkIf(world, entity, 'moraleLow', 20);
      retreatFromCombat(world, entity, order, 45);
      return;
    }
    if (ai.suppression > world.config.ai.suppression.threshold) {
      ai.moraleState = 'shaken';
      barkIf(world, entity, 'suppressed', 8);
      if (target) {
        seekCover(world, entity, [target]);
        if (ai.coverQuality > 0.25) ai.trigger = los;
      }
      ai.stance = 'crouch';
      if (ai.coverQuality > 0.3) return;
    }
  }

  if (isPlayer && radioOK && order) {
    const handled = handleOrder(world, entity, order, target, tt, dist, los, dt);
    if (handled) return;
  }

  if (!target || !tt) {
    ai.trigger = false;
    ai.noAmmo = false;
    if (isPlayer) {
      // 小队命令正在通讯延迟中：原地待命，禁止空闲 AI 自己跑去自动拾取/归队/回驻点，否则会先规划去附近物资点再被到达的命令拉回。
      if (pendingOrder) {
        ai.trigger = false;
        if (ai.moveTarget || ai.path) stopMovement(entity);
        if (ai.sprint || ai.stance === 'run') { ai.sprint = false; ai.stance = 'stand'; }
        return;
      }
      if (!order && tryAutoLoot(world, entity)) return;
      if (!order && tryRegroup(world, entity)) return;
      guardPosition(world, entity, order);
    } else enemyIdle(world, entity, dt);
    return;
  }

  engage(world, entity, target, tt, dist, los, w, ammo, dt);
}

function handleOrder(world, entity, order, target, tt, dist, los, dt) {
  const ai = entity.get('ai');
  const tr = entity.get('transform');
  const dest = ai.orderPos || order;
  switch (order.type) {
    case 'retreat':
    case 'extract': {
      ai.trigger = false;
      ai.sprint = true;
      ai.stance = 'run';
      ensureMove(world, entity, dest.x, dest.z, { urgent: true });
      if (dist2(tr.x, tr.z, dest.x, dest.z) < 3) {
        ai.sprint = false;
        ai.stance = 'crouch';
      }
      return true;
    }
    case 'hold': {
      if (ai.holdPos && dist2(tr.x, tr.z, ai.holdPos.x, ai.holdPos.z) > 6 && !target) {
        ensureMove(world, entity, ai.holdPos.x, ai.holdPos.z);
      } else if (!target) stopMovement(entity);
      ai.stance = 'crouch';
      if (target && los && !ai.noAmmo) {
        ai.trigger = true;
        ai.fireMode = fireModeFor(entity, dist);
      }
      return !!target && los;
    }
    case 'cover': {
      if (!ai.coverPoint || dist2(tr.x, tr.z, ai.coverPoint.x, ai.coverPoint.z) > 2.5) {
        const threats = target ? [target] : [];
        const c = coverSearch(world, entity, threats, { radius: 24, stance: 'crouch' });
        if (c) { ai.coverPoint = c; ensureMove(world, entity, c.x, c.z); }
        else ensureMove(world, entity, order.x, order.z);
      }
      ai.stance = 'crouch';
      if (target && los && !ai.noAmmo) { ai.trigger = true; ai.fireMode = fireModeFor(entity, dist); }
      return false;
    }
    case 'suppress': {
      if (target && los) {
        ai.trigger = true;
        ai.fireMode = 'auto';
        ai.aimPart = null;
        return true;
      }
      if (target) {
        const p = ai.targetPos || posOf(target);
        ensureMove(world, entity, p.x, p.z);
        return true;
      }
      return false;
    }
    case 'attack':
    case 'focus':
      return false;
    case 'move':
    case 'march':
    case 'force': {
      const near = dist2(tr.x, tr.z, dest.x, dest.z) < 8;
      const range = activeWeapon(entity)?.def.range || 300;
      const sprint = order.type !== 'move';
      if (near) {
        stopMovement(entity);
        ai.holdPos = { x: dest.x, z: dest.z };
        ai.coverPoint = null;
        ai.sprint = false;
        ai.stance = 'stand';
        if (target && los) { ai.trigger = true; ai.fireMode = fireModeFor(entity, dist); }
        else ai.trigger = false;
        return true;
      }
      // 强制令：不计代价前进，只对当前可见目标做必要还击，不追击、不找掩体。
      if (order.type === 'force') {
        ai.stance = 'run';
        ai.sprint = true;
        ensureMove(world, entity, dest.x, dest.z, { costMode: 'shortest', urgent: true });
        if (target && los) { ai.trigger = true; ai.fireMode = fireModeFor(entity, dist); }
        else ai.trigger = false;
        return true;
      }
      // 移动 / 急行军：接敌后停下反击，目标消失后自动继续前往原目标。
      // 没有弹药时不停下，继续执行移动命令。
      if (!ai.noAmmo && target && los && dist <= range) {
        stopMovement(entity);
        ai.sprint = false;
        ai.stance = 'stand';
        ai.trigger = true;
        ai.fireMode = fireModeFor(entity, dist);
        return true;
      }
      ai.stance = sprint ? 'run' : 'stand';
      ai.sprint = sprint;
      ai.trigger = false;
      ensureMove(world, entity, dest.x, dest.z, { costMode: ai.travelCost || (sprint ? 'shortest' : 'safe'), urgent: true });
      return true;
    }
    case 'attackMove': {
      const near = dist2(tr.x, tr.z, dest.x, dest.z) < 8;
      if (!ai.noAmmo && target && los && dist <= (activeWeapon(entity)?.def.range || 300)) {
        ai.trigger = true;
        ai.fireMode = fireModeFor(entity, dist);
        if (!near) return false;
        return true;
      }
      if (!near) {
        ai.stance = 'run';
        ai.sprint = true;
        ensureMove(world, entity, dest.x, dest.z, { urgent: true });
        ai.trigger = false;
        return true;
      }
      ai.holdPos = { x: dest.x, z: dest.z };
      ai.stance = 'stand';
      ai.sprint = false;
      ai.trigger = false;
      if (!ai.noAmmo && target && !los) {
        seekApproachCover(world, entity, target);
        return true;
      }
      return ai.noAmmo;
    }
    default:
      return false;
  }
}

function engage(world, entity, target, tt, dist, los, w, ammo, dt) {
  const ai = entity.get('ai');
  const tr = entity.get('transform');
  const def = entity.get('unit').def;
  const pref = w?.def.preferredRange || 100;
  const range = w?.def.range || 300;
  ai.noAmmo = false;
  ai.sprint = false;

  if (w && w.mag === 0 && !w.def.builtin) {
    if (startReload(world, entity)) {
      if (target && ai.coverQuality < 0.35) seekCover(world, entity, [target]);
      return;
    }
    if (switchWeapon(world, entity)) return;
  }

  if (w && w.def.class === 'sniper' && dist < 45) {
    if (switchWeapon(world, entity, 'sidearm')) return;
  } else if (w && w.def.class !== 'sniper' && entity.get('weapon')?.primary && dist > 160) {
    const pw = entity.get('weapon').primary;
    if (pw && !pw.broken && (pw.mag > 0 || (entity.get('inventory').ammo[pw.def.ammo] || 0) > 0)) {
      if (switchWeapon(world, entity, 'primary')) return;
    }
  }

  if (tryGrenade(world, entity, target, dist)) return;

  if (dist > Math.min(range * 0.95, pref * 2.4)) {
    ai.trigger = false;
    const p = los ? tt : (ai.targetPos || posOf(target));
    const approach = standoffPoint(world, entity, p, pref);
    ensureMove(world, entity, approach.x, approach.z);
    ai.stance = 'stand';
    return;
  }
  if (dist < pref * 0.32 && w && w.def.class !== 'shotgun') {
    const away = awayPoint(world, entity, tt, pref * 0.65);
    ensureMove(world, entity, away.x, away.z);
    ai.trigger = los;
    ai.fireMode = fireModeFor(entity, dist);
    return;
  }
  if (!los) {
    ai.trigger = false;
    const p = ai.targetPos || posOf(target);
    const flank = flankPoint(world, entity, p);
    ensureMove(world, entity, flank.x, flank.z);
    return;
  }

  // 进入有效射程后先停下再射击，避免边跑边打导致命中率被移动惩罚吃掉。
  if (ai.moveTarget || ai.path) {
    stopMovement(entity);
    ai.sprint = false;
    if (ai.stance === 'run') ai.stance = 'stand';
  }

  const underFire = ai.suppression > 20;
  if ((underFire || ai.coverQuality < 0.12) && !ai.coverPoint && (!ai.coverSearchAt || world.time - ai.coverSearchAt > 2)) {
    ai.coverSearchAt = world.time;
    const c = findCover(world, entity, [target], { radius: 22, stance: 'crouch', preferForward: false });
    if (c && c.radius > 1.5) {
      ai.coverPoint = c;
      ensureMove(world, entity, c.x, c.z);
      ai.stance = 'crouch';
      ai.trigger = true;
      ai.fireMode = fireModeFor(entity, dist);
      return;
    }
  }
  if (ai.coverPoint && dist2(tr.x, tr.z, ai.coverPoint.x, ai.coverPoint.z) < 2.5) {
    ai.coverPoint = null;
    ai.stance = 'crouch';
  }

  ai.stance = ai.coverQuality > 0.25 ? 'crouch' : (underFire ? 'crouch' : 'stand');
  ai.trigger = true;
  ai.fireMode = fireModeFor(entity, dist);
  ai.aimPart = aimPartFor(entity, target, dist);
}

/** 敌方目标必须持续满足视野距离、视野锥与遮挡；玩家可依赖数据链保留概略目标。 */
export function enemyTargetAllowed(world, entity, target) {
  const faction = entity.get('team')?.faction;
  if (faction === 'player') return true;
  return canSeeEntity(world, entity, target);
}

function acquireTarget(world, entity) {
  const ai = entity.get('ai');
  const tr = entity.get('transform');
  const team = entity.get('team');
  if (ai.acquireAt && world.time - ai.acquireAt < 0.25 && ai.targetId) return world.get(ai.targetId);
  ai.acquireAt = world.time;
  const w = activeWeapon(entity);
  const maxRange = w ? Math.min(w.def.range, 1300) : 300;
  // 目标粘滞：只要当前目标仍有效且没有远离武器射程，就不要每 0.25 秒改选目标。
  const cur = ai.targetId ? world.get(ai.targetId) : null;
  if (cur && cur.alive && cur !== entity) {
    const ct = cur.get('team');
    const ctr = cur.get('transform');
    if (ct && ct.faction !== team.faction && ct.faction !== 'neutral' && ctr
      && dist2(tr.x, tr.z, ctr.x, ctr.z) <= maxRange * 1.15) return cur;
  }
  let best = null, bestScore = -Infinity;
  for (const e of world.entities.values()) {
    if (!e.alive || e === entity) continue;
    const et = e.get('team');
    if (!et || et.faction === team.faction || et.faction === 'neutral') continue;
    const etr = e.get('transform');
    if (!etr) continue;
    const d = dist2(tr.x, tr.z, etr.x, etr.z);
    if (d > maxRange) continue;
    // 视野锥/遮挡限制：不能因为单位在武器射程内就直接发现。
    if (!canSeeEntity(world, entity, e)) continue;
    const score = threatScore(world, entity, e, d, w);
    if (score > bestScore) { bestScore = score; best = e; }
  }
  if (best) return best;
  // 敌方不共享玩家的数据链目标；玩家仍可依靠 IRI-3/数据链获取概略位置。
  if (team.faction !== 'player') return null;
  const obs = recentTargets(world, team.faction, 5.0);
  let bestObs = null, bestD = Infinity;
  for (const o of obs) {
    const t = world.get(o.target);
    if (!t || !t.alive) continue;
    const d = dist2(tr.x, tr.z, o.position.x, o.position.z);
    if (d < bestD && d < 900) { bestD = d; bestObs = t; }
  }
  if (bestObs) ai.targetPos = posOf(bestObs);
  return bestObs;
}

function tryMedic(world, entity, dt) {
  const ai = entity.get('ai');
  const tr = entity.get('transform');
  const inv = entity.get('inventory');
  if (!inv) return false;
  if (ai.reviveTarget) {
    const t = world.get(ai.reviveTarget);
    if (!t || !t.alive) { ai.reviveTarget = null; return false; }
    const tt = t.get('transform');
    const d = tt ? dist2(tr.x, tr.z, tt.x, tt.z) : 999;
    if (d > 3) { ensureMove(world, entity, tt.x, tt.z); return true; }
    ai.moveTarget = null;
    if (ai.reviveTimer > 0) {
      ai.reviveTimer -= dt;
      if (ai.reviveTimer <= 0) {
        reviveEntity(world, t, entity);
        ai.reviveTarget = null;
      }
      return true;
    }
    if (t.get('health')?.downed) {
      if ((inv.items['血浆'] || 0) > 0) startTreatment(world, entity, '血浆', null, t);
      else if ((inv.items['生理盐水'] || 0) > 0) startTreatment(world, entity, '生理盐水', null, t);
      ai.reviveTimer = 3.2;
      return true;
    }
    ai.reviveTarget = null;
  }
  let best = null, bestD = 28;
  for (const o of world.queryTeam('player')) {
    if (o === entity) continue;
    const h = o.get('health'), m = o.get('medical'), ot = o.get('transform');
    if (!h || !m || !ot) continue;
    if (!h.downed && m.wounds.length === 0) continue;
    const d = dist2(tr.x, tr.z, ot.x, ot.z);
    if (h.downed && d < bestD) { best = o; bestD = d; }
    else if (!h.downed && d < bestD && d < 16) { best = o; bestD = d; }
  }
  if (!best) {
    const med = entity.get('medical');
    const ownWound = med?.wounds.find(w => !w.bandaged);
    if (ownWound && ai.suppression < 25 && (inv.items['绷带'] || 0) > 0) {
      startTreatment(world, entity, '绷带', ownWound.part);
      return true;
    }
    return false;
  }
  const bt = best.get('transform');
  if (!bt) return false;
  const d = dist2(tr.x, tr.z, bt.x, bt.z);
  if (d > 2.8) { ensureMove(world, entity, bt.x, bt.z); return true; }
  ai.moveTarget = null;
  const bh = best.get('health');
  const bm = best.get('medical');
  if (bh.downed) {
    ai.reviveTarget = best.id;
    if ((inv.items['血浆'] || 0) > 0) startTreatment(world, entity, '血浆', null, best);
    else if ((inv.items['生理盐水'] || 0) > 0) startTreatment(world, entity, '生理盐水', null, best);
    ai.reviveTimer = 3.2;
    return true;
  }
  const bw = bm.wounds.find(w => !w.bandaged);
  if (bw) {
    const item = (inv.items['绷带'] || 0) > 0 ? '绷带'
      : (bw.large ? null : ((inv.items['缝合线'] || 0) > 0 ? '缝合线' : ((inv.items['504胶'] || 0) > 0 ? '504胶' : null)));
    if (item) { startTreatment(world, entity, item, bw.part, best); return true; }
  }
  return false;
}

function tryGrenade(world, entity, target, dist) {
  const ai = entity.get('ai');
  if (ai.suppression > 55) return false;
  if (world.time - (ai.lastGrenade || -999) < 18) return false;
  const inv = entity.get('inventory');
  if (!inv) return false;
  const isRobot = target.get('unit')?.def?.kind === 'robot';
  const items = isRobot
    ? ['雷球', 'FCG-emp', '进攻手榴弹', '防御手榴弹', '燃烧瓶']
    : ['进攻手榴弹', '防御手榴弹', '燃烧瓶'];
  const item = items.find(k => (inv.items[k] || 0) > 0);
  if (!item) return false;
  const def = world.config.explosives[item];
  if (!def || dist < 8 || dist > (def.throwRange || 30)) return false;
  const tt = target.get('transform');
  if (!tt) return false;
  for (const ally of world.queryTeam(entity.get('team').faction)) {
    if (ally === entity) continue;
    const at = ally.get('transform');
    if (at && dist2(at.x, at.z, tt.x, tt.z) < 8) return false;
  }
  const r = throwExplosive(world, entity, item, tt.x, tt.z);
  if (r.ok) {
    ai.lastGrenade = world.time;
    barkIf(world, entity, 'grenade', 8, { x: tt.x, z: tt.z });
    return true;
  }
  return false;
}

function retreatFromCombat(world, entity, order, radius) {
  const ai = entity.get('ai');
  const tr = entity.get('transform');
  if (order && (order.type === 'retreat' || order.type === 'extract')) {
    ensureMove(world, entity, order.x, order.z);
    ai.sprint = true;
    return;
  }
  const threats = [];
  for (const e of world.entities.values()) {
    if (!e.alive || e.get('team')?.faction === entity.get('team').faction) continue;
    const et = e.get('transform');
    if (et && dist2(et.x, et.z, tr.x, tr.z) < 120) threats.push(e);
  }
  const c = coverSearch(world, entity, threats, { radius: 30, stance: 'crouch' });
  if (c) { ensureMove(world, entity, c.x, c.z); ai.stance = 'crouch'; return; }
  const away = awayPoint(world, entity, threats[0]?.get('transform') || { x: tr.x, z: tr.z }, radius);
  ensureMove(world, entity, away.x, away.z);
  ai.sprint = true;
  ai.stance = 'run';
}

function seekCover(world, entity, threats) {
  const ai = entity.get('ai');
  const tr = entity.get('transform');
  const c = coverSearch(world, entity, threats, { radius: 20, stance: 'crouch' });
  if (!c) { ai.stance = 'crouch'; return; }
  if (dist2(tr.x, tr.z, c.x, c.z) > 1.5) {
    ai.coverPoint = c;
    ensureMove(world, entity, c.x, c.z);
    ai.stance = 'crouch';
  }
}

function seekApproachCover(world, entity, target) {
  const c = coverSearch(world, entity, [target], { radius: 26, stance: 'stand', preferForward: true });
  if (c) ensureMove(world, entity, c.x, c.z);
  else {
    const p = entity.get('ai').targetPos || posOf(target);
    ensureMove(world, entity, p.x, p.z);
  }
}

function guardPosition(world, entity, order) {
  const ai = entity.get('ai');
  const tr = entity.get('transform');
  const dest = ai.orderPos || (Number.isFinite(order?.x) && Number.isFinite(order?.z) ? order : null);
  if (!ai.holdPos) ai.holdPos = { x: tr.x, z: tr.z };
  // 旧的掩体点可能来自上一场战斗/上一个位置，距离过远时丢弃，避免无指令时往老位置跑。
  if (ai.coverPoint && dist2(tr.x, tr.z, ai.coverPoint.x, ai.coverPoint.z) > 16) ai.coverPoint = null;
  // 驻守：守自己脚下记录的个人驻点；掩体：守掩体点；其它命令：守命令落点；空闲：守上一次到达/停止的位置。
  let post = ai.holdPos;
  if (order?.type === 'hold') post = ai.holdPos;
  else if (order?.type === 'cover' && ai.coverPoint) post = ai.coverPoint;
  else if (dest) post = dest;
  else if (ai.coverPoint) post = ai.coverPoint;
  if (post && dist2(tr.x, tr.z, post.x, post.z) > 10) {
    ensureMove(world, entity, post.x, post.z);
    return;
  }
  ai.stance = 'crouch';
  if (!ai.coverPoint && (!ai.coverSearchAt || world.time - ai.coverSearchAt > 6)) {
    ai.coverSearchAt = world.time;
    const c = coverSearch(world, entity, [], { radius: 12, stance: 'crouch' });
    if (c) ai.coverPoint = c;
  }
  if (ai.coverPoint && dist2(tr.x, tr.z, ai.coverPoint.x, ai.coverPoint.z) > 1.5) {
    ensureMove(world, entity, ai.coverPoint.x, ai.coverPoint.z);
    ai.stance = 'crouch';
  }
}

function enemyIdle(world, entity, dt) {
  const ai = entity.get('ai');
  const tr = entity.get('transform');
  if (ai.investigate && world.time < ai.investigate.until) {
    if (dist2(tr.x, tr.z, ai.investigate.x, ai.investigate.z) > 3) {
      ensureMove(world, entity, ai.investigate.x, ai.investigate.z);
    }
    return;
  }
  if (!ai.home) ai.home = { x: tr.x, z: tr.z };
  if (!ai.patrolTarget || dist2(tr.x, tr.z, ai.patrolTarget.x, ai.patrolTarget.z) < 4 || world.time > (ai.patrolUntil || 0)) {
    const a = world.rng.range(0, Math.PI * 2);
    const r = world.rng.range(8, 32);
    const p = world.pathService.findNearbyOpen(ai.home.x + Math.cos(a) * r, ai.home.z + Math.sin(a) * r, 6);
    ai.patrolTarget = p;
    ai.patrolUntil = world.time + world.rng.range(10, 22);
  }
  if (ai.patrolTarget) ensureMove(world, entity, ai.patrolTarget.x, ai.patrolTarget.z);
  ai.stance = 'stand';
  ai.trigger = false;
}

function updateMorale(world, entity, ai, dt) {
  const cfg = world.config.ai.morale;
  const med = entity.get('medical');
  const health = entity.get('health');
  let delta = 0;
  if (ai.suppression < 15) delta += cfg.recover * dt;
  if (med) {
    if (med.wounds.length) delta -= cfg.wounded * 0.01 * dt;
    if (med.pain > 70) delta -= 0.4 * dt;
    if (med.bpState !== 'normal') delta -= 0.2 * dt;
  }
  if (health?.downed) delta -= 2 * dt;
  const commander = world.squadCommander(entity.get('team')?.squadId);
  if (commander && commander !== entity) {
    const ct = commander.get('transform'), tr = entity.get('transform');
    if (ct && tr && dist2(ct.x, ct.z, tr.x, tr.z) < 60) delta += cfg.leaderAura * dt;
  }
  if ((world.session?.environment?.temperature ?? 0) < -20) {
    const tr = entity.get('transform');
    const guarded = world.queryTeam('player').some(g => {
      const c = g.get('unit')?.def?.comms;
      if (!c?.coldGuard || g === entity || g.get('health')?.downed) return false;
      const gt = g.get('transform');
      return gt && tr && dist2(tr.x, tr.z, gt.x, gt.z) <= c.coldGuard;
    });
    if (!guarded) delta -= 0.25 * dt;
  }
  ai.morale = clamp(ai.morale + delta, 0, 100);
  if (ai.morale > cfg.rallyThreshold) ai.moraleState = 'steady';
}

export function ammoState(entity) {
  const w = entity.get('weapon');
  const inv = entity.get('inventory');
  if (!w || !inv) return { any: false, active: 0, primary: 0, sidearm: 0 };
  const count = (s) => {
    if (!s) return 0;
    if (s.def.builtin) return Infinity;
    return s.mag + (inv.ammo[s.def.ammo] || 0);
  };
  const primary = count(w.primary);
  const sidearm = count(w.sidearm);
  const active = w.active === 'sidearm' ? sidearm : primary;
  return { any: primary > 0 || sidearm > 0, active, primary, sidearm };
}

function fireModeFor(entity, dist) {
  const w = activeWeapon(entity);
  if (!w) return 'single';
  const def = entity.get('unit')?.def;
  if (w.def.class === 'sniper' || w.def.class === 'laserSniper') return 'single';
  if (w.def.burst <= 1) return 'single';
  if (def?.role === 'heavy' && dist < 250) return 'auto';
  return 'burst';
}

function aimPartFor(entity, target, dist) {
  const w = activeWeapon(entity);
  const def = entity.get('unit')?.def;
  if (!w) return null;
  if (w.def.class === 'sniper' || w.def.class === 'laserSniper') return dist > 180 ? 'head' : 'chest';
  if (def?.role === 'marksman') return dist > 150 ? 'head' : 'chest';
  if (target.get('unit')?.def?.kind === 'robot' && w.def.class === 'rail') return 'chest';
  return null;
}

function coverSearch(world, entity, threats, opts) {
  const ai = entity.get('ai');
  if (ai.coverSearchAt && world.time - ai.coverSearchAt < 1.8) return null;
  ai.coverSearchAt = world.time;
  return findCover(world, entity, threats, opts);
}

function ensureMove(world, entity, x, z, opts = {}) {
  const ai = entity.get('ai');
  const cur = ai.moveTarget;
  const changed = !cur || dist2(cur.x, cur.z, x, z) > 4 || (!ai.path && !ai.pathGoal);
  if (!changed) return;
  // 追击/侧翼点每帧都会微动；限制重新寻路频率，避免整队同时跑 A*。玩家显式命令 urgent:true 直接放行。
  if (!opts.urgent && world.time < (ai.nextRepathAt || 0)) return;
  let ok = setMoveTarget(world, entity, x, z, opts);
  // A* 在极窄地形可能失败；退化为直接目标，至少不要让单位停在原地。
  if (!ok) ok = setMoveTarget(world, entity, x, z, { ...opts, maxNodes: 20000 });
  if (!ok) ok = setMoveTarget(world, entity, x, z, { direct: true });
  ai.nextRepathAt = world.time + (ok ? 0.9 : 1.8);
}

function standoffPoint(world, entity, p, pref) {
  const tr = entity.get('transform');
  const dx = tr.x - p.x, dz = tr.z - p.z;
  const d = Math.hypot(dx, dz) || 1;
  const stand = Math.max(5, pref * 0.85);
  return { x: p.x + dx / d * stand, z: p.z + dz / d * stand };
}

function awayPoint(world, entity, p, dist) {
  const tr = entity.get('transform');
  const dx = tr.x - p.x, dz = tr.z - p.z;
  const d = Math.hypot(dx, dz) || 1;
  let x = p.x + dx / d * dist, z = p.z + dz / d * dist;
  if (world.mapService.isBlocked(x, z) || world.mapService.isDeepWater(x, z)) {
    const open = world.pathService.findNearbyOpen(x, z, 12);
    x = open.x; z = open.z;
  }
  return { x, z };
}

function flankPoint(world, entity, p) {
  const tr = entity.get('transform');
  const dx = p.x - tr.x, dz = p.z - tr.z;
  const d = Math.hypot(dx, dz) || 1;
  const preferred = (entity.id.charCodeAt(entity.id.length - 1) % 2) ? 1 : -1;
  let best = null, bestScore = -Infinity;
  for (const side of [preferred, -preferred]) {
    for (const reach of [12, 18]) {
      const x = p.x + (-dz / d) * reach * side;
      const z = p.z + (dx / d) * reach * side;
      if (world.mapService.isBlocked(x, z)) continue;
      // 优先绕到目标视线被遮挡的一侧，减少横切火线的距离。
      const hidden = !world.mapService.losCached(x, world.mapService.getHeightAt(x, z) + 1.4, z, p.x, world.mapService.getHeightAt(p.x, p.z) + 1.2, p.z);
      const score = (hidden ? 20 : 0) + reach - dist2(tr.x, tr.z, x, z) * 0.05;
      if (score > bestScore) { bestScore = score; best = { x, z }; }
    }
  }
  return best || p;
}

function avoidIncomingExplosive(world, entity) {
  const tr = entity.get('transform');
  const team = entity.get('team');
  if (!tr || !team || !world.projectiles?.length) return false;
  let danger = null, dangerD = Infinity;
  for (const p of world.projectiles) {
    if (!p || p.ownerFaction === team.faction) continue;
    if (!['grenade', 'thrown', 'rocket', 'artillery'].includes(p.kind)) continue;
    const tx = p.targetX ?? p.x;
    const tz = p.targetZ ?? p.z;
    const radius = (p.blast?.radius || 8) + 3;
    const d = dist2(tr.x, tr.z, tx, tz);
    if (d > radius) continue;
    const eta = p.kind === 'artillery'
      ? Math.max(0, (p.y - world.mapService.getHeightAt(tx, tz)) / 90)
      : (p.kind === 'rocket' ? d / Math.max(1, p.speed || 55) : (p.fuse ?? 3));
    if (eta > 2.8) continue;
    if (d < dangerD) { dangerD = d; danger = { x: tx, z: tz, radius }; }
  }
  const ai = entity.get('ai');
  if (!danger) { ai.dodging = false; return false; }
  if (!ai.dodging) {
    ai.dodging = true;
    barkIf(world, entity, 'grenade', 4, danger);
  }
  if (world.time >= (ai.nextDodgeAt || 0)) {
    ai.nextDodgeAt = world.time + 0.85;
    const away = awayPoint(world, entity, danger, danger.radius + 8);
    ensureMove(world, entity, away.x, away.z, { costMode: 'shortest' });
    ai.stance = 'run';
    ai.sprint = true;
    ai.trigger = false;
  }
  return true;
}

function tryAutoLoot(world, entity) {
  const ai = entity.get('ai');
  if (world.time < (ai.nextLootAt || 0)) return false;
  ai.nextLootAt = world.time + 1.4;
  const tr = entity.get('transform');
  if (!tr) return false;
  const pickup = world.config.sim?.loot?.pickupRadius || 2;
  let best = null, bestD = 24;
  for (const e of world.entities.values()) {
    const loot = e.get('loot');
    if (!loot || loot.picked) continue;
    const et = e.get('transform');
    if (!et) continue;
    const d = dist2(tr.x, tr.z, et.x, et.z);
    if (d < bestD) { bestD = d; best = e; }
  }
  if (!best || bestD <= pickup) return false;
  const bt = best.get('transform');
  ensureMove(world, entity, bt.x, bt.z, { costMode: 'safe' });
  ai.stance = 'stand';
  ai.trigger = false;
  return true;
}

function tryRegroup(world, entity) {
  const ai = entity.get('ai');
  if (!ai.autonomous) return false;
  const squadId = entity.get('team')?.squadId;
  const captain = world.squadCaptain(squadId);
  if (!captain || captain === entity) return false;
  const tr = entity.get('transform'), ct = captain.get('transform');
  if (!tr || !ct) return false;
  if (dist2(tr.x, tr.z, ct.x, ct.z) < 42) return false;
  ensureMove(world, entity, ct.x, ct.z, { costMode: 'safe' });
  ai.stance = 'stand';
  ai.trigger = false;
  return true;
}

function threatScore(world, entity, e, d, w) {
  let score = 1600 - d;
  const edef = e.get('unit')?.def;
  const eai = e.get('ai');
  const eh = e.get('health');
  if (edef?.role === 'commander' || e.get('unit')?.type === 'HVT') score += 300;
  if (edef?.role === 'marksman' || edef?.role === 'heavy' || edef?.role === 'laser') score += 90;
  if (eai?.targetId === entity.id) score += 260;
  else if (eai?.targetId) {
    const ally = world.get(eai.targetId);
    if (ally?.get('team')?.squadId === entity.get('team')?.squadId) score += 80;
  }
  if (eh && eh.maxTotal > 0 && eh.total / eh.maxTotal < 0.5) score += 120;
  if (eh?.downed) score -= 350;
  if (w) {
    const pref = w.def.preferredRange || 100;
    const range = w.def.range || 300;
    if (d <= range + 60) score += 35;
    if (d >= pref * 0.3 && d <= pref * 2.2) score += 70;
    else if (d < pref * 0.3) score -= 20;
  }
  const ew = activeWeapon(e);
  if (ew && d <= (ew.def.range || 300) + 50) score += 40;
  if (eai?.fireMode === 'auto') score += 20;
  return score;
}

function posOf(entity) {
  const t = entity.get('transform');
  return t ? { x: t.x, z: t.z } : { x: 0, z: 0 };
}
