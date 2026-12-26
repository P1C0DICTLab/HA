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
import { exportSaveZip, importSaveZip, validateSavePayload } from '../src/campaign/SaveZip.js';
import { KEYBIND_DEFS, keybindsFor, keyLabel, normalizeKey, DEFAULT_KEYBINDS, KEYBIND_ORDER, MOUSE_BINDINGS, bindConflict, scopesConflict, applyKeybind, resetKeybind, conflictText } from '../src/app/Keybinds.js';
import { AudioManager } from '../src/audio/AudioManager.js';
import { Campaign } from '../src/campaign/Campaign.js';
import { GameSession } from '../src/campaign/GameSession.js';
import { zoneContains, nextObjectiveTarget, extractionAvailable, withinColdGuard, withinAntiAir, checkEnd } from '../src/sim/systems/MissionSystem.js';
import { isPointReachable, prepareMissionPoints } from '../src/campaign/MissionBuilder.js';
import { PathService } from '../src/map/PathService.js';
import { requestArtillery } from '../src/sim/command/SquadCommand.js';
import { SfxRouter, SFX_EVENT_MAP, SFX_THROTTLE_MS, SFX_MAX_DISTANCE } from '../src/audio/AudioManager.js';
import { warehouseGrid, cloneGrid, parseQuantity, parseDragPayload, dropSpec, applyDrop, planPlacement, planQuickTransfer, applyPlan, overlayHandSlots, planGuiAction, applyGuiPlan, WAREHOUSE_TABS, SLOT_LABELS } from '../src/ui/InventoryUI.js';
import { iconFor } from '../src/ui/ItemIcons.js';
import { UI } from '../src/ui/UI.js';
import { BlockStore, STEP_HEIGHT, CROUCH_CLEARANCE, STAND_CLEARANCE } from '../src/map/BlockStore.js';
import { confirmDrop, finishDrop, resolveDropPoint, dropImpactPersonDamage, DEFAULT_DROP } from '../src/sim/systems/DropSystem.js';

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
assert.equal(standBody.diameter.toFixed(2), '0.45');
assert.equal(standBody.height.toFixed(1), '1.8');
assert.equal(crouchBody.height.toFixed(1), '0.9');
assert.ok(crouchBody.eye < standBody.eye);
assert.equal(standBody.shape, 'capsule');
assert.equal(standBody.modelSeparated, true);
const bigBody = bodyProfile({ get: (k) => k === 'unit' ? { def: { size: 1.25 } } : k === 'ai' ? { stance: 'stand' } : null });
assert.equal(bigBody.radius.toFixed(4), (0.225 * 1.25).toFixed(4), '体型单位按 size 缩放碰撞半径');
assert.equal(bigBody.height.toFixed(2), (1.8 * 1.25).toFixed(2));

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


// ---------------------------------------------------------------- 新增回归测试
// 测试环境没有 DOM / AudioContext / WebGL：以下只覆盖数据层、纯函数与源码契约。

const mapgen = read('mapgen.json');
const kits = read('kits.json');
const explosives = read('explosives.json');
const realData = { economy, units, weapons, ammo, medical, explosives, kits, missions, mapgen };
const legacyRoster = new Campaign(realData, null).state.roster;

function testStorage(initial = null) {
  const mem = new Map();
  if (initial) mem.set('ha_campaign_v1', JSON.stringify(initial));
  return {
    mem,
    storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) }
  };
}

function rawState(overrides = {}) {
  return {
    version: 1,
    money: 1000,
    roster: [],
    upgrades: {},
    completed: [],
    mainDone: [],
    started: false,
    ending: null,
    unlocked: ['tutorial'],
    contracts: [],
    missionsDone: 0,
    totalKills: 0,
    totalExtracted: 0,
    armory: { ammo: {}, items: {} },
    warehouse: { weapons: {}, armor: {}, ammo: {}, items: {} },
    settings: {},
    nextCloneId: 1,
    nextContractId: 1,
    ...overrides
  };
}

function freshCampaign({ money = 10000, roster = null, warehouse = null } = {}) {
  const { mem, storage } = testStorage();
  const c = new Campaign(realData, storage);
  c.state.money = money;
  c.state.roster = roster || [
    { id: 'C1', name: '甲', type: 'IRI-1', xp: 0, rank: 0, status: 'ready', recoveryMissions: 0, kit: 'standard', equipment: { primary: null, sidearm: null, armor: null, ammo: {}, items: {} }, wounds: {} },
    { id: 'C2', name: '乙', type: 'IRI-8', xp: 0, rank: 0, status: 'ready', recoveryMissions: 0, kit: 'standard', equipment: { primary: '溶解射线', sidearm: null, armor: null, ammo: {}, items: {} }, wounds: {} },
    { id: 'C3', name: '丙', type: 'IRI-5', xp: 0, rank: 0, status: 'ready', recoveryMissions: 0, kit: 'standard', equipment: { primary: null, sidearm: null, armor: null, ammo: {}, items: {} }, wounds: {} }
  ];
  c.state.warehouse = warehouse || { weapons: {}, armor: {}, ammo: {}, items: {} };
  c.state.nextCloneId = 4;
  return { c, mem, storage };
}

// 1. 存档迁移：合法空仓保持为空；只有完全缺少 warehouse 才补种；解锁链不被篡改。
{
  const { storage } = testStorage(rawState({ roster: legacyRoster, warehouse: undefined, unlocked: ['ruins', 'sandstorm'] }));
  const c = new Campaign(realData, storage);
  assert.ok(Object.keys(c.state.warehouse.ammo).length > 0, '缺少仓库字段的旧档应补种仓库');
  assert.ok(!c.state.unlocked.includes('iceRelay'), '解锁 ruins/sandstorm 不应自动解锁 iceRelay');

  const emptyWh = { weapons: {}, armor: {}, ammo: {}, items: {} };
  const { storage: emptyStorage } = testStorage(rawState({ warehouse: emptyWh }));
  const empty = new Campaign(realData, emptyStorage);
  assert.deepEqual(empty.state.warehouse, emptyWh, '合法空仓重新加载后必须保持为空');

  const { c: imported } = freshCampaign();
  const r = imported.importState(rawState({ warehouse: emptyWh, money: 4321 }));
  assert.equal(r.ok, true);
  assert.deepEqual(imported.state.warehouse, emptyWh, '导入空仓也必须保持为空');
  assert.equal(imported.state.money, 4321);

  const before = JSON.stringify(imported.state);
  const bad = imported.importState({ version: 2, state: {} });
  assert.equal(bad.ok, false);
  assert.equal(JSON.stringify(imported.state), before, '导入失败必须保留原状态');
}

