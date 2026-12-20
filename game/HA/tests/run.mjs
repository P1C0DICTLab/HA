import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { explosionDamage } from '../src/sim/systems/ExplosionSystem.js';
import { protectionFor, DAMAGE_TYPES } from '../src/sim/Damage.js';
import { bodyProfile } from '../src/sim/components/index.js';
import { canSeeEntity } from '../src/sim/systems/PerceptionSystem.js';
import { enemyTargetAllowed } from '../src/sim/ai/MemberAI.js';
import { World } from '../src/core/World.js';
import { exportSaveZip, importSaveZip } from '../src/campaign/SaveZip.js';
import { keybindsFor, keyLabel, normalizeKey, DEFAULT_KEYBINDS } from '../src/app/Keybinds.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => JSON.parse(fs.readFileSync(path.join(root, 'data', f), 'utf8'));
const weapons = read('weapons.json');
const ammo = read('ammo.json');
const units = read('units.json');
const economy = read('economy.json');
const missions = read('missions.json');
const medical = read('medical.json');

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
assert.equal(normalizeKey(' '), 'space');
assert.equal(keyLabel('delete'), 'Del');

console.log('ALL_TESTS_OK');
