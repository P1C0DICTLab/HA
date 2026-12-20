import { squadAIUpdate } from '../ai/SquadAI.js';
import { memberAI } from '../ai/MemberAI.js';

/**
 * 指挥系统：先做小队级决策（精英分配、接收者通讯/炮火），再逐成员决策。
 */
export function commandUpdate(world, dt) {
  squadAIUpdate(world, dt);
  // 成员决策分帧执行：40 tick 下每单位 20Hz 足够，避免整队同时寻路造成尖峰。
  const stride = world.entities.size > 24 ? 2 : 1;
  const offset = world.tick % stride;
  let i = 0;
  for (const e of world.entities.values()) {
    if (!e.alive) continue;
    if (!e.get('ai') || !e.get('unit')) continue;
    if ((i++ % stride) !== offset) continue;
    memberAI(world, e, dt * stride);
  }
}