// 2. 合同：已完成合同不占可接名额，按未完成数量补足。
{
  const { c } = freshCampaign();
  c.state.missionsDone = 2;
  c.state.nextContractId = 2;
  c.state.contracts = [{ id: 'proc-1', name: '旧合同' }];
  c.state.completed = ['proc-1'];
  const list = c.ensureContracts(3, { save: false });
  assert.equal(list.length, 3, '应补足到 3 个可接合同');
  assert.ok(!list.some(x => x.id === 'proc-1'), '已完成合同不应重新占用名额');
}

// 3. 统一转移 API：成功写入，失败不改状态；数量、负重、装备槽与内置武器规则。
{
  const { c } = freshCampaign({
    warehouse: {
      weapons: { '制式步枪': 1, '手枪': 1, '狙击步枪': 1 },
      armor: { '标准护甲': 1 },
      ammo: { '步枪弹': 2000, '手枪弹': 5 },
      items: { '绷带': 10 }
    }
  });
  let r = c.transferToClone('C1', 'ammo', '步枪弹', 20);
  assert.equal(r.ok, true);
  assert.equal(c.state.warehouse.ammo['步枪弹'], 1980);
  assert.equal(c.getClone('C1').equipment.ammo['步枪弹'], 20);
  assert.equal(c.transferToClone('C1', 'items', '绷带', 2).ok, true);

  const snapshot = JSON.stringify(c.state);
  for (const bad of [0, -1, 1.5, NaN, '2']) {
    const res = c.transferToClone('C1', 'ammo', '步枪弹', bad);
    assert.equal(res.ok, false, `数量 ${bad} 必须拒绝`);
  }
  assert.equal(c.transferToClone('C1', 'ammo', '不存在', 1).ok, false);
  assert.equal(c.transferToClone('C9', 'ammo', '步枪弹', 1).ok, false);
  assert.equal(JSON.stringify(c.state), snapshot, '失败的转移不能改变状态');

  // IRI-5 容量 15kg；500 发步枪弹刚好 15kg，再多一发必须拒绝。
  assert.equal(c.transferToClone('C3', 'ammo', '步枪弹', 500).ok, true);
  assert.equal(c.transferToClone('C3', 'ammo', '步枪弹', 1).ok, false);
  assert.equal(c.getClone('C3').equipment.ammo['步枪弹'], 500, '超重失败后数量不变');

  assert.equal(c.transferToWarehouse('C1', 'ammo', '步枪弹', 5).ok, true);
  assert.equal(c.state.warehouse.ammo['步枪弹'], 1485);
  assert.equal(c.getClone('C1').equipment.ammo['步枪弹'], 15);
  assert.equal(c.transferToWarehouse('C1', 'ammo', '步枪弹', 999).ok, false);

  // 装备槽：副武器仅手枪；原装备回仓；普通克隆体拒绝内置武器；IRI-8 拒绝常规枪械。
  assert.equal(c.equipFromWarehouse('C1', 'primary', '制式步枪').ok, true);
  assert.equal(c.equipFromWarehouse('C1', 'sidearm', '制式步枪').ok, false);
  assert.equal(c.equipFromWarehouse('C1', 'sidearm', '手枪').ok, true);
  assert.equal(c.equipFromWarehouse('C1', 'armor', '标准护甲').ok, true);
  assert.equal(c.equipFromWarehouse('C1', 'primary', '狙击步枪').ok, true);
  assert.equal(c.state.warehouse.weapons['制式步枪'], 1, '原主武器应回仓');
  assert.equal(c.state.warehouse.weapons['狙击步枪'], undefined);
  assert.equal(c.equipFromWarehouse('C1', 'primary', '溶解射线').ok, false);
  assert.equal(c.equipFromWarehouse('C2', 'primary', '制式步枪').ok, false);
  c.getClone('C2').equipment.primary = null;
  assert.equal(c.equipFromWarehouse('C2', 'primary', '溶解射线').ok, true, 'IRI-8 可使用内置武器');
  assert.equal(c.equipFromWarehouse('C1', 'bad', '手枪').ok, false);
  assert.equal(c.unequipToWarehouse('C1', 'primary').ok, true);
  assert.equal(c.unequipToWarehouse('C1', 'primary').ok, false);

  // 仓库内只允许同物品合并：不同物品绝不转换，数据保持不变。
  assert.equal(c.moveWarehouseStack('ammo', '步枪弹', 'ammo', '手枪弹', 4).ok, false);
  assert.equal(c.state.warehouse.ammo['步枪弹'], 1485);
  assert.equal(c.state.warehouse.ammo['手枪弹'], 5);
  assert.equal(c.moveWarehouseStack('ammo', '步枪弹', 'ammo', '步枪弹', 4).ok, true);
  assert.equal(c.state.warehouse.ammo['步枪弹'], 1485);
  assert.equal(c.moveWarehouseStack('ammo', '步枪弹', 'weapons', '手枪', 1).ok, false);
  assert.equal(c.moveWarehouseStack('ammo', '步枪弹', 'ammo', '手枪弹', 0).ok, false);
}

// 4. 动态仓库/背包布局：只渲染已占行 + 1 空行，容量无限。
{
  const nine = Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['武器' + i, 1]));
  const { c } = freshCampaign({ warehouse: { weapons: nine, armor: {}, ammo: {}, items: {} } });
  let g = warehouseGrid(c, { cols: 9 });
  assert.equal(g.occupiedRows, 1);
  assert.equal(g.rows, 2, '刚好占满一行时应多显示一行空行');
  assert.equal(g.slots.length, 18);
  assert.equal(g.capacity, Infinity);
  assert.equal(g.stacks.length, 9);

  c.state.warehouse.weapons['武器9'] = 1;
  g = warehouseGrid(c, { cols: 9 });
  assert.equal(g.occupiedRows, 2);
  assert.equal(g.rows, 3);

  const empty = freshCampaign();
  g = warehouseGrid(empty.c, { cols: 9 });
  assert.equal(g.rows, 1);
  assert.equal(g.slots.length, 9);

  const filtered = warehouseGrid(c, { cols: 9, search: '不存在的物品' });
  assert.equal(filtered.stacks.length, 0);
  assert.equal(filtered.rows, 1, '过滤后仍保留一个空行');

  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => ['W' + i, 1]));
  const { c: c30 } = freshCampaign({ warehouse: { weapons: many, armor: {}, ammo: {}, items: {} } });
  g = warehouseGrid(c30, { cols: 9 });
  assert.equal(g.stacks.length, 30, '堆叠不能截断');
  assert.equal(g.rows, 5);

  const clone = c.getClone('C1');
  clone.equipment.ammo = Object.fromEntries(Array.from({ length: 7 }, (_, i) => ['A' + i, 1]));
  clone.equipment.items = {};
  const bp = cloneGrid(c, clone, { cols: 6 });
  assert.equal(bp.occupiedRows, 2);
  assert.equal(bp.rows, 3);
  assert.equal(bp.slots.length, 18);
  assert.ok(bp.mass >= 0 && bp.capacity > 0);
}

