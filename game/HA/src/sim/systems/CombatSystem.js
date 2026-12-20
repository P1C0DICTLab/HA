// CombatSystem.js — 三连点射 + 子弹飞行动画
export function combatUpdate(world, dt) {
  // 清理过期射线（保留 100ms 缓冲让渲染器处理）
  const now = performance.now();
  world.activeRays = world.activeRays.filter(
    r => (now - r.startMs) < r.durationMs + 100
  );

  for (const entity of world.entities.values()) {
    if (!entity.alive) continue;
    updateWeapon(world, entity, dt);
  }
}

function updateWeapon(world, entity, dt) {
  const weapon = entity.get('weapon');
  const ai = entity.get('ai');
  const transform = entity.get('transform');
  if (!weapon || !ai || !transform) return;

  // 装填中
  if (weapon.state === 'reloading') {
    weapon.reloadTimer -= dt;
    if (weapon.reloadTimer <= 0) {
      weapon.mag = weapon.def.mag;
      weapon.state = 'idle';
    }
    return;
  }

  // 3 连之后停 0.5s
  if (weapon.state === 'inter-burst') {
    weapon.interTimer -= dt;
    if (weapon.interTimer <= 0) weapon.state = 'idle';
    return;
  }

  const target = ai.targetId ? world.entities.get(ai.targetId) : null;
  const hasTarget = target && target.alive;
  const otransform = hasTarget ? target.get('transform') : null;

  // bursting：每 0.1s 一发，共 3 发
  if (weapon.state === 'bursting') {
    if (!hasTarget || !otransform) {
      weapon.state = 'idle';
      weapon.burstLeft = 0;
      return;
    }
    weapon.burstTimer -= dt;
    if (weapon.burstTimer <= 0) {
      if (weapon.mag <= 0) {
        weapon.state = 'reloading';
        weapon.reloadTimer = weapon.def.reload;
        weapon.burstLeft = 0;
        return;
      }
      fireRay(world, entity, target, weapon);
      weapon.mag--;
      weapon.burstLeft--;
      if (weapon.burstLeft <= 0) {
        weapon.state = 'inter-burst';
        weapon.interTimer = 0.5;
      } else {
        weapon.burstTimer = weapon.def.cooldown; // 0.1s
      }
    }
    return;
  }

  // idle：检查能否进入三连
  if (weapon.mag <= 0) {
    weapon.state = 'reloading';
    weapon.reloadTimer = weapon.def.reload;
    return;
  }
  if (!hasTarget || !otransform) return;

  const dx = otransform.x - transform.x;
  const dz = otransform.z - transform.z;
  const dist = Math.hypot(dx, dz);
  if (dist > weapon.def.range) return;

  const los = world.mapService.canConnectPoints(
    transform.x, transform.y + 1.5, transform.z,
    otransform.x, otransform.y + 1.5, otransform.z
  );
  if (!los) return;

  weapon.state = 'bursting';
  weapon.burstLeft = 3;
  weapon.burstTimer = 0;
}

function fireRay(world, shooter, target, weapon) {
  const st = shooter.get('transform');
  const tt = target.get('transform');
  const team = shooter.get('team');
  if (!st || !tt || !team) return;

  st.yaw = Math.atan2(tt.x - st.x, tt.z - st.z);

  // y 偏移：player 2.4，enemy 1.9 → 错开 0.5m，避免红蓝重叠
  const yOff = team.faction === 'player' ? 2.4 : 1.9;

  world._rayId = (world._rayId || 0) + 1;
  world.activeRays.push({
    id: world._rayId,
    x1: st.x, y1: st.y + yOff, z1: st.z,
    x2: tt.x, y2: tt.y + yOff, z2: tt.z,
    startMs: performance.now(),
    durationMs: 150,
    color: team.faction === 'player' ? 0x66ccff : 0xff6666
  });

  applyDamage(target, weapon.def.damage, world);
}

function applyDamage(target, damage, world) {
  const health = target.get('health');
  const unit = target.get('unit');
  if (!health || !unit) return;
  const armor = unit.def.armor[0];
  health.hp -= damage * armor;
  if (health.hp <= 0 && target.alive) {
    target.alive = false;
    world.eventBus.emit('entityDied', target);
  }
}