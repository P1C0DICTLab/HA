import { squadAIUpdate } from '../ai/SquadAI.js';
import { memberAI } from '../ai/MemberAI.js';

/**
 * 指挥系统：先做小队级决策（IRI-3 分配、IRI-4 通讯/炮火），再逐成员决策。
 */
export function commandUpdate(world, dt) {
  squadAIUpdate(world, dt);
  for (const e of world.entities.values()) {
    if (!e.alive) continue;
    if (!e.get('ai') || !e.get('unit')) continue;
    memberAI(world, e, dt);
  }
}
