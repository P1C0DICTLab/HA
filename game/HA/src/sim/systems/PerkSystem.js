import { activeWeapon } from '../components/index.js';

/**
 * 克隆体经验被动系统：
 * - 普通等级带来的感知/精准加成在 PerceptionSystem / CombatSystem 中生效；
 * - 设施解锁的被动（如训练场 Lv1 + 达到经验门槛 → 「废料复装」）在此每帧推进。
 *
 * 「废料复装」：拥有该被动的克隆体自动利用战场废料为当前武器缓慢合成备用弹药，
 * 训练场等级越高合成间隔越短；备弹达到上限后停止，不会无限堆弹。
 */
function perkConfig(world) {
  const perf = world.config.economy?.cloneXp?.perks?.scrapAmmo || {};
  return {
    baseInterval: perf.intervalSec ?? 8,
    perLevelReduce: perf.perLevelReduce ?? 2,
    minInterval: perf.minInterval ?? 3,
    maxPortableMags: perf.maxPortableMags ?? 2,
    minXp: perf.minXp ?? 300,
    enabled: world.session?.facilities?.trainingGround >= (perf.facilityLevel ?? 1)
  };
}

export function perkUpdate(world, dt) {
  const cfg = perkConfig(world);
  if (!cfg.enabled) return;
  const level = Math.max(1, Math.min(9, world.session?.facilities?.trainingGround || 1));
  const interval = Math.max(cfg.minInterval, cfg.baseInterval - (level - 1) * cfg.perLevelReduce);
  for (const e of world.queryTeam('player')) {
    if (!e.alive) continue;
    const unit = e.get('unit');
    const ai = e.get('ai');
    const inv = e.get('inventory');
    const health = e.get('health');
    if (!unit || ai?.dormant || health?.downed) continue;
    const learned = (Array.isArray(unit.perks) && unit.perks.includes('scrapAmmo')) || (ai.xp || 0) >= cfg.minXp;
    if (!learned) continue;
    const w = activeWeapon(e);
    if (!w || w.def?.builtin || !w.def?.ammo) continue;
    const ammo = w.def.ammo;
    const baseMag = Math.max(1, w.def.mag || 1);
    const cap = Math.max(baseMag * cfg.maxPortableMags, 24);
    const reserve = inv?.ammo?.[ammo] || 0;
    if (reserve >= cap) { ai.scrapAmmoTimer = 0; continue; }
    if (!ai.perkScrapAnnounced) {
      ai.perkScrapAnnounced = true;
      world.notify(`${e.get('team')?.name || '克隆体'} 习得「废料复装」：正用战场废料生产 ${w.def.name || ammo} 备弹`, 'good');
    }
    ai.scrapAmmoTimer = (ai.scrapAmmoTimer || 0) + dt;
    if (ai.scrapAmmoTimer >= interval) {
      ai.scrapAmmoTimer -= interval;
      if (!inv.ammo) inv.ammo = {};
      inv.ammo[ammo] = Math.min(cap, reserve + 1 + Math.floor((level - 1) * 0.5));
    }
  }
}