// CommandSystem.js — IRI3 目标分配（贪心）
export function commandUpdate(world, dt) {
  const now = world.time;

  for (const entity of world.entities.values()) {
    if (!entity.alive) continue;
    const team = entity.get('team');
    if (!team || team.role !== 'IRI-3') continue;

    // 1. 取最近 5s 内的观察事实，按 target 去重取最新
    const targets = dedupeRecentTargets(world.dataLine, now, 5.0);
    if (targets.length === 0) continue;

    // 2. 取同班成员
    const squad = world.query(e =>
      e.get('team')?.squadId === team.squadId &&
      e.get('team')?.faction === team.faction
    );

    // 3. 贪心分配：轮询目标给每个成员
    assignTargets(squad, targets, entity.id);
  }
}

/** 按 target 去重，保留最新 observation */
function dedupeRecentTargets(dataLine, now, ttl) {
  const map = new Map();
  for (const o of dataLine) {
    if (now - o.timestamp > ttl) continue;
    const prev = map.get(o.target);
    if (!prev || prev.timestamp < o.timestamp) map.set(o.target, o);
  }
  return [...map.values()];
}

/** 轮询分配 */
function assignTargets(squad, targets, commanderId) {
  let idx = 0;
  for (const member of squad) {
    if (member.id === commanderId) continue;
    const ai = member.get('ai');
    if (!ai) continue;
    const t = targets[idx % targets.length];
    idx++;
    ai.targetId = t.target;
    ai.targetPos = t.position;
  }
}