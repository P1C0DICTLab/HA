import { angleDiff, dist2, yawTo } from '../../core/math.js';
import { activeWeapon, bodyProfile } from '../components/index.js';
import { barkIf } from '../Bark.js';

/**
 * 视觉：360°/5m、140°/150m、60°/400m、20°/1300m（需远程武器）。
 * 观察写入数据链；枪声/投掷物由 Combat/Projectile 系统补充。
 */
export function perceptionUpdate(world, dt) {
  const sim = world.config.sim;
  const env = world.session?.environment || {};
  const sand = env.sandstorm || 0;
  const units = world.query(e => e.get('vision') && e.get('transform') && e.get('team'));
  const enemies = units.filter(e => e.get('team').faction !== 'player');
  const players = units.filter(e => e.get('team').faction === 'player');
  const all = units;

  for (const u of all) {
    const vision = u.get('vision');
    const tr = u.get('transform');
    const team = u.get('team');
    const ai = u.get('ai');
    if (!tr || !team) continue;
    if (ai && (u.get('health')?.downed || u.get('health')?.empStun > 0)) continue;

    // 扫描：无目标时缓慢转头
    if (ai && !ai.directControl && !ai.targetId && !ai.moveTarget) {
      vision.scanYaw = (vision.scanYaw || 0) + dt * 0.18;
      tr.yaw += Math.sin(vision.scanYaw) * dt * 0.35;
    }

    const ranges = effectiveRanges(world, u, sim.visionRanges, sand);
    // 失联小队不向母舰回传实时位置与视野；成员仍可自主观察/交战。
    const linked = team.faction !== 'player' || world.squadHasLink(team.squadId);
    let saw = false;
    for (const o of all) {
      if (o === u) continue;
      const ot = o.get('team');
      if (!ot || ot.faction === team.faction) continue;
      if (ot.faction === 'neutral') continue;
      const otr = o.get('transform');
      if (!otr) continue;
      const d = dist2(tr.x, tr.z, otr.x, otr.z);
      if (d > ranges.maxDist) continue;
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
  for (const r of ranges) {
    if ((r.requireSniper || r.requireRangedWeapon) && !hasRangedWeapon) continue;
    const distance = r.distance * visMul * nightMul;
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
    const err = d * hearing.positionErrorRatio;
    const obs = {
      source: listener.id, sourceFaction: listener.get('team').faction,
      target: shooter.id, targetType: 'gunshot',
      position: { x: st.x + (world.rng.next() - 0.5) * err, y: st.y, z: st.z + (world.rng.next() - 0.5) * err },
      type: 'gunshot', weaponClass: weaponDef?.class || 'gun',
      timestamp: world.time, confidence: Math.max(0.25, 1 - d / radius)
    };
    world.addObservation(obs);
    const ai = listener.get('ai');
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
