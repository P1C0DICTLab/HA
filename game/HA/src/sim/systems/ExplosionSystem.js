import { dist2, clamp } from '../../core/math.js';
import { applyDamage, applySuppression } from '../Damage.js';
import { emitExplosionObservation } from './PerceptionSystem.js';

/**
 * 冲击波：max(0, damage * (1/ceil(d))^2 + R)
 * EMP：  max(0, damage * (1/ceil(d))^4 + R)
 */
export function explosionDamage(blast, distance) {
  const d = Math.max(1, Math.ceil(distance));
  const exp = blast.damageType === 'emp' || blast.emp ? 4 : 2;
  const raw = blast.damage * Math.pow(1 / d, exp) + (blast.R || 0);
  return Math.max(0, raw);
}

export function explode(world, x, y, z, blast, owner = null) {
  if (!blast) return;
  const radius = blast.radius || 12;
  const ownerFaction = owner?.get('team')?.faction || blast.faction || 'neutral';
  world.stats.explosions = (world.stats.explosions || 0) + 1;
  const affected = [];
  for (const e of world.query(e => e.get('health') && e.get('transform'))) {
    const tr = e.get('transform');
    const d = Math.hypot(tr.x - x, (tr.y + 1.0) - y, tr.z - z);
    if (d > radius * 1.6) continue;
    const dmg = explosionDamage(blast, d);
    if (dmg > 0) {
      const res = applyDamage(world, e, dmg, blast.damageType || 'impact', owner, {
        preferCenter: true
      });
      affected.push({ entity: e, damage: res.damage, killed: res.killed });
    }
    const supp = (blast.suppression || 30) * clamp(1 - d / (radius * 2), 0.15, 1);
    applySuppression(world, e, supp);
  }

  // 统一破坏管线 ① 弹坑：地形（OffsetStore）+ 局部地形网格刷新
  if (world.mapService?.offsets && (blast.damage || 0) >= 1000) {
    const depth = clamp((blast.damage || 1000) / 4000, 0.25, 3.2);
    world.mapService.offsets.addCrater(x, z, radius * 0.55, depth);
    world.pathService?.refreshArea?.(x, z, radius * 0.7 + 4);
  }
  // 统一破坏管线 ② 0.5m 方块：球形扣血、删块、联动附着装饰、寻路 tile 标脏
  if (world.mapService?.blocks) {
    const blocks = world.mapService.blocks;
    const destroyed = blocks.damageSphere(x, y, z, radius, (blast.damage || 1000) * 0.18);
    for (const f of destroyed) {
      f.destroyed = true;
      world.pathService?.removeFeature?.(f);
    }
    world.pathService?.refreshArea?.(x, z, radius + 2);
    // 统一破坏管线 ③④⑤：草/树清场、可破坏实体（返回舱）/附着物回调；过渡期 feature 同步走同一管线
    world.onExplosionTerrain?.({ x, y, z, radius, blast, removed: blocks.lastDamage?.removed || [], destroyedFeatures: destroyed });
    if (world.session?.deployables?.length && world.damageDeployables) world.damageDeployables(x, y, z, radius, blast);
  }

  world.addEffect({
    kind: 'explosion', x, y, z, radius,
    color: blast.color || (blast.damageType === 'emp' ? 0x7ad4ff : 0xffa04a),
    life: 0.9
  });
  world.eventBus.emit('explosion', { x, y, z, radius, blast, owner, affected });
  emitExplosionObservation(world, x, y, z, ownerFaction);
  world.eventBus.emit('screenShake', { power: Math.min(1.4, (blast.damage || 1000) / 8000), x, z });
  if (blast.fire) {
    world.fireZones.push({
      x, z, radius: blast.radius || 6, until: world.time + blast.fire.duration,
      interval: blast.fire.interval, tickDamage: blast.fire.tickDamage,
      nextTick: world.time, ownerFaction
    });
  }
}

export function explosionUpdate(world, dt) {
  // 燃烧区域
  for (let i = world.fireZones.length - 1; i >= 0; i--) {
    const fz = world.fireZones[i];
    if (world.time >= fz.until) { world.fireZones.splice(i, 1); continue; }
    if (world.time >= fz.nextTick) {
      fz.nextTick = world.time + fz.interval;
      for (const e of world.query(e => e.get('health') && e.get('transform'))) {
        const tr = e.get('transform');
        if (dist2(tr.x, tr.z, fz.x, fz.z) <= fz.radius) {
          applyDamage(world, e, fz.tickDamage, 'burn', null, { preferCenter: true });
          applySuppression(world, e, 4);
        }
      }
      world.addEffect({ kind: 'fire', x: fz.x, y: world.mapService.getHeightAt(fz.x, fz.z) + 0.4, z: fz.z, radius: fz.radius, life: 0.5 });
    }
  }

  // 火炮任务
  for (let i = world.artillery.missions.length - 1; i >= 0; i--) {
    const m = world.artillery.missions[i];
    m.delay -= dt;
    if (m.delay <= 0) {
      m.shells--;
      const ang = world.rng.range(0, Math.PI * 2);
      const r = world.rng.range(0, m.spread || 15);
      const tx = m.x + Math.cos(ang) * r, tz = m.z + Math.sin(ang) * r;
      world.projectiles.push({
        kind: 'artillery', x: tx, y: world.mapService.getHeightAt(tx, tz) + 140, z: tz,
        vx: 0, vy: -90, vz: 0, blast: m.blast, ownerId: m.ownerId || null,
        ownerFaction: m.faction || 'player', life: 10, fuse: 10, trail: false
      });
      m.delay = m.interval || 0.7;
      if (m.shells <= 0) world.artillery.missions.splice(i, 1);
    }
  }
}
