import { clamp, dist2 } from '../../core/math.js';
import { awardXP } from '../Damage.js';
import { spawnEnemy } from '../EntityFactory.js';
import { completeObjective } from '../../campaign/MissionBuilder.js';

/** 低温护卫光环半径判定（dist2 返回欧氏距离，直接与半径比较）。 */
export function withinColdGuard(x, z, guardX, guardZ, radius) {
  const r = Number(radius);
  return Number.isFinite(r) && r > 0 && dist2(x, z, guardX, guardZ) <= r;
}

/** 撤离点防空威胁半径判定（默认 500 米，含边界）。 */
export function withinAntiAir(x, z, zoneX, zoneZ, radius = 500) {
  const r = Number(radius);
  return Number.isFinite(r) && r >= 0 && dist2(x, z, zoneX, zoneZ) <= r;
}

/** 判定圈是带高度的圆柱：水平在半径内，且垂直处于圈内地形高度范围。 */
export function zoneContains(zoneEntity, tr) {
  if (!zoneEntity || !tr) return false;
  const z = zoneEntity.get('zone');
  const zt = zoneEntity.get('transform');
  if (!z || !zt) return false;
  if (dist2(tr.x, tr.z, zt.x, zt.z) > z.radius) return false;
  const base = z.baseY ?? zt.y;
  const range = z.verticalRange ?? 12;
  return tr.y >= base - 2 && tr.y <= base + range;
}

/** 目标物品已取得时，即使其他目标尚未完成，也应允许携带者前往撤离点。 */
export function extractionAvailable(s) {
  const pending = (s?.objectives || []).filter(o => !o.done);
  if (!pending.length) return true;
  return pending.every(o => o.requiresExtraction && o.holderId);
}

/** 撤离站点列表：新多站点机制优先；旧单点 session 自动包装成一个站点，保持兼容。 */
function extractionSitesOf(world, s) {
  if (Array.isArray(s.extractionSites) && s.extractionSites.length) return s.extractionSites;
  const z = world.get(s.extractionZoneId);
  const t = z?.get('transform');
  if (!z || !t) return [];
  s.extractionSites = [{
    id: 'EX1', label: '撤离点', x: t.x, z: t.z, radius: s.extractionRadius || 40,
    zoneId: s.extractionZoneId, state: 'idle', pod: null, holdTimer: 0
  }];
  return s.extractionSites;
}

function pickExtractionSite(world, s, fromX, fromZ) {
  const sites = extractionSitesOf(world, s);
  const usable = sites.filter(site => site.state !== 'destroyed' && site.state !== 'used');
  if (!usable.length) return null;
  // 已有返回舱在降/已落地 → 优先指向那里
  const withPod = usable.find(site => site.pod && (site.pod.state === 'falling' || site.pod.state === 'landed'));
  if (withPod) return withPod;
  let best = usable[0], bestD = Infinity;
  for (const site of usable) {
    const d = dist2(site.x, site.z, fromX, fromZ);
    if (d < bestD) { bestD = d; best = site; }
  }
  return best;
}

