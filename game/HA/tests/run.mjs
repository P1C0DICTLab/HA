import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { explosionDamage } from '../src/sim/systems/ExplosionSystem.js';
import { protectionFor, DAMAGE_TYPES } from '../src/sim/Damage.js';
import { bodyProfile } from '../src/sim/components/index.js';
import { canSeeEntity } from '../src/sim/systems/PerceptionSystem.js';
import { enemyTargetAllowed, memberAI, ammoState } from '../src/sim/ai/MemberAI.js';
import { baseAccuracyFor } from '../src/sim/systems/CombatSystem.js';
import { normalizeUnitType } from '../src/campaign/MissionBuilder.js';
import { World } from '../src/core/World.js';
import { exportSaveZip, importSaveZip } from '../src/campaign/SaveZip.js';
import { keybindsFor, keyLabel, normalizeKey, DEFAULT_KEYBINDS, KEYBIND_ORDER, MOUSE_BINDINGS, bindConflict } from '../src/app/Keybinds.js';
import { AudioManager } from '../src/audio/AudioManager.js';
import { Campaign } from '../src/campaign/Campaign.js';
import { zoneContains, nextObjectiveTarget, extractionAvailable } from '../src/sim/systems/MissionSystem.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => JSON.parse(fs.readFileSync(path.join(root, 'data', f), 'utf8'));
const weapons = read('weapons.json');
const ammo = read('ammo.json');
const units = read('units.json');
const economy = read('economy.json');
const missions = read('missions.json');
const medical = read('medical.json');
const audioManifest = read('audio/manifest.json');
// 音乐 MIDI 占位序列（menu / mission）已移除，后续由真实音乐文件补全；只校验仍然保留的音效序列。
assert.equal(audioManifest.midi['ui-click'], 'ui-click.json');
for (const name of Object.keys(audioManifest.midi)) {
  const seq = read('audio/' + audioManifest.midi[name]);
  assert.ok(seq.bpm > 0 && seq.notes.length > 0, `音频序列 ${name} 为空`);
  for (const n of seq.notes) assert.ok(n.freq > 0 && n.dur > 0, `音频序列 ${name} 音符参数无效`);
}

for (const [name, w] of Object.entries(weapons)) {
  if (name.startsWith('_')) continue;
  if (w.builtin) continue;
  assert.ok(w.ammo in ammo, `武器 ${name} 的弹药 ${w.ammo} 不存在`);
  assert.ok(w.mag > 0 && w.damage > 0, `武器 ${name} 参数不完整`);
}

for (const [type, u] of Object.entries(units)) {
  if (!u.kind || !u.kind.match(/clone|robot|hybrid|HVT/)) continue;
  const loadout = u.defaultLoadout;
  if (!loadout) continue;
  if (loadout.primary) assert.ok(loadout.primary in weapons, `${type} 主武器不存在`);
  if (loadout.sidearm) assert.ok(loadout.sidearm in weapons, `${type} 副武器不存在`);
  for (const a of Object.keys(loadout.ammo || {})) assert.ok(a in ammo, `${type} 弹药 ${a} 不存在`);
}

assert.equal(economy.startingMoney, 1000);
assert.equal(economy.returnPodCapacity, 10);
assert.equal(economy.returnPodBase, 60);
assert.ok(economy.startingRoster.length >= 6);

const validObjectives = new Set(['recon', 'control', 'eliminate', 'loot', 'survive']);
for (const [id, m] of Object.entries(missions)) {
  if (!m.objectives) continue;
  for (const o of m.objectives) assert.ok(validObjectives.has(o.type), `${id} 目标类型 ${o.type} 无效`);
}

assert.equal(explosionDamage({ damage: 1000, R: -50 }, 0), 950);
assert.ok(explosionDamage({ damage: 1000, R: -50 }, 10) < 1e-9);
assert.ok(explosionDamage({ damage: 20000, R: -2, damageType: 'emp' }, 10) < 1e-9);
assert.ok(explosionDamage({ damage: 20000, R: -2, damageType: 'emp' }, 5) > 0);
assert.ok(medical.constants.bloodPerKg > 0);
assert.ok(medical.thresholds.hypotensionSevere > 0);