// 5. 部署事务：缺货/资金不足不改变状态；补购+空投只扣一次；回滚完整恢复。
{
  const roster = [{
    id: 'C1', name: '甲', type: 'IRI-1', xp: 0, rank: 0, status: 'ready', recoveryMissions: 0, kit: 'standard',
    equipment: { primary: null, sidearm: null, armor: null, ammo: { '步枪弹': 20 }, items: { '绷带': 2 } }, wounds: {}
  }];
  const { c } = freshCampaign({ money: 1000, roster });
  const squads = [{ id: 'A', units: [{ rosterId: 'C1' }] }];
  const mission = { id: 'm-test', name: '测试', sandbox: false };
  const before = JSON.stringify(c.state);

  let r = c.beginDeployment(squads, mission, { buyShortages: false });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'warehouse_shortage');
  assert.equal(JSON.stringify(c.state), before, '缺货失败不能改变资金/仓库/started');

  r = c.beginDeployment(squads, mission, { buyShortages: true });
  assert.equal(r.ok, true);
  assert.equal(c.state.started, true);
  assert.equal(c.state.money, 1000 - (r.quote.airdropCost + r.quote.shortageCost), '空投与补购只扣一次');
  assert.deepEqual(c.state.warehouse.ammo, {}, '补购的弹药随后被部署预扣');
  const tx = r.tx;
  c.rollbackDeployment(tx);
  assert.equal(c.state.money, 1000);
  assert.equal(c.state.started, false);
  assert.deepEqual(c.state.warehouse, { weapons: {}, armor: {}, ammo: {}, items: {} });

  c.state.money = 10;
  r = c.beginDeployment(squads, mission, { buyShortages: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'insufficient_funds');
  assert.equal(c.state.money, 10);
  assert.equal(c.state.started, false);

  // 没有仓库缺口时，buyShortages=true 也必须先检查空投费，不能落到通用失败。
  const bare = [{
    id: 'C1', name: '甲', type: 'IRI-1', xp: 0, rank: 0, status: 'ready', recoveryMissions: 0, kit: 'standard',
    equipment: { primary: null, sidearm: null, armor: null, ammo: {}, items: {} }, wounds: {}
  }];
  const { c: bareCampaign } = freshCampaign({ money: 1, roster: bare });
  r = bareCampaign.beginDeployment([{ id: 'A', units: [{ rosterId: 'C1' }] }], mission, { buyShortages: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'insufficient_funds');
  assert.equal(bareCampaign.state.money, 1);
  assert.equal(bareCampaign.state.started, false);

  // 保存失败必须可见，而不是静默吞掉。
  const failing = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
  const failCampaign = new Campaign(realData, failing);
  let saveError = null;
  failCampaign.onSaveError = (e) => { saveError = e; };
  const saved = failCampaign.save();
  assert.equal(saved.ok, false);
  assert.ok(saveError, 'save() 失败时应通知 onSaveError');
  const memoryOnly = new Campaign(realData, null);
  assert.equal(memoryOnly.save().skipped, true);

  // App 源码契约：不得再覆盖 fatal 方法，必须使用部署事务。
  const appSource = fs.readFileSync(path.join(root, 'src/app/App.js'), 'utf8');
  assert.ok(!appSource.includes('this.fatal = false'), 'App.startMission 不应覆盖 fatal');
  assert.ok(appSource.includes('beginDeployment'), 'App.startMission 应使用部署事务');
}

// 5b. 增援事务：库存不足不扣款；成功扣款/预扣可回滚；沙盒免费。
{
  const { c } = freshCampaign({
    money: 1000,
    warehouse: { weapons: { '制式步枪': 1 }, armor: { '标准护甲': 1 }, ammo: { '步枪弹': 10 }, items: {} }
  });
  const clone = c.getClone('C1');
  clone.equipment = { primary: '制式步枪', sidearm: null, armor: '标准护甲', ammo: { '步枪弹': 5 }, items: {} };
  const before = JSON.stringify(c.state);
  let r = c.beginReinforcement(['C1'], 100);
  assert.equal(r.ok, true);
  assert.equal(c.state.money, 900);
  assert.deepEqual(c.state.warehouse.weapons, {});
  assert.deepEqual(c.state.warehouse.armor, {});
  assert.equal(c.state.warehouse.ammo['步枪弹'], 5);
  c.rollbackDeployment(r.tx);
  assert.equal(JSON.stringify(c.state), before, '增援回滚必须恢复资金与仓库');

  c.state.warehouse = { weapons: {}, armor: {}, ammo: {}, items: {} };
  r = c.beginReinforcement(['C1'], 100);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'warehouse_shortage');
  assert.equal(c.state.money, 1000, '增援库存不足不能扣款');

  const sandbox = Campaign.createSandbox(realData, c);
  r = sandbox.beginReinforcement(['C1'], 999);
  assert.equal(r.ok, true);
  assert.equal(r.tx.sandbox, true);
}

// 6. 沙盒隔离：独立内存战役，购买/装备/转移不触碰正式状态与 localStorage。
{
  const { c: official, mem } = freshCampaign({
    warehouse: { weapons: { '手枪': 1 }, armor: {}, ammo: { '步枪弹': 10 }, items: {} }
  });
  official.state.roster[0].status = 'recovering';
  official.save();
  const officialBefore = JSON.stringify(official.state);
  const storageBefore = mem.get('ha_campaign_v1');

  const sandbox = Campaign.createSandbox(realData, official);
  assert.equal(sandbox.sandbox, true);
  assert.equal(sandbox.storage, null);
  assert.ok(sandbox.state.money > 1e6);
  assert.ok(sandbox.state.roster.every(cl => cl.status === 'ready'));

  assert.equal(sandbox.buyWeapon('手枪').ok, true);
  assert.equal(sandbox.buyAmmo('步枪弹', 10).ok, true);
  assert.equal(sandbox.moveWarehouseStack('ammo', '步枪弹', 'ammo', '手枪弹', 1).ok, false);
  assert.equal(sandbox.equipFromWarehouse('C1', 'primary', '手枪').ok, true);
  assert.equal(sandbox.save().skipped, true);
  assert.equal(JSON.stringify(official.state), officialBefore, '沙盒操作不能修改正式战役');
  assert.equal(mem.get('ha_campaign_v1'), storageBefore, '沙盒操作不能写入正式 localStorage');
  sandbox.state.roster[0].name = '沙盒改名';
  assert.notEqual(official.state.roster[0].name, '沙盒改名', '沙盒状态必须是深拷贝');
}

