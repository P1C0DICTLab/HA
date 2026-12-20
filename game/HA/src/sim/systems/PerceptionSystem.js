// PerceptionSystem.js — 感知：视觉范围 + LOS → 写入 DataLine
export function perceptionUpdate(world, dt) {
  const sim = world._simConfig;
  const ranges = sim.visionRanges;

  for (const entity of world.entities.values()) {
    if (!entity.alive) continue;
    const vision = entity.get('vision');
    const transform = entity.get('transform');
    const team = entity.get('team');
    if (!vision || !transform || !team) continue;

    for (const other of world.entities.values()) {
      if (!other.alive || other === entity) continue;
      const ot = other.get('team');
      const otransform = other.get('transform');
      if (!ot || !otransform) continue;
      if (ot.faction === team.faction) continue;

      const dx = otransform.x - transform.x;
      const dz = otransform.z - transform.z;
      const dy = otransform.y - transform.y;
      const dist3d = Math.hypot(dx, dy, dz);

      const vis = isVisible(ranges, transform, otransform, dist3d);
      if (!vis) continue;

      const los = world.mapService.canConnectPoints(
        transform.x, transform.y + 1.5, transform.z,
        otransform.x, otransform.y + 1.5, otransform.z
      );
      if (!los) continue;

      world.dataLine.push({
        source: entity.id,
        target: other.id,
        position: { x: otransform.x, y: otransform.y, z: otransform.z },
        type: 'enemy',
        timestamp: world.time,
        confidence: 1
      });
    }
  }

  world.pruneDataLine(world.time, sim.dataLine.observationTTL);
}

/** 判断 target 是否在 vision 范围内 */
function isVisible(ranges, transform, otransform, dist3d) {
  for (const r of ranges) {
    if (dist3d > r.distance) continue;
    if (r.angleDeg >= 360) return true;

    const dx = otransform.x - transform.x;
    const dz = otransform.z - transform.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.001) return true;

    // yaw=0 朝 +z（南）；forwardX=sin(yaw), forwardZ=cos(yaw)
    const fx = Math.sin(transform.yaw);
    const fz = Math.cos(transform.yaw);
    const dot = (dx * fx + dz * fz) / len;
    const angDeg = Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI;
    if (angDeg <= r.angleDeg / 2) return true;
  }
  return false;
}