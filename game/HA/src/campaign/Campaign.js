import { Rng } from '../core/Rng.js';
import { normalizeCost, costEntries, formatCost as formatCostText, costDefaultAmount } from './Resources.js';

const KEY = 'ha_campaign_v2';
const SCHEMA_VERSION = 2;
const NAMES = ['灰隼', '紫噪', '铁屑', '灰烬', '白绷带', '夯土', '冷光', '锈钉', '夜莺', '铅雨', '碎镜', '长风', '盐霜', '黑潮', '赤砂', '静默', '窄门', '残响'];

const KINDS = ['currency', 'weapons', 'armor', 'ammo', 'items'];
const STACK_KINDS = ['ammo', 'items'];
const SLOT_KIND = { primary: 'weapons', sidearm: 'weapons', armor: 'armor' };
const DEFAULT_FACILITIES = { trainingGround: 0 };
const DEFAULT_SETTINGS = {
  showVision: false,
  showBarks: true,
  difficulty: 1,
  renderResolution: '1080p',
  keybinds: {},
  audio: { master: 0.7, sfx: 0.8, music: 0.5 }
};
const DEFAULT_UPGRADES = { marksmanship: 0, plating: 0, medical: 0, radio: 0, artillery: 0, carry: 0, squad: 0 };

export const WAREHOUSE_COLS = 9;
export const BACKPACK_COLS = 6;

const cloneDeep = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const finiteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const MAX_STACK = 1e9;
const nonNegInt = (v) => finiteNum(v) ? Math.max(0, Math.min(MAX_STACK, Math.floor(v))) : 0;
const clampStack = (n) => Math.min(MAX_STACK, Math.floor(n));
const clamp01to100 = (v, def = 70) => (finiteNum(v) ? Math.max(0, Math.min(100, v)) : def);

function normalizeStackMap(map, strict = false) {
  const out = {};
  if (map === undefined || map === null) return out;
  if (!isObj(map)) {
    if (strict) throw new Error('库存数据格式无效');
    return out;
  }
  for (const [k, v] of Object.entries(map)) {
    if (!k || k.startsWith('_')) continue;
    if (!finiteNum(v) || v < 0) {
      if (strict) throw new Error(`库存数量无效：${k}`);
      continue;
    }
    const n = Math.min(MAX_STACK, Math.floor(v));
    if (n > 0) out[k] = n;
  }
  return out;
}

function normalizeStackMapLenient(map) {
  const out = {};
  if (!isObj(map)) return out;
  for (const [k, v] of Object.entries(map)) {
    if (!k || k.startsWith('_')) continue;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) {
      const f = Math.min(MAX_STACK, Math.floor(n));
      if (f > 0) out[k] = f;
    }
  }
  return out;
}

export class Campaign {
  constructor(data, storage = undefined, opts = {}) {
    this.data = data || {};
    // 只有完全未传 storage 时才回退到 localStorage；显式传 null 表示纯内存（沙盒 / 测试）。
    this.storage = storage !== undefined ? storage : (typeof localStorage !== 'undefined' ? localStorage : null);
    // 旧版本存档兼容层由外部注入（src/campaign/legacy/）；不传则只认当前 v2 结构，便于发行时整块移除。
    this.legacy = opts?.legacy || null;
    this.sandbox = false;
    this.lastSaveError = null;
    this.onSaveError = null;
    this.lastAction = null;
    this.loadWarning = null;
    this.state = this.load() || this.newGame();
  }

  /**
   * 创建完全独立的临时沙盒战役：不读取、不写入玩家正式存档，也不继承正式战役的进度/伤情/仓库。
   * 每次进入沙盒都是全新的测试场；配置阶段物资统一给足（近似无限）。
   */
  static createSandbox(data) {
    const c = new Campaign(data, null);
    c.sandbox = true;
    c.storage = null;
    c.state = c.newGame();
    c.state.sandbox = true;
    c.state.started = false;
    c.state.ending = null;
    // 沙盒中解锁全部行动与常用设施，方便直接测试不同阶段内容。
    const missionIds = Object.keys(data?.missions || {}).filter(k => k && !k.startsWith('_') && (data.missions[k]?.id || data.missions[k]?.name));
    c.state.unlocked = [...new Set(['tutorial', ...missionIds, ...(data?.missions?.procedural ? [] : [])])];
    c.state.completed = [];
    c.state.mainDone = [];
    c.state.missionsDone = 0;
    c.state.facilities = { ...(c.state.facilities || {}), trainingGround: 3, medBay: 3, workshop: 3 };
    // 让 8 种克隆体型号在沙盒中都至少有 1 名就绪单位，便于对比测试。
    const usedNames = new Set(c.state.roster.map(cl => cl.name));
    const types = Object.keys(data?.units || {}).filter(t => /^IRI-\d+$/.test(t));
    for (const type of types) {
      if (c.state.roster.some(cl => cl.type === type)) continue;
      const clone = c.makeClone(type, null, 'C' + (c.state.nextCloneId++), usedNames);
      usedNames.add(clone.name);
      c.state.roster.push(clone);
    }
    for (const clone of c.state.roster) {
      clone.status = 'ready';
      clone.death = null;
      clone.recoveryMissions = 0;
      clone.wounds = {};
    }
    c.state.warehouse = c.generousWarehouse();
    delete c.state.warehouseSlots;
    c.state.warehouseSlots = c.warehouseStacks().map(s => ({ kind: s.kind, name: s.name, count: s.count }));
    c.save();
    return c;
  }

  /** 容器内单格堆叠上限。沙盒配置阶段近似无限；普通物品 64，特殊物品/武器/护甲沿用独立单格规则。 */
  stackLimit(kind, name) {
    if (this.sandbox) return MAX_STACK;
    const cfg = this.data?.economy?.stackLimits || {};
    const overrides = cfg.itemOverrides || {};
    if (kind === 'items' && Object.prototype.hasOwnProperty.call(overrides, name)) {
      return Math.max(1, Math.floor(Number(overrides[name]) || 1));
    }
    const raw = cfg[kind];
    if (Number.isFinite(Number(raw)) && Number(raw) > 0) return Math.min(MAX_STACK, Math.floor(Number(raw)));
    if (kind === 'weapons' || kind === 'armor') return 1;
    if (kind === 'currency') return MAX_STACK;
    return 64;
  }

  get defaultCurrency() {
    return this.data.economy?.defaultCurrency || '通用货币';
  }

  _currencyMeta(name) {
    return this.data.economy?.currencies?.[name] || { name, symbol: name === this.defaultCurrency ? '₡' : '' };
  }

  _blankWarehouse() {
    const wh = {};
    for (const kind of KINDS) wh[kind] = {};
    return wh;
  }

  generousWarehouse() {
    const wh = this._blankWarehouse();
    const d = this.data;
    const INF = 999999999;
    for (const name of Object.keys(d.economy?.currencies || {})) if (!name.startsWith('_')) wh.currency[name] = INF;
    for (const name of Object.keys(d.economy?.weaponPrices || {})) wh.weapons[name] = INF;
    for (const name of Object.keys(d.economy?.armor || {})) if (!name.startsWith('_')) wh.armor[name] = INF;
    for (const name of Object.keys(d.ammo || {})) if (!name.startsWith('_')) wh.ammo[name] = INF;
    for (const name of Object.keys(d.medical?.treatments || {})) if (!name.startsWith('_')) wh.items[name] = INF;
    for (const name of Object.keys(d.explosives || {})) if (!name.startsWith('_')) wh.items[name] = INF;
    for (const name of Object.keys(d.economy?.lootItems || {})) if (!name.startsWith('_') && !(name in wh.items)) wh.items[name] = INF;
    return wh;
  }

  newGame() {
    const roster = [];
    const usedNames = new Set();
    let id = 1;
    for (const s of this.data.economy?.startingRoster || []) {
      const clone = this.makeClone(s.type, null, 'C' + (id++), usedNames);
      usedNames.add(clone.name);
      roster.push(clone);
    }
    const state = {
      version: SCHEMA_VERSION,
      roster,
      upgrades: { ...DEFAULT_UPGRADES },
      facilities: { ...DEFAULT_FACILITIES },
      completed: [],
      mainDone: [],
      started: false,
      ending: null,
      unlocked: ['tutorial'],
      contracts: [],
      missionsDone: 0,
      totalKills: 0,
      totalExtracted: 0,
      warehouse: this._initialWarehouse(roster),
      settings: cloneDeep(DEFAULT_SETTINGS),
      nextCloneId: id,
      nextContractId: 1
    };
    this.state = state;
    this.state.warehouseSlots = this.warehouseStacks().map(s => ({ kind: s.kind, name: s.name, count: s.count }));
    return state;
  }

  makeClone(type, name, id, usedNames = null) {
    const def = this.data.units?.[type] || {};
    const loadout = cloneDeep(def.defaultLoadout || {});
    return {
      id, name: name || this.randomName(type, usedNames), type, xp: 0, rank: 0,
      mood: 70, lastHpRatio: 1,
      status: 'ready', death: null, recoveryMissions: 0,
      kit: this.defaultKitForType(type),
      equipment: {
        primary: loadout.primary ?? null,
        sidearm: loadout.sidearm ?? null,
        armor: loadout.armor || '标准护甲',
        ammo: loadout.ammo || {},
        items: loadout.items || {}
      },
      slots: [],
      wounds: {}
    };
  }

