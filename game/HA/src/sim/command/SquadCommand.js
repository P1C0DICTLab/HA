import { dist2 } from '../../core/math.js';
import { setMoveTarget, stopMovement } from '../systems/MovementSystem.js';
import { bark } from '../Bark.js';

/** 玩家指令必须经过队长或附近中继；失去链路的小队拒绝指令。 */
export function squadHasCommand(world, squadId) {
  return world.squadHasLink(squadId);
}

function applySquadOrder(world, squadId, units, order, apply) {
  const delay = world.squadLinkDelay(squadId);
  order.arriveAt = world.time + (Number.isFinite(delay) ? delay : 0);
  world.squadOrders.set(squadId, order);
  const run = () => {
    if (!world.squadHasLink(squadId)) { world.squadOrders.delete(squadId); return; }
    if (world.squadOrders.get(squadId) !== order) return;
    apply();
  };
  if (delay <= 0.01) run();
  else {
    world.commandQueue.push({ squadId, at: order.arriveAt, run });
    world.notify(`小队 ${squadId} 命令发送中：${delay.toFixed(1)} 秒`, 'info');
  }
}

export function cancelSquadQueue(world, squadId) {
  world.commandQueue = world.commandQueue.filter(q => q.squadId !== squadId);
}

export function commandQueueUpdate(world) {
  for (let i = world.commandQueue.length - 1; i >= 0; i--) {
    const q = world.commandQueue[i];
    if (world.time < q.at) continue;
    world.commandQueue.splice(i, 1);
    try { q.run(); } catch (e) { console.error(e); }
  }
}

export function groupBySquad(entities) {
  const map = new Map();
  for (const e of entities) {
    if (!e.alive || !e.isPlayer()) continue;
    const sid = e.get('team')?.squadId;
    if (!sid) continue;
    if (!map.has(sid)) map.set(sid, []);
    map.get(sid).push(e);
  }
  return map;
}

export function formationPositions(world, units, x, z) {
  const n = units.length;
  const radius = 3.5 + Math.sqrt(n) * 2.2;
  const sorted = units.map(u => {
    const t = u.get('transform');
    return { u, ang: Math.atan2((t?.z ?? z) - z, (t?.x ?? x) - x) };
  }).sort((a, b) => a.ang - b.ang);
  return sorted.map(({ u, ang }, i) => {
    const a = n === 1 ? 0 : ang + (i / n) * Math.PI * 2 * 0.35;
    let px = x + Math.cos(a) * radius;
    let pz = z + Math.sin(a) * radius;
    if (world.mapService.isBlocked(px, pz)) {
      const open = world.pathService.findNearbyOpen(px, pz, 8);
      px = open.x; pz = open.z;
    }
    return { unit: u, x: px, z: pz };
  });
}

export function issueMove(world, entities, x, z, type = 'move') {
  const groups = groupBySquad(entities);
  let accepted = 0;
  for (const [sid, units] of groups) {
    if (!squadHasCommand(world, sid)) {
      deny(world, sid, units);
      continue;
    }
    const order = { type, x, z, issuedAt: world.time };
    const positions = formationPositions(world, units, x, z);
    applySquadOrder(world, sid, units, order, () => {
      let moving = 0;
      for (const p of positions) {
        const ai = p.unit.get('ai');
        if (!ai) continue;
        ai.order = order; ai.orderType = type; ai.lastOrderAt = world.time;
        ai.orderPos = { x: p.x, z: p.z };
        ai.holdPos = { x: p.x, z: p.z };
        ai.coverPoint = null; ai.coverSearchAt = 0;
        ai.nextRepathAt = 0;
        ai.autonomous = true;
        ai.targetId = type === 'attackMove' ? ai.targetId : null;
        ai.targetVisible = false;
        ai.stance = type === 'move' || type === 'attackMove' ? 'stand' : 'run';
        ai.sprint = type === 'march' || type === 'force' || type === 'retreat';
        ai.travelCost = type === 'move' || type === 'attackMove' ? 'safe' : 'shortest';
        // 路径失败时逐级兜底（放宽节点/就近落点/直线），避免个别成员因寻路失败原地不动。
        let ok = setMoveTarget(world, p.unit, p.x, p.z, { costMode: ai.travelCost });
        if (!ok) ok = setMoveTarget(world, p.unit, p.x, p.z, { costMode: 'shortest', maxNodes: 20000 });
        if (!ok) {
          const open = world.pathService.findNearbyOpen(p.x, p.z, 14);
          ok = setMoveTarget(world, p.unit, open.x, open.z, { costMode: 'shortest', maxNodes: 20000 });
        }
        if (!ok) ok = setMoveTarget(world, p.unit, p.x, p.z, { direct: true });
        if (ok) moving++;
        if (type === 'retreat') ai.trigger = false;
      }
      if (moving === 0) {
        world.notify(`小队 ${sid} 的目标不可达，仍在尝试靠近`, 'warn');
      } else {
        const lead = units.find(u => u.get('unit')?.def?.comms?.receiver) || units[0];
        bark(world, lead, type === 'retreat' ? 'retreat' : 'advance', { x, z });
      }
    });
    accepted++;
  }
  return accepted > 0;
}

