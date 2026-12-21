import { dist2 } from '../../core/math.js';
import { activeWeapon, bodyProfile } from '../components/index.js';

/**
 * IRI-3 目标分配：避免火力浪费，优先未分配/可见/高威胁目标。
 * 目标数量少时允许 2 人集火；目标多时尽量一人一个。
 */
export function allocateSquadTargets(world, squadId, threats, opts = {}) {
  const members = world.querySquad(squadId, 'player').filter(e => {
    const ai = e.get('ai');
    const h = e.get('health');
    return ai && h && !h.downed;
  });
  if (!members.length) return;
  const commander = members.find(e => e.get('unit')?.def?.role === 'commander');
  const list = threats.slice(0, 12);
  if (!list.length) {
    if (!opts.keepTargets) {
      for (const m of members) {
        const ai = m.get('ai');
        if (ai.targetId && !world.get(ai.targetId)?.alive) { ai.targetId = null; ai.targetVisible = false; }
      }
    }
    return;
  }
  const assignments = new Map();
  const focus = opts.focusTargetId ? list.find(t => t.target === opts.focusTargetId) : null;
  const cmdSkill = commander?.get('unit')?.def?.commandSkill || 0;

  for (const m of members) {
    const ai = m.get('ai');
    const tr = m.get('transform');
    if (!tr) continue;
    if (ai.directControl) continue;
    // IRI-7 独行射手不参与统一目标分配，自行寻找火力点
    if (m.get('unit')?.def?.role === 'marksman') continue;
    if (focus) { ai.targetId = focus.target; ai.targetPos = { x: focus.position.x, z: focus.position.z }; continue; }
    let best = null, bestScore = -Infinity;
    for (const t of list) {
      const tt = t.entity?.get('transform');
      if (!tt) continue;
      const d = dist2(tr.x, tr.z, tt.x, tt.z);
      const w = activeWeapon(m);
      if (w && d > w.def.range * 1.15) continue;
      const assigned = assignments.get(t.target) || 0;
      const maxAssign = list.length >= members.length ? 1 : 2 + Math.round(cmdSkill);
      if (assigned >= maxAssign) continue;
      let score = t.score - d * 0.02 - assigned * 30;
      // 正在瞄准自己的目标最危险；正在攻击队友的目标次之。
      const tai = t.entity?.get('ai');
      if (tai?.targetId === m.id) score += 55;
      else if (tai?.targetId && world.get(tai.targetId)?.get('team')?.squadId === squadId) score += 18;
      // 自己看得见的目标优先
      const los = world.mapService.losCached(tr.x, tr.y + bodyProfile(m).eye, tr.z, tt.x, tt.y + bodyProfile(t.entity).eye, tt.z);
      if (los) score += 45;
      // 目标在优势射程内
      if (w && d >= w.def.preferredRange * 0.35 && d <= w.def.preferredRange * 2.2) score += 18;
      if (score > bestScore) { bestScore = score; best = t; }
    }
    if (best) {
      ai.targetId = best.target;
      ai.targetPos = { x: best.position.x, z: best.position.z };
      assignments.set(best.target, (assignments.get(best.target) || 0) + 1);
    }
  }
  // 指挥官自己也参与
  if (commander && !focus) {
    const ai = commander.get('ai');
    if (!ai.targetId) {
      const t = list[0];
      if (t) { ai.targetId = t.target; ai.targetPos = { x: t.position.x, z: t.position.z }; }
    }
  }
}
