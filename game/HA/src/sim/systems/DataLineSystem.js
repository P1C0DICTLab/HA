/**
 * 数据链：汇总观察、维护目标知识、清理过期条目。
 * 观察包含敌人坐标/朝向/类型、枪声方向、投掷物预警。
 */
export function dataLineUpdate(world, dt) {
  const ttl = world.config.sim.dataLine.observationTTL;
  world.pruneDataLine(world.time, ttl);
  world.updateKnowledge();

  // 每个单位的目标若长时间不可见，则降级为“最后已知位置”
  for (const e of world.entities.values()) {
    if (!e.alive) continue;
    const ai = e.get('ai');
    if (!ai || !ai.targetId) continue;
    const t = world.get(ai.targetId);
    if (!t || !t.alive) { ai.targetId = null; ai.targetVisible = false; continue; }
    if (world.time - ai.targetSeenAt > 2.2) ai.targetVisible = false;
    const obs = recentTargetObservation(world, e.get('team')?.faction, ai.targetId, 3.0);
    if (obs) ai.targetPos = { x: obs.position.x, z: obs.position.z };
  }
}

export function recentTargets(world, faction, ttl = 5.0) {
  // 数据链由精英（IRI-3）读写；没有精英时成员只能依赖自身目视。
  if (faction === 'player' && !world.queryTeam('player').some(e =>
    e.get('unit')?.def?.role === 'commander' && !e.get('health')?.downed)) return [];
  const map = new Map();
  for (const o of world.dataLine) {
    if (o.type !== 'enemy') continue;
    if (o.sourceFaction !== faction) continue;
    if (world.time - o.timestamp > ttl) continue;
    const t = world.get(o.target);
    if (!t || !t.alive) continue;
    const prev = map.get(o.target);
    if (!prev || prev.timestamp < o.timestamp) map.set(o.target, o);
  }
  return [...map.values()];
}

export function recentTargetObservation(world, faction, targetId, ttl = 4.0) {
  // 数据链按时间追加；从尾部找最新一条即可，避免每个单位每 tick 全表扫描。
  for (let i = world.dataLine.length - 1; i >= 0; i--) {
    const o = world.dataLine[i];
    if (o.type !== 'enemy' || o.target !== targetId || o.sourceFaction !== faction) continue;
    if (world.time - o.timestamp > ttl) continue;
    return o;
  }
  return null;
}

export function threatsForSquad(world, squadId, ttl = 5.0) {
  const members = world.querySquad(squadId, 'player');
  if (!members.length) return [];
  const cx = members.reduce((s, m) => s + m.get('transform').x, 0) / members.length;
  const cz = members.reduce((s, m) => s + m.get('transform').z, 0) / members.length;
  const obs = recentTargets(world, 'player', ttl);
  return obs.map(o => {
    const t = world.get(o.target);
    const tr = t?.get('transform');
    const d = tr ? Math.hypot(tr.x - cx, tr.z - cz) : 9999;
    const def = t?.get('unit')?.def;
    let score = 100 - d * 0.05;
    if (def?.role === 'commander' || t?.get('unit')?.type === 'HVT') score += 80;
    if (def?.kind === 'robot') score += 5;
    return { ...o, entity: t, distance: d, score };
  }).filter(o => o.entity && o.distance < 900)
    .sort((a, b) => b.score - a.score);
}

export function gunshotObservations(world, faction, ttl = 3.5) {
  const out = [];
  for (const o of world.dataLine) {
    if (o.type !== 'gunshot' || o.sourceFaction !== faction) continue;
    if (world.time - o.timestamp > ttl) continue;
    out.push(o);
  }
  return out;
}