/** 当前最应该立刻处理的目标，供 HUD 指引与地图信标使用。 */
export function nextObjectiveTarget(world, s) {
  if (!s || s.status !== 'active') return null;
  const players = world.queryTeam('player');
  const centroid = players.length
    ? {
        x: players.reduce((a, e) => a + (e.get('transform')?.x || 0), 0) / players.length,
        z: players.reduce((a, e) => a + (e.get('transform')?.z || 0), 0) / players.length
      }
    : { x: 0, z: 0 };
  const pending = (s.objectives || []).filter(o => !o.done);
  // 携带任务物品的目标不再需要地图信标；优先指引仍在地面上的目标。
  const actionable = pending.filter(o => !(o.requiresExtraction && o.holderId));
  const obj = actionable[0] || pending[0];
  const extTarget = () => {
    const site = pickExtractionSite(world, s, centroid.x, centroid.z);
    if (site) return { x: site.x, z: site.z, kind: 'extraction' };
    const zone = world.get(s.extractionZoneId);
    const t = zone?.get('transform');
    return t ? { x: t.x, z: t.z, kind: 'extraction' } : null;
  };
  if (!obj) {
    if (!s.extractionUnlocked) return null;
    const t = extTarget();
    return t ? { ...t, label: '撤离' } : null;
  }
  if (obj.requiresExtraction && obj.holderId) {
    const t = extTarget();
    return t ? { ...t, label: `${obj.label} · 带回撤离点`, objective: obj } : null;
  }
  if (obj.zoneId) {
    const zone = world.get(obj.zoneId);
    const t = zone?.get('transform');
    if (t) return { x: t.x, z: t.z, label: obj.label, kind: obj.type, objective: obj };
  }
  if (obj.type === 'eliminate') {
    let target = obj.targetEntityId ? world.get(obj.targetEntityId) : null;
    if (!target || !target.alive) {
      const matches = world.aliveEnemies().filter(e => e.get('unit')?.type === obj.target);
      target = matches.sort((a, b) => {
        const at = a.get('transform'), bt = b.get('transform');
        return dist2(at.x, at.z, centroid.x, centroid.z) - dist2(bt.x, bt.z, centroid.x, centroid.z);
      })[0] || null;
    }
    const t = target?.get('transform');
    if (t) return { x: t.x, z: t.z, label: obj.label, kind: 'eliminate', objective: obj };
  }
  if (obj.type === 'loot') {
    let best = null, bestD = Infinity;
    const preferred = obj.crateId ? world.get(obj.crateId) : null;
    const ids = preferred ? [obj.crateId] : (s.crates || []);
    for (const id of ids) {
      const crate = world.get(id);
      const loot = crate?.get('loot');
      const t = crate?.get('transform');
      if (!loot || loot.picked || !t) continue;
      const d = dist2(t.x, t.z, centroid.x, centroid.z);
      if (d < bestD) { bestD = d; best = t; }
    }
    if (best) return { x: best.x, z: best.z, label: obj.label, kind: 'loot', objective: obj };
  }
  if (obj.type === 'survive') return { x: centroid.x, z: centroid.z, label: obj.label, kind: 'survive', objective: obj };
  return null;
}

export function missionUpdate(world, dt) {
  const s = world.session;
  if (!s || s.status !== 'active') return;
  s.elapsed += dt;
  updateEnvironment(world, s, dt);
  updateObjectives(world, s, dt);
  updateLoot(world, s, dt);
  updateExtraction(world, s, dt);
  updateWaves(world, s, dt);
  checkEnd(world, s);
}

function updateEnvironment(world, s, dt) {
  const env = s.environment;
  // 缺氧的体力/血容损失由 MedicalSystem 统一处理，避免重复扣减。
  if (env.temperature < -20) {
    const guards = world.queryTeam('player').filter(e => {
      const c = e.get('unit')?.def?.comms;
      return c?.coldGuard && !e.get('health')?.downed;
    });
    for (const e of world.queryTeam('player')) {
      const med = e.get('medical');
      if (!med) continue;
      const t = e.get('transform');
      const protectedByGuard = guards.some(g => {
        const gt = g.get('transform');
        const r = g.get('unit')?.def?.comms?.coldGuard || 0;
        return gt && t && withinColdGuard(t.x, t.z, gt.x, gt.z, r);
      });
      med.stamina = clamp(med.stamina - (protectedByGuard ? 0.35 : 0.8) * dt, 0, 100);
    }
  }
}

