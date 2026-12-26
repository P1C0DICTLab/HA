import { World } from '../core/World.js';
import { Rng } from '../core/Rng.js';
import { MapGenerator } from '../map/MapGenerator.js';
import { spawnClone, spawnEnemy, spawnCrate, spawnZone } from '../sim/EntityFactory.js';
import { pick, weightedPick } from '../core/math.js';
import { awardXP } from '../sim/Damage.js';

/** 任务数据里的目标类型可能大小写不一致；统一映射到单位档案中的键。 */
export function normalizeUnitType(data, value) {
  if (!value) return value;
  const types = Object.keys(data?.units || {});
  return types.find(t => t.toLowerCase() === String(value).toLowerCase()) || value;
}

/**
 * 判定从插入点到目标点是否可达。
 * 预算耗尽 (budget) 不能当作“确认不可达”，否则会在大地图上误换撤离点；
 * 返回 { ok, status }，status 为 found / blocked / budget。
 */
export function isPointReachable(map, insertion, p, { maxDist = 10, maxNodes = 5000 } = {}) {
  const ps = map.pathService;
  if (typeof ps.findPathDetailed === 'function') {
    const d = ps.findPathDetailed(insertion, p, { maxNodes });
    if (d.status === 'budget') return { ok: true, status: 'budget' };
    if (!d.ok || !d.path?.length) return { ok: false, status: d.status || 'blocked' };
    const last = d.path[d.path.length - 1];
    return { ok: Math.hypot(last.x - p.x, last.z - p.z) <= maxDist, status: 'found' };
  }
  const path = ps.findPath(insertion, p, { maxNodes });
  if (!path || !path.length) return { ok: false, status: 'blocked' };
  const last = path[path.length - 1];
  return { ok: Math.hypot(last.x - p.x, last.z - p.z) <= maxDist, status: 'found' };
}

/**
 * 部署预览与正式任务共用的插入/撤离点准备逻辑。
 * 传入已生成的 map 与确定性 rng，返回修正后的点位与提示。
 */
export function prepareMissionPoints(map, rng, insertion, extraction, opts = {}) {
  const maxNodes = opts.maxNodes || 5000;
  const warnings = [];
  const openPoint = (p) => {
    if (!p) return { x: 0, z: 0 };
    if (map.isBlocked(p.x, p.z) || map.isWater(p.x, p.z)) {
      const open = map.pathService.findNearbyOpen(p.x, p.z, 30);
      return { x: open.x, z: open.z };
    }
    return { x: p.x, z: p.z };
  };
  const ins = openPoint(insertion);
  let ext = openPoint(extraction);
  const test = (p) => isPointReachable(map, ins, p, { maxDist: 10, maxNodes });
  const first = test(ext);
  if (first.status === 'budget') {
    warnings.push('撤离点寻路预算耗尽，保留默认撤离点');
  } else if (!first.ok) {
    let placed = false;
    for (let i = 0; i < 10; i++) {
      const p = map.findOpenPoint(rng, 55);
      const r = test(p);
      if (r.ok) {
        ext = { x: p.x, z: p.z };
        placed = true;
        if (r.status === 'budget') warnings.push('撤离点寻路预算耗尽，保留候选撤离点');
        break;
      }
    }
    if (!placed) warnings.push('未找到可达撤离点，保留默认点位');
  }
  return { insertion: ins, extraction: ext, warnings };
}

