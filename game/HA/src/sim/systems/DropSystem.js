import { applyDamage } from '../Damage.js';

/** 投放舱落地冲击默认参数（可被 data/drop.json 覆盖）。 */
export const DEFAULT_DROP = {
  impactRadius: 15,
  person: { inner: 2.5, innerDamage: 300, mid: 6, midDamage: 120, outer: 15, outerDamage: 60 },
  block: { inner: 4, innerDamage: 800, radius: 15 },
  decorRadius: 15,
  fallTime: 3.0,
  squadStagger: 0.25,
  returnPodHp: 6000,
  returnPodFallTime: 2.5,
  returnPodHold: 5,
  returnPodEdgeMin: 0.6,
  returnPodEdgeMax: 0.85,
  returnPodCenterBan: 8
};

export function dropConfig(world) {
  const d = world?.config?.drop || {};
  return {
    ...DEFAULT_DROP, ...d,
    person: { ...DEFAULT_DROP.person, ...(d.person || {}) },
    block: { ...DEFAULT_DROP.block, ...(d.block || {}) }
  };
}

/** 落地冲击的人员伤害曲线：0–2.5m 约 300；2.5–6m 120→60；6–15m 60→0；15m 外 0。 */
export function dropImpactPersonDamage(dist, cfg = DEFAULT_DROP) {
  const p = cfg.person || DEFAULT_DROP.person;
  if (!Number.isFinite(dist) || dist > p.outer) return 0;
  if (dist <= p.inner) return p.innerDamage;
  if (dist <= p.mid) {
    const t = (dist - p.inner) / Math.max(0.001, p.mid - p.inner);
    return p.midDamage + (p.outerDamage - p.midDamage) * t;
  }
  const t = (dist - p.mid) / Math.max(0.001, p.outer - p.mid);
  return Math.max(0, p.outerDamage * (1 - t));
}

/** 合法化投放点：图内且非深水；建筑/方块上方允许（落地直接把方块砸毁）。 */
export function resolveDropPoint(world, x, z) {
  const map = world.mapService;
  const margin = 8;
  const clampTo = (v) => Math.max(-map.half + margin, Math.min(map.half - margin, v));
  let px = clampTo(Number.isFinite(x) ? x : 0), pz = clampTo(Number.isFinite(z) ? z : 0);
  let adjusted = px !== x || pz !== z;
  if (map.isDeepWater(px, pz)) {
    const open = map.pathService?.findNearbyOpen ? map.pathService.findNearbyOpen(px, pz, 60) : null;
    if (open && !map.isDeepWater(open.x, open.z)) {
      px = clampTo(open.x); pz = clampTo(open.z); adjusted = true;
    } else {
      const p = map.findOpenPoint ? map.findOpenPoint(world.rng || { range: (a, b) => (a + b) / 2 }, 40) : { x: 0, z: 0 };
      px = p.x; pz = p.z; adjusted = true;
    }
  }
  return { x: px, z: pz, adjusted };
}

/** 清除范围内的草/树（纯视觉层）：8m 内全清，8m–radius 按距离衰减概率。 */
export function clearDecorRadius(map, x, z, radius, rng = null) {
  if (!map?.decor?.length) return 0;
  let cleared = 0;
  for (const d of map.decor) {
    if (!d.alive) continue;
    const dist = Math.hypot(d.x - x, d.z - z);
    if (dist > radius) continue;
    if (dist > 8 && rng) {
      const t = (dist - 8) / Math.max(0.001, radius - 8);
      if (rng.next() < t * 0.4) continue;
      if (rng.next() < Math.max(0, 1 - t) * 0.6) continue;
    }
    d.alive = false;
    cleared++;
  }
  return cleared;
}

function placeSquad(world, squadId, pt, groundY, map, cfg) {
  const units = world.queryTeam('player').filter(e => (e.get('team')?.squadId || '') === squadId);
  const n = units.length;
  units.forEach((e, i) => {
    const tr = e.get('transform');
    const ai = e.get('ai');
    if (!tr) return;
    const ang = (i / Math.max(1, n)) * Math.PI * 2 + (squadId.charCodeAt(squadId.length - 1) % 7) * 0.4;
    const r = 2.0 + (i % 3) * 1.6 + Math.floor(i / 6) * 1.2;
    let ux = pt.x + Math.cos(ang) * r, uz = pt.z + Math.sin(ang) * r;
    if (map.isDeepWater?.(ux, uz)) { ux = pt.x; uz = pt.z; }
    tr.x = Math.max(-map.half + 1, Math.min(map.half - 1, ux));
    tr.z = Math.max(-map.half + 1, Math.min(map.half - 1, uz));
    tr.y = map.getHeightAt(tr.x, tr.z) + 0.05;
    tr.vx = 0; tr.vz = 0;
    if (ai) {
      ai.path = null; ai.pathIndex = 0; ai.moveTarget = null; ai.pathGoal = null; ai.pathPartial = false;
      ai.stuck = 0; ai.holdPos = { x: tr.x, z: tr.z }; ai.home = { x: tr.x, z: tr.z };
    }
  });
}