// 7. 距离边界：低温护卫、防空威胁与判定圈都按欧氏距离和包含边界计算。
{
  assert.equal(withinColdGuard(0, 0, 0, 0, 10), true);
  assert.equal(withinColdGuard(10, 0, 0, 0, 10), true);
  assert.equal(withinColdGuard(10.01, 0, 0, 0, 10), false);
  assert.equal(withinAntiAir(500, 0, 0, 0), true);
  assert.equal(withinAntiAir(500.01, 0, 0, 0), false);
  const zone = { get: (k) => k === 'zone' ? { radius: 10, baseY: 0, verticalRange: 10 } : k === 'transform' ? { x: 0, y: 0, z: 0 } : null };
  assert.equal(zoneContains(zone, { x: 10, y: 2, z: 0 }), true);
  assert.equal(zoneContains(zone, { x: 10.01, y: 2, z: 0 }), false);

  const radio = {
    id: 'R1', alive: true,
    get(key) {
      if (key === 'unit') return { def: { role: 'radio' } };
      if (key === 'health') return { downed: false };
      if (key === 'transform') return { x: 0, y: 0, z: 0, yaw: 0 };
      if (key === 'bark') return null;
      if (key === 'ai') return { lastBark: {} };
      return null;
    }
  };
  const notes = [];
  const events = [];
  const artWorld = {
    time: 0, session: { mission: { support: { artillery: true } }, upgrades: { artillery: 0 } },
    artillery: { cooldown: 0, missions: [] }, queryTeam: () => [radio],
    notify: (m) => notes.push(m), eventBus: { emit: (e, p) => events.push([e, p]) },
    config: { ai: { artillery: { shells: 1, cooldown: 60, delay: 3, spread: 10, damage: 1, R: -1, radius: 1 } } },
    rng: () => 0.5
  };
  assert.equal(requestArtillery(artWorld, 900, 0), true, '900m 边界应允许炮击');
  artWorld.artillery.cooldown = 0;
  artWorld.artillery.missions = [];
  assert.equal(requestArtillery(artWorld, 900.01, 0), false, '超过 900m 应拒绝炮击');
  assert.ok(notes.some(n => n.includes('超出')));
}

// 8. 全灭/超时：地面全灭立即判失败（不再等待增援）；超时优先判失败。
{
  const endSession = (over = {}) => ({
    status: 'active', elapsed: 0, objectives: [{ done: true }], extracted: [],
    reserve: [], startPlayerCount: 1, mission: { id: 'm', name: 'm', reward: {} },
    kills: 0, killsByType: {}, deadRosterIds: [], deploymentCost: 0, result: null, ...over
  });
  const endWorld = (players = [], linked = true) => {
    const notes = [];
    return {
      notes, config: { economy: {} }, queryTeam: () => players,
      squadHasLink: () => linked, notify: (m) => notes.push(m),
      eventBus: { emit: () => {} }
    };
  };

  let s = endSession({ reserve: ['C1'] });
  let w = endWorld([]);
  checkEnd(w, s);
  assert.equal(s.status, 'ended', '地面全灭应立即判失败，不等待预备队增援');
  assert.equal(s.result.success, false);

  s = endSession({ reserve: ['C1'], elapsed: 3601 });
  w = endWorld([]);
  checkEnd(w, s);
  assert.equal(s.status, 'ended');
  assert.equal(s.result.success, false);
  assert.ok(s.result.reason.includes('超时'));

  s = endSession();
  w = endWorld([]);
  checkEnd(w, s);
  assert.equal(s.status, 'ended');
  assert.equal(s.result.success, false);

  s = endSession({ extracted: [{ rosterId: 'C1' }] });
  w = endWorld([]);
  checkEnd(w, s);
  assert.equal(s.status, 'ended');
  assert.equal(s.result.success, true);

  const linkedEntity = { get: (k) => k === 'team' ? { squadId: 'A', name: '甲' } : k === 'unit' ? { rosterId: 'C1' } : null };
  s = endSession();
  w = endWorld([linkedEntity], false);
  checkEnd(w, s);
  assert.equal(s.status, 'ended');
  assert.ok(s.result.reason.includes('失联'));

  assert.equal(typeof Object.getOwnPropertyDescriptor(GameSession.prototype, 'reserve').get, 'function');
  assert.equal(typeof Object.getOwnPropertyDescriptor(GameSession.prototype, 'pods').get, 'function');
}

// 9. 键位与存档：作用域冲突、改键/恢复默认、SaveZip 校验、畸形 ZIP 拒绝。
{
  assert.equal(scopesConflict('direct', 'command'), true);
  assert.equal(scopesConflict('direct', 'camera'), false);
  assert.equal(scopesConflict('command', 'time'), true);
  assert.equal(scopesConflict('system', 'command'), false);

  const original = {};
  const ok = applyKeybind(original, 'pause', 'z');
  assert.equal(ok.ok, true);
  assert.equal(ok.settings.keybinds.pause, 'z');
  assert.equal(original.keybinds, undefined, 'applyKeybind 不能原地修改入参');
  assert.equal(applyKeybind({}, 'pause', 'w').ok, false, '全局键与镜头键不能共用');
  assert.equal(applyKeybind({}, 'directForward', 'q').ok, false, '接管键与全选不能共用');
  assert.equal(applyKeybind({}, 'pause', 'f1').ok, false, '固定键不能绑定');
  assert.equal(applyKeybind({}, 'devConsole', 'x').ok, false, '系统固定动作不能改键');
  assert.ok(conflictText({ kind: 'reserved' }, 'f1').includes('固定'));

  const reset = resetKeybind({ keybinds: { pause: 'z' } }, 'pause');
  assert.equal(reset.ok, true);
  assert.equal(reset.settings.keybinds.pause, undefined);
  assert.equal(resetKeybind({ keybinds: { selectAll: 'p', pause: 'z' } }, 'pause').ok, false, '默认键被占用时应拒绝恢复');

  assert.throws(() => validateSavePayload(null));
  assert.throws(() => validateSavePayload({ version: 2, state: { version: 1 } }));
  assert.throws(() => validateSavePayload({ version: 1, state: { version: 2 } }));
  assert.throws(() => validateSavePayload({ version: 1, state: { version: 1, warehouse: { ammo: { '步枪弹': -1 } } } }));
  const valid = validateSavePayload({ version: 1, state: rawState({ money: 7 }) });
  assert.equal(valid.state.money, 7);
  await assert.rejects(importSaveZip({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }));

  assert.equal(KEYBIND_DEFS.stop.default, 'delete');
  assert.ok(WAREHOUSE_TABS.some(t => t.id === 'weapons'));
  assert.equal(SLOT_LABELS.primary, '主武器');
}