export function buildMission(data, mission, deployment, campaign) {
  const map = new MapGenerator(data).generate(mission);
  const world = new World(data);
  world.mapService = map;
  world.pathService = map.pathService;
  world.rng = new Rng((mission.map.seed || 1337) ^ 0x9e3779b9);
  const upgrades = campaign?.upgrades || {};
  const rawInsertion = map.insertionZones[deployment?.insertionIndex || 0] || map.insertionZones[0];
  const rawExtraction = map.extractionZones[deployment?.extractionIndex || 0] || map.extractionZones[0];
  const points = prepareMissionPoints(map, world.rng, rawInsertion, rawExtraction);
  const insertion = points.insertion;
  const extraction = points.extraction;
  const reachable = (p, maxDist = 12) => isPointReachable(map, insertion, p, { maxDist, maxNodes: 5000 }).ok;
  const biomeDef = data.mapgen.biomes[mission.map.biome] || data.mapgen.biomes.temperate;
  const env = {
    oxygen: mission.environment?.oxygen ?? biomeDef.oxygen ?? 1.0,
    sandstorm: mission.environment?.sandstorm ?? biomeDef.sandstorm ?? 0,
    temperature: mission.environment?.temperature ?? 18,
    wind: mission.environment?.wind ?? 3,
    night: mission.map.biome === 'night',
    biome: mission.map.biome,
    interference: mission.environment?.interference || 0
  };

  const session = {
    mission, deployment, upgrades, environment: env, map, world,
    insertionPoint: { x: insertion.x, z: insertion.z },
    extractionPoint: { x: extraction.x, z: extraction.z },
    pointWarnings: points.warnings,
    extractionRadius: mission.extraction?.radius || 40,
    extractionHold: mission.extraction?.hold || 5,
    extractionAntiAir: !!mission.extraction?.antiAir,
    extractionUnlocked: false,
    extractionZoneId: null,
    extractionSites: [],
    extractionTimers: new Map(),
    // 投放：进入任务后由玩家全图自由选点（awaitingDrop=true 时仿真暂停等待选点）。
    awaitingDrop: true,
    drop: { pending: true, point: null, pods: [] },
    returnPodHp: 6000,
    returnPodFallTime: 2.5,
    returnPodCenterBan: 8,
    pods: [],
    podIndex: 0,
    objectives: [],
    crates: [],
    playerUnitIds: new Set(),
    extractedIds: new Set(),
    deadRosterIds: [],
    extracted: [],
    killsByType: {},
    kills: 0,
    elapsed: 0,
    status: 'active',
    result: null,
    nextWaveAt: mission.enemies?.waves?.[0]?.time || Infinity,
    waveIndex: 0,
    threat: 1,
    startPlayerCount: 0,
    upgradesUsed: upgrades,
    stats: world.stats
  };
  world.session = session;

  // ---- 玩家 ----
  const squads = deployment?.squads || autoSquads(campaign, data, mission, upgrades);
  const deployedIds = new Set(squads.flatMap(sq => sq.units.map(u => u.rosterId)));
  session.reserve = (campaign?.readyRoster?.() || []).filter(c => !deployedIds.has(c.id)).map(c => c.id);
  let spawnIndex = 0;
  const allUnits = [];
  for (const sq of squads) {
    for (const u of sq.units) {
      const clone = campaign?.getClone(u.rosterId);
      if (!clone) continue;
      const loadout = u.loadout || clone.equipment;
      const ang = (spawnIndex / Math.max(1, squads.reduce((s, q) => s + q.units.length, 0))) * Math.PI * 2;
      const r = 4 + Math.sqrt(spawnIndex) * 2.2;
      let x = insertion.x + Math.cos(ang) * r;
      let z = insertion.z + Math.sin(ang) * r;
      if (map.isBlocked(x, z) || map.isDeepWater(x, z)) {
        const open = map.pathService.findNearbyOpen(x, z, 10);
        x = open.x; z = open.z;
      }
      const perks = campaign?.clonePerks ? campaign.clonePerks(clone).map(p => p.key) : [];
      const rank = campaign?.rankForXp ? campaign.rankForXp(clone.xp || 0) : (clone.rank || 0);
      const e = spawnClone(world, {
        id: 'P-' + clone.id,
        rosterId: clone.id,
        type: clone.type,
        name: clone.name,
        squadId: sq.id,
        x, z,
        loadout,
        upgrades,
        xp: clone.xp,
        rank,
        perks,
        yaw: Math.atan2(-x, -z)
      });
      e.get('ai').holdPos = { x, z };
      e.get('ai').home = { x, z };
      if (session.awaitingDrop) {
        // 未选投放点前玩家单位处于休眠：所有渲染/F1/小地图/感知都看不到他们在初始占位点。
        const unitComp = e.get('unit');
        if (unitComp) unitComp.dormant = true;
      }
      e.get('ai').skill = Math.min(1, 0.45 + Math.min(0.45, clone.xp / 3000) + (clone.rank || 0) * 0.04);
      e.get('ai').weaponSkill = upgrades.marksmanship || 0;
      session.playerUnitIds.add(e.id);
      if (!world.squadCaptains.has(sq.id) || sq.captainId === clone.id) world.squadCaptains.set(sq.id, e.id);
      allUnits.push(e);
      spawnIndex++;
    }
  }
  session.startPlayerCount = allUnits.length;

  // ---- 敌人 ----
  const enemySquadIds = [];
  const spawnEnemyAt = (type, x, z, squadId, opts = {}) => {
    const p = map.pathService.findNearbyOpen(x, z, 8);
    const e = spawnEnemy(world, type, p.x, p.z, squadId, null, opts);
    e.get('ai').home = { x: p.x, z: p.z };
    return e;
  };

  // 初始：插入点附近 120-350m
  const spots = map.enemySpots.slice().sort((a, b) =>
    Math.hypot(a.x - insertion.x, a.z - insertion.z) - Math.hypot(b.x - insertion.x, b.z - insertion.z));
  const nearSpots = spots.filter(s => {
    const d = Math.hypot(s.x - insertion.x, s.z - insertion.z);
    return d > 110 && d < 380;
  });
  let initialIdx = 0;
  for (const grp of mission.enemies?.initial || []) {
    for (let i = 0; i < grp.count; i++) {
      const s = nearSpots[initialIdx % Math.max(1, nearSpots.length)] || { x: insertion.x + 200, z: insertion.z };
      initialIdx++;
      const sq = 'E-INIT-' + (initialIdx % 3);
      if (!enemySquadIds.includes(sq)) enemySquadIds.push(sq);
      spawnEnemyAt(grp.type, s.x + world.rng.range(-8, 8), s.z + world.rng.range(-8, 8), sq);
    }
  }

  // 驻军：据点
  let garrisonIdx = 0;
  const farOutposts = map.outposts.slice().sort((a, b) =>
    Math.hypot(b.x - insertion.x, b.z - insertion.z) - Math.hypot(a.x - insertion.x, a.z - insertion.z));
  for (const grp of mission.enemies?.garrison || []) {
    for (let i = 0; i < grp.count; i++) {
      const op = farOutposts[garrisonIdx % Math.max(1, farOutposts.length)] || { x: 0, z: 0 };
      garrisonIdx++;
      const a = world.rng.range(0, Math.PI * 2), d = world.rng.range(4, 26);
      const sq = 'E-' + op.id;
      if (!enemySquadIds.includes(sq)) enemySquadIds.push(sq);
      spawnEnemyAt(grp.type, op.x + Math.cos(a) * d, op.z + Math.sin(a) * d, sq);
    }
  }

  // ---- 目标 ----
  let hvtEntity = null;
  const eliminateObjs = (mission.objectives || []).filter(o => o.type === 'eliminate');
  for (const obj of eliminateObjs) {
    if (obj.target === 'HVT') {
      const op = farOutposts[0] || { x: -map.half * 0.5, z: -map.half * 0.5 };
      hvtEntity = spawnEnemyAt('HVT', op.x + world.rng.range(-10, 10), op.z + world.rng.range(-10, 10), 'E-HVT', { hpScale: 1 });
      hvtEntity.get('team').name = '指挥机 HVT';
    }
  }

  const objectives = [];
  for (const def of mission.objectives || []) {
    const obj = { ...def, progress: 0, done: false, zoneId: null };
    if (def.type === 'recon' || def.type === 'control') {
      let op = map.outposts[Math.min(def.marker || 0, map.outposts.length - 1)] || { x: 0, z: 0 };
      if (map.outposts.length > 1 && Math.hypot(op.x - insertion.x, op.z - insertion.z) < 150) {
        op = map.outposts.slice().sort((a, b) => Math.hypot(b.x - insertion.x, b.z - insertion.z) - Math.hypot(a.x - insertion.x, a.z - insertion.z))[0];
      }
      let x = op.x + world.rng.range(-14, 14);
      let z = op.z + world.rng.range(-14, 14);
      if (map.isBlocked(x, z) || map.isWater(x, z) || !reachable({ x, z }, 10)) {
        for (let k = 0; k < 8; k++) {
          const q = map.findOpenPoint(world.rng, 50);
          if (!map.isBlocked(q.x, q.z) && !map.isWater(q.x, q.z) && reachable(q, 10)) { x = q.x; z = q.z; break; }
        }
      }
      const zone = spawnZone(world, def.type, x, z, def.radius || 40, {
        label: def.label, active: true, hold: def.seconds || 0, objectId: def.id
      });
      obj.zoneId = zone.id;
      obj.x = x; obj.z = z; obj.radius = def.radius || 40;
    }
    if (def.type === 'eliminate') {
      obj.count = def.count || 1;
      obj.target = normalizeUnitType(data, def.target || 'HVT');
      if (hvtEntity && obj.target === 'HVT') obj.targetEntityId = hvtEntity.id;
    }
    if (def.type === 'loot') { obj.count = def.count || 3; obj.item = def.item || null; obj.requiresExtraction = !!def.item; }
    if (def.type === 'survive') obj.seconds = def.seconds || 120;
    objectives.push(obj);
  }
  session.objectives = objectives;

  // ---- 补给箱 ----
  const lootSpots = map.lootSpots.slice();
  const needed = Math.max(4, (objectives.find(o => o.type === 'loot')?.count || 0) + 2);
  while (lootSpots.length < needed) {
    const p = map.findOpenPoint(world.rng, 60);
    lootSpots.push({ x: p.x, z: p.z, outpostId: null });
  }
  const lootObjective = objectives.find(o => o.type === 'loot' && o.item);
  for (let i = 0; i < lootSpots.length; i++) {
    const sp = lootSpots[i];
    let p = map.pathService.findNearbyOpen(sp.x, sp.z, 24);
    if (map.isBlocked(p.x, p.z) || map.isWater(p.x, p.z)) p = map.findOpenPoint(world.rng, 50);
    if (!reachable(p, 10)) {
      for (let k = 0; k < 8; k++) {
        const q = map.findOpenPoint(world.rng, 55);
        if (reachable(q, 10)) { p = q; break; }
      }
    }
    const money = i === 0 && lootObjective ? 0 : world.rng.int(30, 95);
    const items = rollLootItems(world, data);
    if (i === 0 && lootObjective) items[lootObjective.item] = (items[lootObjective.item] || 0) + 1;
    const crate = spawnCrate(world, p.x, p.z, {
      money, items,
      kind: i === 0 && lootObjective ? 'objective' : 'supply',
      value: money + itemsValue(data, items)
    });
    session.crates.push(crate.id);
    if (i === 0 && lootObjective) lootObjective.crateId = crate.id;
  }

  // ---- 随机空投箱：每局 1–3 个，高价值、随机位置，避开建筑/水域/撤离点/已有箱子 ----
  const adCfg = data.sim.loot?.airdrop;
  if (adCfg) {
    const adCount = world.rng.int(adCfg.minCount ?? 1, adCfg.maxCount ?? 3);
    const gap = adCfg.minGap ?? 45;
    const placed = session.crates.map(id => world.get(id)).filter(Boolean).map(e => e.get('transform')).filter(Boolean);
    const avoid = placed.concat((map.extractionZones || []).map(z => ({ x: z.x, z: z.z })));
    for (let a = 0; a < adCount; a++) {
      let p = null;
      for (let tries = 0; tries < 60; tries++) {
        const q = map.findOpenPoint(world.rng, 65);
        if (map.isBlocked(q.x, q.z) || map.isWater(q.x, q.z)) continue;
        if (avoid.some(v => Math.hypot(v.x - q.x, v.z - q.z) < gap)) continue;
        if (!reachable(q, 12)) continue;
        p = q; break;
      }
      if (!p) continue;
      const money = world.rng.int(adCfg.money?.[0] ?? 180, adCfg.money?.[1] ?? 480);
      const items = rollAirdropItems(world, data, adCfg);
      const crate = spawnCrate(world, p.x, p.z, {
        money, items, kind: 'airdrop', value: money + itemsValue(data, items)
      });
      session.crates.push(crate.id);
      avoid.push({ x: p.x, z: p.z });
      world.notify('侦察到高价值空投箱信号，已标入小地图', 'info');
    }
  }

  // ---- 撤离站点（3 处预定站点；任一站点有玩家进入 → 该站点降落巨型一次性返回舱） ----
  const extractionSites = map.extractionZones.slice(0, 3).map((ez, i) => {
    const zone = spawnZone(world, 'extraction', ez.x, ez.z, session.extractionRadius, {
      label: `撤离站点 ${i + 1}`, active: false, hold: session.extractionHold
    });
    return {
      id: 'EX' + (i + 1), label: ez.label || `撤离站点 ${i + 1}`,
      x: ez.x, z: ez.z, radius: session.extractionRadius, zoneId: zone.id,
      state: 'idle', pod: null, holdTimer: 0
    };
  });
  session.extractionSites = extractionSites;
  if (extractionSites.length) {
    session.extractionZoneId = extractionSites[0].zoneId;
    session.extractionPoint = { x: extractionSites[0].x, z: extractionSites[0].z };
  } else {
    const ez = spawnZone(world, 'extraction', extraction.x, extraction.z, session.extractionRadius, {
      label: '撤离点', active: false, hold: session.extractionHold
    });
    session.extractionZoneId = ez.id;
  }

  // ---- 监听 ----
  world.eventBus.on('entityDied', ({ entity, faction }) => {
    if (!entity) return;
    const unit = entity.get('unit');
    if (!unit) return;
    if (faction === 'player') {
      const rid = unit.rosterId;
      if (rid && !session.deadRosterIds.includes(rid)) session.deadRosterIds.push(rid);
      session.playerUnitIds.delete(entity.id);
      // 携带任务物品的克隆体阵亡时把物品掉回战场，避免目标永久无法完成。
      const tr = entity.get('transform');
      if (rid && tr) {
        for (const obj of session.objectives) {
          if (obj.type !== 'loot' || !obj.requiresExtraction || obj.holderId !== rid) continue;
          const p = map.pathService.findNearbyOpen(tr.x, tr.z, 8);
          const crate = spawnCrate(world, p.x, p.z, {
            money: 0, items: { [obj.item]: 1 }, kind: 'objective', value: 0
          });
          session.crates.push(crate.id);
          obj.crateId = crate.id;
          obj.holderId = null;
          obj.holderName = '';
          obj.progress = 0;
          world.notify(`${obj.item} 遗落在战场上，需要重新回收`, 'warn');
        }
      }
    } else {
      session.kills++;
      session.killsByType[unit.type] = (session.killsByType[unit.type] || 0) + 1;
      for (const obj of session.objectives) {
        if (obj.type === 'eliminate' && !obj.done) {
          if (obj.target === unit.type || (obj.targetEntityId && obj.targetEntityId === entity.id)) {
            obj.progress++;
            if (obj.progress >= obj.count) completeObjective(world, obj);
          }
        }
      }
    }
  });

  world.eventBus.on('lootPicked', (ev) => {
    for (const obj of session.objectives) {
      if (obj.type === 'loot' && !obj.done) {
        if (obj.item && !(ev?.loot?.items?.[obj.item] > 0)) continue;
        obj.progress++;
        obj.crateId = null;
        if (obj.requiresExtraction) {
          obj.holderId = ev?.entity?.get('unit')?.rosterId || null;
          obj.holderName = ev?.entity?.get('team')?.name || '';
          world.notify(`${obj.holderName} 取得 ${obj.item}：带回撤离点`, 'good');
        } else if (obj.progress >= obj.count) completeObjective(world, obj);
      }
    }
  });

  // 初始保持位置
  for (const sq of squads) {
    world.squadOrders.set(sq.id, { type: 'hold', x: insertion.x, z: insertion.z, issuedAt: 0 });
  }

  return { world, map, session, playerUnits: allUnits };
}

