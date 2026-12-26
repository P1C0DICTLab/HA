import { squadAIUpdate } from '../ai/SquadAI.js';
import { memberAI } from '../ai/MemberAI.js';
import { tierOf } from './ActivationSystem.js';

const hashOf = (id) => {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return Math.abs(h);
};

/**
 * 指挥系统：先做小队级决策（精英分配、接收者通讯/炮火），再逐成员决策。
 * 激活分级：玩家每 tick；活跃敌人 20Hz 错峰；温区敌人 5Hz 错峰；休眠敌人完全跳过。
 */
export function commandUpdate(world, dt) {
  squadAIUpdate(world, dt);
  const tick = world.tick;
  for (const e of world.entities.values()) {
    if (!e.alive) continue;
    if (!e.get('ai') || !e.get('unit')) continue;
    if (e.get('ai').directControl) continue;
    const isPlayer = e.get('team')?.faction === 'player';
    if (!isPlayer) {
      const tier = tierOf(e);
      if (tier === 'cold') continue;
      const stride = tier === 'warm' ? 8 : 2;
      if ((hashOf(e.id) % stride) !== (tick % stride)) continue;
      memberAI(world, e, dt * stride);
    } else {
      memberAI(world, e, dt);
    }
  }
}