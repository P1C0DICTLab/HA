import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { explosionDamage } from '../src/sim/systems/ExplosionSystem.js';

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

console.log('ALL_TESTS_OK');
