import { clamp, dist2, yawTo, normAngle } from '../../core/math.js';
import { encumbrance, bodyProfile, COLLIDER_DEFAULTS } from '../components/index.js';
import { tierOf } from './ActivationSystem.js';

/** 统一胶囊运动参数：重力 18m/s²、跳跃高 1.2m（v0≈6.57m/s）、蹲跳约 0.6m、无摔落伤害。 */
export const GRAVITY = 18;
export const JUMP_HEIGHT = 1.2;
export const JUMP_SPEED = Math.sqrt(2 * GRAVITY * JUMP_HEIGHT);
/** 游泳时脚底位于水面下 1.05m（1.8m 身高：肩膀/头露出水面，比之前更高）。 */
export const SWIM_FLOAT_DEPTH = 1.05;
/** 自动上台阶高度（1 个 0.5m 方块）。 */
export const STEP_MAX = 0.56;

export function setMoveTarget(world, entity, x, z, opts = {}) {
  const tr = entity.get('transform');
  const ai = entity.get('ai');
  const def = entity.get('unit')?.def;
  if (!tr || !ai || !def) return;
  if (entity.get('unit')?.dormant) return false;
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
  // 长距离（>70m）不逐 0.35m 采样整条直线（那样要上千次地形采样），改由窗口 A* 分段推进。
  const straightDist = Math.hypot(goal.x - tr.x, goal.z - tr.z);
  if (straightDist <= 70 && world.pathService.lineWalkable(tr.x, tr.z, goal.x, goal.z, { avoidWater: opts.costMode === 'safe', knowledgeKey })) {
    return apply([{ x: goal.x, z: goal.z }]);
  }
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
  const map = world.mapService;
  const all = world.query(e => e.get('transform') && e.get('unit'));
  const units = [];
  for (const e of all) {
    if (e.get('team')?.faction !== 'player' && tierOf(e) === 'cold') {
      const tr = e.get('transform');
      if (tr) { tr.vx = 0; tr.vz = 0; tr.vy = 0; }
      const ai = e.get('ai');
      if (ai) { ai.jumpVel = 0; ai.jumpY = 0; ai.swimming = false; ai.grounded = true; }
      continue;
    }
    units.push(e);
  }
  for (const e of units) updateUnitMovement(world, e, dt, sim, map);
  // 单位间软碰撞：胶囊-胶囊水平轻推分离，不硬阻挡（窄门/挤在一起可慢慢通过）。
  softSeparateUnits(world, units, dt, map);
}

