import { dist2 } from '../../core/math.js';

const RINGS = [3, 6, 9, 14, 20, 26];
const ANGLES = 12;

export function coverQualityAt(world, x, z, threats, stance = 'stand') {
  const map = world.mapService;
  if (map.isBlocked(x, z) || map.isDeepWater(x, z)) return -1;
  if (!threats.length) return 0.15;
  const y = map.getHeightAt(x, z);
  const eye = stance === 'crouch' ? 0.95 : 1.55;
  let blocked = 0;
  let visible = 0;
  for (const t of threats) {
    const tp = t.get ? t.get('transform') : t;
    if (!tp) continue;
    const los = map.losCached(x, y + eye, z, tp.x, (tp.y || map.getHeightAt(tp.x, tp.z)) + 1.35, tp.z);
    if (los) visible++; else blocked++;
  }
  const total = blocked + visible;
  if (!total) return 0.15;
  const quality = blocked / total;
  // 对至少一个威胁保持射界，避免完全躲死
  return quality + (visible > 0 ? 0.06 : -0.08);
}

export function findCover(world, entity, threats, opts = {}) {
  const map = world.mapService;
  const tr = entity.get('transform');
  if (!tr) return null;
  const cfg = world.config.ai.cover;
  const maxR = opts.radius || cfg.searchRadius;
  const stance = opts.stance || 'crouch';
  const list = (threats || []).filter(t => t && (t.get ? t.get('transform') : t)).slice(0, 5);
  if (!list.length) return null;
  let best = null;
  const occupied = world.querySquad(entity.get('team')?.squadId, entity.get('team')?.faction)
    .filter(e => e !== entity)
    .map(e => e.get('transform')).filter(Boolean);
  const enemies = cfg.preferFewEnemies
    ? world.aliveEnemies().sort((a, b) => {
        const at = a.get('transform'), bt = b.get('transform');
        return dist2(tr.x, tr.z, at?.x ?? 0, at?.z ?? 0) - dist2(tr.x, tr.z, bt?.x ?? 0, bt?.z ?? 0);
      }).slice(0, 8)
    : [];

  for (const r of RINGS) {
    if (r > maxR) break;
    for (let a = 0; a < ANGLES; a++) {
      const ang = (a / ANGLES) * Math.PI * 2;
      const x = tr.x + Math.cos(ang) * r;
      const z = tr.z + Math.sin(ang) * r;
      if (map.isBlocked(x, z) || map.isDeepWater(x, z)) continue;
      if (occupied.some(o => dist2(o.x, o.z, x, z) < 2.2)) continue;
      const q = coverQualityAt(world, x, z, list, stance);
      if (q < cfg.minQuality) continue;
      let exposure = 0;
      if (enemies.length) {
        const y = map.getHeightAt(x, z) + (stance === 'crouch' ? 0.95 : 1.55);
        for (const en of enemies) {
          const et = en.get('transform');
          if (et && map.losCached(x, y, z, et.x, et.y + 1.35, et.z)) exposure++;
        }
      }
      let score = q * 100 - r * cfg.distanceWeight * 10 - exposure * (cfg.enemyLosWeight || 2.4);
      if (opts.preferForward) {
        const fwd = { x: Math.sin(tr.yaw), z: Math.cos(tr.yaw) };
        score += ((x - tr.x) * fwd.x + (z - tr.z) * fwd.z) * 0.15;
      }
      if (!best || score > best.score) best = { x, z, quality: q, score, radius: r };
    }
  }
  return best;
}

/** 目标相对某个射手的掩体减伤（0~0.65） */
export function targetCover(world, target, shooter) {
  const tt = target.get('transform');
  const st = shooter.get('transform');
  if (!tt || !st) return 0;
  const map = world.mapService;
  const stance = target.get('ai')?.stance === 'crouch' ? 0.95 : 1.35;
  const blocked = !map.losCached(
    tt.x, tt.y + stance, tt.z,
    st.x, st.y + 1.5, st.z
  );
  if (!blocked) return 0;
  const h = target.get('health');
  const coverBonus = target.get('ai')?.coverQuality || 0;
  return Math.min(0.68, 0.42 + coverBonus * 0.25 + (h?.armor?.reduction || 0) * 0.5);
}

/** 周期更新每个单位的掩体质量，用于 UI 与 AI */
export function updateCoverState(world, entity) {
  const cover = entity.get('cover');
  const ai = entity.get('ai');
  if (!cover || !ai) return;
  if (world.time - cover.updated < 0.6) return;
  cover.updated = world.time;
  const threats = [];
  const t = ai.targetId ? world.get(ai.targetId) : null;
  if (t && t.alive) threats.push(t);
  for (const e of world.queryTeam('player')) {
    if (e === entity) continue;
    const et = e.get('transform');
    const tr = entity.get('transform');
    if (et && tr && dist2(et.x, et.z, tr.x, tr.z) < 30) {
      const eai = e.get('ai');
      if (eai?.targetId) {
        const et2 = world.get(eai.targetId);
        if (et2 && et2.alive && !threats.includes(et2)) threats.push(et2);
      }
    }
  }
  if (entity.get('team')?.faction !== 'player') {
    for (const e of world.queryTeam('player')) {
      const et = e.get('transform');
      const tr = entity.get('transform');
      if (et && tr && dist2(et.x, et.z, tr.x, tr.z) < 400 && !threats.includes(e)) threats.push(e);
    }
  }
  cover.threats = threats.length;
  cover.quality = coverQualityAt(world, entity.get('transform').x, entity.get('transform').z, threats, ai.stance);
  ai.coverQuality = Math.max(0, cover.quality);
}