  /**
   * 从 data/names 中按克隆体型号读取各自的 A、B 词表：随机 A+B 拼接。
   * 重名时追加 -XXXX（4 位随机数），最多尝试 1000 次；仍冲突则重新抽取 A+B 从头再来。
   */
  randomName(type = null, usedNames = null) {
    const all = this.data?.names || {};
    const pool = (type && all[type] && typeof all[type] === 'object') ? all[type] : all;
    const A = Array.isArray(pool.A) ? pool.A.filter(x => typeof x === 'string' && x.trim()) : [];
    const B = Array.isArray(pool.B) ? pool.B.filter(x => typeof x === 'string' && x.trim()) : [];
    const listA = A.length ? A : NAMES;
    const listB = B.length ? B : [''];
    const taken = new Set(usedNames || (this.state?.roster || []).map(c => c?.name).filter(Boolean));
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
    const baseSpace = Math.max(1, listA.length * listB.length) * 10000;
    // 在极端拥挤时也保证有界退出：最多重抽 min(1000, 组合容量) 轮 A+B。
    const maxBases = Math.max(1, Math.min(1000, Math.ceil(baseSpace / 10000)));
    for (let attempt = 0; attempt < maxBases; attempt++) {
      const base = pick(listA) + pick(listB);
      if (!taken.has(base)) return base;
      for (let i = 0; i < 1000; i++) {
        const suffix = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
        const candidate = `${base}-${suffix}`;
        if (!taken.has(candidate)) return candidate;
      }
    }
    // 理论上不会走到这里（1000×1000 次尝试）；作为最后兜底仍返回一个唯一名字。
    const base = pick(listA) + pick(listB);
    for (let n = 0; n < 100000; n++) {
      const candidate = `${base}-${String(n).padStart(4, '0')}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base}-${Date.now().toString().slice(-4)}`;
  }

  /**
   * 归一化 / 迁移读入的战役状态。不修改入参，不直接写入；调用方据此决定补种仓库与保存。
   * strict=true 用于导入：类型结构异常会抛错，避免把坏档写进当前进度。
   */
  normalizeLoadedState(raw, { strict = false } = {}) {
    if (!isObj(raw) || raw.version !== SCHEMA_VERSION) throw new Error('存档版本或格式无效');
    const s = cloneDeep(raw);
    delete s.money;
    delete s.armory;

    const oldSettings = s.settings;
    if (oldSettings !== undefined && !isObj(oldSettings)) {
      if (strict) throw new Error('设置数据格式无效');
      s.settings = cloneDeep(DEFAULT_SETTINGS);
    } else {
      const os = isObj(oldSettings) ? oldSettings : {};
      const kb = os.keybinds;
      if (kb !== undefined && !isObj(kb)) {
        if (strict) throw new Error('按键设置格式无效');
      }
      const keybinds = {};
      if (isObj(kb)) {
        for (const [k, v] of Object.entries(kb)) {
          if (typeof k !== 'string' || !k || k.startsWith('_')) continue;
          if (typeof v !== 'string') {
            if (strict) throw new Error(`按键绑定无效：${k}`);
            continue;
          }
          keybinds[k] = v.toLowerCase();
        }
      }
      const oa = isObj(os.audio) ? os.audio : {};
      const clampVol = (v, d) => finiteNum(v) || (typeof v === 'number' && Number.isFinite(v)) ? Math.max(0, Math.min(1, Number(v))) : d;
      s.settings = {
        ...cloneDeep(DEFAULT_SETTINGS),
        ...os,
        showVision: !!os.showVision,
        showBarks: os.showBarks !== false,
        difficulty: finiteNum(os.difficulty) ? os.difficulty : 1,
        renderResolution: os.renderResolution === '720p' ? '720p' : '1080p',
        keybinds,
        audio: {
          master: clampVol(oa.master, 0.7),
          sfx: clampVol(oa.sfx, 0.8),
          music: clampVol(oa.music, 0.5)
        }
      };
      delete s.settings._comment;
    }

    const intField = (key, def = 0) => {
      if (s[key] === undefined) { s[key] = def; return; }
      if (!finiteNum(s[key]) || s[key] < 0) {
        if (strict) throw new Error(`${key} 数据无效`);
        s[key] = Math.max(0, Math.floor(Number(s[key]) || 0));
      } else s[key] = Math.floor(s[key]);
    };
    intField('missionsDone');
    intField('totalKills');
    intField('totalExtracted');
    intField('nextContractId', 1);
    if (s.nextContractId < 1) s.nextContractId = 1;

    const arrField = (key, fallback = []) => {
      if (s[key] === undefined) { s[key] = cloneDeep(fallback); return; }
      if (!Array.isArray(s[key])) {
        if (strict) throw new Error(`${key} 数据格式无效`);
        s[key] = cloneDeep(fallback);
      }
    };
    arrField('completed');
    arrField('mainDone');
    arrField('unlocked', ['tutorial']);
    arrField('contracts');
    s.completed = s.completed.filter(x => typeof x === 'string');
    s.mainDone = s.mainDone.filter(x => typeof x === 'string');
    s.unlocked = [...new Set(s.unlocked.filter(x => typeof x === 'string'))];
    if (!s.unlocked.length && !strict) s.unlocked = ['tutorial'];
    // 注意：这里不再因为解锁 ruins/sandstorm 而强行补 iceRelay，解锁只能由任务结果驱动。
    s.contracts = s.contracts.filter(c => isObj(c) && typeof c.id === 'string');
    s.started = !!s.started;
    s.ending = typeof s.ending === 'string' ? s.ending : null;

    if (s.upgrades !== undefined && !isObj(s.upgrades)) {
      if (strict) throw new Error('升级数据格式无效');
      s.upgrades = {};
    }
    s.upgrades = { ...DEFAULT_UPGRADES, ...(isObj(s.upgrades) ? s.upgrades : {}) };
    for (const k of Object.keys(DEFAULT_UPGRADES)) {
      s.upgrades[k] = nonNegInt(s.upgrades[k]);
    }
    if (s.facilities !== undefined && !isObj(s.facilities)) {
      if (strict) throw new Error('设施数据格式无效');
      s.facilities = {};
    }
    s.facilities = { ...DEFAULT_FACILITIES, ...(isObj(s.facilities) ? s.facilities : {}) };
    for (const k of Object.keys(DEFAULT_FACILITIES)) {
      s.facilities[k] = nonNegInt(s.facilities[k]);
    }

    if (s.roster !== undefined && !Array.isArray(s.roster)) {
      if (strict) throw new Error('兵营数据格式无效');
      s.roster = [];
    }
    s.roster = Array.isArray(s.roster) ? s.roster : [];
    const seenIds = new Set();
    const cleanRoster = [];
    for (const c of s.roster) {
      if (!isObj(c) || typeof c.id !== 'string' || !c.id) {
        if (strict) throw new Error('克隆体数据无效');
        continue;
      }
      if (seenIds.has(c.id)) {
        if (strict) throw new Error(`克隆体编号重复：${c.id}`);
        continue;
      }
      seenIds.add(c.id);
      if (typeof c.type !== 'string' || !c.type) {
        if (strict) throw new Error(`克隆体型号无效：${c.id}`);
        c.type = '';
      }
      const defaults = this.data.units?.[c.type]?.defaultLoadout || {};
      const oe = isObj(c.equipment) ? c.equipment : {};
      if (c.equipment !== undefined && !isObj(c.equipment) && strict) throw new Error('克隆体装备格式无效');
      const normalizeStackStrict = (map, label) => {
        if (map === undefined || map === null) return {};
        if (!isObj(map)) {
          if (strict) throw new Error(`${label}数据格式无效`);
          return {};
        }
        return strict ? normalizeStackMap(map, true) : normalizeStackMapLenient(map);
      };
      const equipment = {
        primary: oe.primary !== undefined ? (typeof oe.primary === 'string' || oe.primary === null ? oe.primary : (strict ? (() => { throw new Error('主武器数据无效'); })() : null)) : (defaults.primary || null),
        sidearm: oe.sidearm !== undefined ? (typeof oe.sidearm === 'string' || oe.sidearm === null ? oe.sidearm : (strict ? (() => { throw new Error('副武器数据无效'); })() : null)) : (defaults.sidearm || null),
        armor: oe.armor !== undefined ? (typeof oe.armor === 'string' || oe.armor === null ? oe.armor : (strict ? (() => { throw new Error('护甲数据无效'); })() : (defaults.armor || '标准护甲'))) : (oe.armor || defaults.armor || '标准护甲'),
        ammo: normalizeStackStrict(oe.ammo, '弹药'),
        items: normalizeStackStrict(oe.items, '物品')
      };
      if (equipment.armor === '') equipment.armor = oe.armor || defaults.armor || '标准护甲';
      if (c.wounds !== undefined && !isObj(c.wounds)) {
        if (strict) throw new Error('伤势数据格式无效');
      }
      const rawStatus = c.status === 'recovering' || c.status === 'dead' ? c.status : 'ready';
      const death = rawStatus === 'dead'
        ? { missionId: typeof c.death?.missionId === 'string' ? c.death.missionId : null, at: finiteNum(c.death?.at) ? c.death.at : null }
        : null;
      if (c.slots !== undefined && !Array.isArray(c.slots) && strict) throw new Error(`克隆体背包格位数据格式无效：${c.id}`);
      cleanRoster.push({
        ...c,
        name: typeof c.name === 'string' && c.name ? c.name : (this.data.units?.[c.type]?.label || c.id),
        xp: finiteNum(c.xp) ? Math.max(0, c.xp) : 0,
        rank: finiteNum(c.rank) ? Math.max(0, Math.floor(c.rank)) : 0,
        mood: clamp01to100(c.mood, 70),
        lastHpRatio: finiteNum(c.lastHpRatio) ? Math.max(0, Math.min(1, c.lastHpRatio)) : 1,
        status: rawStatus,
        death,
        recoveryMissions: rawStatus === 'recovering' ? nonNegInt(c.recoveryMissions) : 0,
        kit: c.kit || this.defaultKitForType(c.type),
        slots: Array.isArray(c.slots) ? c.slots : null,
        equipment,
        wounds: isObj(c.wounds) ? c.wounds : {}
      });
    }
    s.roster = cleanRoster;
    const maxCloneNum = s.roster.reduce((m, c) => {
      const match = /^C(\d+)$/.exec(c.id);
      return Math.max(m, match ? parseInt(match[1], 10) : 0);
    }, 0);
    if (s.nextCloneId !== undefined && (!finiteNum(s.nextCloneId) || s.nextCloneId < 1)) {
      if (strict) throw new Error('nextCloneId 数据无效');
    }
    s.nextCloneId = Math.max(nonNegInt(s.nextCloneId) || 1, maxCloneNum + 1);

    if (s.warehouse !== undefined && !isObj(s.warehouse)) {
      if (strict) throw new Error('仓库数据格式无效');
      s.warehouse = null;
    }
    if (s.warehouseSlots !== undefined && !Array.isArray(s.warehouseSlots)) {
      if (strict) throw new Error('仓库格位数据格式无效');
      delete s.warehouseSlots;
    }
    if (!isObj(s.warehouse)) {
      // 新档刚建/仓库字段缺失时，按初始资源与默认套装补种。
      s.warehouse = this._initialWarehouse(cleanRoster);
    } else {
      const rawWh = s.warehouse;
      const warehouse = {};
      for (const kind of KINDS) {
        let base = rawWh[kind];
        if (base !== undefined && !isObj(base)) {
          if (strict) throw new Error(`仓库 ${kind} 数据格式无效`);
          base = {};
        }
        warehouse[kind] = strict ? normalizeStackMap(base, true) : normalizeStackMapLenient(base);
      }
      s.warehouse = warehouse;
    }
    return s;
  }

  load() {
    if (!this.storage) return null;
    let raw = null;
    try { raw = this.storage.getItem(KEY); } catch { return null; }
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        const s = this.normalizeLoadedState(parsed, { strict: false });
        this.state = s;
        this.save();
        return s;
      } catch {
        // 当前版本存档损坏：不崩、不覆盖坏档，直接以新战役运行。
        this.loadWarning = '当前存档无法读取，已开始新战役（旧存档数据保留未删除）';
        return null;
      }
    }
    // 旧版本存档交给外部注入的可抽调兼容层处理（删除 legacy 目录后这里直接跳过）。
    if (this.legacy) {
      try {
        const migrated = this.legacy.loadAndMigrate?.(this.storage, this.data);
        if (migrated) {
          const s = this.normalizeLoadedState(migrated, { strict: false });
          this.state = s;
          this.save();
          return s;
        }
      } catch {
        this.loadWarning = '旧存档自动迁移失败，已开始新战役（旧存档保留未删除）';
      }
    }
    return null;
  }

  hasSave() {
    if (!this.storage) return false;
    try { return !!this.storage.getItem(KEY); } catch { return false; }
  }

  save() {
    if (!this.storage || this.sandbox) return { ok: true, skipped: true };
    try {
      this.storage.setItem(KEY, JSON.stringify(this.state));
      this.lastSaveError = null;
      return { ok: true };
    } catch (e) {
      this.lastSaveError = e;
      try { this.onSaveError?.(e); } catch {}
      return { ok: false, error: e, reason: e?.message || '存档写入失败' };
    }
  }

  reset() {
    this.state = this.newGame();
    this.save();
  }

  /** 导入并迁移存档；失败时完整恢复导入前状态。raw 可以是完整 ZIP payload 或裸 state。 */
  importState(raw) {
    const previous = cloneDeep(this.state);
    try {
      const candidate = isObj(raw) && isObj(raw.state) ? raw.state : raw;
      if (isObj(raw) && raw.format !== undefined && raw.format !== 'ha-irikuria-save') throw new Error('存档格式标识无效');
      let s;
      try {
        s = this.normalizeLoadedState(candidate, { strict: true });
      } catch (coreErr) {
        if (this.legacy?.canMigrate?.(candidate)) {
          const migrated = this.legacy.migrate(candidate, this.data, { strict: true });
          s = this.normalizeLoadedState(migrated, { strict: true });
        } else {
          throw coreErr;
        }
      }
      this.state = s;
      const saved = this.save();
      if (!saved.ok) {
        this.state = previous;
        return { ok: false, reason: saved.reason || '存档写入失败' };
      }
      this.loadWarning = null;
      return { ok: true, state: this.state };
    } catch (e) {
      this.state = previous;
      return { ok: false, reason: e?.message || '存档格式无效' };
    }
  }

  /** 默认货币余额（兼容旧调用/只读显示）；实际写入仓库 currency 堆叠。 */
  get money() { return this.balance('currency', this.defaultCurrency); }
  get roster() { return this.state.roster; }
  get upgrades() { return this.state.upgrades; }
  get facilities() { return this.state.facilities || (this.state.facilities = { ...DEFAULT_FACILITIES }); }
  get completed() { return this.state.completed; }

  readyRoster() { return this.state.roster.filter(c => c.status === 'ready'); }
  getClone(id) { return this.state.roster.find(c => c.id === id) || null; }
  /** 克隆体当前心情（0-100）：阵亡为 0，恢复中不超过 40，其余读取持久化心情。 */
  cloneMood(clone) {
    if (!clone) return 70;
    if (clone.status === 'dead') return 0;
    const raw = clamp01to100(clone.mood, 70);
    return clone.status === 'recovering' ? Math.min(raw, 40) : raw;
  }
  setCloneMood(id, mood) {
    const clone = this.getClone(id);
    if (!clone) return this._fail('未找到该克隆体');
    clone.mood = clamp01to100(Number(mood), 70);
    return this._ok({ cloneId: id, mood: clone.mood });
  }

  // ------------------------------------------------------------ warehouse core
  _ensureWarehouse() {
    if (!isObj(this.state.warehouse)) this.state.warehouse = this._blankWarehouse();
    for (const kind of KINDS) {
      if (!isObj(this.state.warehouse[kind])) this.state.warehouse[kind] = {};
      for (const [name, n] of Object.entries(this.state.warehouse[kind])) {
        if (!(finiteNum(n) && n > 0)) delete this.state.warehouse[kind][name];
      }
    }
    return this.state.warehouse;
  }

  _whAdd(wh, kind, name, n) {
    if (!name || !finiteNum(n) || n <= 0) return;
    if (!wh[kind]) wh[kind] = {};
    wh[kind][name] = clampStack((wh[kind][name] || 0) + n);
  }

  /** 从仓库扣除；沙盒模式允许凭空补足（自由装备），正式战役严格校验。 */
  _whTake(wh, kind, name, n, { autoStock = false } = {}) {
    if (!wh[kind]) wh[kind] = {};
    const have = wh[kind][name] || 0;
    if (!autoStock && have < n) return false;
    const left = have - n;
    if (left > 0) wh[kind][name] = left;
    else delete wh[kind][name];
    return true;
  }

  balance(kind, name) {
    const wh = this._ensureWarehouse();
    return wh[kind]?.[name] || 0;
  }

  currencyBalance(name = this.defaultCurrency) {
    return this.sandbox ? 999999999 : this.balance('currency', name);
  }

  /** 仓库内各货币余额（用于界面显示多货币）。 */
  currencyList() {
    const wh = this._ensureWarehouse();
    const names = new Set([this.defaultCurrency, ...Object.keys(this.data.economy?.currencies || {}), ...Object.keys(wh.currency || {})]);
    return [...names].filter(n => n && !n.startsWith('_')).map(name => ({
      name, count: this.currencyBalance(name), ...this._currencyMeta(name)
    }));
  }

  normalizeCost(cost) { return normalizeCost(cost, this.defaultCurrency); }
  costEntries(cost) { return costEntries(cost, this.defaultCurrency); }
  formatCost(cost) { return formatCostText(cost, this.defaultCurrency, (n) => this._currencyMeta(n)); }

  missingCost(cost) {
    if (this.sandbox) return [];
    const wh = this._ensureWarehouse();
    const out = [];
    for (const e of this.costEntries(cost)) {
      const have = wh[e.kind]?.[e.name] || 0;
      if (have < e.count) out.push({ ...e, have, missing: e.count - have });
    }
    return out;
  }

  canAfford(cost) {
    if (this.sandbox) return true;
    return this.missingCost(cost).length === 0;
  }

  /** 统一多资源扣费；不保存，由调用方做事务/落盘。 */
  _payCostRaw(cost) {
    if (this.sandbox) return { ok: true, cost: 0 };
    const entries = this.costEntries(cost);
    if (!entries.length) return { ok: true, cost: 0 };
    const missing = this.missingCost(cost);
    if (missing.length) {
      const reason = `资源不足：需要 ${this.formatCost(cost)}`;
      return { ok: false, reason, missing };
    }
    const wh = this._ensureWarehouse();
    for (const e of entries) this._whTake(wh, e.kind, e.name, e.count);
    return { ok: true, cost: costDefaultAmount(cost, this.defaultCurrency), entries };
  }

  _snapshot() {
    return {
      started: this.state.started,
      warehouse: cloneDeep(this._ensureWarehouse()),
      warehouseSlots: cloneDeep(this._ensureWarehouseSlots()),
      roster: cloneDeep(this.state.roster),
      facilities: cloneDeep(this.facilities),
      upgrades: cloneDeep(this.state.upgrades)
    };
  }

  _restore(snapshot) {
    if (!snapshot) return;
    this.state.started = snapshot.started;
    this.state.warehouse = cloneDeep(snapshot.warehouse);
    if (Array.isArray(snapshot.warehouseSlots)) this.state.warehouseSlots = cloneDeep(snapshot.warehouseSlots);
    this.state.roster = cloneDeep(snapshot.roster);
    this.state.facilities = cloneDeep(snapshot.facilities);
    this.state.upgrades = cloneDeep(snapshot.upgrades);
  }

  itemMeta(kind, name) {
    if (!kind || !name || typeof name !== 'string' || name.startsWith('_')) return null;
    const d = this.data;
    if (kind === 'currency') {
      const meta = this._currencyMeta(name);
      if (!meta) return null;
      return {
        kind, name, label: meta.name || name, symbol: meta.symbol || '',
        price: 0, mass: 0,
        desc: meta.desc || '仓库中的货币资源，可在商店与设施中消耗。',
        category: '货币'
      };
    }
    if (kind === 'weapons') {
      const w = d.weapons?.[name];
      const price = d.economy?.weaponPrices?.[name];
      if (!isObj(w) || (price === undefined && !w.builtin)) return null;
      const p = finiteNum(price) ? price : 0;
      return {
        kind, name, label: w.name || name, price: p,
        mass: finiteNum(w.mass) ? w.mass : 0,
        desc: `${w.class || '武器'}${w.builtin ? ' · 内置' : ''} · 弹药 ${w.ammo || '—'} · 伤害 ${w.damage ?? '—'} · 弹匣 ${w.mag ?? '—'} · 射程 ${w.range ?? '—'}m`,
        category: w.builtin ? '内置武器' : '武器'
      };
    }
    if (kind === 'armor') {
      const a = d.economy?.armor?.[name];
      if (!a || priceMissing(a.price)) return null;
      const reduction = finiteNum(a.reduction) ? `${Math.round(a.reduction * 100)}%` : '—';
      return {
        kind, name, label: name, price: a.price,
        mass: finiteNum(a.mass) ? a.mass : 0,
        desc: `${a.desc || '护甲'} · 减伤 ${reduction} · 质量 ${finiteNum(a.mass) ? a.mass : '—'}kg${a.sealed ? ' · 密封' : ''}`,
        category: '护甲'
      };
    }
    if (kind === 'ammo') {
      const a = d.ammo?.[name];
      if (!a || priceMissing(a.price)) return null;
      const mass = finiteNum(a.mass) ? a.mass : 0.02;
      const fit = Object.entries(d.weapons || {})
        .filter(([, w]) => w?.ammo === name)
        .map(([wn]) => wn).slice(0, 4).join(' / ');
      return {
        kind, name, label: a.name || name, price: a.price,
        mass,
        desc: `弹药 · 质量 ${mass}kg/发 · 单发 ₡${a.price}${fit ? ` · 适用 ${fit}` : ''}`,
        category: '弹药'
      };
    }
    if (kind === 'items') {
      const def = d.medical?.treatments?.[name]
        || d.explosives?.[name]
        || d.economy?.items?.[name]
        || d.economy?.lootItems?.[name];
      if (!def || priceMissing(def.price)) return null;
      const category = d.medical?.treatments?.[name] ? '医疗'
        : d.explosives?.[name] ? '爆炸物'
          : d.economy?.lootItems?.[name] && !d.economy?.items?.[name] ? '战利品' : '物资';
      return {
        kind, name, label: def.name || name, price: def.price,
        mass: finiteNum(def.mass) ? def.mass : 0.1,
        desc: def.desc || `${category} · ${name}`,
        category
      };
    }
    return null;
  }

  warehouseStacks(filter = {}) {
    const wh = this._ensureWarehouse();
    const kinds = filter.kind && filter.kind !== 'all' ? [filter.kind].filter(k => KINDS.includes(k)) : KINDS;
    const q = (filter.search || '').trim().toLowerCase();
    const stacks = [];
    for (const kind of kinds) {
      for (const [name, count] of Object.entries(wh[kind] || {})) {
        if (!(count > 0)) continue;
        const meta = this.itemMeta(kind, name) || {
          kind, name, label: name, price: 0, mass: 0, desc: '未知物品', category: kind
        };
        if (q) {
          const hay = `${name} ${meta.label} ${meta.category} ${meta.desc}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        stacks.push({ ...meta, count });
      }
    }
    const kindOrder = { currency: 0, weapons: 1, armor: 2, ammo: 3, items: 4 };
    stacks.sort((a, b) => (kindOrder[a.kind] - kindOrder[b.kind]) || a.name.localeCompare(b.name, 'zh-CN'));
    return stacks;
  }

  /** 文档别名：与 warehouseStacks 等价。 */
  warehouseStackList(filter = {}) {
    return this.warehouseStacks(filter);
  }

  // --------------------------------------------------- loose container slots
  // 仓库 / 背包采用“散乱格位”模型：格位数组才是容器内摆放顺序与分堆的持久化布局；
  // 底层 warehouse / equipment 映射由格位实时同步求和得到。外部系统（购买、任务奖励、
  // 部署扣除）改映射时，下次读取布局会把差额作为独立新堆补到空格或末尾，不会自动合并。
  _slotValidEntry(e, allowedKinds) {
    if (!isObj(e)) return null;
    const kind = e.kind;
    const name = e.name;
    if (!allowedKinds.includes(kind) || typeof name !== 'string' || !name || name.startsWith('_')) return null;
    const count = Number.isFinite(Number(e.count)) ? Math.floor(Number(e.count)) : 0;
    if (count <= 0) return null;
    const limit = this.stackLimit(kind, name);
    // 单格超限时只保留上限，余量由 _reconcileSlots 依据聚合映射拆成新堆，不会丢失。
    return { kind, name, count: Math.min(limit, count, MAX_STACK) };
  }

  _sanitizeSlots(raw, allowedKinds) {
    if (!Array.isArray(raw)) return null;
    return raw.map(e => this._slotValidEntry(e, allowedKinds));
  }

  _firstEmptySlotIndex(slots) {
    for (let i = 0; i < slots.length; i++) if (!slots[i]) return i;
    return slots.length;
  }

  _trimSlotArray(slots) {
    let last = -1;
    for (let i = 0; i < slots.length; i++) if (slots[i]) last = i;
    const out = new Array(last + 1);
    for (let i = 0; i <= last; i++) out[i] = slots[i] || null;
    return out;
  }

  _sumSlots(slots) {
    const sums = {};
    for (const e of slots || []) {
      if (!e) continue;
      sums[e.kind] = sums[e.kind] || {};
      sums[e.kind][e.name] = (sums[e.kind][e.name] || 0) + e.count;
    }
    return sums;
  }

  /** 把格位与聚合映射对齐：多出来的堆拆成独立新堆补位，少了的部分从末尾修剪（绝不自动合并）。 */
  _reconcileSlots(rawSlots, maps, allowedKinds) {
    const out = this._sanitizeSlots(rawSlots, allowedKinds) || [];
    const sums = this._sumSlots(out);
    for (const kind of allowedKinds) {
      for (const [name, total] of Object.entries(sums[kind] || {})) {
        let excess = total - (Number(maps[kind]?.[name]) || 0);
        if (excess <= 0) continue;
        for (let i = out.length - 1; i >= 0 && excess > 0; i--) {
          const s = out[i];
          if (!s || s.kind !== kind || s.name !== name) continue;
          const cut = Math.min(s.count, excess);
          s.count -= cut;
          excess -= cut;
          if (s.count <= 0) out[i] = null;
        }
      }
    }
    const after = this._sumSlots(out);
    for (const kind of allowedKinds) {
      for (const [name, needRaw] of Object.entries(maps[kind] || {})) {
        const need = Number(needRaw) || 0;
        if (need <= 0) continue;
        let diff = Math.floor(need) - (after[kind]?.[name] || 0);
        if (diff <= 0) continue;
        const limit = this.stackLimit(kind, name);
        while (diff > 0) {
          const part = Math.min(limit, diff);
          const idx = this._firstEmptySlotIndex(out);
          out[idx] = { kind, name, count: part };
          diff -= part;
        }
      }
    }
    // 将历史存档中超过堆叠上限的旧格子拆成多堆，保证一格不超过上限。
    for (let i = 0; i < out.length; i++) {
      const s = out[i];
      if (!s) continue;
      const limit = this.stackLimit(s.kind, s.name);
      if (s.count <= limit) continue;
      let rem = s.count - limit;
      s.count = limit;
      while (rem > 0) {
        const part = Math.min(limit, rem);
        const idx = this._firstEmptySlotIndex(out);
        out[idx] = { kind: s.kind, name: s.name, count: part };
        rem -= part;
      }
    }
    return this._trimSlotArray(out);
  }

  _splitStacks(kind, name, total) {
    const limit = Math.max(1, this.stackLimit(kind, name));
    const out = [];
    let left = Math.floor(total);
    while (left > 0) {
      const part = Math.min(limit, left);
      out.push({ kind, name, count: part });
      left -= part;
    }
    return out;
  }

  _ensureWarehouseSlots() {
    if (!this.state.warehouseSlots || !Array.isArray(this.state.warehouseSlots)) {
      const stacks = this.warehouseStacks();
      const derived = [];
      for (const s of stacks) derived.push(...this._splitStacks(s.kind, s.name, s.count));
      this.state.warehouseSlots = derived;
      return this.state.warehouseSlots;
    }
    const wh = this._ensureWarehouse();
    this.state.warehouseSlots = this._reconcileSlots(this.state.warehouseSlots, wh, KINDS);
    return this.state.warehouseSlots;
  }

  _ensureCloneSlots(clone) {
    if (!clone) return [];
    const eq = clone.equipment || (clone.equipment = {});
    const maps = { ammo: eq.ammo || {}, items: eq.items || {} };
    if (!Array.isArray(clone.slots)) {
      const stacks = this.cloneStacks(clone);
      const derived = [];
      for (const s of stacks) derived.push(...this._splitStacks(s.kind, s.name, s.count));
      clone.slots = derived;
      return clone.slots;
    }
    clone.slots = this._reconcileSlots(clone.slots, maps, STACK_KINDS);
    return clone.slots;
  }

  _equipmentWithSlots(clone, slots) {
    const eq = cloneDeep(clone.equipment || {});
    eq.ammo = {};
    eq.items = {};
    for (const e of slots || []) {
      if (!e) continue;
      eq[e.kind] = eq[e.kind] || {};
      eq[e.kind][e.name] = (eq[e.kind][e.name] || 0) + e.count;
    }
    return eq;
  }

  _syncWarehouseMapsFromSlots(slots) {
    const wh = this._blankWarehouse();
    for (const e of slots || []) {
      if (!e) continue;
      this._whAdd(wh, e.kind, e.name, e.count);
    }
    this.state.warehouse = wh;
    this.state.warehouseSlots = this._trimSlotArray(slots);
    return wh;
  }

  /** 无限容量仓库布局：保留格位空洞与分堆；只展开堆叠，渲染行数 = 已占行 + 1 个空行。 */
  warehouseLayout(opts = {}) {
    const cols = Math.max(1, Math.floor(opts.cols || WAREHOUSE_COLS));
    const all = this._ensureWarehouseSlots();
    const kindFilter = opts.kind && opts.kind !== 'all' && KINDS.includes(opts.kind) ? opts.kind : null;
    const q = (opts.search || '').trim().toLowerCase();
    const entries = [];
    for (let i = 0; i < all.length; i++) {
      const s = all[i];
      if (!s) continue;
      if (kindFilter && s.kind !== kindFilter) continue;
      const meta = this.itemMeta(s.kind, s.name) || {
        kind: s.kind, name: s.name, label: s.name, price: 0, mass: 0, desc: '未知物品', category: s.kind
      };
      if (q) {
        const hay = `${s.name} ${meta.label} ${meta.category} ${meta.desc}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      entries.push({ ...meta, count: s.count, slotIndex: i });
    }
    const fullView = !kindFilter && !q;
    let occupiedRows = 0;
    let rows = 1;
    let slotsArr;
    if (fullView) {
      let maxIdx = -1;
      for (let i = 0; i < all.length; i++) if (all[i]) maxIdx = i;
      occupiedRows = maxIdx >= 0 ? Math.floor(maxIdx / cols) + 1 : 0;
      rows = occupiedRows + 1;
      slotsArr = new Array(rows * cols).fill(null);
      for (const e of entries) {
        if (e.slotIndex < slotsArr.length) slotsArr[e.slotIndex] = e;
      }
    } else {
      occupiedRows = Math.ceil(entries.length / cols);
      rows = occupiedRows + 1;
      slotsArr = new Array(rows * cols).fill(null);
      for (let i = 0; i < entries.length; i++) slotsArr[i] = entries[i];
    }
    return { cols, rows, occupiedRows, stacks: entries, slots: slotsArr, capacity: Infinity, fullView };
  }

  cloneStacks(clone) {
    if (!clone) return [];
    const stacks = [];
    const eq = clone.equipment || {};
    for (const kind of STACK_KINDS) {
      for (const [name, count] of Object.entries(eq[kind] || {})) {
        if (!(count > 0)) continue;
        const meta = this.itemMeta(kind, name) || {
          kind, name, label: name, price: 0, mass: 0, desc: '未知物品', category: kind
        };
        stacks.push({ ...meta, count });
      }
    }
    return stacks;
  }

  cloneLayout(cloneOrId, opts = {}) {
    const clone = typeof cloneOrId === 'string' ? this.getClone(cloneOrId) : cloneOrId;
    if (!clone) return null;
    const cols = Math.max(1, Math.floor(opts.cols || BACKPACK_COLS));
    const all = this._ensureCloneSlots(clone);
    const entries = [];
    let maxIdx = -1;
    for (let i = 0; i < all.length; i++) {
      const s = all[i];
      if (!s) continue;
      const meta = this.itemMeta(s.kind, s.name) || {
        kind: s.kind, name: s.name, label: s.name, price: 0, mass: 0, desc: '未知物品', category: s.kind
      };
      entries.push({ ...meta, count: s.count, slotIndex: i });
      if (i > maxIdx) maxIdx = i;
    }
    const occupiedRows = maxIdx >= 0 ? Math.floor(maxIdx / cols) + 1 : 0;
    const rows = occupiedRows + 1;
    const slots = new Array(rows * cols).fill(null);
    for (const e of entries) {
      if (e.slotIndex < slots.length) slots[e.slotIndex] = e;
    }
    const mass = this.loadoutMass(clone);
    const capacity = this.capacity(clone);
    return {
      cols, rows, occupiedRows, stacks: entries, slots,
      mass, capacity, over: mass > capacity + 1e-9,
      equipment: clone.equipment
    };
  }

  // ------------------------------------------------- loose slot interactions
  warehouseSlotMove(fromIndex, toIndex, count = null) {
    const from = Number(fromIndex);
    const to = Number(toIndex);
    if (!Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 0) return this._fail('格位无效');
    if (from === to) return this._ok({ unchanged: true });
    const slots = this._ensureWarehouseSlots();
    const src = slots[from];
    if (!src) return this._fail('源格没有物品');
    if (slots[to]) return this._fail('目标格已被占用');
    const n = count == null ? src.count : this._positiveCount(count);
    if (!n || n > src.count) return this._fail('数量无效');
    const moved = { kind: src.kind, name: src.name, count: n };
    if (n === src.count) { slots[from] = null; slots[to] = moved; }
    else { src.count -= n; slots[to] = moved; }
    this.state.warehouseSlots = this._trimSlotArray(slots);
    this.save();
    return this._ok({ from, to, count: n, kind: moved.kind, name: moved.name });
  }

  warehouseSlotSwap(a, b) {
    const i = Number(a);
    const j = Number(b);
    if (!Number.isInteger(i) || i < 0 || !Number.isInteger(j) || j < 0) return this._fail('格位无效');
    if (i === j) return this._ok({ unchanged: true });
    const slots = this._ensureWarehouseSlots();
    if (!slots[i] || !slots[j]) return this._fail('交换双方都必须有物品');
    const tmp = slots[i]; slots[i] = slots[j]; slots[j] = tmp;
    this.state.warehouseSlots = this._trimSlotArray(slots);
    this.save();
    return this._ok({ swapped: true });
  }

  backpackSlotMove(cloneId, fromIndex, toIndex, count = null) {
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    const from = Number(fromIndex);
    const to = Number(toIndex);
    if (!Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 0) return this._fail('格位无效');
    if (from === to) return this._ok({ unchanged: true });
    const slots = this._ensureCloneSlots(clone);
    const src = slots[from];
    if (!src) return this._fail('源格没有物品');
    if (slots[to]) return this._fail('目标格已被占用');
    const n = count == null ? src.count : this._positiveCount(count);
    if (!n || n > src.count) return this._fail('数量无效');
    const moved = { kind: src.kind, name: src.name, count: n };
    if (n === src.count) { slots[from] = null; slots[to] = moved; }
    else { src.count -= n; slots[to] = moved; }
    clone.slots = this._trimSlotArray(slots);
    this.save();
    return this._ok({ from, to, count: n, kind: moved.kind, name: moved.name });
  }

  backpackSlotSwap(cloneId, a, b) {
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    const i = Number(a);
    const j = Number(b);
    if (!Number.isInteger(i) || i < 0 || !Number.isInteger(j) || j < 0) return this._fail('格位无效');
    if (i === j) return this._ok({ unchanged: true });
    const slots = this._ensureCloneSlots(clone);
    if (!slots[i] || !slots[j]) return this._fail('交换双方都必须有物品');
    const tmp = slots[i]; slots[i] = slots[j]; slots[j] = tmp;
    clone.slots = this._trimSlotArray(slots);
    this.save();
    return this._ok({ swapped: true });
  }

  /** 仓库某一格 → 角色背包指定空格（不自动合并，超重拒绝）。 */
  warehouseToBackpackSlot(cloneId, fromIndex, count, toIndex) {
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    const from = Number(fromIndex);
    const to = Number(toIndex);
    if (!Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 0) return this._fail('格位无效');
    const wslots = this._ensureWarehouseSlots();
    const bslots = this._ensureCloneSlots(clone);
    const src = wslots[from];
    if (!src) return this._fail('仓库源格没有物品');
    if (!STACK_KINDS.includes(src.kind)) return this._fail('该分类不能放入角色背包');
    if (!this.itemMeta(src.kind, src.name)) return this._fail('未知物品');
    if (bslots[to]) return this._fail('背包目标格已被占用');
    const n = count == null ? src.count : this._positiveCount(count);
    if (!n || n > src.count) return this._fail('数量无效');
    const nextB = bslots.slice();
    nextB[to] = { kind: src.kind, name: src.name, count: n };
    const nextEq = this._equipmentWithSlots(clone, nextB);
    const mass = this._equipmentMass(nextEq);
    const cap = this.capacity(clone);
    if (mass > cap + 1e-9) return this._fail(`超出负重上限（${mass.toFixed(1)}/${cap.toFixed(1)} kg）`);
    if (n === src.count) wslots[from] = null; else src.count -= n;
    clone.equipment = nextEq;
    clone.slots = this._trimSlotArray(nextB);
    this._syncWarehouseMapsFromSlots(wslots);
    this.save();
    return this._ok({ cloneId: clone.id, kind: src.kind, name: src.name, count: n });
  }

  /** 角色背包某一格 → 仓库指定空格（不自动合并）。 */
  backpackToWarehouseSlot(cloneId, fromIndex, count, toIndex) {
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    const from = Number(fromIndex);
    const to = Number(toIndex);
    if (!Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 0) return this._fail('格位无效');
    const wslots = this._ensureWarehouseSlots();
    const bslots = this._ensureCloneSlots(clone);
    const src = bslots[from];
    if (!src) return this._fail('背包源格没有物品');
    if (!STACK_KINDS.includes(src.kind)) return this._fail('该分类不能从角色背包取回');
    if (wslots[to]) return this._fail('仓库目标格已被占用');
    const n = count == null ? src.count : this._positiveCount(count);
    if (!n || n > src.count) return this._fail('数量无效');
    if (n === src.count) bslots[from] = null; else src.count -= n;
    wslots[to] = { kind: src.kind, name: src.name, count: n };
    clone.equipment = this._equipmentWithSlots(clone, bslots);
    clone.slots = this._trimSlotArray(bslots);
    this._syncWarehouseMapsFromSlots(wslots);
    this.save();
    return this._ok({ cloneId: clone.id, kind: src.kind, name: src.name, count: n });
  }

  warehouseToBackpackAuto(cloneId, fromIndex, count = null) {
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    const bslots = this._ensureCloneSlots(clone);
    const to = this._firstEmptySlotIndex(bslots);
    return this.warehouseToBackpackSlot(cloneId, fromIndex, count, to);
  }

  backpackToWarehouseAuto(cloneId, fromIndex, count = null) {
    const wslots = this._ensureWarehouseSlots();
    const to = this._firstEmptySlotIndex(wslots);
    return this.backpackToWarehouseSlot(cloneId, fromIndex, count, to);
  }

  /** 仓库格与背包格整叠交换（双方都必须是可进背包的堆叠分类）。 */
  swapWarehouseBackpackSlots(cloneId, whIndex, bpIndex) {
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    const wi = Number(whIndex);
    const bi = Number(bpIndex);
    if (!Number.isInteger(wi) || wi < 0 || !Number.isInteger(bi) || bi < 0) return this._fail('格位无效');
    const wslots = this._ensureWarehouseSlots();
    const bslots = this._ensureCloneSlots(clone);
    const a = wslots[wi];
    const b = bslots[bi];
    if (!a || !b) return this._fail('交换双方都必须有物品');
    if (!STACK_KINDS.includes(a.kind)) return this._fail('货币、武器与护甲不能与背包格交换');
    const nextW = wslots.slice();
    const nextB = bslots.slice();
    nextW[wi] = { ...b };
    nextB[bi] = { ...a };
    const nextEq = this._equipmentWithSlots(clone, nextB);
    const mass = this._equipmentMass(nextEq);
    const cap = this.capacity(clone);
    if (mass > cap + 1e-9) return this._fail(`超出负重上限（${mass.toFixed(1)}/${cap.toFixed(1)} kg）`);
    clone.equipment = nextEq;
    clone.slots = this._trimSlotArray(nextB);
    this._syncWarehouseMapsFromSlots(nextW);
    this.save();
    return this._ok({ swapped: true });
  }

  /** 不同克隆体背包之间的整叠/部分移动（目标必须为空）。 */
  moveBackpackBetweenClones(fromCloneId, fromIndex, toCloneId, toIndex, count = null) {
    const fromClone = this.getClone(fromCloneId);
    const toClone = this.getClone(toCloneId);
    if (!fromClone || !toClone) return this._fail('没有该克隆体');
    const fi = Number(fromIndex);
    const ti = Number(toIndex);
    if (!Number.isInteger(fi) || fi < 0 || !Number.isInteger(ti) || ti < 0) return this._fail('格位无效');
    const fslots = this._ensureCloneSlots(fromClone);
    const tslots = this._ensureCloneSlots(toClone);
    const src = fslots[fi];
    if (!src) return this._fail('背包源格没有物品');
    if (tslots[ti]) return this._fail('目标格已被占用');
    const n = count == null ? src.count : this._positiveCount(count);
    if (!n || n > src.count) return this._fail('数量无效');
    const nextT = tslots.slice();
    nextT[ti] = { kind: src.kind, name: src.name, count: n };
    const nextEq = this._equipmentWithSlots(toClone, nextT);
    const mass = this._equipmentMass(nextEq);
    const cap = this.capacity(toClone);
    if (mass > cap + 1e-9) return this._fail(`超出负重上限（${mass.toFixed(1)}/${cap.toFixed(1)} kg）`);
    if (n === src.count) fslots[fi] = null; else src.count -= n;
    fromClone.equipment = this._equipmentWithSlots(fromClone, fslots);
    fromClone.slots = this._trimSlotArray(fslots);
    toClone.equipment = nextEq;
    toClone.slots = this._trimSlotArray(nextT);
    this.save();
    return this._ok({ cloneId: toClone.id, kind: src.kind, name: src.name, count: n });
  }

  /** 装备槽卸下并放入仓库指定空格（空格不可用时放入首个空格/末尾）。 */
  unequipToWarehouseAt(cloneId, slot, targetIndex = null) {
    if (!SLOT_KIND[slot]) return this._fail('未知装备槽位');
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    const old = clone.equipment?.[slot];
    if (!old) return this._fail('该槽位为空');
    const kind = SLOT_KIND[slot];
    const builtin = this._isBuiltinWeapon(old);
    const nextEq = cloneDeep(clone.equipment);
    nextEq[slot] = null;
    clone.equipment = nextEq;
    if (!builtin) {
      const slots = this._ensureWarehouseSlots();
      const ti = targetIndex == null ? null : Number(targetIndex);
      const useIndex = Number.isInteger(ti) && ti >= 0 && !slots[ti] ? ti : this._firstEmptySlotIndex(slots);
      slots[useIndex] = { kind, name: old, count: 1 };
      this._syncWarehouseMapsFromSlots(slots);
    }
    this.save();
    return this._ok({ cloneId: clone.id, slot, name: old, kind });
  }

  /** 一键整理：合并同名堆叠并紧凑排序（共享仓库 + 所有克隆体背包）。 */
  tidyAllContainers() {
    const wslots = this._ensureWarehouseSlots();
    const sums = this._sumSlots(wslots);
    const kindOrder = { currency: 0, weapons: 1, armor: 2, ammo: 3, items: 4 };
    const merged = [];
    for (const kind of KINDS) {
      const names = Object.keys(sums[kind] || {}).sort((a, b) => a.localeCompare(b, 'zh-CN'));
      for (const name of names) {
        const total = sums[kind][name];
        if (total > 0) merged.push(...this._splitStacks(kind, name, total));
      }
    }
    this._syncWarehouseMapsFromSlots(merged);
    const stackOrder = { ammo: 0, items: 1 };
    for (const clone of this.state.roster || []) {
      const bslots = this._ensureCloneSlots(clone);
      const bsums = this._sumSlots(bslots);
      const mergedB = [];
      for (const kind of [...STACK_KINDS].sort((a, b) => stackOrder[a] - stackOrder[b])) {
        const names = Object.keys(bsums[kind] || {}).sort((a, b) => a.localeCompare(b, 'zh-CN'));
        for (const name of names) {
          const total = bsums[kind][name];
          if (total > 0) mergedB.push(...this._splitStacks(kind, name, total));
        }
      }
      clone.equipment = this._equipmentWithSlots(clone, mergedB);
      clone.slots = this._trimSlotArray(mergedB);
    }
    this.save();
    return this._ok({ warehouseStacks: merged.length });
  }

  _positiveCount(count) {
    if (!Number.isInteger(count) || count <= 0 || count > MAX_STACK) return null;
    return count;
  }

  _fail(reason, extra = {}) {
    const r = { ok: false, reason, ...extra };
    this.lastAction = r;
    return r;
  }

  _ok(extra = {}) {
    const r = { ok: true, ...extra };
    this.lastAction = r;
    return r;
  }

  /** 仓库 → 角色背包（弹药 / 物品），校验库存与负重。 */
  _transferToCloneRaw(clone, kind, name, count, { save = false } = {}) {
    if (!STACK_KINDS.includes(kind)) return this._fail('该分类不能放入角色背包');
    const meta = this.itemMeta(kind, name);
    if (!meta) return this._fail('未知物品');
    const wh = this._ensureWarehouse();
    if (!this.sandbox && (wh[kind]?.[name] || 0) < count) return this._fail('仓库库存不足');
    const nextEq = cloneDeep(clone.equipment || {});
    nextEq[kind] = nextEq[kind] || {};
    nextEq[kind][name] = Math.min(MAX_STACK, (nextEq[kind][name] || 0) + count);
    const mass = this._equipmentMass(nextEq);
    const cap = this.capacity(clone);
    if (mass > cap + 1e-9) {
      return this._fail(`超出负重上限（${mass.toFixed(1)}/${cap.toFixed(1)} kg）`);
    }
    this._whTake(wh, kind, name, count, { autoStock: this.sandbox });
    clone.equipment = nextEq;
    if (save) this.save();
    return this._ok({ cloneId: clone.id, kind, name, count });
  }

  transferToClone(cloneId, kind, name, count) {
    const n = this._positiveCount(count);
    if (!n) return this._fail('数量必须为正整数');
    if (!STACK_KINDS.includes(kind)) return this._fail('该分类不能放入角色背包');
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    return this._transferToCloneRaw(clone, kind, name, n, { save: true });
  }

  /** 角色背包 → 仓库。 */
  transferToWarehouse(cloneId, kind, name, count) {
    const n = this._positiveCount(count);
    if (!n) return this._fail('数量必须为正整数');
    if (!STACK_KINDS.includes(kind)) return this._fail('该分类不能从角色背包取回');
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    const meta = this.itemMeta(kind, name);
    if (!meta) return this._fail('未知物品');
    const eq = clone.equipment || {};
    const have = eq[kind]?.[name] || 0;
    if (have < n) return this._fail('角色库存不足');
    if (have - n > 0) eq[kind][name] = have - n;
    else delete eq[kind][name];
    const wh = this._ensureWarehouse();
    this._whAdd(wh, kind, name, n);
    this.save();
    return this._ok({ cloneId: clone.id, kind, name, count: n });
  }

  _validateEquipTarget(clone, slot, name) {
    if (!SLOT_KIND[slot]) return this._fail('未知装备槽位');
    const kind = SLOT_KIND[slot];
    const meta = this.itemMeta(kind, name);
    if (!meta) return this._fail('未知物品');
    const def = this.data.units?.[clone.type];
    if (kind === 'weapons') {
      const weapon = this.data.weapons?.[name];
      if (def?.canUseGuns === false) {
        if (!weapon?.builtin) return this._fail('该型号只能使用内置武器');
      } else if (weapon?.builtin) {
        return this._fail('内置武器只能由对应型号使用');
      }
      if (slot === 'sidearm' && weapon?.class !== 'pistol') {
        return this._fail('副武器槽只能装备手枪类武器');
      }
    }
    return { ok: true, kind, meta };
  }

  _isBuiltinWeapon(name) {
    return this.data.weapons?.[name]?.builtin === true;
  }

  _equipFromWarehouseRaw(clone, slot, name, { save = false } = {}) {
    const check = this._validateEquipTarget(clone, slot, name);
    if (!check.ok) return check;
    const { kind } = check;
    const eq = clone.equipment || (clone.equipment = {});
    if (eq[slot] === name) return this._fail('已经装备该物品');
    const wh = this._ensureWarehouse();
    const builtin = kind === 'weapons' && this._isBuiltinWeapon(name);
    if (!builtin && !this.sandbox && (wh[kind]?.[name] || 0) < 1) return this._fail('仓库库存不足');
    const old = eq[slot] || null;
    const nextEq = cloneDeep(eq);
    nextEq[slot] = name;
    const mass = this._equipmentMass(nextEq);
    const cap = this.capacity(clone);
    if (mass > cap + 1e-9) {
      return this._fail(`超出负重上限（${mass.toFixed(1)}/${cap.toFixed(1)} kg）`);
    }
    if (!builtin) this._whTake(wh, kind, name, 1, { autoStock: this.sandbox });
    if (old && !this._isBuiltinWeapon(old)) this._whAdd(wh, kind, old, 1);
    clone.equipment = nextEq;
    if (save) this.save();
    return this._ok({ cloneId: clone.id, slot, name, replaced: old, kind });
  }

  /** 仓库 → 角色装备槽，原装备自动回仓。 */
  equipFromWarehouse(cloneId, slot, name) {
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    return this._equipFromWarehouseRaw(clone, slot, name, { save: true });
  }

  /** 角色装备槽 → 仓库。 */
  unequipToWarehouse(cloneId, slot) {
    if (!SLOT_KIND[slot]) return this._fail('未知装备槽位');
    const clone = this.getClone(cloneId);
    if (!clone) return this._fail('没有该克隆体');
    const old = clone.equipment?.[slot];
    if (!old) return this._fail('该槽位为空');
    const kind = SLOT_KIND[slot];
    const nextEq = cloneDeep(clone.equipment);
    nextEq[slot] = null;
    clone.equipment = nextEq;
    if (!this._isBuiltinWeapon(old)) this._whAdd(this._ensureWarehouse(), kind, old, 1);
    this.save();
    return this._ok({ cloneId: clone.id, slot, name: old, kind });
  }

  /** 仓库堆叠合并：只允许同分类同物品，不同物品绝不转换。 */
  moveWarehouseStack(kind, name, targetKind, targetName, count) {
    const n = this._positiveCount(count);
    if (!n) return this._fail('数量必须为正整数');
    if (!KINDS.includes(kind) || !KINDS.includes(targetKind)) return this._fail('未知分类');
    if (kind !== targetKind) return this._fail('不同分类的堆叠不能合并');
    if (!this.itemMeta(kind, name)) return this._fail('未知物品');
    if (!this.itemMeta(targetKind, targetName)) return this._fail('目标物品无效');
    if (name !== targetName) return this._fail('只能与同种物品合并');
    const wh = this._ensureWarehouse();
    if ((wh[kind][name] || 0) < n) return this._fail('仓库库存不足');
    this._whTake(wh, kind, name, n);
    this._whAdd(wh, targetKind, targetName, n);
    this.save();
    return this._ok({ kind, name, targetKind, targetName, count: n });
  }

  // ------------------------------------------------------------- clone / kits
  defaultKitForType(type) {
    return this.data.kits?.defaults?.[type] || 'standard';
  }

  kitDef(kitId) {
    return this.data.kits?.kits?.[kitId] || this.data.kits?.kits?.standard || null;
  }

  kitOptionsFor(clone) {
    const role = this.data.units?.[clone?.type]?.role;
    return Object.entries(this.data.kits?.kits || {})
      .filter(([, kit]) => !kit.roles || kit.roles.includes(role))
      .map(([id, kit]) => ({ id, ...kit }));
  }

  /** 套装切换：旧装备回仓、新模板物资从仓库扣除；不足时原子失败，不凭空生成物资。 */
  applyKitDetailed(cloneOrId, kitId) {
    const clone = typeof cloneOrId === 'string' ? this.getClone(cloneOrId) : cloneOrId;
    if (!clone) return this._fail('没有该克隆体');
    const kit = this.kitDef(kitId);
    if (!kit || !kit.loadout) return this._fail('未知套装');
    const role = this.data.units?.[clone.type]?.role;
    if (kit.roles && !kit.roles.includes(role)) return this._fail('该套装不适用于此型号');
    const loadout = cloneDeep(kit.loadout);
    const targetEq = {
      primary: loadout.primary ?? null,
      sidearm: loadout.sidearm ?? null,
      armor: loadout.armor || null,
      ammo: normalizeStackMapLenient(loadout.ammo || {}),
      items: normalizeStackMapLenient(loadout.items || {})
    };
    if (clone.equipment?.armor && targetEq.armor === null && kitId === clone.kit) targetEq.armor = clone.equipment.armor;
    for (const slot of ['primary', 'sidearm']) {
      if (!targetEq[slot]) continue;
      const check = this._validateEquipTarget(clone, slot, targetEq[slot]);
      if (!check.ok) return check;
    }
    if (targetEq.armor) {
      const check = this._validateEquipTarget(clone, 'armor', targetEq.armor);
      if (!check.ok) return check;
    }
    for (const kind of STACK_KINDS) {
      for (const name of Object.keys(targetEq[kind])) {
        if (!this.itemMeta(kind, name)) return this._fail(`套装包含未知物品：${name}`);
      }
    }
    const mass = this._equipmentMass(targetEq);
    const cap = this.capacity(clone);
    if (mass > cap + 1e-9) return this._fail(`套装超出负重上限（${mass.toFixed(1)}/${cap.toFixed(1)} kg）`);
    const oldEq = clone.equipment || {};
    const simulated = cloneDeep(this._ensureWarehouse());
    // 旧装备回仓（内置武器不占用仓库）
    for (const slot of ['primary', 'sidearm']) {
      if (oldEq[slot] && !this._isBuiltinWeapon(oldEq[slot])) this._whAdd(simulated, 'weapons', oldEq[slot], 1);
    }
    if (oldEq.armor) this._whAdd(simulated, 'armor', oldEq.armor, 1);
    for (const [name, n] of Object.entries(oldEq.ammo || {})) if (n > 0) this._whAdd(simulated, 'ammo', name, n);
    for (const [name, n] of Object.entries(oldEq.items || {})) if (n > 0) this._whAdd(simulated, 'items', name, n);
    const shortages = [];
    const need = [];
    for (const slot of ['primary', 'sidearm']) {
      if (targetEq[slot] && !this._isBuiltinWeapon(targetEq[slot])) need.push({ kind: 'weapons', name: targetEq[slot] });
    }
    if (targetEq.armor) need.push({ kind: 'armor', name: targetEq.armor });
    for (const kind of STACK_KINDS) {
      for (const [name, n] of Object.entries(targetEq[kind])) need.push({ kind, name, count: n });
    }
    for (const req of need) {
      const count = req.count || 1;
      const have = simulated[req.kind]?.[req.name] || 0;
      if (!this.sandbox && have < count) {
        shortages.push({ kind: req.kind, name: req.name, need: count, have, missing: count - have, price: this._priceOf(req.kind, req.name) });
        continue;
      }
      this._whTake(simulated, req.kind, req.name, count, { autoStock: this.sandbox });
    }
    if (shortages.length) {
      const cost = this.shortageCost(shortages);
      return this._fail(`仓库缺少套装物资：${shortages.map(s => `${s.name}×${s.missing}`).join('、')}（可购买 ₡${cost}）`, { shortages, cost });
    }
    clone.kit = kitId;
    clone.equipment = targetEq;
    this.state.warehouse = simulated;
    this.save();
    return this._ok({ cloneId: clone.id, kit: kitId });
  }

  /** 兼容旧调用：返回布尔值；详细失败原因见 lastAction。 */
  applyKit(clone, kitId) {
    return this.applyKitDetailed(clone, kitId).ok;
  }

  // ---------------------------------------------------------------- purchase
  _priceOf(kind, name) {
    return this.itemMeta(kind, name)?.price || 0;
  }

  _spendRaw(cost) {
    return this._payCostRaw(cost);
  }

  spend(cost) {
    const r = this._spendRaw(cost);
    if (!r.ok) return this._fail(r.reason);
    this.save();
    return this._ok({ cost: r.cost });
  }

  recruit(type) {
    const def = this.data.units?.[type];
    if (!def) return this._fail('未知单位');
    const limit = this.data.economy?.rosterLimit ?? 24;
    if (this.state.roster.length >= limit) return this._fail('兵营已满');
    const cost = this.sandbox ? 0 : (def.cost || 0);
    if (!this.canAfford(cost)) return this._fail(`资源不足：招募需要 ${this.formatCost(cost)}`);
    const pay = this._spendRaw(cost);
    if (!pay.ok) return this._fail(pay.reason);
    const c = this.makeClone(type, null, 'C' + (this.state.nextCloneId++), new Set(this.state.roster.map(x => x.name)));
    this.state.roster.push(c);
    this.save();
    return this._ok({ clone: c, cost: pay.cost });
  }

  buyUpgrade(key) {
    const def = this.data.economy?.upgrades?.[key];
    if (!def) return this._fail('未知升级');
    const lv = this.state.upgrades[key] || 0;
    if (lv >= def.max) return this._fail('已满级');
    const price = def.price + lv * def.step;
    if (!this.canAfford(price)) return this._fail(`资源不足：升级需要 ${this.formatCost(price)}`);
    const pay = this._spendRaw(price);
    if (!pay.ok) return this._fail(pay.reason);
    this.state.upgrades[key] = lv + 1;
    this.save();
    return this._ok({ level: lv + 1, cost: pay.cost });
  }

  /**
   * 购买武器：默认直接进入共享仓库。
   * 传入 cloneId 时保持旧兼容：购买入仓后立即装备，任一步失败完整回滚（只扣一次费）。
   */
  buyWeapon(name, cloneId = null, slot = 'primary') {
    const meta = this.itemMeta('weapons', name);
    if (!meta || !(meta.price > 0)) return this._fail('不可购买');
    const clone = cloneId ? this.getClone(cloneId) : null;
    if (cloneId && !clone) return this._fail('请先选择克隆体');
    if (clone && this.data.units?.[clone.type]?.canUseGuns === false) return this._fail('该型号无法使用常规枪械');
    if (clone && slot !== 'primary' && slot !== 'sidearm') return this._fail('未知装备槽位');
    if (!this.canAfford(meta.price)) return this._fail(`资源不足：购买需要 ${this.formatCost(meta.price)}`);
    const snap = this._snapshot();
    const pay = this._spendRaw(meta.price);
    if (!pay.ok) return this._fail(pay.reason);
    this._whAdd(this._ensureWarehouse(), 'weapons', name, 1);
    if (clone) {
      const eq = this._equipFromWarehouseRaw(clone, slot, name);
      if (!eq.ok) { this._restore(snap); return this._fail(eq.reason); }
    }
    this.save();
    return this._ok({ cost: pay.cost, cloneId: clone?.id || null, slot: clone ? slot : null });
  }

  buyArmor(name, cloneId = null) {
    const meta = this.itemMeta('armor', name);
    if (!meta) return this._fail('不可购买');
    const clone = cloneId ? this.getClone(cloneId) : null;
    if (cloneId && !clone) return this._fail('没有该克隆体');
    if (!this.canAfford(meta.price)) return this._fail(`资源不足：购买需要 ${this.formatCost(meta.price)}`);
    const snap = this._snapshot();
    const pay = this._spendRaw(meta.price);
    if (!pay.ok) return this._fail(pay.reason);
    this._whAdd(this._ensureWarehouse(), 'armor', name, 1);
    if (clone) {
      const eq = this._equipFromWarehouseRaw(clone, 'armor', name);
      if (!eq.ok) { this._restore(snap); return this._fail(eq.reason); }
    }
    this.save();
    return this._ok({ cost: pay.cost, cloneId: clone?.id || null });
  }

  buyAmmo(ammoName, count, cloneId = null) {
    const n = this._positiveCount(count);
    if (!n) return this._fail('数量必须为正整数');
    const meta = this.itemMeta('ammo', ammoName);
    if (!meta) return this._fail('未知弹药');
    const cost = Math.ceil(meta.price * n);
    const clone = cloneId ? this.getClone(cloneId) : null;
    if (cloneId && !clone) return this._fail('请先选择克隆体');
    if (!this.canAfford(cost)) return this._fail(`资源不足：购买需要 ${this.formatCost(cost)}`);
    const snap = this._snapshot();
    const pay = this._spendRaw(cost);
    if (!pay.ok) return this._fail(pay.reason);
    this._whAdd(this._ensureWarehouse(), 'ammo', ammoName, n);
    if (clone) {
      const r = this._transferToCloneRaw(clone, 'ammo', ammoName, n);
      if (!r.ok) { this._restore(snap); return this._fail(r.reason); }
    }
    this.save();
    return this._ok({ cost: pay.cost, cloneId: clone?.id || null, count: n });
  }

  buyItem(itemName, count, cloneId = null) {
    const n = this._positiveCount(count);
    if (!n) return this._fail('数量必须为正整数');
    const meta = this.itemMeta('items', itemName);
    if (!meta || !(meta.price > 0)) return this._fail('不可购买');
    const cost = Math.ceil(meta.price * n);
    const clone = cloneId ? this.getClone(cloneId) : null;
    if (cloneId && !clone) return this._fail('请先选择克隆体');
    if (!this.canAfford(cost)) return this._fail(`资源不足：购买需要 ${this.formatCost(cost)}`);
    const snap = this._snapshot();
    const pay = this._spendRaw(cost);
    if (!pay.ok) return this._fail(pay.reason);
    this._whAdd(this._ensureWarehouse(), 'items', itemName, n);
    if (clone) {
      const r = this._transferToCloneRaw(clone, 'items', itemName, n);
      if (!r.ok) { this._restore(snap); return this._fail(r.reason); }
    }
    this.save();
    return this._ok({ cost: pay.cost, cloneId: clone?.id || null, count: n });
  }

  // ------------------------------------------------------------ deployment kit
  _warehouseAdd(wh, loadout, mul = 1) {
    if (!loadout) return;
    for (const slot of ['primary', 'sidearm']) {
      const name = loadout[slot];
      if (name && !this._isBuiltinWeapon(name)) this._whAdd(wh, 'weapons', name, mul);
    }
    if (loadout.armor) this._whAdd(wh, 'armor', loadout.armor, mul);
    for (const [name, n] of Object.entries(loadout.ammo || {})) if (n > 0) this._whAdd(wh, 'ammo', name, n * mul);
    for (const [name, n] of Object.entries(loadout.items || {})) if (n > 0) this._whAdd(wh, 'items', name, n * mul);
  }

  _initialWarehouse(roster = []) {
    const wh = this._blankWarehouse();
    // 初始资源（如通用货币）直接作为仓库堆叠写入。
    for (const [name, n] of Object.entries(this.data.economy?.startingResources || {})) {
      this._whAdd(wh, 'currency', name, Number(n) || 0);
    }
    // 初始仓库按兵营默认套装的 2 倍配置，保证第一次部署不会立刻缺货。
    for (const clone of roster || []) {
      const kit = this.kitDef(clone.kit || this.defaultKitForType(clone.type));
      if (kit) this._warehouseAdd(wh, kit.loadout, 2);
    }
    return wh;
  }

  seedWarehouse() {
    const wh = this._initialWarehouse(this.state?.roster || []);
    if (this.state) this.state.warehouse = wh;
    return wh;
  }

  kitRequirements(units) {
    const req = { currency: {}, weapons: {}, armor: {}, ammo: {}, items: {} };
    for (const u of units || []) {
      const clone = this.getClone(u.rosterId || u.id);
      if (!clone) continue;
      // 以克隆体当前配装为准，确保自动购买与结算回收的是同一批物资。
      const loadout = clone.equipment || u.loadout || this.kitDef(clone.kit || this.defaultKitForType(clone.type))?.loadout;
      if (!loadout) continue;
      this._warehouseAdd(req, loadout, 1);
    }
    return req;
  }

  kitShortages(units) {
    const req = this.kitRequirements(units);
    const wh = this._ensureWarehouse();
    const out = [];
    for (const kind of KINDS) {
      for (const [name, need] of Object.entries(req[kind])) {
        const have = wh[kind]?.[name] || 0;
        if (need > have) out.push({
          kind, name, need, have, missing: need - have,
          price: this._priceOf(kind, name)
        });
      }
    }
    return out;
  }

  shortageCost(shortages) {
    return Math.ceil((shortages || []).reduce((sum, s) => sum + (s.missing || 0) * (s.price || 0), 0));
  }

  purchaseShortages(shortages) {
    if (!Array.isArray(shortages) || shortages.some(s => !KINDS.includes(s.kind) || !s.name || !this._positiveCount(s.missing))) {
      return this._fail('缺失物资数据无效');
    }
    const cost = this.shortageCost(shortages);
    if (!this.canAfford(cost)) return this._fail(`资源不足：补购需要 ${this.formatCost(cost)}`);
    const pay = this._spendRaw(cost);
    if (!pay.ok) return this._fail(pay.reason);
    const wh = this._ensureWarehouse();
    for (const s of shortages) this._whAdd(wh, s.kind, s.name, s.missing);
    this.save();
    return this._ok({ cost: pay.cost });
  }

  _reserveDeploymentRaw(squads) {
    const units = (squads || []).flatMap(sq => sq.units || []);
    const shortages = this.kitShortages(units);
    if (shortages.length) return { ok: false, shortages, cost: this.shortageCost(shortages) };
    const req = this.kitRequirements(units);
    const wh = this._ensureWarehouse();
    for (const kind of KINDS) {
      for (const [name, need] of Object.entries(req[kind])) {
        if (!this.sandbox && (wh[kind]?.[name] || 0) < need) {
          return { ok: false, shortages: [{ kind, name, need, have: wh[kind]?.[name] || 0, missing: need - (wh[kind]?.[name] || 0), price: this._priceOf(kind, name) }] };
        }
        this._whTake(wh, kind, name, need, { autoStock: this.sandbox });
      }
    }
    for (const sq of squads || []) {
      for (const u of sq.units || []) {
        const clone = this.getClone(u.rosterId);
        if (clone) u.loadout = clone.equipment;
      }
    }
    return { ok: true };
  }

  reserveDeploymentKits(squads) {
    const snap = this._snapshot();
    const r = this._reserveDeploymentRaw(squads);
    if (!r.ok) { this._restore(snap); return r; }
    this.save();
    return this._ok();
  }

  deploymentQuote(squads, mission) {
    const units = (squads || []).flatMap(sq => sq.units || []);
    const count = units.length;
    if (mission?.sandbox || this.sandbox) {
      return {
        ok: true, sandbox: true, count, airdropCost: 0, shortages: [], shortageCost: 0,
        totalCost: 0, money: this.money, affordable: true, airdropAffordable: true
      };
    }
    const econ = this.data.economy || {};
    const airdropCost = (econ.airdropBase || 0) + (econ.airdropPerPerson || 0) * count;
    const shortages = this.kitShortages(units);
    const shortageCost = this.shortageCost(shortages);
    const totalCost = airdropCost + shortageCost;
    return {
      ok: true, sandbox: false, count,
      airdropCost, shortages, shortageCost, totalCost,
      money: this.money,
      airdropAffordable: this.canAfford(airdropCost),
      affordable: this.canAfford(shortages.length ? totalCost : airdropCost)
    };
  }

  /**
   * 部署预备事务：校验 / 可选补购 / 扣空投费 / 预扣仓库，全部成功后返回可回滚事务。
   * 调用方在任务创建成功后再 commitDeployment；创建失败调用 rollbackDeployment。
   */
  beginDeployment(squads, mission, opts = {}) {
    if (mission?.sandbox || this.sandbox) {
      return this._ok({ tx: { sandbox: true }, quote: this.deploymentQuote(squads, mission) });
    }
    const units = (squads || []).flatMap(sq => sq.units || []);
    if (!units.length) return this._fail('没有可部署的克隆体');
    const quote = this.deploymentQuote(squads, mission);
    if (quote.shortages.length && !opts.buyShortages) {
      return this._fail('仓库库存不足', {
        code: 'warehouse_shortage',
        shortages: quote.shortages,
        cost: quote.shortageCost,
        totalCost: quote.totalCost,
        quote
      });
    }
    const required = quote.airdropCost + (opts.buyShortages ? quote.shortageCost : 0);
    if (!this.canAfford(required)) {
      return this._fail(
        opts.buyShortages && quote.shortages.length
          ? `资源不足：空投与补购共需 ${this.formatCost(required)}`
          : `空投费用不足：需要 ${this.formatCost(required)}`,
        { code: 'insufficient_funds', quote }
      );
    }
    const snapshot = this._snapshot();
    try {
      if (opts.buyShortages && quote.shortages.length) {
        const payShort = this._spendRaw(quote.shortageCost);
        if (!payShort.ok) throw new Error(payShort.reason);
        const wh = this._ensureWarehouse();
        for (const s of quote.shortages) this._whAdd(wh, s.kind, s.name, s.missing);
      }
      const payAir = this._spendRaw(quote.airdropCost);
      if (!payAir.ok) throw new Error(payAir.reason);
      const reserved = this._reserveDeploymentRaw(squads);
      if (!reserved.ok) {
        this._restore(snapshot);
        return this._fail('仓库库存不足', { code: 'warehouse_shortage', ...reserved, quote });
      }
      this.state.started = true;
      return this._ok({
        tx: { snapshot, quote, buyShortages: !!opts.buyShortages },
        quote,
        cost: payAir.cost,
        shortageCost: opts.buyShortages ? quote.shortageCost : 0
      });
    } catch (e) {
      this._restore(snapshot);
      return this._fail(`部署准备失败：${e?.message || e}`, { code: 'deployment_failed' });
    }
  }

  /**
   * 增援事务：先校验预备队套装库存，再扣空投费并预留仓库，失败不扣款。
   * 与部署事务共用快照 / commit / rollback 语义。
   */
  beginReinforcement(ids, cost = 0) {
    const units = (ids || []).map(id => ({ rosterId: id }));
    if (!units.length) return this._fail('没有可增援的预备队');
    if (this.sandbox) {
      return this._ok({ tx: { sandbox: true }, quote: { sandbox: true, cost: 0, shortages: [] }, cost: 0 });
    }
    const shortages = this.kitShortages(units);
    if (shortages.length) {
      return this._fail('增援套装库存不足', {
        code: 'warehouse_shortage', shortages, cost: this.shortageCost(shortages)
      });
    }
    const snapshot = this._snapshot();
    try {
      const pay = this._spendRaw(cost);
      if (!pay.ok) throw new Error(pay.reason);
      const reserved = this._reserveDeploymentRaw([{ units }]);
      if (!reserved.ok) {
        this._restore(snapshot);
        return this._fail('增援套装库存不足', { code: 'warehouse_shortage', ...reserved });
      }
      const quote = { cost: pay.cost, shortages };
      return this._ok({ tx: { snapshot, quote }, quote, cost: pay.cost });
    } catch (e) {
      this._restore(snapshot);
      return this._fail(`增援准备失败：${e?.message || e}`, { code: 'reinforcement_failed' });
    }
  }

  commitDeployment(tx) {
    if (!tx || tx.sandbox) return { ok: true };
    return this.save();
  }

  rollbackDeployment(tx) {
    if (!tx || tx.sandbox) return;
    this._restore(tx.snapshot);
  }

  returnMissionKits(result) {
    if (!result?.extracted?.length) return;
    const wh = this._ensureWarehouse();
    for (const u of result.extracted) {
      const clone = this.getClone(u.rosterId);
      if (!clone) continue;
      const e = clone.equipment || {};
      for (const slot of ['primary', 'sidearm']) if (e[slot] && !this._isBuiltinWeapon(e[slot])) this._whAdd(wh, 'weapons', e[slot], 1);
      if (e.armor) this._whAdd(wh, 'armor', e.armor, 1);
      // 撤离时未消耗的弹药与物品回到共享仓库，否则自动补给只在对局内生效。
      for (const [name, n] of Object.entries(u.ammo || {})) if (n > 0) this._whAdd(wh, 'ammo', name, n);
      for (const [name, n] of Object.entries(u.items || {})) if (n > 0) this._whAdd(wh, 'items', name, n);
    }
    this.save();
  }

  warehouseSummary() {
    const wh = this.state.warehouse || {};
    const out = { currency: [], weapons: [], armor: [], ammo: [], items: [] };
    for (const kind of KINDS) {
      out[kind] = Object.entries(wh[kind] || {}).filter(([, n]) => n > 0).map(([name, n]) => ({ name, n }));
    }
    return out;
  }

  _equipmentMass(e) {
    if (!e) return 0;
    const d = this.data;
    let m = 0;
    if (e.primary) m += d.weapons?.[e.primary]?.mass || 0;
    if (e.sidearm) m += d.weapons?.[e.sidearm]?.mass || 0;
    if (e.armor) m += d.economy?.armor?.[e.armor]?.mass || 0;
    for (const [k, n] of Object.entries(e.ammo || {})) m += (d.ammo?.[k]?.mass ?? 0.02) * n;
    for (const [k, n] of Object.entries(e.items || {})) {
      const def = d.medical?.treatments?.[k] || d.explosives?.[k] || d.economy?.items?.[k] || d.economy?.lootItems?.[k];
      m += (def?.mass ?? 0.1) * n;
    }
    return m;
  }

  loadoutMass(clone) {
    return this._equipmentMass(clone?.equipment);
  }

  capacity(clone) {
    const def = this.data.units?.[clone?.type];
    return (def?.capacity || 40) + (this.state.upgrades?.carry || 0) * 5;
  }

  // --------------------------------------------------------------- mission flow
  missionAvailable(id, missionDefs) {
    if (id.startsWith('proc-')) return this.state.missionsDone >= 2;
    return this.state.unlocked.includes(id) || id === 'tutorial';
  }

  availableMissions(missionDefs) {
    const list = [];
    for (const [id, m] of Object.entries(missionDefs || {})) {
      if (id === 'procedural' || id.startsWith('_')) continue;
      if (this.state.unlocked.includes(id) || id === 'tutorial') list.push({ ...m, id });
    }
    return list;
  }

  generateContract(missionDefs, { save = true } = {}) {
    const proc = missionDefs?.procedural;
    if (!proc) return null;
    const diff = Math.min(5, 2 + Math.floor(this.state.missionsDone / 2));
    const rng = new Rng(Date.now() + this.state.nextContractId * 7919);
    const biome = proc.biomes[rng.int(0, proc.biomes.length - 1)];
    const size = proc.sizeByDifficulty[diff - 1];
    const pool = proc.enemyPools[String(diff)] || proc.enemyPools['3'];
    const objTypes = [];
    const objectivePool = [...proc.objectivePool];
    const nObj = 2 + (diff >= 4 ? 1 : 0);
    for (let i = 0; i < nObj; i++) {
      const idx = rng.int(0, objectivePool.length - 1);
      objTypes.push(objectivePool.splice(idx, 1)[0]);
    }
    if (!objTypes.includes('loot')) objTypes.push('loot');
    const objectives = objTypes.map((type, i) => {
      if (type === 'recon') return { type, id: 'recon' + i, label: '侦察目标区域', radius: 40 + rng.int(0, 15), count: 1, marker: i };
      if (type === 'control') return { type, id: 'ctrl' + i, label: `控制目标区域 ${90 + diff * 20} 秒`, radius: 42 + rng.int(0, 15), seconds: 90 + diff * 20, marker: i };
      if (type === 'eliminate') return { type, id: 'hvt' + i, label: '消灭高价值目标', target: 'HVT', count: 1 };
      if (type === 'survive') return { type, id: 'surv' + i, label: `坚守 ${120 + diff * 20} 秒`, seconds: 120 + diff * 20 };
      return { type: 'loot', id: 'loot' + i, label: `回收 ${3 + diff} 个补给箱`, count: 3 + diff };
    });
    const seq = this.state.nextContractId++;
    const mission = {
      id: 'proc-' + seq,
      name: `合同 #${seq} · ${['灰区', '断墙', '盐风', '静默带', '深井'][rng.int(0, 4)]}`,
      difficulty: diff,
      procedural: true,
      briefing: '一份新的合同。地图情报不完整，敌军构成未知。完成任务并把人和东西带回来。',
      map: { size, biome, seed: rng.int(1, 999999), waterCoverage: biome === 'desert' ? 0.08 : 0.16, outposts: Math.max(2, Math.round(size / 500 * 1.4)), ruins: 0.6 },
      environment: { oxygen: biome === 'vacuum' ? 0.03 : 1.0, sandstorm: biome === 'desert' ? 0.6 : 0, temperature: biome === 'vacuum' ? -60 : 20, wind: 8 },
      support: { artillery: diff >= 3, orbital: diff >= 5 },
      objectives,
      extraction: { auto: true, radius: 30, hold: 5 },
      enemies: {
        initial: [{ type: pool[0], count: 3 + diff }],
        garrison: pool.map(t => ({ type: t, count: 1 + Math.floor(diff / 2) })),
        waves: [{ time: 220, types: pool, count: 4 + diff, growth: 0.18 }]
      },
      reward: { money: proc.rewardByDifficulty[diff - 1], unlock: [] },
      limits: { squads: 2, roster: 10 + diff * 2 }
    };
    this.state.contracts.push(mission);
    if (save) this.save();
    return mission;
  }

  /** 清理已完成合同并补足可接合同数量（按未完成合同计数）。 */
  ensureContracts(target = 3, { save = true } = {}) {
    if (!this.data.missions?.procedural) return [];
    const completed = new Set(this.state.completed || []);
    this.state.contracts = (this.state.contracts || []).filter(c => c && !completed.has(c.id));
    let generated = 0;
    let guard = 0;
    while (this.state.contracts.length < target && guard++ < 20) {
      if (!this.generateContract(this.data.missions, { save: false })) break;
      generated++;
    }
    if (generated && save) this.save();
    return this.state.contracts;
  }

  getContract(id) { return this.state.contracts.find(c => c.id === id); }

  applyResult(result) {
    const wh = this._ensureWarehouse();
    // 任务结算的通用货币与带回的战利品全部入共享仓库；战利品不再自动折现。
    this._whAdd(wh, 'currency', this.defaultCurrency, Math.max(0, Math.floor(result.money || 0)));
    for (const [name, n] of Object.entries(result.lootItems || {})) {
      if (name && finiteNum(n) && n > 0) this._whAdd(wh, 'items', name, n);
    }
    this.state.totalKills += result.kills || 0;
    this.state.totalExtracted += (result.extracted?.length || 0);
    this.state.missionsDone += result.success ? 1 : 0;
    // 先结算上一批伤员的休整任务数，再标记本次撤离的伤员。
    for (const c of this.state.roster) {
      if (c.status === 'recovering') {
        c.recoveryMissions = Math.max(0, c.recoveryMissions - (result.success ? 1 : 0));
        if (c.recoveryMissions <= 0) c.status = 'ready';
      }
    }
    for (const u of result.extracted || []) {
      const c = this.getClone(u.rosterId);
      if (!c || c.status === 'dead') continue;
      c.xp = Math.max(c.xp || 0, u.xp || 0);
      c.rank = this.rankForXp(c.xp);
      const hpRatio = u.hpRatio ?? 1;
      c.lastHpRatio = Math.max(0, Math.min(1, hpRatio));
      // 心情随战果与伤势波动：胜利且状态好上升，重伤/失败下降。
      const moodDelta = (result.success ? 8 : -6) + (hpRatio >= 0.75 ? 4 : hpRatio < 0.35 ? -16 : -8);
      c.mood = clamp01to100((c.mood ?? 70) + moodDelta, 70);
      if (hpRatio < 0.75) {
        c.status = 'recovering';
        c.recoveryMissions = hpRatio < 0.35 ? 2 : 1;
      } else {
        c.status = 'ready';
        c.recoveryMissions = 0;
      }
    }
    // 阵亡克隆体保留在兵营，等待玩家在克隆机手动复原（只保留 50% 经验）。
    result.deadNames = [];
    for (const id of result.deadRosterIds || []) {
      const c = this.getClone(id);
      if (!c) continue;
      result.deadNames.push(c.name);
      if (c.status === 'dead') continue;
      c.status = 'dead';
      c.mood = 0;
      c.death = { missionId: result.missionId || null, at: Date.now() };
      c.recoveryMissions = 0;
    }
    if (result.success && result.missionId) {
      if (result.missionId.startsWith('proc-')) {
        if (!this.state.completed.includes(result.missionId)) this.state.completed.push(result.missionId);
      } else if (!this.state.mainDone.includes(result.missionId)) {
        this.state.mainDone.push(result.missionId);
      }
    }
    for (const id of result.unlock || []) {
      if (!this.state.unlocked.includes(id)) this.state.unlocked.push(id);
    }
    if (result.success) this.ensureContracts(3, { save: false });
    this.save();
  }

  sellLoot(items) {
    let total = 0;
    for (const [k, n] of Object.entries(items || {})) {
      const def = this.data.economy?.lootItems?.[k];
      total += (def?.price || 0) * n;
    }
    this._whAdd(this._ensureWarehouse(), 'currency', this.defaultCurrency, total);
    this.save();
    return total;
  }

  // ------------------------------------------------------------ clone progression
  xpThresholds() {
    const t = this.data.ai?.xp?.rankThresholds;
    return Array.isArray(t) && t.length ? t : [0, 100, 260, 520, 900, 1450];
  }

  rankForXp(xp) {
    const thresholds = this.xpThresholds();
    let rank = 0;
    for (let i = 1; i < thresholds.length; i++) if (xp >= thresholds[i]) rank = i;
    return rank;
  }

  /** 克隆体经验条信息：当前等级、本级进度与下一级所需经验。 */
  cloneXpInfo(clone) {
    const xp = Math.max(0, clone?.xp || 0);
    const thresholds = this.xpThresholds();
    const rank = this.rankForXp(xp);
    const cur = thresholds[Math.min(rank, thresholds.length - 1)] || 0;
    const next = thresholds[rank + 1] ?? null;
    const span = next != null ? Math.max(1, next - cur) : 1;
    const into = Math.max(0, xp - cur);
    return {
      xp, rank, currentThreshold: cur, nextThreshold: next,
      progress: next != null ? Math.min(1, into / span) : 1,
      into, span, maxRank: thresholds.length - 1
    };
  }

  /** 设施门槛解锁的克隆体经验被动列表。 */
  clonePerks(clone) {
    const out = [];
    const defs = this.data.economy?.cloneXp?.perks || {};
    for (const [key, def] of Object.entries(defs)) {
      if (!def || key.startsWith('_')) continue;
      const lv = this.facilities[def.facility] || 0;
      if (lv >= (def.facilityLevel || 1) && (clone?.xp || 0) >= (def.minXp || 0)) {
        out.push({ key, ...def });
      }
    }
    return out;
  }

  /** 克隆机手动复原：只能由玩家对 status==='dead' 的克隆体逐一手动调用。 */
  reviveClone(id) {
    const clone = this.getClone(id);
    if (!clone) return this._fail('未找到该克隆体');
    if (clone.status !== 'dead') return this._fail('该克隆体无需复原');
    const cfg = this.data.economy?.cloneVat || {};
    const cost = cfg.cost ?? { currency: { [this.defaultCurrency]: 300 } };
    if (!this.canAfford(cost)) {
      return this._fail(`资源不足：克隆机复原需要 ${this.formatCost(cost)}`, { missing: this.missingCost(cost) });
    }
    const snap = this._snapshot();
    const pay = this._spendRaw(cost);
    if (!pay.ok) { this._restore(snap); return this._fail(pay.reason, { missing: pay.missing }); }
    const keep = Number.isFinite(cfg.xpKeep) ? Math.max(0, Math.min(1, cfg.xpKeep)) : 0.5;
    const beforeXp = clone.xp || 0;
    const beforeRank = clone.rank || 0;
    clone.xp = Math.floor(beforeXp * keep);
    clone.rank = this.rankForXp(clone.xp);
    clone.status = 'ready';
    clone.death = null;
    clone.recoveryMissions = 0;
    clone.wounds = {};
    clone.mood = 42; // 刚从克隆机复原：情绪低落，行动中逐步恢复。
    clone.lastHpRatio = 1;
    clone.reviveCount = (clone.reviveCount || 0) + 1;
    this.save();
    return this._ok({
      clone, cost: pay.cost, beforeXp, afterXp: clone.xp,
      beforeRank, afterRank: clone.rank, kept: keep
    });
  }

  facilityPrice(key) {
    const def = this.data.economy?.facilities?.[key];
    if (!def) return null;
    const lv = this.facilities[key] || 0;
    return def.price + lv * def.step;
  }

  buyFacility(key) {
    const def = this.data.economy?.facilities?.[key];
    if (!def) return this._fail('未知设施');
    const lv = this.facilities[key] || 0;
    if (lv >= (def.max || 1)) return this._fail('已满级');
    const price = def.price + lv * def.step;
    if (!this.canAfford(price)) return this._fail(`资源不足：设施升级需要 ${this.formatCost(price)}`);
    const pay = this._spendRaw(price);
    if (!pay.ok) return this._fail(pay.reason);
    this.state.facilities[key] = lv + 1;
    this.save();
    return this._ok({ level: lv + 1, cost: pay.cost });
  }
}

function priceMissing(p) {
  return typeof p !== 'number' || !Number.isFinite(p) || p <= 0;
}
