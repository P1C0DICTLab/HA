import { Entity } from '../core/Entity.js';
import {
  createTransform, createTeam, createHealth, createMedical, createInventory,
  createWeaponState, createAI, createVision, createCover, createLootTable
} from './components/index.js';

export function spawnClone(world, spec) {
  const data = world.config;
  const def = data.units[spec.type];
  if (!def) throw new Error('unknown clone type ' + spec.type);
  const e = new Entity(spec.id || ('P-' + spec.type + '-' + Math.floor(world.rng.next() * 1e6)), world);
  const x = spec.x, z = spec.z;
  const y = world.mapService ? world.mapService.getHeightAt(x, z) : 0;
  const loadout = spec.loadout || def.defaultLoadout;
  e.add('transform', createTransform(x, y, z, spec.yaw ?? 0));
  e.add('team', createTeam('player', spec.squadId || 'A', def.role, spec.name || def.label));
  e.add('unit', { def, type: spec.type, isClone: true, rosterId: spec.rosterId || null, perks: Array.isArray(spec.perks) ? spec.perks.slice() : [] });
  const health = createHealth(def, data, spec.upgrades || {}, loadout?.armor);
  if (spec.wounds) {
    for (const [part, ratio] of Object.entries(spec.wounds)) {
      if (health.parts[part]) health.parts[part].hp *= ratio;
    }
  }
  e.add('health', health);
  e.add('medical', createMedical(def, data));
  const inv = createInventory(def, loadout, data, spec.upgrades || {});
  e.add('inventory', inv);
  e.add('weapon', {
    primary: createWeaponState(inv.primaryName, data, inv),
    sidearm: createWeaponState(inv.sidearmName, data, inv),
    active: inv.primaryName ? 'primary' : 'sidearm'
  });
  e.add('vision', createVision(data.sim.visionRanges));
  e.add('cover', createCover());
  const xp = spec.xp || 0;
  const rank = spec.rank || 0;
  e.add('ai', createAI(def.role, spec.squadId || 'A', {
    xp, skill: Math.min(1, 0.45 + Math.min(0.45, xp / 3000) + rank * 0.04), morale: 70
  }));
  e.get('ai').rank = rank;
  e.get('ai').weaponSkill = spec.upgrades?.marksmanship || 0;
  e.get('ai').rankAccuracyMul = 1 + rank * (data.economy?.cloneXp?.rankAccuracyPerLevel ?? 0.02);
  e.add('bark', { text: '', color: def.barkColor, until: 0, kind: '' });
  if (def.role === 'radio') e.get('ai').radio = true;
  world.spawn(e);
  return e;
}

export function spawnEnemy(world, type, x, z, squadId = 'E', faction = null, opts = {}) {
  const data = world.config;
  const def = data.units[type];
  if (!def) throw new Error('unknown enemy type ' + type);
  const e = new Entity(opts.id || ('E-' + type + '-' + Math.floor(world.rng.next() * 1e6)), world);
  const y = world.mapService ? world.mapService.getHeightAt(x, z) : 0;
  e.add('transform', createTransform(x, y, z, opts.yaw ?? world.rng.range(0, Math.PI * 2)));
  e.add('team', createTeam(faction || def.faction || 'scrap', squadId, type, def.label));
  e.add('unit', { def, type, isClone: def.kind === 'clone', enemy: true });
  const health = createHealth(def, data, {});
  if (opts.hpScale) {
    for (const p of Object.values(health.parts)) { p.hp *= opts.hpScale; p.max *= opts.hpScale; }
    health.total *= opts.hpScale; health.maxTotal *= opts.hpScale;
  }
  e.add('health', health);
  if (def.kind !== 'robot') e.add('medical', createMedical(def, data));
  const wname = opts.weapon || (def.weaponChoices ? def.weaponChoices[world.rng.int(0, def.weaponChoices.length - 1)] : def.weapon);
  const inv = { items: {}, ammo: {}, capacity: 999, armorName: null, primaryName: wname, sidearmName: null, mass: 0, loot: {} };
  if (wname) inv.ammo[data.weapons[wname].ammo] = 9999;
  e.add('inventory', inv);
  e.add('weapon', {
    primary: createWeaponState(wname, data, inv),
    sidearm: null, active: 'primary'
  });
  e.add('vision', createVision(data.sim.visionRanges));
  e.add('cover', createCover());
  const ai = createAI(def.role || 'enemy', squadId, {
    faction: e.get('team').faction,
    aggression: opts.aggression ?? 0.8,
    skill: opts.skill ?? (0.35 + (data.missions?.procedural ? 0 : 0))
  });
  ai.morale = def.kind === 'robot' ? 100 : 65;
  e.add('ai', ai);
  e.add('bark', { text: '', color: def.barkColor, until: 0, kind: '' });
  world.spawn(e);
  return e;
}

export function spawnCrate(world, x, z, opts = {}) {
  const data = world.config;
  const e = new Entity(opts.id || ('L-' + Math.floor(world.rng.next() * 1e6)), world);
  const y = world.mapService ? world.mapService.getHeightAt(x, z) : 0;
  e.add('transform', createTransform(x, y, z, 0));
  const crateLabel = opts.label || (opts.kind === 'airdrop' ? '空投箱' : opts.kind === 'objective' ? '任务物资' : '补给箱');
  const crateSize = opts.kind === 'airdrop' ? 1.35 : opts.kind === 'objective' ? 1.1 : 1.0;
  e.add('team', createTeam('neutral', 'loot', 'crate', crateLabel));
  e.add('loot', {
    money: opts.money ?? world.rng.int(30, 90),
    items: opts.items || {},
    picked: false, kind: opts.kind || 'supply',
    value: opts.value || 0
  });
  e.add('visual', { kind: 'crate', size: crateSize, variant: opts.kind || 'supply' });
  world.spawn(e);
  return e;
}

export function spawnZone(world, kind, x, z, radius, opts = {}) {
  const e = new Entity(opts.id || ('Z-' + kind + '-' + Math.floor(world.rng.next() * 1e6)), world);
  const map = world.mapService;
  const y = map ? map.getHeightAt(x, z) : 0;
  // 判定区域是带高度的圆柱：记录圈内地形起伏，供渲染抬升与高度判定使用。
  let minY = y, maxY = y;
  if (map) {
    for (let i = 0; i < 12; i++) {
      const ang = i / 12 * Math.PI * 2;
      const h = map.getHeightAt(x + Math.cos(ang) * radius * 0.7, z + Math.sin(ang) * radius * 0.7);
      if (h < minY) minY = h;
      if (h > maxY) maxY = h;
    }
  }
  e.add('transform', createTransform(x, y, z, 0));
  e.add('team', createTeam(opts.faction || 'neutral', 'zone', kind, opts.label || kind));
  e.add('zone', {
    kind, radius, label: opts.label || kind, active: opts.active ?? true,
    hold: opts.hold || 0, progress: 0, owner: null, objectId: opts.objectId || null,
    baseY: minY, topY: maxY, verticalRange: Math.max(8, maxY - minY + 6)
  });
  world.spawn(e);
  return e;
}

export function lootRoll(world, loot) {
  return createLootTable(loot, world.rng);
}
