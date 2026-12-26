import { clamp, dist2, yawTo, normAngle } from '../../core/math.js';
import { encumbrance, bodyProfile } from '../components/index.js';

export function setMoveTarget(world, entity, x, z, opts = {}) {
  const tr = entity.get('transform');
  const ai = entity.get('ai');
  const def = entity.get('unit')?.def;
  if (!tr || !ai || !def) return;
  const map = world.mapService;
  if (!map.inBounds(x, z)) return;
  let goal = { x, z };
  if (map.isBlocked(x, z)) {
    goal = world.pathService.findNearbyOpen(x, z, 10);
  }
  const apply = (path, partial = false) => {
    ai.moveTarget = { x: goal.x, z: goal.z };
    ai.path = path;
    ai.pathIndex = 0;
    ai.pathGoal = { x: goal.x, z: goal.z };
    ai.pathPartial = !!partial;
    ai.nextRepathAt = world.time + 1.2;
    ai.stuck = 0;
    return true;
  };
  if (opts.direct) return apply([{ x: goal.x, z: goal.z }]);
  if (def.flight) return apply([{ x: goal.x, z: goal.z }]);
  // 队伍知识/经验层：视野扫过的区域按真实方块寻路，未知区域对方块做乐观假设。
  const team = entity.get('team');
  const knowledgeKey = opts.knowledgeKey || ai.knowledgeKey || (team ? `${team.faction}:${team.squadId || team.role || 'x'}` : null);
  ai.knowledgeKey = knowledgeKey || null;
  // 视线可达时直接走，避免每单位每次巡逻都跑 A*；移动模式额外避开水面。
  if (world.pathService.lineWalkable(tr.x, tr.z, goal.x, goal.z, { avoidWater: opts.costMode === 'safe', knowledgeKey })) {
    return apply([{ x: goal.x, z: goal.z }]);
  }
  const distance = Math.hypot(goal.x - tr.x, goal.z - tr.z);
  const res = world.pathService.findPathDetailed(tr, goal, {
    flight: false,
    maxNodes: opts.maxNodes || 4000,
    costMode: opts.costMode || 'safe',
    knowledgeKey,
    windowRadius: opts.windowRadius || 28
  });
  if (res && res.ok && res.path && res.path.length) return apply(res.path, res.partial);
  ai.moveTarget = null;
  ai.path = null;
  ai.pathGoal = null;
  ai.pathPartial = false;
  return false;
}

export function stopMovement(entity) {
  const ai = entity.get('ai');
  if (!ai) return;
  ai.moveTarget = null;
  ai.path = null;
  ai.pathIndex = 0;
  ai.pathGoal = null;
}

