import { clamp } from '../../core/math.js';

const CLONE_PARTS = ['head', 'chest', 'handL', 'handR', 'wingL', 'wingR', 'abdomen', 'legL', 'legR'];

export function createTransform(x = 0, y = 0, z = 0, yaw = 0) {
  return { x, y, z, yaw, vx: 0, vz: 0, altitude: 0 };
}

export function createTeam(faction, squadId, role, name = '') {
  return { faction, squadId, role, name, squadName: squadId };
}

export function createHealth(def, data, upgrades = {}, armorName = null) {
  const bases = data.units.partBases;
  const mult = def.multiplier || 1;
  const parts = {};
  const isRobot = def.kind === 'robot' || def.kind === 'hybrid';

  if (isRobot) {
    const total = (def.hp || 800);
    const shares = { chest: 0.50, head: 0.15, abdomen: 0.20, handL: 0.05, handR: 0.05, legL: 0.025, legR: 0.025 };
    for (const [k, s] of Object.entries(shares)) {
      parts[k] = { hp: total * s, max: total * s, disabled: false };
    }
  } else {
    for (const k of CLONE_PARTS) {
      const base = bases[k] || 0;
      const hasWing = !!def.flight;
      const max = (k === 'wingL' || k === 'wingR')
        ? (hasWing ? base * mult : 0)
        : base * mult;
      parts[k] = { hp: max, max, disabled: false };
    }
  }

  let total = 0, maxTotal = 0;
  for (const p of Object.values(parts)) { total += p.hp; maxTotal += p.max; }

  const armor = armorName || def.defaultLoadout?.armor || '标准护甲';
  const armorDef = data.economy?.armor?.[armor] || null;

  return {
    kind: isRobot ? 'robot' : 'clone',
    parts, total, maxTotal, alive: true, downed: false, downedTimer: 0,
    armorName: armor, armor: armorDef,
    lastDamage: -999, lastAttacker: null, disabledTimer: 0,
    regen: def.regen || 0, empStun: 0
  };
}

export function createMedical(def, data) {
  const B = (def.mass || 65) * data.medical.constants.bloodPerKg;
  return {
    B, BL: B, PBC: 1, PO: B, AP: 0, pain: 0, painMod: 0,
    lossB: 0, stopB: data.medical.constants.baseStopB,
    wounds: [], downed: false, downedTimer: 0,
    bpState: 'normal', canFight: true, accuracyMul: 1, moraleMul: 0,
    active: { 止血剂: 0, 促凝剂: 0 }, cooldowns: {}, treatTimer: 0, treatItem: null, treatPart: null,
    lastTreat: -999, stamina: 100, energyMul: 1, skill: def.medicSkill || 0
  };
}

export function createInventory(def, loadout, data, upgrades = {}) {
  const items = {};
  const ammo = {};
  if (loadout) {
    for (const [k, v] of Object.entries(loadout.items || {})) if (v > 0) items[k] = v;
    for (const [k, v] of Object.entries(loadout.ammo || {})) if (v > 0) ammo[k] = v;
  }
  const medicalBonus = upgrades.medical || 0;
  if (medicalBonus > 0) items['绷带'] = (items['绷带'] || 0) + medicalBonus;
  return {
    items, ammo, capacity: (def.capacity || 40) + (upgrades.carry || 0) * 5,
    armorName: loadout?.armor || '标准护甲',
    primaryName: loadout?.primary || def.defaultLoadout?.primary || null,
    sidearmName: loadout?.sidearm || def.defaultLoadout?.sidearm || null,
    mass: 0, loot: {}
  };
}

export function createWeaponState(name, data, inventory) {
  if (!name) return null;
  const def = data.weapons[name];
  if (!def) return null;
  const total = def.builtin ? Infinity : (inventory.ammo[def.ammo] || 0);
  const mag = def.builtin ? def.mag : Math.min(def.mag, total);
  if (!def.builtin) inventory.ammo[def.ammo] = Math.max(0, (inventory.ammo[def.ammo] || 0) - mag);
  return {
    name, def, mag, durability: def.durability, maxDurability: def.durability,
    energy: def.builtin ? (def.energyMax ?? 100) : 0,
    catalyst: !!(def.requiresCatalyst && (inventory.items?.['催化剂'] || 0) > 0),
    state: 'idle', reloadTimer: 0, burstLeft: 0, burstTimer: 0, interTimer: 0,
    cooldown: 0, aimTime: 0, trigger: false, shotsFired: 0, broken: false,
    lastFire: -999, mode: def.fireModes?.[0] || 'single'
  };
}

export function createAI(profile = 'line', squadId = 'A', options = {}) {
  return {
    profile, squadId, state: 'idle', order: null, orderType: null,
    targetId: null, targetPos: null, targetSeenAt: -999, targetVisible: false,
    moveTarget: null, path: null, pathIndex: 0, pathGoal: null, nextRepathAt: 0,
    coverPoint: null, coverQuality: 0, coverStance: 'stand',
    suppression: 0, morale: options.morale ?? 70, moraleState: 'steady',
    alert: 0, lastBark: {}, barkCooldown: 0,
    xp: options.xp || 0, rank: 0, skill: options.skill ?? 0.5, weaponSkill: 0,
    stance: 'stand', sprint: false, trigger: false, forceFire: false,
    aimPart: null, aimTimer: 0, lastOrderAt: -999,
    medicTarget: null, treatTimer: 0, repairTimer: 0,
    suppressTarget: null, suppressUntil: 0,
    artilleryCalled: -999, radioDeniedNotified: false,
    avoid: { x: 0, z: 0 }, stuck: 0, lastPos: { x: 0, z: 0 },
    directControl: false, throwCooldown: 0, lastGrenade: -999,
    enemyFaction: options.faction || null, aggression: options.aggression ?? 0.8,
    autonomous: false, combatRole: options.combatRole || profile
  };
}

