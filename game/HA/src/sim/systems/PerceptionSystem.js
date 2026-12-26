import { angleDiff, dist2, yawTo } from '../../core/math.js';
import { activeWeapon, bodyProfile } from '../components/index.js';
import { barkIf } from '../Bark.js';
import { tierOf, wakeEntity } from './ActivationSystem.js';

const GRID_CELL = 64;
const hashOf = (id) => {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return Math.abs(h);
};

/**
 * 视觉：360°/5m、140°/150m、60°/400m、20°/1300m（需远程武器）。
 * 观察写入数据链；枪声/投掷物由 Combat/Projectile 系统补充。
 * 性能：按激活分级跳过休眠敌人；敌人 10~20Hz 错峰扫描；空间网格只查视野半径内候选。
 */
export function perceptionUpdate(world, dt) {
  const sim = world.config.sim;
  const env = world.session?.environment || {};
  const sand = env.sandstorm || 0;
  const units = world.query(e => e.get('vision') && e.get('transform') && e.get('team'));
  if (!units.length) { world.pruneDataLine(world.time, sim.dataLine.observationTTL); world.updateKnowledge(); return; }

  // 空间网格：每帧 O(N) 重建，后续每个观察者只遍历视野半径覆盖的格子。
  const grid = new Map();
  for (const u of units) {
    const tr = u.get('transform');
    const k = Math.floor(tr.x / GRID_CELL) + ',' + Math.floor(tr.z / GRID_CELL);
    let arr = grid.get(k);
    if (!arr) { arr = []; grid.set(k, arr); }
    arr.push(u);
  }
  const tick = world.tick;

  for (const u of units) {
    const vision = u.get('vision');
    const tr = u.get('transform');
    const team = u.get('team');
    const ai = u.get('ai');
    if (!tr || !team) continue;
    if (u.get('unit')?.dormant) continue;
    if (ai && (u.get('health')?.downed || u.get('health')?.empStun > 0)) continue;
    const tier = tierOf(u);
    if (tier === 'cold') continue;
    const isPlayer = team.faction === 'player';
    // 分帧错峰：玩家每 tick；活跃敌人 20Hz；温区敌人 5Hz。
    if (!isPlayer) {
      const period = tier === 'active' ? 2 : 8;
      if ((hashOf(u.id) % period) !== (tick % period)) continue;
    }

    // 扫描：无目标时缓慢转头
    if (ai && !ai.directControl && !ai.targetId && !ai.moveTarget) {
      vision.scanYaw = (vision.scanYaw || 0) + dt * 0.18;
      tr.yaw += Math.sin(vision.scanYaw) * dt * 0.35;
    }

    const ranges = effectiveRanges(world, u, sim.visionRanges, sand);
    const maxDist = ranges.maxDist;
    const linked = team.faction !== 'player' || world.squadHasLink(team.squadId);
    const c0x = Math.floor((tr.x - maxDist) / GRID_CELL), c1x = Math.floor((tr.x + maxDist) / GRID_CELL);
    const c0z = Math.floor((tr.z - maxDist) / GRID_CELL), c1z = Math.floor((tr.z + maxDist) / GRID_CELL);
    let saw = false;
    for (let gx = c0x; gx <= c1x; gx++) {
      for (let gz = c0z; gz <= c1z; gz++) {
        const bucket = grid.get(gx + ',' + gz);
        if (!bucket) continue;
        for (const o of bucket) {
          if (o === u) continue;
          const ot = o.get('team');
          if (!ot || ot.faction === team.faction) continue;
          if (ot.faction === 'neutral') continue;
          const otr = o.get('transform');
          if (!otr) continue;
          const d = dist2(tr.x, tr.z, otr.x, otr.z);
          if (d > maxDist) continue;
          if (!inAnyCone(tr, otr, d, ranges)) continue;
          if (!los(world, u, o)) continue;

          const obs = {
            source: u.id, sourceFaction: team.faction,
            target: o.id, targetType: o.get('unit')?.type || ot.role,
            position: { x: otr.x, y: otr.y, z: otr.z },
            yaw: otr.yaw, type: 'enemy', timestamp: world.time, confidence: 1
          };
          if (linked) world.addObservation(obs);
          if (team.faction === 'player' && linked) {
            const pk = world.playerKnowledge.get(o.id);
            if (!pk || pk.time < world.time - 3) barkIf(world, u, 'contact', 14, { x: otr.x, z: otr.z, target: o.get('unit')?.def?.label });
            world.playerKnowledge.set(o.id, {
              time: world.time, x: otr.x, y: otr.y, z: otr.z,
              type: o.get('unit')?.type || '?', confidence: 1
            });
          }
          if (ai) {
            ai.alert = Math.max(ai.alert, 1);
            ai.suspectedPos = { x: otr.x, z: otr.z };
            if (!ai.targetId || !world.get(ai.targetId)?.alive) {
              ai.targetId = o.id;
              ai.targetPos = { x: otr.x, z: otr.z };
              ai.targetSeenAt = world.time;
              ai.targetVisible = true;
            }
          }
          saw = true;
        }
      }
    }
    if (ai) {
      if (saw) ai.alert = 1;
      else ai.alert = Math.max(0, ai.alert - dt * 0.05);
    }
  }

  world.pruneDataLine(world.time, sim.dataLine.observationTTL);
  world.updateKnowledge();
}