// 防护值是受伤系数：0.9 = 承受 90% 伤害，0.4 = 承受 40% 伤害。
assert.equal(protectionFor({ protection: [0.9, 0.8, 0.8, 0.8] }, 'physical'), 0.9);
assert.equal(protectionFor({ protection: [0.4, 0.9, 0.9, 0.9] }, 'physical'), 0.4);
assert.equal(DAMAGE_TYPES.length, 4);
for (const [type, u] of Object.entries(units)) {
  if (!u.protection) continue;
  assert.equal(u.protection.length, DAMAGE_TYPES.length, `${type} 防护数组长度错误`);
  for (const v of u.protection) assert.ok(v > 0 && v <= 1, `${type} 防护系数必须在 (0,1]`);
}

const standEntity = { get: (k) => k === 'unit' ? { def: { size: 1 } } : k === 'ai' ? { stance: 'stand' } : null };
const crouchEntity = { get: (k) => k === 'unit' ? { def: { size: 1 } } : k === 'ai' ? { stance: 'crouch' } : null };
const standBody = bodyProfile(standEntity);
const crouchBody = bodyProfile(crouchEntity);
assert.equal(standBody.diameter.toFixed(1), '0.6');
assert.equal(standBody.height.toFixed(1), '1.8');
assert.equal(crouchBody.height.toFixed(1), '0.9');
assert.ok(crouchBody.eye < standBody.eye);

// 视野必须同时满足距离与视野锥，而不是只看武器射程。
const sim = read('sim.json');
const visionWorld = new World({ sim, seed: 7 });
visionWorld.session = { environment: {} };
visionWorld.mapService = { losCached: () => true };
const visionEntity = (x, z, yaw, faction) => ({
  alive: true,
  get(key) {
    if (key === 'transform') return { x, y: 0, z, yaw, vx: 0, vz: 0 };
    if (key === 'team') return { faction };
    if (key === 'unit') return { def: { size: 1 } };
    if (key === 'weapon') return { primary: {}, sidearm: null };
    if (key === 'ai') return { stance: 'stand' };
    if (key === 'health') return { downed: false };
    return null;
  }
});
const watcher = visionEntity(0, 0, 0, 'player');
assert.equal(canSeeEntity(visionWorld, watcher, visionEntity(0, 100, 0, 'enemy')), true);
assert.equal(canSeeEntity(visionWorld, watcher, visionEntity(100, 0, 0, 'enemy')), false);
assert.equal(canSeeEntity(visionWorld, watcher, visionEntity(0, 1400, 0, 'enemy')), false);
assert.equal(canSeeEntity(visionWorld, watcher, visionEntity(0, 3, 0, 'enemy')), true);
visionWorld.mapService.losCached = () => false;
assert.equal(canSeeEntity(visionWorld, watcher, visionEntity(0, 100, 0, 'enemy')), false);
visionWorld.mapService.losCached = () => true;
const enemyWatcher = visionEntity(0, 0, 0, 'enemy');
const playerFront = visionEntity(0, 100, 0, 'player');
const playerSide = visionEntity(100, 0, 0, 'player');
assert.equal(enemyTargetAllowed(visionWorld, enemyWatcher, playerFront), true);
assert.equal(enemyTargetAllowed(visionWorld, enemyWatcher, playerSide), false);
assert.equal(enemyTargetAllowed(visionWorld, watcher, playerSide), true);

// ZIP 存档往返：导出文件应可被自身导入，且按键设置随档保存。
const saveState = { version: 1, money: 4321, settings: { keybinds: { pause: 'p' } }, roster: [] };
const zipBlob = await exportSaveZip(saveState, { pause: 'k' });
const zipBuf = await zipBlob.arrayBuffer();
assert.equal(new Uint8Array(zipBuf)[0], 0x50);
const imported = await importSaveZip({ arrayBuffer: async () => zipBuf });
assert.equal(imported.state.money, 4321);
assert.equal(imported.state.settings.keybinds.pause, 'k');
assert.equal(keybindsFor({ keybinds: { pause: 'k' } }).pause, 'k');
assert.equal(keybindsFor(null).view, DEFAULT_KEYBINDS.view);
assert.equal(DEFAULT_KEYBINDS.modeMove, 'm');
assert.equal(DEFAULT_KEYBINDS.modeMarch, 'n');
assert.equal(DEFAULT_KEYBINDS.modeForce, 'b');
assert.equal(DEFAULT_KEYBINDS.selectAll, 'q');
assert.equal(DEFAULT_KEYBINDS.split, ';');
assert.equal(DEFAULT_KEYBINDS.merge, "'");
assert.equal(DEFAULT_KEYBINDS.direct, 'c');
assert.equal(DEFAULT_KEYBINDS.view, 'v');
assert.equal(KEYBIND_ORDER.length, 45);
assert.equal(MOUSE_BINDINGS.length, 7);
assert.equal(normalizeKey(' '), 'space');
assert.equal(normalizeKey(','), ',');
assert.equal(keyLabel('delete'), 'Del');
// 冲突检测区分作用域：镜头与接管可共用 W；同作用域重复与保留键会被拒绝。
assert.equal(bindConflict(keybindsFor({}), 'directForward', 'w'), null);
assert.equal(bindConflict(keybindsFor({}), 'pause', 'q').action, 'selectAll');
assert.equal(bindConflict(keybindsFor({}), 'pause', 'f1').kind, 'reserved');

