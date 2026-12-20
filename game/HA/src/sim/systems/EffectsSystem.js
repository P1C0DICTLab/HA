export function effectsUpdate(world, dt) {
  for (let i = world.effects.length - 1; i >= 0; i--) {
    const e = world.effects[i];
    e.t = (e.t || 0) + dt;
    e.life -= dt;
    if (e.life <= 0) world.effects.splice(i, 1);
  }
  // 保留 100ms 让渲染器处理拖尾
  const now = performance.now();
  if (world.activeRays.length) {
    world.activeRays = world.activeRays.filter(r => (now - r.startMs) < r.durationMs + 100);
  }
}