export function issueAttack(world, entities, targetId, focus = false) {
  const target = world.get(targetId);
  if (!target || !target.alive) return false;
  const groups = groupBySquad(entities);
  let accepted = 0;
  for (const [sid, units] of groups) {
    if (!squadHasCommand(world, sid)) { deny(world, sid, units); continue; }
    const order = { type: focus ? 'focus' : 'attack', targetId, x: target.get('transform').x, z: target.get('transform').z, issuedAt: world.time };
    applySquadOrder(world, sid, units, order, () => {
      for (const u of units) {
        const ai = u.get('ai');
        if (!ai) continue;
        ai.order = order; ai.orderType = order.type; ai.lastOrderAt = world.time;
        ai.orderPos = { x: order.x, z: order.z };
        ai.nextRepathAt = 0;
        ai.targetId = targetId; ai.targetPos = { x: order.x, z: order.z };
        ai.targetVisible = false;
        ai.autonomous = false;
      }
      const lead = units.find(u => u.get('unit')?.def?.comms?.receiver) || units[0];
      bark(world, lead, 'engage', { x: order.x, z: order.z, target: target.get('team')?.name });
    });
    accepted++;
  }
  return accepted > 0;
}

export function issueHold(world, entities, x = null, z = null) {
  const groups = groupBySquad(entities);
  let accepted = 0;
  for (const [sid, units] of groups) {
    if (!squadHasCommand(world, sid)) { deny(world, sid, units); continue; }
    const cx = x ?? units.reduce((s, u) => s + u.get('transform').x, 0) / units.length;
    const cz = z ?? units.reduce((s, u) => s + u.get('transform').z, 0) / units.length;
    const order = { type: 'hold', x: cx, z: cz, issuedAt: world.time };
    applySquadOrder(world, sid, units, order, () => {
      for (const u of units) {
        const ai = u.get('ai');
        if (!ai) continue;
        ai.order = order; ai.orderType = 'hold'; ai.lastOrderAt = world.time;
        ai.orderPos = { x: cx, z: cz };
        ai.nextRepathAt = 0;
        ai.autonomous = false;
        stopMovement(u);
        ai.stance = 'crouch';
        ai.holdPos = { x: u.get('transform').x, z: u.get('transform').z };
      }
      bark(world, units[0], 'cover', { x: cx, z: cz });
    });
    accepted++;
  }
  return accepted > 0;
}

export function issueCover(world, entities, x = null, z = null) {
  const groups = groupBySquad(entities);
  let accepted = 0;
  for (const [sid, units] of groups) {
    if (!squadHasCommand(world, sid)) { deny(world, sid, units); continue; }
    const cx = x ?? units.reduce((s, u) => s + u.get('transform').x, 0) / units.length;
    const cz = z ?? units.reduce((s, u) => s + u.get('transform').z, 0) / units.length;
    const order = { type: 'cover', x: cx, z: cz, issuedAt: world.time };
    applySquadOrder(world, sid, units, order, () => {
      for (const u of units) {
        const ai = u.get('ai');
        if (!ai) continue;
        ai.order = order; ai.orderType = 'cover'; ai.lastOrderAt = world.time;
        ai.orderPos = { x: cx, z: cz };
        ai.holdPos = { x: cx, z: cz };
        ai.nextRepathAt = 0;
        ai.autonomous = false;
        ai.stance = 'crouch';
      }
      bark(world, units[0], 'cover', { x: cx, z: cz });
    });
    accepted++;
  }
  return accepted > 0;
}