function updateObjectives(world, s, dt) {
  for (const obj of s.objectives) {
    if (obj.done) continue;
    if (obj.type === 'recon') {
      const zone = world.get(obj.zoneId);
      if (!zone) continue;
      const z = zone.get('zone');
      let inside = 0;
      for (const e of world.queryTeam('player')) {
        const h = e.get('health');
        if (h?.downed) continue;
        const t = e.get('transform');
        if (zoneContains(zone, t)) inside++;
      }
      if (inside > 0) {
        obj.progress = 1;
        z.owner = 'player';
        completeObjective(world, obj);
      }
    } else if (obj.type === 'control') {
      const zone = world.get(obj.zoneId);
      if (!zone) continue;
      const z = zone.get('zone');
      let players = 0, enemies = 0;
      for (const e of world.entities.values()) {
        if (!e.alive) continue;
        const h = e.get('health');
        if (h?.downed) continue;
        const t = e.get('transform');
        const team = e.get('team');
        if (!t || !team || team.squadId === 'zone' || team.squadId === 'loot') continue;
        if (!zoneContains(zone, t)) continue;
        if (team.faction === 'player') players++;
        else if (team.faction !== 'neutral') enemies++;
      }
      if (players > 0 && enemies === 0) {
        obj.progress += dt;
        z.owner = 'player';
      } else {
        obj.progress = Math.max(0, obj.progress - dt * 0.25);
        if (enemies > 0) z.owner = 'enemy';
      }
      z.progress = obj.progress;
      if (obj.progress >= (obj.seconds || 120)) completeObjective(world, obj);
    } else if (obj.type === 'survive') {
      obj.progress += dt;
      if (obj.progress >= (obj.seconds || 120)) completeObjective(world, obj);
    }
  }
}

function updateLoot(world, s, dt) {
  const radius = world.config.sim.loot.pickupRadius;
  for (const id of s.crates) {
    const crate = world.get(id);
    if (!crate || !crate.alive) continue;
    const loot = crate.get('loot');
    if (!loot || loot.picked) continue;
    const ct = crate.get('transform');
    if (!ct) continue;
    let picker = null;
    for (const e of world.queryTeam('player')) {
      const h = e.get('health');
      if (h?.downed) continue;
      const t = e.get('transform');
      if (t && dist2(t.x, t.z, ct.x, ct.z) <= radius) { picker = e; break; }
    }
    if (!picker) continue;
    loot.picked = true;
    const inv = picker.get('inventory');
    if (inv) {
      inv.lootMoney = (inv.lootMoney || 0) + (loot.money || 0);
      inv.lootItems = inv.lootItems || {};
      for (const [k, n] of Object.entries(loot.items || {})) inv.lootItems[k] = (inv.lootItems[k] || 0) + n;
    }
    world.remove(crate.id);
    world.eventBus.emit('lootPicked', { crate, entity: picker, loot });
    world.notify(`${picker.get('team').name} 回收补给：+₡${loot.money || 0}${Object.keys(loot.items || {}).length ? ' 与战利品' : ''}（撤离后入仓）`, 'good');
  }
}

/** 玩家长按 Y 确认后，在指定空闲站点呼叫返回舱降落。 */
export function callReturnPod(world, s, site) {
  if (!world || !s || !site || site.state !== 'idle' || !s.extractionUnlocked) return false;
  const cfg = world.config.drop || {};
  const returnHp = s.returnPodHp || cfg.returnPodHp || 6000;
  const fallTime = s.returnPodFallTime || cfg.returnPodFallTime || 2.5;
  site.state = 'calling';
  site.holdTimer = 0;
  site.promptCall = false;
  site.pod = {
    id: 'RET-' + site.id, siteId: site.id, state: 'falling', hp: returnHp, maxHp: returnHp,
    fallUntil: world.time + fallTime, fallStart: (typeof performance !== 'undefined' ? performance.now() : Date.now()),
    fallMs: fallTime * 1000, holdTimer: 0
  };
  world.notify(`${site.label}：返回舱正在降落（${site.radius || s.extractionRadius || 40}m 撤离圈）`, 'info');
  world.eventBus.emit('returnPodIncoming', { siteId: site.id, x: site.x, z: site.z });
  return true;
}