/**
 * 确认投放点并结算：每小队一个投放舱（视觉由 WorldView 根据 session.drop.pods 播放），
 * 落地冲击只伤敌方 + 建筑方块 + 草树，不伤友军；只出声惊动敌人、不眩晕。
 */
export function finishDrop(world) {
  const s = world?.session;
  if (!s || !s.drop) return;
  s.drop.animating = false;
  s.drop.finished = true;
  for (const pod of s.drop.pods || []) pod.gone = true;
}

export function confirmDrop(world, rawX, rawZ) {
  const s = world.session;
  if (!s) return { ok: false, reason: '没有进行中的任务' };
  const map = world.mapService;
  const cfg = dropConfig(world);
  const pt = resolveDropPoint(world, rawX, rawZ);
  const terrain = map.baseHeightAt ? map.baseHeightAt(pt.x, pt.z) : map.getHeightAt(pt.x, pt.z);
  const nowReal = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  s.drop = s.drop || {};
  s.awaitingDrop = false;
  s.drop.pending = false;
  s.drop.animating = true;
  s.drop.finished = false;
  s.drop.point = { x: pt.x, z: pt.z };
  s.drop.confirmedAt = nowReal;
  // ① 方块：落点正下方的建筑/方块被砸毁（球心取地表 +1m）
  const blocks = map.blocks;
  if (blocks && blocks.damageSphere) {
    const destroyed = blocks.damageSphere(pt.x, terrain + 1.0, pt.z, cfg.block.radius, cfg.block.innerDamage * 1.25);
    for (const f of destroyed) { f.destroyed = true; world.pathService?.removeFeature?.(f); }
    world.pathService?.refreshArea?.(pt.x, pt.z, cfg.block.radius + 2);
    world.onExplosionTerrain?.({ x: pt.x, y: terrain + 1, z: pt.z, radius: cfg.block.radius, blast: { damage: cfg.block.innerDamage * 2, damageType: 'impact' }, removed: blocks.lastDamage?.removed || [], destroyedFeatures: destroyed });
  }
  // ② 草/树：投放点 15m 内清场（动画之后生效由视图层重建 decor）
  clearDecorRadius(map, pt.x, pt.z, cfg.decorRadius, world.rng);
  world.decorDirty = true;
  // ③ 人员：只伤敌方（按距离衰减至 15m 外为 0），只惊动不眩晕
  const radius = cfg.impactRadius;
  for (const e of world.query(ent => ent.get('unit') && ent.get('health') && ent.get('transform'))) {
    const team = e.get('team');
    if (!team || team.faction === 'player' || team.faction === 'neutral') continue;
    const tr = e.get('transform');
    const d = Math.hypot(tr.x - pt.x, tr.z - pt.z);
    if (d > radius) continue;
    const dmg = dropImpactPersonDamage(d, cfg);
    if (dmg > 0) applyDamage(world, e, dmg, 'impact', null, { preferCenter: true });
    const ai = e.get('ai');
    if (ai) {
      ai.alert = 1;
      ai.lastBark = ai.lastBark || {};
      ai.investigate = { x: pt.x, z: pt.z, until: world.time + 28 };
    }
  }
  // ④ 传送玩家小队到投放点周围落地散开
  const squads = new Map();
  for (const e of world.queryTeam('player')) {
    const sid = e.get('team')?.squadId || 'A';
    if (!squads.has(sid)) squads.set(sid, []);
    squads.get(sid).push(e);
  }
  let si = 0;
  const pods = [];
  for (const sid of squads.keys()) {
    const angle = si * 1.7;
    const off = si === 0 ? { x: 0, z: 0 } : { x: Math.cos(angle) * 7, z: Math.sin(angle) * 7 };
    const sub = { x: pt.x + off.x, z: pt.z + off.z };
    placeSquad(world, sid, sub, terrain, map, cfg);
    pods.push({
      squadId: sid, x: sub.x, z: sub.z, start: nowReal + si * cfg.squadStagger * 1000,
      duration: cfg.fallTime * 1000, landed: false
    });
    si++;
  }
  s.drop.pods = pods;
  s.insertionPoint = { x: pt.x, z: pt.z };
  s.dropAnimUntil = world.time + (cfg.fallTime + Math.max(0, si - 1) * cfg.squadStagger) / 1;
  // 冲击视觉/音效由 WorldView.syncPods 在投放舱真正触地时触发，避免动画还没落地就提前爆炸。
  world.eventBus.emit('dropLanded', { x: pt.x, z: pt.z, squads: [...squads.keys()], pods });
  return { ok: true, point: { x: pt.x, z: pt.z }, adjusted: pt.adjusted, pods };
}