import { clamp, dist2 } from '../../core/math.js';
import { allocateSquadTargets } from '../command/TargetAllocator.js';
import { recentTargets, threatsForSquad } from '../systems/DataLineSystem.js';
import { ammoState } from './MemberAI.js';
import { bark } from '../Bark.js';
import { setMoveTarget } from '../systems/MovementSystem.js';
import { cancelSquadQueue } from '../command/SquadCommand.js';
import { canSeeEntity } from '../systems/PerceptionSystem.js';
import { tierOf } from '../systems/ActivationSystem.js';

export function squadAIUpdate(world, dt) {
  installMoraleHook(world);
  world.artillery.cooldown = Math.max(0, world.artillery.cooldown - dt);

  const squads = new Map();
  for (const e of world.entities.values()) {
    if (!e.alive) continue;
    const t = e.get('team');
    if (!t || t.squadId === 'zone' || t.squadId === 'loot') continue;
    const key = t.faction + ':' + t.squadId;
    if (!squads.has(key)) squads.set(key, []);
    squads.get(key).push(e);
  }

  for (const [key, members] of squads) {
    if (!members.length) continue;
    const faction = members[0].get('team').faction;
    const squadId = members[0].get('team').squadId;
    if (faction === 'player') updatePlayerSquad(world, squadId, members, dt);
    else updateEnemySquad(world, squadId, members, dt);
  }
}