/** 当前是否有可呼叫返回舱的空闲站点（玩家单位在圈内且撤离已解锁）。 */
export function extractionPromptSite(world, s) {
  if (!world || !s || !s.extractionUnlocked) return null;
  for (const site of extractionSitesOf(world, s)) {
    if (site.state !== 'idle') continue;
    const zone = world.get(site.zoneId);
    if (!zone) continue;
    for (const e of world.queryTeam('player')) {
      if (e.get('health')?.downed) continue;
      const t = e.get('transform');
      if (t && zoneContains(zone, t)) return site;
    }
  }
  return null;
}
function updateExtraction(world, s, dt) {
  const allDone = s.objectives.every(o => o.done);
  const carryReady = extractionAvailable(s);
  const sites = extractionSitesOf(world, s);
  if ((allDone || carryReady) && !s.extractionUnlocked) {
    s.extractionUnlocked = true;
    for (const site of sites) {
      const z = world.get(site.zoneId);
      if (z) z.get('zone').active = true;
    }
    world.notify(allDone ? '所有目标完成：撤离站点已激活（进入任意站点呼叫返回舱）' : '任务物品已取得：撤离站点已激活，带回后完成目标', 'good');
    world.eventBus.emit('extractionUnlocked', s.extractionPoint);
  }
  if (!s.extractionUnlocked) return;
  const cfg = world.config.drop || {};
  const returnHp = s.returnPodHp || cfg.returnPodHp || 6000;
  const fallTime = s.returnPodFallTime || cfg.returnPodFallTime || 2.5;
  const holdTime = s.extractionHold || 5;
  const edgeMin = cfg.returnPodEdgeMin || 0.6;
  const edgeMax = cfg.returnPodEdgeMax || 0.85;

  for (const site of sites) {
    if (site.state === 'destroyed' || site.state === 'used') continue;
    const zone = world.get(site.zoneId);
    if (!zone) continue;
    const zt = zone.get('transform');
    const zcomp = zone.get('zone');
    const radius = site.radius || s.extractionRadius || 40;
    let anyInside = false;
    for (const e of world.queryTeam('player')) {
      const h = e.get('health');
      if (h?.downed) continue;
      const t = e.get('transform');
      if (t && zoneContains(zone, t)) { anyInside = true; break; }
    }

    // 防空威胁：对所有站点生效，只影响倒计时速度
    let antiAirThreat = 0;
    if (s.extractionAntiAir) {
      for (const e of world.entities.values()) {
        if (!e.alive || e.get('team')?.faction === 'player' || !e.get('unit')) continue;
        const et = e.get('transform');
        if (et && withinAntiAir(et.x, et.z, zt.x, zt.z, 500)) antiAirThreat++;
      }
      if (antiAirThreat && (!s._antiAirWarnAt || world.time - s._antiAirWarnAt > 6)) {
        s._antiAirWarnAt = world.time;
        world.notify(`撤离站点处于防空威胁：${antiAirThreat} 个敌军在 500 米内，登舱速度减半`, 'warn');
      }
    }
    const rate = antiAirThreat ? 0.5 : 1;

    // ① 空闲站点：玩家进入后只提示"长按 Y 确认"，由玩家确认（App 调用 callReturnPod）才呼叫返回舱
    if (site.state === 'idle') {
      site.promptCall = anyInside;
      continue;
    }

    const pod = site.pod;
    if (!pod) continue;

    // ② 降落动画结束 → 着陆开舱门
    if (pod.state === 'falling' && world.time >= pod.fallUntil) {
      pod.state = 'landed';
      pod.landedAt = world.time;
      // 落舱清场：站点 15m 内草/树清除
      if (world.mapService?.decor?.length) {
        const dr = 15;
        for (const d of world.mapService.decor) {
          if (d.alive && Math.hypot(d.x - site.x, d.z - site.z) <= dr) d.alive = false;
        }
        world.decorDirty = true;
      }
      world.addEffect({ kind: 'explosion', x: site.x, y: (world.mapService.getHeightAt?.(site.x, site.z) || 0) + 1, z: site.z, radius: 10, color: 0x9fe8ff, life: 1.0 });
      world.notify(`${site.label}：返回舱已着陆，${holdTime} 秒后一次撤离圈内全部单位`, 'good');
      world.eventBus.emit('returnPodLanded', { siteId: site.id, x: site.x, z: site.z });
    }
    if (pod.state !== 'landed') continue;

    // ③ 敌人射击返回舱（落地后才可被击毁）：110m 内、有视线的敌人持续输出
    {
      let dps = 0;
      const gy = (world.mapService.getHeightAt?.(site.x, site.z) || 0);
      for (const e of world.entities.values()) {
        if (!e.alive || !e.get('unit')) continue;
        if (e.get('team')?.faction === 'player') continue;
        const et = e.get('transform');
        if (!et) continue;
        const dist = Math.hypot(et.x - site.x, et.z - site.z);
        if (dist > 110) continue;
        const los = world.mapService.losCached ? world.mapService.losCached(et.x, (et.y || gy) + 1.4, et.z, site.x, gy + 2.5, site.z) : true;
        if (los) dps += 8;
      }
      if (dps > 0) {
        pod.hp = Math.max(0, pod.hp - dps * dt);
        if (pod.hp <= 0) {
          pod.state = 'destroyed';
          site.state = 'destroyed';
          site.pod = pod;
          world.addEffect({ kind: 'explosion', x: site.x, y: gy + 2, z: site.z, radius: 16, color: 0xff8a5a, life: 1.2 });
          if (world.mapService.decor?.length) {
            for (const d of world.mapService.decor) {
              if (d.alive && Math.hypot(d.x - site.x, d.z - site.z) <= 16) d.alive = false;
            }
            world.decorDirty = true;
          }
          world.notify(`${site.label}：返回舱被击毁！该站点报废，请前往其他站点再叫`, 'bad');
          world.eventBus.emit('returnPodDestroyed', { siteId: site.id, x: site.x, z: site.z });
          continue;
        }
      }
    }

    // ④ 自动站位：圈内单位（AI 与空闲的玩家接管单位）自动走到 0.6R–0.85R 边缘，不挤在中心（火箭喷流下方）
    for (const e of world.queryTeam('player')) {
      const h = e.get('health');
      if (h?.downed) continue;
      const t = e.get('transform');
      if (!t || !zoneContains(zone, t)) continue;
      const dx = t.x - site.x, dz = t.z - site.z;
      const d = Math.hypot(dx, dz);
      const ban = Math.max(s.returnPodCenterBan || 8, radius * edgeMin);
      if (d < ban) {
        const ang = d > 0.1 ? Math.atan2(dz, dx) : (e.id.length % 7) * 0.9;
        const targetR = radius * ((edgeMin + edgeMax) / 2);
        const tx = site.x + Math.cos(ang) * targetR, tz = site.z + Math.sin(ang) * targetR;
        const ai = e.get('ai');
        if (ai && !ai.directControl) {
          ai.moveTarget = { x: tx, z: tz };
          ai.path = [{ x: tx, z: tz }];
          ai.pathIndex = 0;
          ai.pathGoal = { x: tx, z: tz };
          ai.pathPartial = false;
          ai.holdPos = { x: tx, z: tz };
        } else if (ai && ai.directControl && !ai.input) {
          // 玩家接管但未输入移动时也轻推离开落点
          const k = 1.2 * dt;
          t.x += ((dx / Math.max(0.1, d)) || Math.cos(ang)) * k;
          t.z += ((dz / Math.max(0.1, d)) || Math.sin(ang)) * k;
        }
      }
    }

    // ⑤ 登舱倒计时：圈内有人时累加；结束时一次撤离圈内所有单位（不分小队）
    if (anyInside) pod.holdTimer += dt * rate;
    else pod.holdTimer = Math.max(0, pod.holdTimer - dt * 0.5);
    const prog = Math.min(1, pod.holdTimer / holdTime);
    zcomp.progress = prog;
    if (pod.holdTimer >= holdTime) {
      const evac = world.queryTeam('player').filter(e => !e.get('health')?.downed && zoneContains(zone, e.get('transform')));
      const podRef = { id: site.id, capacity: Infinity, active: true };
      for (const e of evac) extractUnit(world, s, e, podRef);
      podRef.active = false;
      pod.state = 'leaving';
      site.state = 'used';
      zcomp.active = false;
      zcomp.progress = 1;
      world.notify(`${site.label}：返回舱载着 ${evac.length} 人升空撤离`, 'good');
      world.eventBus.emit('returnPodLeft', { siteId: site.id, x: site.x, z: site.z, count: evac.length });
    }
  }
}