// 9b. 仓库 MC 交互：拾取 / 放置路由、快速转移与图标占位符。
{
  const heldAmmo = { source: 'warehouse', kind: 'ammo', name: '步枪弹', count: 12 };
  assert.equal(planPlacement(heldAmmo, { source: 'backpack', cloneId: 'C1' }).op, 'transferToClone');
  assert.deepEqual(planPlacement(heldAmmo, { source: 'backpack', cloneId: 'C1' }, { count: 5 }).args, ['C1', 'ammo', '步枪弹', 5]);
  assert.equal(planPlacement(heldAmmo, { source: 'slot', slot: 'armor', cloneId: 'C1' }).ok, false);
  assert.equal(planPlacement({ source: 'warehouse', kind: 'weapons', name: '制式步枪', count: 1 }, { source: 'slot', slot: 'primary', cloneId: 'C1' }).op, 'equipFromWarehouse');
  assert.equal(planPlacement({ source: 'backpack', cloneId: 'C1', kind: 'items', name: '绷带', count: 3 }, { source: 'warehouse' }).op, 'transferToWarehouse');
  assert.equal(planPlacement({ source: 'slot', cloneId: 'C1', slot: 'primary', kind: 'weapons', name: '制式步枪', count: 1 }, { source: 'warehouse' }).op, 'unequipToWarehouse');
  assert.equal(planPlacement(heldAmmo, { source: 'warehouse', kind: 'weapons', name: '手枪' }).ok, false, '不同物品不能合并');
  assert.equal(planPlacement(heldAmmo, { source: 'warehouse', kind: 'ammo', name: '手枪弹' }).ok, false, '不同物品不能合并');
  assert.equal(planPlacement(heldAmmo, { source: 'warehouse', kind: 'ammo', name: '手枪弹' }).reason, '只能与同种物品合并');
  assert.equal(planPlacement(heldAmmo, { source: 'warehouse', kind: 'ammo', name: '步枪弹' }).op, 'cancel');
  assert.equal(planPlacement(heldAmmo, { source: 'warehouse', kind: 'ammo', name: '' }).op, 'cancel', '空白仓库格表示取消 / 放回');

  assert.equal(planQuickTransfer({ source: 'warehouse', kind: 'weapons', name: '制式步枪', count: 1 }, 'C1').args[1], 'primary');
  assert.equal(planQuickTransfer({ source: 'warehouse', kind: 'armor', name: '标准护甲', count: 1 }, 'C1').args[1], 'armor');
  assert.equal(planQuickTransfer({ source: 'warehouse', kind: 'ammo', name: '步枪弹', count: 9 }, 'C1').args[3], 9);
  assert.equal(planQuickTransfer({ source: 'backpack', kind: 'items', name: '绷带', count: 2, cloneId: 'C1' }).op, 'transferToWarehouse');
  assert.equal(planQuickTransfer({ source: 'warehouse', kind: 'ammo', name: '步枪弹', count: 1 }, null).ok, false);

  const fake = { transferToClone: (...args) => ({ ok: true, args }) };
  assert.deepEqual(applyPlan(fake, { ok: true, op: 'transferToClone', args: ['C1', 'ammo', '步枪弹', 4] }).args, ['C1', 'ammo', '步枪弹', 4]);
  assert.equal(applyPlan(fake, { ok: true, op: 'cancel' }).cancelled, true);
  assert.equal(applyPlan(fake, { ok: false, reason: '拒绝' }).reason, '拒绝');

  const a1 = iconFor('ammo', '步枪弹');
  const a2 = iconFor('ammo', '步枪弹');
  const w1 = iconFor('weapons', '制式步枪');
  assert.equal(a1.key, a2.key);
  assert.equal(a1.char, '步');
  assert.equal(a1.svg, a2.svg);
  assert.ok(a1.svg.startsWith('<svg') && a1.svg.includes('步'), '图标必须是含首字的内联 SVG');
  assert.equal(w1.char, '制');
  assert.equal(iconFor('armor', '标准护甲').char, '标');
  assert.equal(iconFor('items', '绷带').char, '绷');
  assert.equal(iconFor('items', '绷带', '急救绷带').char, '急', '优先使用显示名 label 的首字');
  assert.notEqual(a1.key, w1.key);
  assert.notEqual(iconFor('items', '绷带').key, iconFor('items', '绷条').key, '首字相同的物品也必须可区分');
}

// 10. 音频：事件映射、节流、距离过滤、无播放器/无 AudioContext 静默降级。
{
  assert.equal(SFX_EVENT_MAP.weaponFire, 'weapon-fire');
  assert.equal(SFX_EVENT_MAP.explosion, 'explosion');
  assert.ok(SFX_THROTTLE_MS['weapon-fire'] > 0);
  assert.ok(SFX_MAX_DISTANCE['weapon-fire'] > 0);

  const played = [];
  const router = new SfxRouter({ play: (sfx) => played.push(sfx), clock: () => 0 });
  assert.equal(router.route('weaponFire', {}, 0), 'weapon-fire');
  assert.equal(router.route('weaponFire', {}, 10), null, '高频枪声必须节流');
  assert.equal(router.route('weaponFire', {}, 80), 'weapon-fire');
  assert.equal(router.route('notify', { kind: 'warn' }, 1000), 'warning');
  assert.equal(router.route('notify', { kind: 'info' }, 1100), null);

  const near = new SfxRouter({ play: () => {}, listener: () => ({ x: 0, z: 0 }) });
  assert.equal(near.route('weaponFire', { x: 1000, z: 0 }, 0), null, '远处枪声应被距离过滤');
  assert.equal(near.route('weaponFire', { x: 100, z: 0 }, 0), 'weapon-fire');

  const handlers = new Map();
  const bus = {
    on(e, f) { handlers.set(e, [...(handlers.get(e) || []), f]); },
    off(e, f) { handlers.set(e, (handlers.get(e) || []).filter(x => x !== f)); },
    emit(e, p) { for (const f of handlers.get(e) || []) f(p); }
  };
  const busPlayed = [];
  const attached = new SfxRouter({ play: (sfx) => busPlayed.push(sfx), clock: () => 0 }).attach(bus);
  bus.emit('weaponFire', {});
  assert.equal(busPlayed.length, 1);
  attached.detach();
  bus.emit('weaponFire', {});
  assert.equal(busPlayed.length, 1, 'detach 后不应继续响应事件');
  assert.doesNotThrow(() => new SfxRouter().route('weaponFire', {}, 0));
}