function updatePlayerSquad(world, squadId, members, dt) {
  const alive = members.filter(e => !e.get('health')?.downed);
  if (!alive.length) {
    world.squadOrders.delete(squadId);
    return;
  }
  const receiver = world.squadReceiver(squadId);
  const radio = receiver?.entity || null;
  const commander = world.squadCommander(squadId);
  const captain = world.squadCaptain(squadId);
  const order = world.squadOrders.get(squadId);

  if (captain) {
    if (!world._captainSeen) world._captainSeen = {};
    if (world._captainSeen[squadId] && world._captainSeen[squadId] !== captain.id) {
      world.notify(`小队 ${squadId} 队长由 ${captain.get('team')?.name || '成员'} 接替`, 'warn');
    }
    world._captainSeen[squadId] = captain.id;
  }

  if (radio) {
    if (!world._radioSeen) world._radioSeen = {};
    world._radioSeen[squadId] = true;
    if (world._radioLostNotified) world._radioLostNotified[squadId] = false;
    for (const m of alive) if (m.get('ai').autonomous) m.get('ai').autonomous = false;
  } else {
    if (order) world.squadOrders.delete(squadId);
    cancelSquadQueue(world, squadId);
    // 失去链路时清掉成员身上的旧命令，避免旧 order/orderPos 干扰自主判断或用旧驻守点把队伍拉回初始出生点。
    for (const m of alive) {
      const ai = m.get('ai');
      ai.order = null; ai.orderType = null; ai.orderPos = null;
      const tr = m.get('transform');
      if (tr) ai.holdPos = { x: tr.x, z: tr.z };
    }
    if (world._radioSeen?.[squadId]) {
      if (!world._radioLostNotified) world._radioLostNotified = {};
      if (!world._radioLostNotified[squadId]) {
        world._radioLostNotified[squadId] = true;
        world.notify(`小队 ${squadId} 失去通讯链路：转入自主作战`, 'bad');
      }
    }
    for (const m of alive) m.get('ai').autonomous = true;
  }
  if (commander) {
    if (!world._commanderSeen) world._commanderSeen = {};
    world._commanderSeen[squadId] = { id: commander.id, rosterId: commander.get('unit')?.rosterId };
    if (world._commanderLostNotified) world._commanderLostNotified[squadId] = false;
  } else if (world._commanderSeen?.[squadId]) {
    const prev = world._commanderSeen[squadId];
    const prevEntity = world.get(prev.id);
    const transferred = !!prevEntity?.alive && prevEntity.get('team')?.squadId !== squadId;
    const extracted = !!prev.rosterId && !!world.session?.extracted?.some(u => u.rosterId === prev.rosterId);
    if (transferred || extracted) {
      delete world._commanderSeen[squadId];
      if (world._commanderLostNotified) world._commanderLostNotified[squadId] = false;
    } else if (!world._commanderLostNotified?.[squadId]) {
      if (!world._commanderLostNotified) world._commanderLostNotified = {};
      world._commanderLostNotified[squadId] = true;
      const downed = !!prevEntity?.alive && !!prevEntity.get('health')?.downed;
      world.notify(`小队 ${squadId} 的精英${downed ? '失去战斗能力' : '阵亡'}：目标分配失效`, 'warn');
    }
  }

  // 威胁汇总不再每 tick 每队都做：目标分配 1Hz（tick%20）、炮火评估 4Hz（tick%5）时才计算。
  const wantThreats = (commander && radio && world.tick % 20 === 0)
    || (radio && world.session?.mission?.support?.artillery && world.tick % 5 === 0);
  const threats = wantThreats ? threatsForSquad(world, squadId, 5.0) : null;
  if (commander && radio && world.tick % 20 === 0 && threats) {
    allocateSquadTargets(world, squadId, threats, {
      focusTargetId: order?.targetId || null
    });
  }

  const avgMorale = alive.reduce((s, e) => s + (e.get('ai').morale || 0), 0) / alive.length;
  const ammoRatio = alive.reduce((s, e) => {
    const a = ammoState(e);
    return s + (a.any ? 1 : 0);
  }, 0) / alive.length;
  const suppressing = alive.filter(e => e.get('ai').suppression > 50).length;

  // 自主撤退：士气崩溃或全员弹药耗尽，且玩家没有明确指令
  if (!order || !radio) {
    if ((avgMorale < world.config.ai.morale.breakThreshold || ammoRatio < 0.2) && !world._squadRetreat?.[squadId]) {
      if (!world._squadRetreat) world._squadRetreat = {};
      world._squadRetreat[squadId] = true;
      const ex = world.session?.extractionPoint || { x: alive[0].get('transform').x, z: alive[0].get('transform').z };
      world.notify(`小队 ${squadId} 自主后撤`, 'warn');
      for (const m of alive) {
        const ai = m.get('ai');
        ai.orderType = 'retreat';
        ai.sprint = true;
        ai.trigger = false;
        setMoveTarget(world, m, ex.x, ex.z);
      }
    }
  } else if (order.type !== 'retreat' && order.type !== 'extract') {
    if (world._squadRetreat?.[squadId] && avgMorale > world.config.ai.morale.rallyThreshold) {
      world._squadRetreat[squadId] = false;
    }
  }

  // 无线电呼号 / 炮火（threats 已按 4Hz 计算，null 时跳过该 tick）
  if (radio && threats && world.session?.mission?.support?.artillery) {
    maybeCallArtillery(world, squadId, alive, radio, threats);
  }
}

