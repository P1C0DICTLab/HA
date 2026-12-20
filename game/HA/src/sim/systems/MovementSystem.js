// MovementSystem.js — 加大避让
export function movementUpdate(world, dt) {
  const allUnits = [];
  for (const entity of world.entities.values()) {
    if (!entity.alive) continue;
    const t = entity.get('transform');
    const u = entity.get('unit');
    if (t && u) allUnits.push(entity);
  }

  for (const entity of world.entities.values()) {
    if (!entity.alive) continue;
    const ai = entity.get('ai');
    const transform = entity.get('transform');
    const unit = entity.get('unit');
    if (!ai || !transform || !unit || !ai.moveTarget) continue;

    const dx = ai.moveTarget.x - transform.x;
    const dz = ai.moveTarget.z - transform.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.5) { ai.moveTarget = null; continue; }

    let moveX = dx / dist;
    let moveZ = dz / dist;

    let avoidX = 0, avoidZ = 0;
    for (const other of allUnits) {
      if (other === entity) continue;
      const ot = other.get('transform');
      const odx = transform.x - ot.x;
      const odz = transform.z - ot.z;
      const odist = Math.hypot(odx, odz);
      if (odist < 3.5 && odist > 0.001) {
        const push = (3.5 - odist) / 3.5;
        avoidX += (odx / odist) * push;
        avoidZ += (odz / odist) * push;
      }
    }

    moveX += avoidX * 2.0;
    moveZ += avoidZ * 2.0;
    const len = Math.hypot(moveX, moveZ);
    if (len > 0.001) {
      moveX /= len;
      moveZ /= len;
    }

    const step = Math.min(unit.def.speed * dt, dist);
    transform.x += moveX * step;
    transform.z += moveZ * step;
    transform.y = world.mapService.getHeightAt(transform.x, transform.z);
  }
}