// 11. 寻路与任务点位：区分 blocked / budget / found，预算耗尽不当作不可达。
{
  const flatMap = {
    size: 100, half: 50,
    isBlocked: () => false, slopeAt: () => 0, isWater: () => false,
    isRoad: () => false, isSwamp: () => false, isField: () => false, waterDepth: () => 0
  };
  const ps = new PathService(flatMap, 4);
  const found = ps.findPathDetailed({ x: -40, z: -40 }, { x: 40, z: 40 });
  assert.equal(found.ok, true);
  assert.equal(found.status, 'found');
  const budget = ps.findPathDetailed({ x: -40, z: -40 }, { x: 40, z: 40 }, { maxNodes: 1 });
  assert.equal(budget.status, 'budget');

  const fakeMap = {
    pathService: {
      findPathDetailed: () => ({ ok: false, status: 'budget', path: null })
    }
  };
  assert.deepEqual(isPointReachable(fakeMap, { x: 0, z: 0 }, { x: 10, z: 10 }), { ok: true, status: 'budget' });
  fakeMap.pathService.findPathDetailed = () => ({ ok: false, status: 'blocked', path: null });
  assert.equal(isPointReachable(fakeMap, { x: 0, z: 0 }, { x: 10, z: 10 }).ok, false);
  fakeMap.pathService.findPathDetailed = () => ({ ok: true, status: 'found', path: [{ x: 9, z: 10 }] });
  assert.equal(isPointReachable(fakeMap, { x: 0, z: 0 }, { x: 10, z: 10 }).ok, true);

  const prepMap = {
    isBlocked: () => false, isWater: () => false, findOpenPoint: () => ({ x: 50, z: 50 }),
    pathService: { findPathDetailed: () => ({ ok: true, status: 'found', path: [{ x: 30, z: 30 }] }) }
  };
  const prepared = prepareMissionPoints(prepMap, { range: () => 0 }, { x: 0, z: 0 }, { x: 30, z: 30 });
  assert.deepEqual(prepared.insertion, { x: 0, z: 0 });
  assert.deepEqual(prepared.extraction, { x: 30, z: 30 });
  assert.deepEqual(prepared.warnings, []);
}

// 12. 仓库配装纯函数：数量校验、拖拽解析与转移路由。
{
  const { c } = freshCampaign({
    warehouse: { weapons: { '制式步枪': 1, '手枪': 1 }, armor: {}, ammo: { '步枪弹': 10, '手枪弹': 3 }, items: {} }
  });
  assert.equal(parseQuantity('5'), 5);
  assert.equal(parseQuantity(5), 5);
  for (const bad of ['', '0', '-1', '1.5', 'abc', null, 1.5, -1, 0]) assert.equal(parseQuantity(bad), null);
  assert.equal(parseDragPayload('not json'), null);
  assert.equal(parseDragPayload(JSON.stringify({ source: 'warehouse', kind: 'ammo', name: '步枪弹', count: 2 })).count, 2);
  assert.equal(parseDragPayload(JSON.stringify({ source: 'bad', kind: 'ammo', name: '步枪弹', count: 2 })), null);
  assert.equal(dropSpec('slot', { kind: 'weapons', name: '制式步枪', cloneId: 'C1', slot: 'primary', count: 9 }).count, 1);

  let r = applyDrop(c, dropSpec('warehouse', { kind: 'ammo', name: '步枪弹', count: 2 }), { source: 'backpack', cloneId: 'C1' });
  assert.equal(r.ok, true);
  assert.equal(c.getClone('C1').equipment.ammo['步枪弹'], 2);
  assert.equal(c.state.warehouse.ammo['步枪弹'], 8);

  r = applyDrop(c, dropSpec('backpack', { kind: 'ammo', name: '步枪弹', count: 1, cloneId: 'C1' }), { source: 'warehouse' });
  assert.equal(r.ok, true);
  assert.equal(c.state.warehouse.ammo['步枪弹'], 9);

  r = applyDrop(c, dropSpec('warehouse', { kind: 'weapons', name: '制式步枪', count: 1 }), { source: 'slot', cloneId: 'C1', slot: 'primary' });
  assert.equal(r.ok, true);
  assert.equal(c.getClone('C1').equipment.primary, '制式步枪');

  r = applyDrop(c, dropSpec('slot', { kind: 'weapons', name: '制式步枪', cloneId: 'C1', slot: 'primary' }), { source: 'warehouse' });
  assert.equal(r.ok, true);
  assert.equal(c.getClone('C1').equipment.primary, null);

  r = applyDrop(c, dropSpec('warehouse', { kind: 'ammo', name: '手枪弹', count: 1 }), { source: 'warehouse', kind: 'ammo', name: '步枪弹' });
  assert.equal(r.ok, false, '不同物品不能合并/转换');
  assert.equal(c.state.warehouse.ammo['步枪弹'], 9);
  assert.equal(c.state.warehouse.ammo['手枪弹'], 3);

  r = applyDrop(c, dropSpec('warehouse', { kind: 'ammo', name: '步枪弹', count: 1 }), { source: 'warehouse', kind: 'ammo', name: '步枪弹' });
  assert.equal(r.ok, true);
  assert.equal(r.cancelled, true);
  assert.equal(c.state.warehouse.ammo['步枪弹'], 9);

  assert.equal(applyDrop(c, null, { source: 'warehouse' }).ok, false);
  assert.equal(applyDrop(c, dropSpec('warehouse', { kind: 'ammo', name: '步枪弹', count: 1 }), { source: 'slot', cloneId: 'C1', slot: 'armor' }).ok, false);
  assert.equal(applyDrop(c, dropSpec('backpack', { kind: 'ammo', name: '步枪弹', count: 1, cloneId: 'C1' }), { source: 'backpack', cloneId: 'C1' }).ok, false);
  assert.equal(applyDrop(c, dropSpec('warehouse', { kind: 'ammo', name: '步枪弹', count: 1 }), { source: 'warehouse', kind: 'ammo', name: '' }).cancelled, true);
}

// 13. acquireToClone 原子性：仓库库存 + 补购合计超重时，资金、背包与仓库都不变。
{
  const ui = Object.create(UI.prototype);
  ui.data = realData;

  const { c } = freshCampaign({
    money: 10000,
    warehouse: { weapons: {}, armor: {}, ammo: { '步枪弹': 400 }, items: {} }
  });
  ui.campaign = c;
  const beforeMoney = c.money;
  const bad = ui.acquireToClone('ammo', '步枪弹', 501, c.getClone('C3'));
  assert.equal(bad.ok, false);
  assert.equal(c.money, beforeMoney, '超重失败不能扣款');
  assert.equal(c.getClone('C3').equipment.ammo['步枪弹'] || 0, 0, '超重失败不能留下补购弹药');
  assert.equal(c.state.warehouse.ammo['步枪弹'], 400, '超重失败不能动仓库库存');

  const { c: c2 } = freshCampaign({
    money: 10000,
    warehouse: { weapons: {}, armor: {}, ammo: { '步枪弹': 40 }, items: {} }
  });
  ui.campaign = c2;
  const before2 = c2.money;
  const ok = ui.acquireToClone('ammo', '步枪弹', 100, c2.getClone('C3'));
  assert.equal(ok.ok, true);
  assert.equal(ok.cost, 87);
  assert.equal(c2.money, before2 - 87);
  assert.equal(c2.getClone('C3').equipment.ammo['步枪弹'], 100);
  assert.equal(c2.state.warehouse.ammo['步枪弹'], undefined, '仓库库存应全部转入背包');
}