// 首次进入新战役时，没有存档就不应触发“清除进度”确认。
const memory = new Map();
const fakeStorage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v) };
const campaign = new Campaign({ economy: { startingMoney: 0, startingRoster: [] }, units: {} }, fakeStorage);
assert.equal(campaign.hasSave(), false);
assert.equal(campaign.state.settings.renderResolution, '1080p');
campaign.save();
assert.equal(campaign.hasSave(), true);

// 音频缺失时必须降级到程序化音效，而不是抛错或阻塞游戏。
const audio = new AudioManager();
assert.equal(audio._path('ui-click.wav'), 'data/audio/ui-click.wav');
assert.equal(audio._path('https://example.com/a.wav'), 'https://example.com/a.wav');
audio.manifest = { sfx: { 'ui-click': 'missing.wav' }, music: { menu: 'missing.mp3' }, midi: {} };
assert.equal(await audio.playSfx('ui-click'), null);
assert.equal(await audio.playMusic('menu'), null);

// 所有 ES 模块都必须带版本映射，避免浏览器缓存旧模块。
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const mapMatch = html.match(/<script type="importmap">([\s\S]*?)<\/script>/);
assert.ok(mapMatch, '缺少 importmap');
const imports = JSON.parse(mapMatch[1]).imports;
for (const f of fs.readdirSync(path.join(root, 'src'), { recursive: true })) {
  if (!f.endsWith('.js')) continue;
  const key = './src/' + f.split(path.sep).join('/');
  assert.ok(imports[key]?.includes('?v='), `模块 ${key} 未加入版本映射`);
}

// 任务开始自动补给的弹药/物品，撤离后未消耗的部分必须回到共享仓库。
const kitMemory = new Map();
const kitStorage = { getItem: (k) => kitMemory.get(k) ?? null, setItem: (k, v) => kitMemory.set(k, v) };
const kitData = {
  economy: { startingMoney: 0, startingRoster: [], rosterLimit: 10 },
  units: {}, medical: { treatments: {} }, explosives: {}, kits: {}
};
const kitCampaign = new Campaign(kitData, kitStorage);
kitCampaign.state.warehouse = { weapons: {}, armor: {}, ammo: { '步枪弹': 10 }, items: { '绷带': 3 } };
kitCampaign.state.roster = [{
  id: 'C1', name: '测试', type: 'IRI-1', xp: 0, rank: 0, status: 'ready', recoveryMissions: 0,
  kit: 'standard', equipment: { primary: '制式步枪', sidearm: null, armor: '标准护甲', ammo: { '步枪弹': 20 }, items: { '绷带': 2 } }, wounds: {}
}];
const kitResult = {
  success: false, money: 0, extracted: [{ rosterId: 'C1', hpRatio: 1, ammo: { '步枪弹': 7 }, items: { '绷带': 2 } }],
  deadRosterIds: [], missionId: 'proc-test'
};
kitCampaign.applyResult(kitResult);
kitCampaign.returnMissionKits(kitResult);
assert.equal(kitCampaign.state.warehouse.ammo['步枪弹'], 17);
assert.equal(kitCampaign.state.warehouse.items['绷带'], 5);
assert.equal(kitCampaign.state.roster[0].equipment.ammo['步枪弹'], 20, '克隆体应保留部署配装模板');
assert.equal(kitCampaign.state.roster[0].equipment.items['绷带'], 2, '克隆体应保留部署物品模板');