function autoSquads(campaign, data, mission, upgrades) {
  if (!campaign) return [];
  const ready = campaign.readyRoster();
  const max = mission.limits?.roster || 8;
  const units = ready.slice(0, max);
  const size = Math.min(data.economy.squadSize + (upgrades.squad || 0), units.length);
  const squads = [];
  for (let i = 0; i < units.length; i += size) {
    const id = String.fromCharCode(65 + squads.length);
    squads.push({
      id,
      units: units.slice(i, i + size).map(c => ({ rosterId: c.id, loadout: c.equipment }))
    });
  }
  return squads;
}

function rollLootItems(world, data) {
  const cfg = data.sim.loot;
  const entries = cfg.crateLoot.map((v, i) => ({ v, w: cfg.crateWeights[i] || 1 }));
  const items = {};
  const count = world.rng.int(1, 3);
  for (let i = 0; i < count; i++) {
    const item = weightedPick(world.rng, entries);
    items[item] = (items[item] || 0) + world.rng.int(1, 3);
  }
  return items;
}

function rollAirdropItems(world, data, cfg) {
  const pool = cfg.lootPool || data.sim.loot.crateLoot;
  const weights = cfg.lootWeights || data.sim.loot.crateWeights;
  const entries = pool.map((v, i) => ({ v, w: weights[i] || 1 }));
  const items = {};
  const rolls = world.rng.int(cfg.itemRolls?.[0] ?? 2, cfg.itemRolls?.[1] ?? 4);
  for (let i = 0; i < rolls; i++) {
    const item = weightedPick(world.rng, entries);
    items[item] = (items[item] || 0) + world.rng.int(cfg.perItem?.[0] ?? 1, cfg.perItem?.[1] ?? 3);
  }
  return items;
}

function itemsValue(data, items) {
  let v = 0;
  for (const [k, n] of Object.entries(items)) v += (data.economy.lootItems[k]?.price || 0) * n;
  return v;
}

export function completeObjective(world, obj) {
  if (obj.done) return;
  obj.done = true;
  world.notify(`目标完成：${obj.label}`, 'good');
  for (const e of world.queryTeam('player')) {
    if (e.get('ai')) e.get('ai').morale = Math.min(100, e.get('ai').morale + 8);
    awardXP(world, e, world.config.ai.xp.objective);
  }
  world.eventBus.emit('objectiveDone', obj);
}