// 14. MC 式手持交互：视图扣除（源格留洞不回填）+ 点击/交换/装备槽计划 + 交换原子回滚。
{
  const A = { kind: 'ammo', name: '步枪弹', count: 10 };
  const B = { kind: 'ammo', name: '手枪弹', count: 3 };
  const slots = [A, B, null];
  const part = overlayHandSlots(slots, { source: 'warehouse', kind: 'ammo', name: '步枪弹', count: 4 }, 'warehouse');
  assert.equal(part[0].count, 6, '手持只抠数量，不挪动其它格子');
  assert.equal(part[1], B);
  const all = overlayHandSlots(slots, { source: 'warehouse', kind: 'ammo', name: '步枪弹', count: 10 }, 'warehouse');
  assert.equal(all[0], null, '整叠拿起后源格留洞');
  assert.equal(all[1], B, '源格不回填，后面物品不前进');
  const bp = overlayHandSlots([B], { source: 'backpack', cloneId: 'C2', kind: 'ammo', name: '手枪弹', count: 3 }, 'backpack', 'C1');
  assert.equal(bp[0], B, '别的克隆体背包不受影响');

  const heldAmmo = { source: 'warehouse', kind: 'ammo', name: '步枪弹', count: 12 };
  // 同容器不同物品：noop（继续留在鼠标上）
  assert.equal(planGuiAction(heldAmmo, { source: 'warehouse', kind: 'ammo', name: '手枪弹', count: 3 }).op, 'noop');
  // 放回自己的空洞
  assert.equal(planGuiAction(heldAmmo, { source: 'warehouse' }).op, 'return');
  // 右键只放 1 个；右键点不同物品 = noop
  assert.equal(planGuiAction(heldAmmo, { source: 'backpack', cloneId: 'C1' }, { button: 'right' }).args[3], 1);
  assert.equal(planGuiAction(heldAmmo, { source: 'backpack', cloneId: 'C1', kind: 'items', name: '绷带', count: 2 }, { button: 'right' }).op, 'noop');
  // 同类合并：仓库 → 背包
  const merge = planGuiAction(heldAmmo, { source: 'backpack', cloneId: 'C1', kind: 'ammo', name: '步枪弹', count: 5 });
  assert.equal(merge.op, 'transferToClone');
  assert.deepEqual(merge.args, ['C1', 'ammo', '步枪弹', 12]);
  // 不同类型交换：仓库 ↔ 背包是 steps
  const swap = planGuiAction(heldAmmo, { source: 'backpack', cloneId: 'C1', kind: 'items', name: '绷带', count: 2 });
  assert.equal(swap.op, 'steps');
  assert.equal(swap.steps.length, 2);
  // 装备槽类型匹配 / 不匹配
  assert.equal(planGuiAction(heldAmmo, { source: 'slot', cloneId: 'C1', slot: 'primary', kind: 'weapons', name: '制式步枪', count: 1 }).ok, false);
  assert.equal(planGuiAction({ source: 'warehouse', kind: 'weapons', name: '制式步枪', count: 1 }, { source: 'slot', cloneId: 'C1', slot: 'primary', kind: 'weapons', name: '手枪', count: 1 }).op, 'equipFromWarehouse');
  assert.equal(planGuiAction({ source: 'warehouse', kind: 'weapons', name: '制式步枪', count: 1 }, { source: 'slot', cloneId: 'C1', slot: 'armor', kind: 'armor', name: '标准护甲', count: 1 }).ok, false);
  // 装备槽 → 仓库 = 卸下；装备槽 → 背包 = 拒绝
  assert.equal(planGuiAction({ source: 'slot', cloneId: 'C1', slot: 'primary', kind: 'weapons', name: '制式步枪', count: 1 }, { source: 'warehouse', kind: 'weapons', name: '手枪', count: 1 }).op, 'unequipToWarehouse');
  assert.equal(planGuiAction({ source: 'slot', cloneId: 'C1', slot: 'primary', kind: 'weapons', name: '制式步枪', count: 1 }, { source: 'backpack', cloneId: 'C1' }).ok, false);
  // 装备槽原位放回
  assert.equal(planGuiAction({ source: 'slot', cloneId: 'C1', slot: 'primary', kind: 'weapons', name: '制式步枪', count: 1 }, { source: 'slot', cloneId: 'C1', slot: 'primary' }).op, 'return');

  // 复合步骤：中途失败整体回滚
  let state = { v: 1 };
  const fake = {
    _snapshot: () => ({ v: state.v }),
    _restore: (s) => { state = { v: s.v }; },
    save: () => {},
    a: () => { state.v = 2; return { ok: true }; },
    b: () => ({ ok: false, reason: '超出负重上限' })
  };
  const fail = applyGuiPlan(fake, { ok: true, op: 'steps', steps: [['a'], ['b']] });
  assert.equal(fail.ok, false);
  assert.equal(state.v, 1, '复合步骤失败必须整体回滚');

  // 真实战役：仓库 ↔ 背包交换后数据正确
  const { c } = freshCampaign({ warehouse: { weapons: {}, armor: {}, ammo: { '步枪弹': 10, '手枪弹': 20 }, items: {} } });
  const cl = c.getClone('C1');
  cl.equipment.ammo = { ...(cl.equipment.ammo || {}), '手枪弹': 3 };
  const whSlots = c.warehouseLayout({ kind: 'all' }).slots;
  const bpSlots = c.cloneLayout(cl).slots;
  const whAmmo = whSlots.find(s => s && s.kind === 'ammo' && s.name === '步枪弹');
  const bpPistol = bpSlots.find(s => s && s.kind === 'ammo' && s.name === '手枪弹');
  const held = { source: 'warehouse', kind: whAmmo.kind, name: whAmmo.name, count: whAmmo.count };
  const targetInfo = { source: 'backpack', cloneId: cl.id, kind: bpPistol.kind, name: bpPistol.name, count: bpPistol.count };
  const p = planGuiAction(held, targetInfo);
  assert.equal(p.op, 'steps');
  const okSwap = applyGuiPlan(c, p);
  assert.equal(okSwap.ok, true, '仓库 ↔ 背包交换应成功');
  assert.equal(c.state.warehouse.ammo['步枪弹'], undefined);
  assert.equal(c.state.warehouse.ammo['手枪弹'], 23);
  assert.equal(c.getClone('C1').equipment.ammo['步枪弹'], 10);
  assert.equal(c.getClone('C1').equipment.ammo['手枪弹'], undefined);
  // 仓库 → 装备槽：类型不符拒绝且不改动
  const wrongEquip = planGuiAction({ source: 'warehouse', kind: 'ammo', name: '手枪弹', count: 23 }, { source: 'slot', cloneId: 'C1', slot: 'primary', kind: 'weapons', name: '手枪', count: 1 });
  assert.equal(wrongEquip.ok, false);
}