function updateUnitMovement(world, e, dt, sim, map) {
  const tr = e.get('transform');
  const ai = e.get('ai');
  const unit = e.get('unit');
  const def = unit?.def;
  const health = e.get('health');
  const med = e.get('medical');
  if (!tr || !def) return;

  // 休眠（投放选点/降落动画中）：不移动、不参与物理/感知，直到落地显形。
  if (unit.dormant) {
    tr.vx = 0; tr.vz = 0; tr.vy = 0;
    if (ai) { ai.jumpVel = 0; ai.jumpY = 0; ai.swimming = false; ai.grounded = true; }
    return;
  }
  if (ai && ai.vy === undefined) ai.vy = 0;
  if (ai && ai.grounded === undefined) ai.grounded = true;

  const looking = applyLookAt(world, ai, tr, dt);
  // 视野扫过 → 写入本队伍知识层的 tile 记忆（按 knowledgeKey 节流：每队 0.7s 最多一次，避免整队同帧重复计算 tile）。
  if (ai && !ai.directControl && map.surfaceInfo && world.pathService?.noteVision && world.time >= (ai.nextObserveAt || 0)) {
    const team = e.get('team');
    const kkey = ai.knowledgeKey || (team ? `${team.faction}:${team.squadId || team.role || 'x'}` : null);
    ai.knowledgeKey = kkey;
    if (kkey) {
      world._visionNoteAt = world._visionNoteAt || {};
      if (world.time >= (world._visionNoteAt[kkey] || 0)) {
        world._visionNoteAt[kkey] = world.time + 0.7;
        world.pathService.noteVision(kkey, tr.x, tr.z, 22);
      }
    }
    ai.nextObserveAt = world.time + 0.9 + (e.id.charCodeAt(e.id.length - 1) % 5) * 0.05;
  }

  if (!ai || health?.downed || health?.empStun > 0 || ai.treating) {
    tr.vx = 0; tr.vz = 0;
    if (!ai) return;
    if (health?.downed) {
      ai.grounded = true; ai.vy = 0; ai.jumpY = 0; ai.jumpVel = 0;
      tr.y = world.mapService.getHeightAt(tr.x, tr.z) + 0.05;
    } else {
      updateVertical(world, e, ai, tr, map, dt, def);
    }
    return;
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
          setMoveTarget(world, e, goal.x, goal.z, { costMode: ai.travelCost || 'safe', knowledgeKey: ai.knowledgeKey });
          return;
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

  // 自动下蹲：脚下净空 0.99~1.79m（2~3 块矮洞）自动蹲下。
  autoCrouchAt(map, ai, tr.x, tr.z);

  if (!wantsMove) {
    tr.vx *= 0.6; tr.vz *= 0.6;
    tr.vx = Math.abs(tr.vx) < 0.02 ? 0 : tr.vx;
    tr.vz = Math.abs(tr.vz) < 0.02 ? 0 : tr.vz;
    if (!ai.directControl && !looking && ai.targetId) {
      const t = world.get(ai.targetId);
      const tt = t?.get('transform');
      if (tt) tr.yaw = turnToward(tr.yaw, yawTo(tt.x - tr.x, tt.z - tr.z), dt * 4);
    }
    updateVertical(world, e, ai, tr, map, dt, def);
    regenStamina(e, med, dt, sim);
    return;
  }

  const len = Math.hypot(dirX, dirZ);
  if (len > 0.001) { dirX /= len; dirZ /= len; }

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
  const body = bodyProfile(e);
  const standHeight = body.standHeight || COLLIDER_DEFAULTS.standHeight;
  const depth = map.waterDepth(tr.x, tr.z);
  const swimming = depth > standHeight; // 水深超过身高：脚不沾地，改为游泳
  ai.swimming = swimming;
  if (swimming) speed *= 0.5;                 // 游泳 ≈ 步行一半
  else if (depth > 0.15) speed *= 0.85;       // 浅水：略慢但明显快于游泳
  if (map.isRoad(tr.x, tr.z)) speed *= 1.12;
  if (map.isField(tr.x, tr.z)) speed *= 0.88;
  if (map.isSwamp(tr.x, tr.z)) speed *= 0.62;
  const slope = map.slopeAt(tr.x, tr.z);
  speed *= Math.max(0.2, 1 - Math.min(0.8, slope * Math.max(sim.slopeSlow, 0.28))); // 陡坡（≤80°）可缓慢攀爬
  const env = world.session?.environment || {};
  if ((env.sandstorm || 0) > 0.4) speed *= 0.88;
  if (sprint && med && med.stamina > 5) { speed *= 1.65; med.stamina = Math.max(0, med.stamina - sim.sprintCost * dt); }
  else regenStamina(e, med, dt, sim);

  // —— 水平胶囊碰撞 ——
  const step = speed * dt;
  let nx = tr.x + dirX * step;
  let nz = tr.z + dirZ * step;
  const groundedNow = ai.grounded !== false && !ai.swimming;
  // 胶囊可跨越的高度：落地时允许自动上 0.5m 台阶；空中需脚底已经高于该表面。
  const climbAllow = groundedNow ? STEP_MAX : 0.25;
  const blocked = (x, z) => {
    if (!map.inBounds(x, z)) return true;
    if (def.flight) return false;
    if (map.surfaceInfo) {
      const there = map.surfaceInfo(x, z);
      // 矮洞至少 2 块高（0.99m，蹲行可通过）；更矮的完全堵死。
      if ((there.clear ?? Infinity) < 0.99) return true;
      // 地形 >80° 不可通行（≤80° 可缓慢爬）。
      if (map.slopeAt && map.slopeAt(x, z) > 5.6) return true;
      if (there.surface > tr.y + climbAllow) return true;
      return false;
    }
    if (map.slopeAt && map.slopeAt(x, z) > 5.6) return true;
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

  tr.x = clamp(nx, -map.half + 1, map.half - 1);
  tr.z = clamp(nz, -map.half + 1, map.half - 1);
  autoCrouchAt(map, ai, tr.x, tr.z);
  tr.vx = dirX * speed;
  tr.vz = dirZ * speed;

  // —— 垂直统一物理：重力/跳跃/支撑/游泳浮力（无摔落伤害） ——
  updateVertical(world, e, ai, tr, map, dt, def);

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

function autoCrouchAt(map, ai, x, z) {
  if (!ai || !map.surfaceInfo) return;
  const clear = map.surfaceInfo(x, z).clear;
  ai.autoCrouch = clear < 1.79 && clear >= 0.99;
}

/** 垂直方向：脚底 y 不再直接贴地，而是受重力/支撑/头顶净空/游泳浮力共同控制。 */
function updateVertical(world, e, ai, tr, map, dt, def) {
  const body = bodyProfile(e);
  const standH = body.standHeight || COLLIDER_DEFAULTS.standHeight;
  const crouchH = body.crouchHeight || COLLIDER_DEFAULTS.crouchHeight;
  const crouched = ai.stance === 'crouch' || !!ai.autoCrouch;
  const bodyH = crouched ? crouchH : standH;
  const support = map.getHeightAt(tr.x, tr.z);
  const depth = map.waterDepth(tr.x, tr.z);
  const swimming = depth > standH;
  ai.swimming = swimming;

  if (def.flight) {
    ai.grounded = false; ai.vy = 0; ai.jumpY = 0; ai.jumpVel = 0;
    tr.y = support + 2.0 + Math.sin(world.time * 2 + tr.x) * 0.12;
    return;
  }

  if (swimming) {
    // 深水：浮在水面附近（脚底约水面下 1.05m），不吸附地面、不跳跃。
    const target = Number.isFinite(map.waterLevel) ? Math.max(support, map.waterLevel - SWIM_FLOAT_DEPTH) : support;
    const k = Math.min(1, dt * 6);
    tr.y += (target - tr.y) * k;
    ai.vy = 0; ai.grounded = false; ai.jumpY = 0; ai.jumpVel = 0;
    return;
  }

  if (ai.grounded === undefined) ai.grounded = true;
  // 跳跃请求由输入层写 ai.jumpVel：站跳 1.2m；蹲姿约 0.6m。
  if ((ai.jumpVel || 0) > 0.1 && ai.grounded) {
    const v0 = crouched ? JUMP_SPEED * 0.71 : JUMP_SPEED;
    ai.vy = Math.min(ai.jumpVel, v0);
    ai.jumpVel = 0;
    ai.grounded = false;
    ai.jumpY = 0.02;
  }

  if (ai.grounded) {
    const diff = support - tr.y;
    if (support < tr.y - STEP_MAX) {
      // 支撑面突然下降（走出高台 / 方块被炸毁）→ 转为自由下落
      ai.grounded = false;
      ai.vy = 0;
    } else if (Math.abs(diff) <= STEP_MAX + 0.08) {
      // 上台阶 / 下台阶 / 斜坡贴合（≤0.56m）
      tr.y = support + 0.05;
      ai.vy = 0; ai.jumpY = 0;
    } else {
      // 自身高于支撑但不足滞空阈值（极少见）：缓慢贴近
      tr.y = Math.max(support + 0.05, tr.y - 4 * dt);
      ai.vy = 0; ai.jumpY = 0;
    }
  }

  if (!ai.grounded) {
    ai.vy = (ai.vy || 0) - GRAVITY * dt;
    let ny = tr.y + ai.vy * dt;
    // 头顶碰撞：上升时被上方方块挡住
    const info = map.surfaceInfo ? map.surfaceInfo(tr.x, tr.z) : null;
    if (info && Number.isFinite(info.clear) && ai.vy > 0) {
      const ceiling = info.surface + info.clear;
      if (ny + bodyH > ceiling) { ny = Math.max(tr.y, ceiling - bodyH); ai.vy = 0; }
    }
    const surf = map.getHeightAt(tr.x, tr.z);
    if (ny <= surf + 0.02 && ai.vy <= 0) {
      tr.y = surf + 0.05;
      ai.vy = 0; ai.grounded = true; ai.jumpY = 0;
    } else {
      tr.y = ny;
      ai.jumpY = Math.max(0.02, tr.y - surf);
    }
  }
}

/** 软碰撞：所有存活单位胶囊之间每帧水平轻推分离（不硬阻挡、不阻止队友穿过窄门），高处/低处不互推。 */
function softSeparateUnits(world, units, dt, map) {
  const live = [];
  for (const e of units) {
    if (!e.alive) continue;
    const u = e.get('unit');
    if (!u || u.dormant || u.def?.flight) continue;
    if (e.get('health')?.downed) continue;
    live.push(e);
  }
  if (live.length < 2) return;
  const k = Math.min(1, dt * 10);
  for (let i = 0; i < live.length; i++) {
    const a = live[i], ta = a.get('transform'), pa = bodyProfile(a);
    for (let j = i + 1; j < live.length; j++) {
      const b = live[j], tb = b.get('transform'), pb = bodyProfile(b);
      const minD = Math.max(0.5, (pa.radius || COLLIDER_DEFAULTS.radius) + (pb.radius || COLLIDER_DEFAULTS.radius) + 0.14);
      const dx = ta.x - tb.x, dz = ta.z - tb.z;
      const d2v = dx * dx + dz * dz;
      if (d2v >= minD * minD) continue;
      // 一个在高台/一个在下方不互推
      const sa = map.getHeightAt(ta.x, ta.z), sb = map.getHeightAt(tb.x, tb.z);
      if (Math.abs(sa - sb) > 1.2) continue;
      let d = Math.sqrt(d2v), nx, nz;
      if (d < 1e-4) {
        const ang = ((i * 73 + j * 37) % 360) * Math.PI / 180;
        nx = Math.cos(ang); nz = Math.sin(ang); d = 0.001;
      } else {
        nx = dx / d; nz = dz / d;
      }
      const push = (minD - d) * 0.5 * k;
      const ax = ta.x + nx * push, az = ta.z + nz * push;
      if (map.inBounds(ax, az) && !map.isBlocked(ax, az)) { ta.x = ax; ta.z = az; }
      const bx = tb.x - nx * push, bz = tb.z - nz * push;
      if (map.inBounds(bx, bz) && !map.isBlocked(bx, bz)) { tb.x = bx; tb.z = bz; }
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

function regenStamina(e, med, dt, sim) {
  if (!med) return;
  const ratio = med.stamina / 100;
  if (ratio < 1) med.stamina = Math.min(100, med.stamina + sim.staminaRegen * dt * (0.7 + (e.get('ai')?.stance === 'crouch' ? 0.5 : 0)));
}

function turnToward(cur, target, maxDelta) {
  const d = normAngle(target - cur);
  return cur + clamp(d, -maxDelta, maxDelta);
}