export function movementUpdate(world, dt) {
  const sim = world.config.sim.movement;
  const units = world.query(e => e.get('transform') && e.get('unit'));
  for (const e of units) {
    const tr = e.get('transform');
    const ai = e.get('ai');
    const def = e.get('unit').def;
    const health = e.get('health');
    const med = e.get('medical');
    if (!tr || !def) continue;
    const jumpY = updateJump(ai, dt);
    const looking = applyLookAt(world, ai, tr, dt);
    const map = world.mapService;
    // 视野扫过 → 写入本队伍知识层的 tile 记忆（约 1s 一次）。
    if (ai && !ai.directControl && map.surfaceInfo && world.pathService?.noteVision && world.time >= (ai.nextObserveAt || 0)) {
      const team = e.get('team');
      const kkey = ai.knowledgeKey || (team ? `${team.faction}:${team.squadId || team.role || 'x'}` : null);
      ai.knowledgeKey = kkey;
      if (kkey) world.pathService.noteVision(kkey, tr.x, tr.z, 26);
      ai.nextObserveAt = world.time + 0.9;
    }
    // 自动下蹲：站在 1.0m–1.8m 净空的矮洞里（最多 3 块高）自动蹲下，出洞自动站起。
    if (ai && map.surfaceInfo) {
      const hereClear = map.surfaceInfo(tr.x, tr.z).clear;
      ai.autoCrouch = hereClear < 1.79 && hereClear >= 0.99;
    }

    if (!ai || health?.downed || health?.empStun > 0 || ai.treating) {
      tr.vx = 0; tr.vz = 0;
      if (health?.downed) tr.y = world.mapService.getHeightAt(tr.x, tr.z);
      continue;
    }

    let dirX = 0, dirZ = 0;
    let wantsMove = false;
    let sprint = false;

    if (ai.directControl && ai.input) {
      // 输入为本地坐标：x=右移，z=前进；按单位朝向转换到世界坐标
      const ix = ai.input.x, iz = ai.input.z;
      dirX = Math.cos(tr.yaw) * ix + Math.sin(tr.yaw) * iz;
      dirZ = -Math.sin(tr.yaw) * ix + Math.cos(tr.yaw) * iz;
      wantsMove = Math.hypot(dirX, dirZ) > 0.01;
      sprint = ai.stance === 'run' || !!ai.input.sprint;
    } else {
      // 路径跟随
      if (ai.path && ai.pathIndex < ai.path.length) {
        let wp = ai.path[ai.pathIndex];
        let d = dist2(tr.x, tr.z, wp.x, wp.z);
        while (d < sim.arriveDistance && ai.pathIndex < ai.path.length - 1) {
          ai.pathIndex++;
          wp = ai.path[ai.pathIndex];
          d = dist2(tr.x, tr.z, wp.x, wp.z);
        }
        if (ai.pathIndex >= ai.path.length - 1 && d < sim.arriveDistance) {
          // 窗口寻路的路径终点只是窗口边缘（partial）：继续朝原目标重规划下一段。
          if (ai.pathPartial && ai.pathGoal && Math.hypot(ai.pathGoal.x - tr.x, ai.pathGoal.z - tr.z) > sim.arriveDistance + 1) {
            const goal = ai.pathGoal;
            if (setMoveTarget(world, e, goal.x, goal.z, { costMode: 'safe', knowledgeKey: ai.knowledgeKey })) {
              // 新路径从下一 tick 开始跟随
            }
            continue;
          }
          ai.path = null;
          ai.pathIndex = 0;
          ai.moveTarget = null;
          ai.pathGoal = null;
          ai.pathPartial = false;
        } else {
          dirX = (wp.x - tr.x) / Math.max(0.001, d);
          dirZ = (wp.z - tr.z) / Math.max(0.001, d);
          wantsMove = true;
        }
      } else if (ai.moveTarget) {
        const d = dist2(tr.x, tr.z, ai.moveTarget.x, ai.moveTarget.z);
        if (d < sim.arriveDistance) {
          ai.moveTarget = null;
        } else {
          dirX = (ai.moveTarget.x - tr.x) / Math.max(0.001, d);
          dirZ = (ai.moveTarget.z - tr.z) / Math.max(0.001, d);
          wantsMove = true;
        }
      }
      sprint = ai.sprint;
    }

    if (!wantsMove) {
      tr.vx *= 0.6; tr.vz *= 0.6;
      tr.vx = Math.abs(tr.vx) < 0.02 ? 0 : tr.vx;
      tr.vz = Math.abs(tr.vz) < 0.02 ? 0 : tr.vz;
      if (!ai.directControl && !looking && ai.targetId) {
        const t = world.get(ai.targetId);
        const tt = t?.get('transform');
        if (tt) tr.yaw = turnToward(tr.yaw, yawTo(tt.x - tr.x, tt.z - tr.z), dt * 4);
      }
      tr.y = world.mapService.getHeightAt(tr.x, tr.z) + jumpY + (def.flight ? 2.0 + Math.sin(world.time * 2 + tr.x) * 0.12 : 0.05);
      regenStamina(e, med, dt, sim);
      continue;
    }

    const len = Math.hypot(dirX, dirZ);
    if (len > 0.001) { dirX /= len; dirZ /= len; }

    // 分离
    let sepX = 0, sepZ = 0;
    for (const o of units) {
      if (o === e) continue;
      const ot = o.get('transform');
      if (!ot) continue;
      const d = dist2(tr.x, tr.z, ot.x, ot.z);
      const sepDist = Math.max(0.55, bodyProfile(e).radius + bodyProfile(o).radius + 0.18);
      if (d < sepDist && d > 0.001) {
        const push = (sepDist - d) / sepDist;
        sepX += (tr.x - ot.x) / d * push;
        sepZ += (tr.z - ot.z) / d * push;
      }
    }
    dirX += sepX * 0.9;
    dirZ += sepZ * 0.9;
    const l2 = Math.hypot(dirX, dirZ);
    if (l2 > 0.001) { dirX /= l2; dirZ /= l2; }

    let speed = def.speed || 4;
    const enc = encumbrance(e, world.config);
    speed *= 1 - Math.min(sim.encumbrancePenalty, Math.max(0, enc - 0.7) * 0.8);
    if (ai.stance === 'crouch' || ai.autoCrouch) speed *= 0.62;
    else if (ai.stance === 'run') sprint = true;
    if (ai.legDisabled) speed *= 0.45;
    if (ai.wingDisabled) speed *= 0.55;
    if (med?.canFight === false) speed *= 0.55;
    if (med) {
      const staminaRatio = med.stamina / 100;
      if (staminaRatio < 0.15) speed *= 0.62;
    }
    const armorSpeed = e.get('health').armor?.speedMul;
    if (armorSpeed && armorSpeed < 1) {
      const fit = Math.min(0.75, (world.session?.upgradesUsed?.plating || 0) * 0.12);
      speed *= 1 - (1 - armorSpeed) * (1 - fit);
    } else if (armorSpeed) speed *= armorSpeed;
    const standHeight = bodyProfile(e)?.standHeight || 1.8;
    const depth = world.mapService.waterDepth(tr.x, tr.z);
    const swimming = depth > standHeight; // 水深超过身高：脚不沾地，改为游泳
    ai.swimming = swimming;
    if (swimming) speed *= 0.5;                 // 游泳 ≈ 步行一半
    else if (depth > 0.15) speed *= 0.85;       // 浅水：略慢但明显快于游泳
    if (world.mapService.isRoad(tr.x, tr.z)) speed *= 1.12;
    if (world.mapService.isField(tr.x, tr.z)) speed *= 0.88;
    if (world.mapService.isSwamp(tr.x, tr.z)) speed *= 0.62;
    const slope = world.mapService.slopeAt(tr.x, tr.z);
    speed *= Math.max(0.2, 1 - Math.min(0.8, slope * Math.max(sim.slopeSlow, 0.28))); // 陡坡（≤80°）可缓慢攀爬
    const env = world.session?.environment || {};
    if ((env.sandstorm || 0) > 0.4) speed *= 0.88;
    if (sprint && med && med.stamina > 5) { speed *= 1.65; med.stamina = Math.max(0, med.stamina - sim.sprintCost * dt); }
    else regenStamina(e, med, dt, sim);

    const step = speed * dt;
    let nx = tr.x + dirX * step;
    let nz = tr.z + dirZ * step;
    const hereInfo = map.surfaceInfo ? map.surfaceInfo(tr.x, tr.z) : null;
    const blocked = (x, z) => {
      if (!map.inBounds(x, z)) return true;
      if (def.flight) return false;
      // 深水不再阻挡：可游泳通过（见速度与浮力处理）。
      if (map.surfaceInfo) {
        const there = map.surfaceInfo(x, z);
        // 只能上 1 块（0.5m）方块台阶；净空至少 1.0m（2 块，蹲行），1.5m 自动蹲，2.0m 站立。
        if ((there.clear ?? Infinity) < 0.99) return true;
        // 地形：坡度 ≤ 80° 即使很陡也能缓慢爬出坑/坡（> 80° 才阻挡）。
        if (map.slopeAt && map.slopeAt(x, z) > 5.6) return true;
        if (map.baseHeightAt) {
          const bh = map.baseHeightAt(tr.x, tr.z), bt = map.baseHeightAt(x, z);
          const hereBlock = Math.max(0, hereInfo.surface - bh);
          const thereBlock = Math.max(0, there.surface - bt);
          if (thereBlock - hereBlock > 0.55) return true;
        } else if (hereInfo && there.surface - hereInfo.surface > 0.55) return true;
        return false;
      }
      if (map.slopeAt(x, z) > 5.6) return true;
      return map.isBlocked(x, z);
    };

    if (blocked(nx, nz)) {
      // 沿墙滑行 + 左右试探，避免单位在拐角或窄口前原地卡死。
      let sidestep = null;
      for (const ang of [0.65, -0.65, 1.15, -1.15]) {
        const cs = Math.cos(ang), sn = Math.sin(ang);
        const sx = dirX * cs - dirZ * sn;
        const sz = dirX * sn + dirZ * cs;
        const px = tr.x + sx * step, pz = tr.z + sz * step;
        if (!blocked(px, pz)) { sidestep = { x: px, z: pz, dx: sx, dz: sz }; break; }
      }
      if (sidestep) {
        nx = sidestep.x; nz = sidestep.z; dirX = sidestep.dx; dirZ = sidestep.dz;
      } else if (!blocked(nx, tr.z)) {
        nz = tr.z;
      } else if (!blocked(tr.x, nz)) {
        nx = tr.x;
      } else {
        nx = tr.x; nz = tr.z;
        ai.stuck += dt;
        if (ai.stuck > 0.8) {
          ai.stuck = 0;
          const side = (e.id.charCodeAt(e.id.length - 1) % 2) ? 1 : -1;
          const p = world.pathService.findNearbyOpen(tr.x - dirZ * side * 2.5, tr.z + dirX * side * 2.5, 4);
          // 先尝试重新规划到原目标，失败再退化为侧移，避免在凹地/建筑角落永久卡住。
          const goal = ai.moveTarget || ai.pathGoal;
          if (goal) {
            if (!setMoveTarget(world, e, goal.x, goal.z, { costMode: 'safe' })) {
              setMoveTarget(world, e, p.x, p.z, { direct: true });
            }
          } else {
            setMoveTarget(world, e, p.x, p.z, { direct: true });
          }
        }
      }
    } else {
      ai.stuck = 0;
    }

    tr.x = clamp(nx, -world.mapService.half + 1, world.mapService.half - 1);
    tr.z = clamp(nz, -world.mapService.half + 1, world.mapService.half - 1);
    if (map.surfaceInfo) {
      const finClear = map.surfaceInfo(tr.x, tr.z).clear;
      ai.autoCrouch = finClear < 1.79 && finClear >= 0.99;
    }
    const groundY = world.mapService.getHeightAt(tr.x, tr.z);
    const finDepth = world.mapService.waterDepth(tr.x, tr.z);
    const finSwim = finDepth > (bodyProfile(e)?.standHeight || 1.8);
    ai.swimming = finSwim;
    // 游泳时脚离地、身体浮在水面附近：脚底约在水面下 1.45m（1.8m 身高头部露出水面）。
    const floatY = (finSwim && Number.isFinite(world.mapService.waterLevel))
      ? Math.max(groundY, world.mapService.waterLevel - 1.45)
      : groundY;
    // 轻微抬高，抵消低分辨率地形网格插值带来的“陷进地面”观感。
    tr.y = floatY + jumpY + (def.flight ? 2.0 + Math.sin(world.time * 2 + tr.x) * 0.12 : 0.05);
    tr.vx = dirX * speed;
    tr.vz = dirZ * speed;

    if (!ai.directControl && !looking) {
      if (ai.targetId) {
        const t = world.get(ai.targetId);
        const tt = t?.get('transform');
        if (tt) tr.yaw = turnToward(tr.yaw, yawTo(tt.x - tr.x, tt.z - tr.z), dt * 5);
        else tr.yaw = turnToward(tr.yaw, yawTo(dirX, dirZ), dt * 5);
      } else {
        tr.yaw = turnToward(tr.yaw, yawTo(dirX, dirZ), dt * 6);
      }
    }
  }
}

