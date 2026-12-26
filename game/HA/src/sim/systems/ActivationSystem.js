import { dist2 } from '../../core/math.js';

/**
 * 敌人激活分级（LOD）：
 * - active：距任一玩家单位 ≤ activeRadius（140m），或刚被枪声/爆炸/受击唤醒，全速模拟；
 * - warm：140~340m，低频模拟（感知 5Hz、决策 5Hz、移动照常）；
 * - cold：>340m 或玩家尚未落地，完全冻结（不感知/不决策/不移动/不开火）。
 * 只影响玩家看不见的远处敌人，对玩家可见表现无差别。
 */
export const ACTIVATION = {
  activeRadius: 140,
  warmRadius: 340,
  refresh: 0.2,
  wakeSeconds: 10
};

export function tierOf(entity) {
  return entity?._tier || 'active';
}

export function wakeEntity(world, entity, seconds = ACTIVATION.wakeSeconds, tier = 'active') {
  if (!entity || !world) return;
  entity._wakeUntil = Math.max(entity._wakeUntil || 0, world.time + seconds);
  entity._wakeTier = tier;
  if (tier === 'active' || !entity._tier || entity._tier === 'cold') entity._tier = tier;
}

export function activationUpdate(world) {
  if (world.time < (world._nextActivationAt || 0)) return;
  world._nextActivationAt = world.time + ACTIVATION.refresh;
  const playerPos = [];
  for (const e of world.entities.values()) {
    if (!e.alive) continue;
    const t = e.get('team');
    if (!t || t.faction !== 'player') continue;
    if (e.get('unit')?.dormant) continue;
    const tr = e.get('transform');
    if (tr) playerPos.push(tr);
  }
  for (const e of world.entities.values()) {
    if (!e.alive) continue;
    const t = e.get('team');
    if (!t || !e.get('unit')) continue;
    if (t.faction === 'player' || e.get('ai')?.directControl) { e._tier = 'active'; continue; }
    const waking = e._wakeUntil && world.time < e._wakeUntil;
    if (waking && e._wakeTier === 'active') { e._tier = 'active'; continue; }
    const tr = e.get('transform');
    if (!tr || !playerPos.length) { e._tier = waking ? 'warm' : 'cold'; continue; }
    let d = Infinity;
    for (const p of playerPos) {
      const dd = dist2(p.x, p.z, tr.x, tr.z);
      if (dd < d) d = dd;
    }
    e._tierDist = d;
    // 枪声/爆炸唤醒只保证到 warm（5Hz 调查），避免在 500m 外一枪把整片敌人同时拉满活跃造成尖峰。
    e._tier = d <= ACTIVATION.activeRadius ? 'active' : ((d <= ACTIVATION.warmRadius || waking) ? 'warm' : 'cold');
  }
}