function updateEnemySquad(world, squadId, members, dt) {
  const alive = members.filter(e => !e.get('health')?.downed);
  if (!alive.length) return;
  const faction = alive[0].get('team').faction;
  // 机器人没有士气，有机单位会溃退
  if (alive[0].get('unit')?.def?.kind !== 'robot') {
    const avg = alive.reduce((s, e) => s + (e.get('ai').morale || 0), 0) / alive.length;
    if (avg < world.config.ai.morale.breakThreshold && !world._enemyRetreat?.[squadId]) {
      if (!world._enemyRetreat) world._enemyRetreat = {};
      world._enemyRetreat[squadId] = true;
      for (const m of alive) {
        if (tierOf(m) === 'cold') continue;
        const ai = m.get('ai');
        ai.orderType = 'retreat';
        ai.trigger = false;
        ai.sprint = true;
        const tr = m.get('transform');
        const away = { x: tr.x + (tr.x > 0 ? 1 : -1) * 60, z: tr.z + (tr.z > 0 ? 1 : -1) * 60 };
        const p = world.pathService.findNearbyOpen(away.x, away.z, 20);
        setMoveTarget(world, m, p.x, p.z);
      }
    }
  }
  // 目标分配：可见优先，其次距离、指挥/医疗高价值目标与已受伤目标。
  if (world.tick % 25 === 0) {
    const players = world.queryTeam('player');
    for (const m of alive) {
      if (tierOf(m) === 'cold') continue;
      const ai = m.get('ai');
      const current = ai.targetId ? world.get(ai.targetId) : null;
      if (current?.alive && canSeeEntity(world, m, current)) continue;
      let best = null, bestScore = -Infinity;
      const tr = m.get('transform');
      for (const p of players) {
        const pt = p.get('transform');
        if (!pt) continue;
        const d = dist2(tr.x, tr.z, pt.x, pt.z);
        if (d > 900 || !canSeeEntity(world, m, p)) continue;
        const h = p.get('health');
        const role = p.get('unit')?.def?.role;
        let score = 1200 - d;
        if (role === 'commander' || role === 'radio') score += 180;
        if (role === 'medic') score += 90;
        if (h?.downed) score -= 320;
        else if (h && h.maxTotal > 0 && h.total / h.maxTotal < 0.45) score += 120;
        if (ai.targetId === p.id) score += 60;
        if (score > bestScore) { bestScore = score; best = p; }
      }
      if (best) { ai.targetId = best.id; ai.targetPos = { x: best.get('transform').x, z: best.get('transform').z }; }
    }
  }
}

function maybeCallArtillery(world, squadId, alive, radio, threats) {
  if (radio?.get('unit')?.def?.role !== 'radio') return;
  if (!threats.length || world.time < 15) return;
  const avgSupp = alive.reduce((n, e) => n + (e.get('ai').suppression || 0), 0) / alive.length;
  if (avgSupp < 18 && threats.length < 3) return;
  const cfg = world.config.ai.artillery;
  if (world.artillery.cooldown > 0) return;
  if (threats.length < 2) return;
  if (world.time - (world._lastAIArtillery || -999) < 30) return;
  const center = {
    x: threats.reduce((s, t) => s + t.position.x, 0) / threats.length,
    z: threats.reduce((s, t) => s + t.position.z, 0) / threats.length
  };
  const rt = radio.get('transform');
  const d = dist2(rt.x, rt.z, center.x, center.z);
  if (d < cfg.minRange || d > cfg.maxRange) return;
  // 不炸友军
  for (const ally of world.queryTeam('player')) {
    const at = ally.get('transform');
    if (at && dist2(at.x, at.z, center.x, center.z) < cfg.radius + 10) return;
  }
  const upgrade = world.session?.upgrades?.artillery || 0;
  const shells = cfg.shells + upgrade;
  world.artillery.cooldown = Math.max(20, cfg.cooldown * (1 - upgrade * 0.15));
  world.artillery.missions.push({
    x: center.x, z: center.z, delay: cfg.delay, shells, interval: 0.8,
    spread: cfg.spread, faction: 'player', ownerId: radio.id,
    blast: { damage: cfg.damage, R: cfg.R, radius: cfg.radius, damageType: 'impact', suppression: 70 }
  });
  world._lastAIArtillery = world.time;
  world.notify(`腐化接收者自动呼叫炮火：${shells} 发，${Math.round(cfg.delay)} 秒后弹着`, 'good');
  bark(world, radio, 'artillery', { x: center.x, z: center.z });
}

function installMoraleHook(world) {
  if (world._moraleHooked) return;
  world._moraleHooked = true;
  world.eventBus.on('entityDied', ({ entity, source, faction }) => {
    if (!entity) return;
    const team = entity.get('team');
    if (!team) return;
    for (const e of world.entities.values()) {
      if (!e.alive) continue;
      const t = e.get('team');
      if (!t || t.squadId !== team.squadId || t.faction !== team.faction) continue;
      const ai = e.get('ai');
      if (!ai) continue;
      ai.morale = clamp(ai.morale - world.config.ai.morale.casualty, 0, 100);
      ai.suppression = clamp(ai.suppression + 8, 0, 100);
    }
    if (faction === 'player') {
      world.notify(`${team.name || team.role} 阵亡`, 'bad');
    }
  });
}