// 自动购买 → 部署扣除 → 撤离回收：缺失物资不能在结算后凭空消失。
const flowMemory = new Map();
const flowStorage = { getItem: (k) => flowMemory.get(k) ?? null, setItem: (k, v) => flowMemory.set(k, v) };
const flowData = {
  economy: { startingMoney: 100, startingRoster: [], rosterLimit: 10, items: { '绷带': { price: 1 } } },
  units: {}, medical: { treatments: {} }, explosives: {}, ammo: { '步枪弹': { price: 1 } },
  kits: { kits: { standard: { loadout: { primary: null, sidearm: null, armor: null, ammo: { '步枪弹': 20 }, items: { '绷带': 2 } } } } }
};
const flowCampaign = new Campaign(flowData, flowStorage);
flowCampaign.state.money = 100;
flowCampaign.state.roster = [{
  id: 'C1', name: '测试', type: 'IRI-1', xp: 0, rank: 0, status: 'ready', recoveryMissions: 0,
  kit: 'standard', equipment: { primary: null, sidearm: null, armor: null, ammo: { '步枪弹': 25 }, items: { '绷带': 3 } }, wounds: {}
}];
flowCampaign.state.warehouse = { weapons: {}, armor: {}, ammo: {}, items: {} };
const flowSquads = [{ units: [{ rosterId: 'C1' }] }];
const flowShortages = flowCampaign.kitShortages(flowSquads[0].units);
assert.equal(flowShortages.length, 2);
assert.equal(flowCampaign.purchaseShortages(flowShortages).ok, true);
assert.equal(flowCampaign.state.warehouse.ammo['步枪弹'], 25);
assert.equal(flowCampaign.state.warehouse.items['绷带'], 3);
assert.equal(flowCampaign.reserveDeploymentKits(flowSquads).ok, true);
assert.equal(flowCampaign.state.warehouse.ammo['步枪弹'], undefined);
assert.equal(flowCampaign.state.warehouse.items['绷带'], undefined);
assert.equal(flowCampaign.state.roster[0].equipment.ammo['步枪弹'], 25, '部署不应覆盖高级配装');
flowCampaign.returnMissionKits({
  extracted: [{ rosterId: 'C1', ammo: { '步枪弹': 7 }, items: { '绷带': 1 } }],
  deadRosterIds: [], missionId: 'flow-test'
});
assert.equal(flowCampaign.state.warehouse.ammo['步枪弹'], 7);
assert.equal(flowCampaign.state.warehouse.items['绷带'], 1);

// 判定圈必须考虑高度，避免单位在山坡下方也被算作“在圈内”。
const zoneEntity = {
  get: (k) => k === 'zone'
    ? { radius: 10, baseY: 2, topY: 6, verticalRange: 10 }
    : k === 'transform' ? { x: 0, y: 2, z: 0 } : null
};
assert.equal(zoneContains(zoneEntity, { x: 0, y: 5, z: 0 }), true);
assert.equal(zoneContains(zoneEntity, { x: 0, y: 30, z: 0 }), false);
assert.equal(zoneContains(zoneEntity, { x: 0, y: -20, z: 0 }), false);
assert.equal(zoneContains(zoneEntity, { x: 11, y: 5, z: 0 }), false);

const fakeWorld = {
  queryTeam: () => [],
  get: (id) => id === 'Z1' ? { get: (k) => k === 'transform' ? { x: 12, z: -8 } : null } : null,
  aliveEnemies: () => []
};
const fakeSession = {
  status: 'active', objectives: [{ type: 'recon', label: '侦察', zoneId: 'Z1', done: false }],
  crates: [], extractionUnlocked: false
};
assert.deepEqual(nextObjectiveTarget(fakeWorld, fakeSession), { x: 12, z: -8, label: '侦察', kind: 'recon', objective: fakeSession.objectives[0] });

// 玩家克隆体使用各自的基础命中率，敌人仍使用全局基线。
const playerShooter = { get: (k) => k === 'unit' ? { def: { accuracy: 0.9 } } : k === 'team' ? { faction: 'player' } : null };
const enemyShooter = { get: (k) => k === 'unit' ? { def: { accuracy: 0.9 } } : k === 'team' ? { faction: 'enemy' } : null };
assert.equal(baseAccuracyFor(playerShooter, { base: 0.6 }), 0.9);
assert.equal(baseAccuracyFor(enemyShooter, { base: 0.6 }), 0.6);

// 任务数据里的单位类型大小写不一致时（rebel / Rebel）必须能解析到真实单位。
assert.equal(normalizeUnitType({ units }, 'rebel'), 'Rebel');
assert.equal(normalizeUnitType({ units }, 'HVT'), 'HVT');
assert.equal(normalizeUnitType({ units }, 'missing'), 'missing');