function extractUnit(world, s, e, pod = null) {
  if (s.extractedIds.has(e.id)) return;
  const ai = e.get('ai');
  const h = e.get('health');
  const inv = e.get('inventory');
  const xpCfg = world.config.ai.xp;
  awardXP(world, e, xpCfg.extract);
  const hpRatio = h ? clamp(h.total / Math.max(1, h.maxTotal), 0, 1) : 1;
  const ammo = { ...(inv?.ammo || {}) };
  const w = e.get('weapon');
  for (const slot of ['primary', 'sidearm']) {
    const ws = w?.[slot];
    if (ws && !ws.def.builtin && ws.def.ammo) ammo[ws.def.ammo] = (ammo[ws.def.ammo] || 0) + ws.mag;
  }
  s.extracted.push({
    id: e.id, rosterId: e.get('unit')?.rosterId, name: e.get('team')?.name,
    type: e.get('unit')?.type, xp: ai?.xp || 0, rank: ai?.rank || 0, hpRatio,
    lootMoney: inv?.lootMoney || 0, lootItems: inv?.lootItems || {},
    ammo, items: { ...(inv?.items || {}) },
    pod: pod?.id || null
  });
  s.extractedIds.add(e.id);
  s.playerUnitIds.delete(e.id);
  if (pod) {
    pod.boarded++;
    if (pod.boarded >= pod.capacity) {
      pod.active = false;
      const zone = world.get(pod.zoneId);
      if (zone) zone.get('zone').active = false;
      world.notify(`${pod.id} 已满员，正在离开`, 'info');
    }
  }
  e.alive = false;
  world.remove(e.id);
  world.notify(`${e.get('team')?.name || '单位'} 已撤离`, 'good');
  const rosterId = e.get('unit')?.rosterId;
  for (const obj of s.objectives) {
    if (!obj.done && obj.requiresExtraction && obj.holderId && obj.holderId === rosterId) {
      completeObjective(world, obj);
      world.notify(`${obj.item} 已带回母舰`, 'good');
    }
  }
  world.eventBus.emit('extracted', { entity: e, rosterId });
}

