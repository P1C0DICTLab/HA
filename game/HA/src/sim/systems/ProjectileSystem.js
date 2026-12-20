import { dist2, clamp } from '../../core/math.js';
import { explode } from './ExplosionSystem.js';
import { barkIf } from '../Bark.js';

export function spawnProjectile(world, opts) {
  const p = {
    id: 'PR' + (++world._nextId),
    kind: opts.kind || 'grenade',
    x: opts.x, y: opts.y, z: opts.z,
    vx: 0, vy: 0, vz: 0,
    targetX: opts.targetX, targetY: opts.targetY, targetZ: opts.targetZ,
    blast: opts.blast,
    ownerId: opts.owner?.id || null,
    ownerFaction: opts.owner?.get('team')?.faction || opts.faction || 'neutral',
    color: opts.color || 0xffcf6a,
    fuse: opts.fuse ?? (opts.blast?.delay ?? 3),
    speed: opts.speed || 20,
    life: opts.life || 8,
    trail: opts.trail !== false,
    gravity: opts.gravity ?? 9.8,
    kindFire: opts.fire || opts.blast?.fire
  };
  const dx = (opts.targetX ?? p.x) - p.x;
  const dz = (opts.targetZ ?? p.z) - p.z;
  const dh = Math.hypot(dx, dz);
  if (p.kind === 'grenade' || p.kind === 'thrown') {
    const speed = opts.speed || 18;
    const t = Math.max(0.35, dh / speed);
    p.vx = dx / t;
    p.vz = dz / t;
    p.vy = (opts.targetY - p.y) / t + 0.5 * p.gravity * t;
    p.fuse = opts.fuse ?? (opts.blast?.delay ?? 3);
  } else if (p.kind === 'rocket') {
    const speed = opts.speed || 55;
    const dy = (opts.targetY ?? p.y) - p.y;
    const len = Math.max(0.001, Math.hypot(dx, dy, dz));
    p.vx = dx / len * speed; p.vy = dy / len * speed; p.vz = dz / len * speed;
    p.fuse = 6;
  } else {
    p.vx = dx / Math.max(0.1, dh) * p.speed;
    p.vz = dz / Math.max(0.1, dh) * p.speed;
  }
  world.projectiles.push(p);
  return p;
}

export function projectileUpdate(world, dt) {
  for (let i = world.projectiles.length - 1; i >= 0; i--) {
    const p = world.projectiles[i];
    p.life -= dt;
    if (p.life <= 0) { world.projectiles.splice(i, 1); continue; }
    const map = world.mapService;
    const ground = map.getHeightAt(p.x, p.z);

    if (p.kind === 'grenade' || p.kind === 'thrown') {
      p.vy -= p.gravity * dt;
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      const g = map.getHeightAt(p.x, p.z);
      if (p.y <= g + 0.15) {
        p.y = g + 0.15;
        p.vy = Math.abs(p.vy) * 0.32;
        p.vx *= 0.55; p.vz *= 0.55;
        if (p.vy < 0.5) p.vy = 0;
      }
      p.fuse -= dt;
      if (p.fuse <= 0) {
        explode(world, p.x, p.y, p.z, p.blast, world.get(p.ownerId));
        world.projectiles.splice(i, 1);
      }
    } else if (p.kind === 'rocket') {
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      const hit = map.isSolidAt(p.x, p.y, p.z) || p.y <= ground + 0.2 ||
        (p.targetX !== undefined && dist2(p.x, p.z, p.targetX, p.targetZ) < 1.6);
      if (hit) {
        explode(world, p.x, Math.max(p.y, ground + 0.2), p.z, p.blast, world.get(p.ownerId));
        world.projectiles.splice(i, 1);
      }
    } else if (p.kind === 'artillery') {
      p.y += p.vy * dt;
      if (p.y <= ground + 0.4) {
        explode(world, p.x, ground + 0.4, p.z, p.blast, world.get(p.ownerId));
        world.projectiles.splice(i, 1);
      }
    } else {
      p.x += p.vx * dt; p.z += p.vz * dt;
      if (p.fuse !== undefined) p.fuse -= dt;
      if (p.fuse !== undefined && p.fuse <= 0) {
        explode(world, p.x, p.y, p.z, p.blast, world.get(p.ownerId));
        world.projectiles.splice(i, 1);
      }
    }
  }
}

export function throwExplosive(world, entity, itemName, tx, tz) {
  const inv = entity.get('inventory');
  const tr = entity.get('transform');
  const def = world.config.explosives[itemName];
  if (!inv || !tr || !def) return { ok: false, reason: '没有该爆炸物' };
  if ((inv.items[itemName] || 0) <= 0) return { ok: false, reason: `没有${itemName}` };
  const d = dist2(tr.x, tr.z, tx, tz);
  if (d > (def.throwRange || 30)) return { ok: false, reason: '超出投掷距离' };
  inv.items[itemName]--;
  if (inv.items[itemName] <= 0) delete inv.items[itemName];
  const ownerFaction = entity.get('team').faction;
  spawnProjectile(world, {
    kind: def.fire ? 'grenade' : 'grenade',
    x: tr.x + Math.sin(tr.yaw) * 0.5, y: tr.y + 1.4, z: tr.z + Math.cos(tr.yaw) * 0.5,
    targetX: tx, targetY: world.mapService.getHeightAt(tx, tz) + 0.2, targetZ: tz,
    blast: { ...def, damageType: def.damageType }, owner: entity,
    speed: 18, fuse: Math.max(0.8, def.delay || 0), life: Math.max(8, (def.delay || 0) + 3),
    color: def.color === '#7ad4ff' ? 0x7ad4ff : 0xffcf6a
  });
  for (const e of world.query(q => q.get('team')?.faction !== ownerFaction)) {
    const et = e.get('transform');
    if (!et || dist2(et.x, et.z, tx, tz) >= 18) continue;
    world.addObservation({
      source: e.id, sourceFaction: e.get('team').faction,
      target: null, targetType: 'thrown',
      position: { x: tx, y: world.mapService.getHeightAt(tx, tz), z: tz },
      type: 'thrown', timestamp: world.time, confidence: 1
    });
    const ai = e.get('ai');
    if (ai) { ai.alert = Math.max(ai.alert, 0.8); ai.suspectedPos = { x: tx, z: tz }; }
    barkIf(world, e, 'grenade', 6, { x: tx, z: tz });
    if (e.get('team').faction === 'player') world.notify('发现敌方投掷物！', 'warn');
  }
  return { ok: true };
}