export function effectiveRanges(world, u, ranges, sand) {
  const out = [];
  let maxDist = 5;
  const aw = activeWeapon(u);
  const hasRangedWeapon = !!aw && !aw.def?.builtin && (aw.def?.range || 0) >= 300;
  const env = world.session?.environment || {};
  const visMul = 1 - (sand || 0) * (world.config.sim.environment.sandstormVisionMul || 0.55);
  const nightMul = env.night ? 0.8 : 1;
  const isPlayer = u.get('team')?.faction === 'player';
  const ai = u.get('ai');
  const rankVisionMul = isPlayer && ai?.rank
    ? 1 + ai.rank * (world.config.economy?.cloneXp?.rankVisionPerLevel ?? 0.03)
    : 1;
  for (const r of ranges) {
    if ((r.requireSniper || r.requireRangedWeapon) && !hasRangedWeapon) continue;
    const distance = r.distance * visMul * nightMul * rankVisionMul;
    out.push({ angleDeg: r.angleDeg, distance });
    maxDist = Math.max(maxDist, distance);
  }
  return { ranges: out, maxDist };
}

function inAnyCone(tr, otr, d, ranges) {
  for (const r of ranges.ranges) {
    if (d > r.distance) continue;
    if (r.angleDeg >= 360) return true;
    const ang = yawTo(otr.x - tr.x, otr.z - tr.z);
    if (angleDiff(ang, tr.yaw) <= r.angleDeg * Math.PI / 360) return true;
  }
  return false;
}

/** 视野锥 + 遮挡检测；敌人目标获取必须经过这里，不能穿墙/超视距发现。 */
export function canSeeEntity(world, observer, target) {
  if (!observer || !target || !observer.alive || !target.alive) return false;
  const tr = observer.get('transform');
  const tt = target.get('transform');
  if (!tr || !tt) return false;
  const team = observer.get('team');
  const tteam = target.get('team');
  if (!team || !tteam || team.faction === tteam.faction || tteam.faction === 'neutral') return false;
  const env = world.session?.environment || {};
  const ranges = effectiveRanges(world, observer, world.config.sim.visionRanges, env.sandstorm || 0);
  const d = dist2(tr.x, tr.z, tt.x, tt.z);
  if (d > ranges.maxDist) return false;
  if (!inAnyCone(tr, tt, d, ranges)) return false;
  return los(world, observer, target);
}

export function los(world, a, b) {
  const at = a.get('transform'), bt = b.get('transform');
  if (!at || !bt) return false;
  return world.mapService.losCached(
    at.x, at.y + bodyProfile(a).eye, at.z,
    bt.x, bt.y + bodyProfile(b).eye, bt.z
  );
}

export function emitGunshot(world, shooter, weaponDef) {
  const st = shooter.get('transform');
  const team = shooter.get('team');
  if (!st || !team) return;
  const hearing = world.config.sim.hearing;
  const env = world.session?.environment || {};
  const radius = (env.sandstorm > 0.4 ? hearing.suppressedGunshotRadius : hearing.gunshotRadius);
  for (const listener of world.query(e => e.get('team') && e.get('team').faction !== team.faction)) {
    const lt = listener.get('transform');
    if (!lt) continue;
    const d = dist2(st.x, st.z, lt.x, lt.z);
    if (d > radius) continue;
    wakeEntity(world, listener, 12, 'warm');
    const ai = listener.get('ai');
    // 连射时同一监听者 0.3s 内只记录一次枪声观察/惊动，避免 dataLine 被每秒几十条重复条目灌满。
    if (ai && world.time - (ai._lastGunshotAt || -999) < 0.3) continue;
    if (ai) ai._lastGunshotAt = world.time;
    const err = d * hearing.positionErrorRatio;
    const obs = {
      source: listener.id, sourceFaction: listener.get('team').faction,
      target: shooter.id, targetType: 'gunshot',
      position: { x: st.x + (world.rng.next() - 0.5) * err, y: st.y, z: st.z + (world.rng.next() - 0.5) * err },
      type: 'gunshot', weaponClass: weaponDef?.class || 'gun',
      timestamp: world.time, confidence: Math.max(0.25, 1 - d / radius)
    };
    world.addObservation(obs);
    if (ai) {
      ai.alert = Math.max(ai.alert, 0.6);
      if (!ai.suspectedPos) ai.suspectedPos = { x: obs.position.x, z: obs.position.z };
      if (!ai.targetId && listener.get('team').faction !== 'player') {
        ai.investigate = { x: obs.position.x, z: obs.position.z, until: world.time + 8 };
      }
    }
    if (listener.get('team').faction === 'player') {
      const pk = world.playerKnowledge.get(shooter.id);
      if (!pk || pk.time < world.time - 2) {
        world.playerKnowledge.set(shooter.id, {
          time: world.time, x: obs.position.x, y: st.y, z: obs.position.z,
          type: '枪声', confidence: obs.confidence, sound: true
        });
      }
    }
  }
}

export function emitExplosionObservation(world, x, y, z, ownerFaction) {
  const hearing = world.config.sim.hearing;
  for (const listener of world.query(e => e.get('team') && e.get('team').faction !== ownerFaction)) {
    const lt = listener.get('transform');
    if (!lt) continue;
    const d = dist2(x, z, lt.x, lt.z);
    if (d > hearing.explosionRadius) continue;
    wakeEntity(world, listener, 10, 'warm');
    const ai = listener.get('ai');
    if (ai) {
      ai.alert = 1;
      ai.suspectedPos = { x, z };
      ai.suppression = Math.min(100, ai.suppression + 15);
    }
    if (listener.get('team').faction === 'player') {
      world.eventBus.emit('notify', { text: '远处传来爆炸声', kind: 'warn' });
    }
  }
}