// 任务物品已取得后，即使其他目标未完成，也应允许撤离。
assert.equal(extractionAvailable({ objectives: [] }), true);
assert.equal(extractionAvailable({ objectives: [{ requiresExtraction: true, holderId: 'P1' }] }), true);
assert.equal(extractionAvailable({ objectives: [{ requiresExtraction: true }] }), false);
assert.equal(extractionAvailable({ objectives: [{ requiresExtraction: true, holderId: 'P1' }, { type: 'recon' }] }), false);

// HUD/地图指引：携带任务物品时直接指向撤离点。
const heldWorld = {
  queryTeam: () => [],
  get: (id) => id === 'E1' ? { get: (k) => k === 'transform' ? { x: 5, z: 6 } : null } : null,
  aliveEnemies: () => []
};
const heldSession = {
  status: 'active', extractionZoneId: 'E1', extractionUnlocked: true, crates: [],
  objectives: [{ type: 'loot', label: '芯片', requiresExtraction: true, holderId: 'P1' }]
};
const heldTarget = nextObjectiveTarget(heldWorld, heldSession);
assert.equal(heldTarget.kind, 'extraction');
assert.ok(heldTarget.label.includes('带回撤离点'));

// 强制令优先于弹药状态：打光弹药也不能让单位停在原地。
const forceWorld = {
  time: 10, tick: 0, projectiles: [], entities: new Map(), session: null,
  config: {
    ai: {
      suppression: { decay: 1, threshold: 40, panicThreshold: 90 },
      morale: { breakThreshold: 20, rallyThreshold: 60, recover: 0.5, wounded: 0.2, leaderAura: 0.1, casualty: 5 }
    },
    sim: { loot: { pickupRadius: 2 } }
  },
  mapService: {
    inBounds: () => true, isBlocked: () => false, isDeepWater: () => false,
    losCached: () => true, getHeightAt: () => 0
  },
  pathService: {
    lineWalkable: () => true,
    findNearbyOpen: (x, z) => ({ x, z }),
    findPath: () => [{ x: 100, z: 0 }]
  },
  squadOrders: new Map(),
  squadHasLink: () => true,
  squadCommander: () => null,
  get: () => null,
  queryTeam: () => [],
  eventBus: { emit() {}, on() {} }
};
const forceTr = { x: 0, y: 0, z: 0, yaw: 0, vx: 0, vz: 0 };
const forceAi = {
  order: { type: 'force', x: 100, z: 0, arriveAt: 0 }, orderType: 'force',
  morale: 70, suppression: 0, stance: 'stand', moveTarget: null, path: null,
  targetId: null, lastBark: {}, nextRepathAt: 0
};
const forceEntity = {
  alive: true,
  get(key) {
    if (key === 'transform') return forceTr;
    if (key === 'ai') return forceAi;
    if (key === 'unit') return { type: 'IRI-1', def: { role: 'line', size: 1, speed: 4, accuracy: 0.84 } };
    if (key === 'health') return { downed: false, empStun: 0, maxTotal: 100, total: 100 };
    if (key === 'team') return { faction: 'player', squadId: 'A' };
    if (key === 'weapon') return { primary: { mag: 0, def: { builtin: false, ammo: '步枪弹', range: 300, preferredRange: 100 } }, sidearm: null, active: 'primary' };
    if (key === 'inventory') return { ammo: {}, items: {} };
    return null;
  }
};
assert.equal(ammoState(forceEntity).any, false);
memberAI(forceWorld, forceEntity, 0.1);
assert.ok(forceAi.moveTarget, '强制令下没有弹药也必须继续移动');
assert.equal(forceAi.moveTarget.x, 100);

// 普通移动命令同样不能因为弹药耗尽而取消。
forceAi.order = { type: 'move', x: 80, z: 0, arriveAt: 0 };
forceAi.orderType = 'move';
forceAi.moveTarget = null;
forceAi.path = null;
forceAi.pathGoal = null;
forceAi.pathIndex = 0;
forceAi.noAmmo = false;
forceWorld.time += 1;
memberAI(forceWorld, forceEntity, 0.1);
assert.ok(forceAi.moveTarget, '普通移动命令下没有弹药也必须继续移动');
assert.equal(forceAi.moveTarget.x, 80);

// 拆分 / 合并现在可自定义；固定系统键仍不可被存档中的自定义值覆盖。
const customBinds = keybindsFor({ keybinds: { split: 'z', merge: 'y', devConsole: 'x' } });
assert.equal(customBinds.split, 'z');
assert.equal(customBinds.merge, 'y');
assert.equal(customBinds.devConsole, '`');
assert.equal(customBinds.look, 'x');

console.log('ALL_TESTS_OK');