export function createVision(ranges) {
  return { ranges, alertness: 0.6, scanYaw: 0, lastScan: 0 };
}

export function createCover() {
  return { quality: 0, point: null, threats: 0, updated: -999 };
}

export function createLootTable(loot, rng) {
  const money = loot?.money ? rng.int(loot.money[0], loot.money[1]) : 0;
  const items = {};
  for (const [k, range] of Object.entries(loot?.items || {})) {
    const n = rng.int(range[0], range[1]);
    if (n > 0) items[k] = n;
  }
  return { money, items };
}

/** 碰撞体与模型分离：模型只负责外观，移动/命中/视线一律读取这里的胶囊体数据。 */
export const COLLIDER_DEFAULTS = {
  radius: 0.225,        // 默认直径 0.45m
  standHeight: 1.8,     // 站立胶囊总高
  crouchHeight: 0.9,    // 下蹲胶囊总高（可钻过 1.0m = 2 个 0.5m 方块高的矮洞）
  standEye: 1.62,
  crouchEye: 0.78
};

/**
 * 碰撞/受弹体：独立于模型的胶囊碰撞体（默认直径 0.45m、站高 1.8m、蹲高 0.9m）；体型单位按 size 缩放。
 * 返回的 radius / height 仅描述碰撞胶囊；渲染层创建模型时不应读取它来缩放外观。
 */
export function bodyProfile(entity) {
  const def = entity?.get?.('unit')?.def || {};
  const size = def.size || 1;
  const ai = entity?.get?.('ai');
  const stance = ai?.stance || 'stand';
  // autoCrouch：AI / 直接接管的角色钻 1–1.5m 净空矮洞时自动下蹲（碰撞体随之变矮）。
  const crouch = stance === 'crouch' || !!ai?.autoCrouch;
  const radius = (def.bodyRadius ?? COLLIDER_DEFAULTS.radius) * size;
  const height = (crouch ? COLLIDER_DEFAULTS.crouchHeight : COLLIDER_DEFAULTS.standHeight) * (def.bodyHeight ? def.bodyHeight / COLLIDER_DEFAULTS.standHeight : 1) * size;
  return {
    radius,
    diameter: radius * 2,
    height,
    eye: (crouch ? COLLIDER_DEFAULTS.crouchEye : COLLIDER_DEFAULTS.standEye) * size,
    stance,
    crouch,
    shape: 'capsule',
    modelSeparated: true
  };
}

export function activeWeapon(entity) {
  const w = entity.get('weapon');
  if (!w) return null;
  return w.active === 'sidearm' ? w.sidearm : w.primary;
}

export function weaponSlot(entity, slot) {
  const w = entity.get('weapon');
  if (!w) return null;
  return slot === 'sidearm' ? w.sidearm : w.primary;
}

export function ammoTotal(entity, ammoName) {
  if (!ammoName) return Infinity;
  return entity.get('inventory')?.ammo?.[ammoName] || 0;
}

export function addItem(entity, item, count = 1) {
  const inv = entity.get('inventory');
  if (!inv || count <= 0) return;
  inv.items[item] = (inv.items[item] || 0) + count;
}

export function removeItem(entity, item, count = 1) {
  const inv = entity.get('inventory');
  if (!inv) return false;
  if ((inv.items[item] || 0) < count) return false;
  inv.items[item] -= count;
  if (inv.items[item] <= 0) delete inv.items[item];
  return true;
}

export function addAmmo(entity, ammo, count) {
  const inv = entity.get('inventory');
  if (!inv) return;
  inv.ammo[ammo] = (inv.ammo[ammo] || 0) + count;
}

export function inventoryMass(entity, data) {
  const inv = entity.get('inventory');
  if (!inv) return 0;
  let m = 0;
  if (inv.primaryName) m += data.weapons[inv.primaryName]?.mass || 0;
  if (inv.sidearmName) m += data.weapons[inv.sidearmName]?.mass || 0;
  m += data.economy?.armor?.[inv.armorName]?.mass || 0;
  for (const [k, n] of Object.entries(inv.ammo)) m += (data.ammo[k]?.mass || 0.02) * n;
  for (const [k, n] of Object.entries(inv.items)) {
    const def = data.medical.treatments[k] || data.explosives[k] || data.economy?.lootItems?.[k];
    m += (def?.mass || 0.1) * n;
  }
  for (const [k, n] of Object.entries(inv.lootItems || {})) {
    m += (data.economy?.lootItems?.[k]?.mass || 0.2) * n;
  }
  inv.mass = m;
  return m;
}

export function encumbrance(entity, data) {
  const inv = entity.get('inventory');
  if (!inv) return 0;
  inventoryMass(entity, data);
  return clamp(inv.mass / Math.max(1, inv.capacity), 0, 2);
}

export function ensureMag(entity, data) {
  const w = entity.get('weapon');
  if (!w) return;
  for (const slot of ['primary', 'sidearm']) {
    const s = w[slot];
    if (!s || s.def.builtin) continue;
    const need = Math.max(0, s.def.mag - s.mag);
    const reserve = entity.get('inventory')?.ammo?.[s.def.ammo] || 0;
    const take = Math.min(need, reserve);
    if (take > 0) {
      s.mag += take;
      entity.get('inventory').ammo[s.def.ammo] -= take;
    }
  }
}