function updateWaves(world, s, dt) {
  const wave = s.mission.enemies?.waves?.[0];
  if (!wave) return;
  if (s.elapsed < s.nextWaveAt) return;
  const players = world.queryTeam('player');
  if (!players.length) return;
  const enemyCount = world.query(e => e.get('team')?.faction !== 'player' && e.get('unit')).length;
  if (enemyCount >= 70) { s.nextWaveAt += 45; return; }
  s.threat = Math.min(world.config.sim.threat.maxMultiplier, 1 + s.elapsed / 60 * world.config.sim.threat.growthPerMinute);
  const count = Math.min(10, Math.ceil(wave.count * (1 + s.elapsed / 60 * (wave.growth || 0.1)) * s.threat));
  const spots = s.map.enemySpots.filter(sp => {
    const near = players.some(p => {
      const t = p.get('transform');
      return t && dist2(t.x, t.z, sp.x, sp.z) < 220;
    });
    return !near;
  });
  const pt = players[0].get('transform');
  const fallback = s.map.enemySpots.slice().sort((a, b) =>
    Math.hypot(b.x - pt.x, b.z - pt.z) - Math.hypot(a.x - pt.x, a.z - pt.z))[0] || { x: 0, z: 0 };
  for (let i = 0; i < count; i++) {
    const sp = spots[(s.waveIndex * 7 + i) % Math.max(1, spots.length)] || fallback;
    const type = wave.types[(i + s.waveIndex) % wave.types.length];
    const e = spawnEnemy(world, type, sp.x + world.rng.range(-8, 8), sp.z + world.rng.range(-8, 8), 'E-WAVE-' + (s.waveIndex % 3));
    e.get('ai').home = { x: sp.x, z: sp.z };
    e.get('ai').investigate = { x: players[0].get('transform').x, z: players[0].get('transform').z, until: world.time + 25 };
  }
  s.waveIndex++;
  s.nextWaveAt = s.elapsed + (wave.interval || 85);
  world.notify(`敌军增援抵达：${count} 个目标`, 'warn');
  world.eventBus.emit('wave', { count, index: s.waveIndex });
}