/** X 键观察：短暂转向鼠标方向，随后回到命令/目标决定的朝向。 */
function applyLookAt(world, ai, tr, dt) {
  if (!ai || ai.directControl) return false;
  if (ai.lookAtPending && world.time >= ai.lookAtPending.at) {
    ai.lookAt = { yaw: ai.lookAtPending.yaw, returnYaw: tr.yaw, until: world.time + 1.2 };
    ai.lookAtPending = null;
  }
  const look = ai.lookAt;
  if (!look) return false;
  if (world.time < look.until) {
    tr.yaw = turnToward(tr.yaw, look.yaw, dt * 10);
    return true;
  }
  tr.yaw = turnToward(tr.yaw, look.returnYaw, dt * 8);
  if (Math.abs(normAngle(tr.yaw - look.returnYaw)) < 0.03) ai.lookAt = null;
  return true;
}

function updateJump(ai, dt) {
  if (!ai) return 0;
  if (!ai.jumpY && !ai.jumpVel) return 0;
  ai.jumpVel = (ai.jumpVel || 0) - 18 * dt;
  ai.jumpY = (ai.jumpY || 0) + ai.jumpVel * dt;
  if (ai.jumpY <= 0) { ai.jumpY = 0; ai.jumpVel = 0; }
  return ai.jumpY;
}

function regenStamina(e, med, dt, sim) {
  if (!med) return;
  const ratio = med.stamina / 100;
  if (ratio < 1) med.stamina = Math.min(100, med.stamina + sim.staminaRegen * dt * (0.7 + (e.get('ai')?.stance === 'crouch' ? 0.5 : 0)));
}

function turnToward(cur, target, maxDelta) {
  const d = normAngle(target - cur);
  return cur + clamp(d, -maxDelta, maxDelta);
}