export function issueSuppress(world, entities, targetId = null) {
  const groups = groupBySquad(entities);
  let accepted = 0;
  for (const [sid, units] of groups) {
    if (!squadHasCommand(world, sid)) { deny(world, sid, units); continue; }
    const order = { type: 'suppress', targetId, issuedAt: world.time };
    applySquadOrder(world, sid, units, order, () => {
      for (const u of units) {
        const ai = u.get('ai');
        if (!ai) continue;
        ai.order = order; ai.orderType = 'suppress'; ai.lastOrderAt = world.time;
        ai.nextRepathAt = 0;
        ai.fireMode = 'auto';
        ai.suppressUntil = world.time + 12;
        if (targetId) { ai.targetId = targetId; ai.targetVisible = false; }
        ai.autonomous = false;
      }
      bark(world, units[0], 'engage', {});
    });
    accepted++;
  }
  return accepted > 0;
}

export function issueRetreat(world, entities, x = null, z = null) {
  const groups = groupBySquad(entities);
  let accepted = 0;
  for (const [sid, units] of groups) {
    if (!squadHasCommand(world, sid)) { deny(world, sid, units); continue; }
    const ex = x ?? world.session?.extractionPoint?.x ?? units[0].get('transform').x;
    const ez = z ?? world.session?.extractionPoint?.z ?? units[0].get('transform').z;
    const order = { type: 'retreat', x: ex, z: ez, issuedAt: world.time };
    applySquadOrder(world, sid, units, order, () => {
      for (const u of units) {
        const ai = u.get('ai');
        if (!ai) continue;
        ai.order = order; ai.orderType = 'retreat'; ai.lastOrderAt = world.time;
        ai.orderPos = { x: ex, z: ez };
        ai.nextRepathAt = 0;
        ai.sprint = true; ai.stance = 'run'; ai.trigger = false;
        ai.autonomous = false;
        let ok = setMoveTarget(world, u, ex, ez);
        if (!ok) ok = setMoveTarget(world, u, ex, ez, { costMode: 'shortest', maxNodes: 20000 });
        if (!ok) ok = setMoveTarget(world, u, ex, ez, { direct: true });
      }
      bark(world, units[0], 'retreat', { x: ex, z: ez });
    });
    accepted++;
  }
  return accepted > 0;
}

export function issueExtract(world, entities) {
  const ex = world.session?.extractionPoint?.x;
  const ez = world.session?.extractionPoint?.z;
  if (ex === undefined) return false;
  return issueRetreat(world, entities, ex, ez);
}

export function issueFocus(world, entities, targetId) {
  return issueAttack(world, entities, targetId, true);
}

export function requestArtillery(world, x, z) {
  const session = world.session;
  if (!session?.mission?.support?.artillery && !session?.mission?.support?.orbital) {
    world.notify('该任务没有可用火力支援', 'warn');
    return false;
  }
  if (world.artillery.cooldown > 0) {
    world.notify(`火炮冷却中：${Math.ceil(world.artillery.cooldown)}s`, 'warn');
    return false;
  }
  const receivers = world.queryTeam('player').filter(e =>
    e.get('unit')?.def?.role === 'radio' && !e.get('health')?.downed);
  if (!receivers.length) {
    world.notify('没有可用的腐化接收者引导炮火', 'bad');
    return false;
  }
  const radio = receivers[0];
  const ai = radio.get('ai');
  if (ai && dist2(radio.get('transform').x, radio.get('transform').z, x, z) > 900) {
    world.notify('目标超出无线电引导范围', 'warn');
    return false;
  }
  const cfg = world.config.ai.artillery;
  const upgrade = session.upgrades?.artillery || 0;
  const shells = cfg.shells + upgrade;
  world.artillery.cooldown = Math.max(20, cfg.cooldown * (1 - upgrade * 0.15));
  world.artillery.missions.push({
    x, z, delay: cfg.delay, shells, interval: 0.75,
    spread: cfg.spread, faction: 'player', ownerId: radio.id,
    blast: { damage: cfg.damage, R: cfg.R, radius: cfg.radius, damageType: 'impact', suppression: 70 }
  });
  world.notify(`炮击请求已发出，${Math.round(cfg.delay)} 秒后弹着`, 'good');
  bark(world, radio, 'artillery', { x, z });
  world.eventBus.emit('artillery', { x, z, delay: cfg.delay, shells });
  return true;
}

function deny(world, squadId, units) {
  const key = 'denied_' + squadId;
  world.lastDenied = world.lastDenied || {};
  if (world.time - (world.lastDenied[key] || -999) < 3) return;
  world.lastDenied[key] = world.time;
  world.notify(`小队 ${squadId} 失去通讯链路，无法接受指令`, 'bad');
  const lead = units.find(u => u.get('unit')?.def?.comms?.receiver) || units[0];
  if (lead) bark(world, lead, 'orderDenied', {}, true);
  for (const u of units) {
    const ai = u.get('ai');
    if (ai) ai.autonomous = true;
  }
}