// ---------------------------------------------------------------------------
// 15. B2 体素方块 + 台阶/蹲高 + 预制建筑 + C 投放冲击 / 撤离参数
// ---------------------------------------------------------------------------
{
  const blocksData = read('blocks.json');
  const bs = new BlockStore({ cell: blocksData.cell || 0.5, materials: blocksData.materials, featureMaterial: blocksData.featureMaterial, groundAt: () => 0 });
  // 1.0m 高方块列（2 块）：蹲下（0.9）可通过；站立（1.8）不可过
  bs.addBox(10, 10, 0.5, 0.5, 0, 1.0, null);
  let info = bs.columnInfo(10.25, 10.25, 0);
  assert.ok(Math.abs(info.surface - 1.0) < 1e-6, '1.0m 方块列顶面应为 1.0');
  // 2.0m 高（4 块）：站立可通过
  bs.addBox(14, 10, 0.5, 0.5, 0, 2.0, null);
  info = bs.columnInfo(14.25, 10.25, 0);
  assert.ok(Math.abs(info.surface - 2.0) < 1e-6, '2.0m 方块列顶面应为 2.0');
  assert.equal(bs.solidAt(14.25, 1.0, 10.25), true);
  // 0.5m 单块：台阶（步高 0.5m）
  bs.addBox(18, 10, 0.5, 0.5, 0, 0.5, null);
  assert.equal(bs.solidAt(18.25, 0.25, 10.25), true);
  // 破坏：伤害足够时删除方块；feature 全毁时 destroyedFeatures 返回
  const feat = { id: 'F-TEST', kind: 'wall', blocks: true };
  bs.addBox(24, 10, 0.5, 0.5, 0, 1.0, feat);
  const gone = bs.damageSphere(24.25, 0.5, 10.25, 1.0, 99999);
  assert.equal(bs.hasColumn(24.25, 10.25), false, '伤害应摧毁 0.5m 方块');
  assert.ok(gone.some(f => f.id === 'F-TEST'), 'feature 方块全毁应返回 destroyedFeatures');
  // 预制建筑：bunker prefab 可批量放置
  const prefab = blocksData.prefabs?.bunker;
  if (prefab) {
    const n = bs.addPrefab(prefab, 40, 40, { baseY: 0 });
    assert.ok(n > 0, 'prefab 应生成方块');
  }
  // 台阶/蹲身/站立高度常量
  assert.equal(STEP_HEIGHT, 0.5);
  assert.equal(CROUCH_CLEARANCE, 1.0);
  assert.equal(STAND_CLEARANCE, 1.8);
}
{
  // 投放冲击：默认整片必杀——落点 impactRadius(15m) 内任意距离直接致死，半径外 0
  assert.equal(dropImpactPersonDamage(0, DEFAULT_DROP), 99999);
  assert.equal(dropImpactPersonDamage(14.9, DEFAULT_DROP), 99999);
  assert.equal(dropImpactPersonDamage(15, DEFAULT_DROP), 99999);
  assert.equal(dropImpactPersonDamage(15.01, DEFAULT_DROP), 0);
  assert.equal(dropImpactPersonDamage(30, DEFAULT_DROP), 0);
  // 投放点合法化：越界夹回图内
  const fakeMap = { half: 100, size: 200, isDeepWater: () => false };
  const pt = resolveDropPoint({ mapService: fakeMap }, 999, -999);
  assert.equal(pt.x, 92);
  assert.equal(pt.z, -92);
  assert.equal(pt.adjusted, true);
  // 投放确认：清草树 + 砸方块 + 设置落点 + 每队一舱
  const mapSvc = {
    half: 100, size: 200, isDeepWater: () => false,
    baseHeightAt: () => 0, getHeightAt: () => 0,
    blocks: new BlockStore({ cell: 0.5, materials: read('blocks.json').materials, groundAt: () => 0 }),
    decor: [
      { type: 'tree', x: 5, y: 0, z: 5, alive: true },
      { type: 'grass', x: 60, y: 0, z: 60, alive: true }
    ],
    pathService: { refreshArea() {}, removeFeature() {} }
  };
  mapSvc.blocks.addBox(0, 0, 1, 1, 0, 2.0, null);
  const fired = [];
  const fakeWorld = {
    config: {}, session: { drop: { pending: true, pods: [] } }, mapService: mapSvc, time: 0,
    rng: { next: () => 0.5, range: (a, b) => (a + b) / 2 },
    queryTeam: () => [], query: () => [], addEffect: (e) => fired.push(e),
    eventBus: { emit() {} },
    pathService: mapSvc.pathService
  };
  const res = confirmDrop(fakeWorld, 0, 0);
  assert.equal(res.ok, true);
  assert.equal(fakeWorld.session.drop.pending, false);
  assert.deepEqual(fakeWorld.session.drop.point, { x: 0, z: 0 });
  // 冲击结算延迟到投放舱触地（finishDrop）才执行：确认选点阶段不提前破坏
  assert.equal(mapSvc.blocks.hasColumn(0.25, 0.25), true, '确认选点时不应提前砸毁方块');
  assert.equal(mapSvc.decor[0].alive, true, '确认选点时不应提前清草树');
  finishDrop(fakeWorld);
  assert.equal(mapSvc.blocks.hasColumn(0.25, 0.25), false, '触地后落点正下方方块应被砸毁');
  assert.equal(mapSvc.decor[0].alive, false, '触地后 15m 内树应被清除');
  assert.equal(mapSvc.decor[1].alive, true, '15m 外草不受影响');
  // data/drop.json 默认值与需求一致
  const dropData = read('drop.json');
  assert.equal(dropData.impactRadius, 15);
  assert.equal(dropData.killAllInRadius, true);
  assert.equal(dropData.returnPodHp, 6000);
  assert.equal(dropData.returnPodAmount ?? 1, 1);
  // 所有正式任务撤离圈半径已加大（≥36m）
  for (const m of Object.values(missions.missions || missions)) {
    if (!m || !m.extraction) continue;
    assert.ok((m.extraction.radius || 0) >= 36, `任务 ${m.id || m.name} 撤离半径应加大`);
  }
  // 撤离站点 3 个 + 返回舱血量/倒计时默认值
  assert.equal(DEFAULT_DROP.returnPodHp, 6000);
  assert.equal(DEFAULT_DROP.returnPodHold, 5);
}

console.log('ALL_TESTS_OK');