export function checkEnd(world, s) {
  if (s.elapsed > 3600) {
    finishMission(world, s, false, '任务超时');
    return;
  }
  const alive = world.queryTeam('player');
  const allDone = s.objectives.every(o => o.done);
  if (alive.length === 0) {
    if (allDone && s.extracted.length > 0) {
      finishMission(world, s, true, s.extracted.length >= s.startPlayerCount ? '任务完成，全员撤离' : '任务完成，部分人员撤离');
      return;
    }
    finishMission(world, s, false, allDone ? '全员阵亡' : '任务未完成且全员阵亡');
    return;
  }
  const allLost = alive.every(e => !world.squadHasLink(e.get('team')?.squadId));
  if (allLost) {
    finishMission(world, s, false, '地面全员失联');
    return;
  }
}

export function finishMission(world, s, success, reason) {
  if (s.status !== 'active') return;
  s.status = 'ended';
  const econ = world.config.economy;
  const lootItems = {};
  let lootMoney = 0;
  for (const u of s.extracted) {
    lootMoney += u.lootMoney || 0;
    for (const [k, n] of Object.entries(u.lootItems || {})) lootItems[k] = (lootItems[k] || 0) + n;
  }
  let lootValue = 0;
  for (const [k, n] of Object.entries(lootItems)) lootValue += (econ.lootItems[k]?.price || 0) * n;
  const objectivesDone = s.objectives.every(o => o.done);
  const base = success
    ? (s.mission.reward?.money || 0)
    : (objectivesDone ? Math.round((s.mission.reward?.money || 0) * 0.1) : 0);
  const extractionBonus = (econ.extractionBonus || 0) * s.extracted.length;
  const podCapacity = Math.max(1, econ.returnPodCapacity || 10);
  const podExtracted = s.extracted.filter(u => u.pod).length;
  const podsUsed = new Set(s.extracted.map(u => u.pod).filter(Boolean)).size;
  const podsNeeded = podExtracted ? Math.max(1, podsUsed) : 0; // 巨型一次性返回舱：一个舱一次带走所有人，按站点舱数计费
  const returnPodCost = podsNeeded * (econ.returnPodBase || 0) + (econ.returnPodPerPerson || 0) * podExtracted;
  // 战利品实体必须带入共享仓库，不再自动折现；lootValue 仅作报告估值展示。
  const money = Math.max(0, base + extractionBonus + lootMoney - returnPodCost);
  // 未撤离的单位在任务结束时视为失踪/损失
  for (const e of world.queryTeam('player')) {
    const rid = e.get('unit')?.rosterId;
    if (rid && !s.deadRosterIds.includes(rid)) s.deadRosterIds.push(rid);
  }
  const result = {
    success, reason,
    missionId: s.mission.id, missionName: s.mission.name,
    money, baseReward: base, lootMoney, lootValue, lootItems,
    extractionBonus, returnPodCost,
    deploymentCost: s.deploymentCost || 0,
    extracted: s.extracted.map(u => ({ ...u, xp: u.xp, rank: u.rank, hpRatio: u.hpRatio })),
    deadRosterIds: s.deadRosterIds.slice(),
    kills: s.kills,
    killsByType: { ...s.killsByType },
    time: s.elapsed,
    objectives: s.objectives.map(o => ({ ...o })),
    unlock: success ? (s.mission.reward?.unlock || []) : [],
    remaining: world.queryTeam('player').map(e => e.get('team').name)
  };
  s.result = result;
  world.notify(success ? '任务成功' : '任务失败', success ? 'good' : 'bad');
  world.eventBus.emit('missionEnd', result);
}
