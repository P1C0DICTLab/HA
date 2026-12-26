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

  /** 创建独立临时沙盒战役：不读写正式 localStorage，货币/资源视为无限，士兵全部就绪。 */
  static createSandbox(data, source = null) {
    const c = new Campaign(data, null);
    c.sandbox = true;
    c.storage = null;
    c.state.sandbox = true;
    const baseState = source?.state;
    if (baseState) {
      try {
        c.state = c.normalizeLoadedState(cloneDeep(baseState), { strict: false });
      } catch { /* 保留默认状态 */ }
    }
    c.state.started = false;
    c.state.ending = null;
    c.state.sandbox = true;
    if (!Array.isArray(c.state.roster)) c.state.roster = [];
    for (const clone of c.state.roster) {
      clone.status = 'ready';
      clone.death = null;
      clone.recoveryMissions = 0;
      clone.wounds = {};
    }
    c.state.nextCloneId = Math.max(
      c.state.roster.length + 1,
      ...c.state.roster.map(cl => cl.id?.startsWith('C') ? (parseInt(cl.id.slice(1), 10) || 0) + 1 : 0),
      c.state.nextCloneId || 1
    );
    c.state.warehouse = c.generousWarehouse();
    c.save();
    return c;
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
    for (const name of Object.keys(d.economy?.currencies || {})) if (!name.startsWith('_')) wh.currency[name] = 999999999;
    for (const name of Object.keys(d.economy?.weaponPrices || {})) wh.weapons[name] = 99;
    for (const name of Object.keys(d.economy?.armor || {})) if (!name.startsWith('_')) wh.armor[name] = 99;
    for (const name of Object.keys(d.ammo || {})) if (!name.startsWith('_')) wh.ammo[name] = 999;
    for (const name of Object.keys(d.medical?.treatments || {})) if (!name.startsWith('_')) wh.items[name] = 99;
    for (const name of Object.keys(d.explosives || {})) if (!name.startsWith('_')) wh.items[name] = 99;
    for (const name of Object.keys(d.economy?.lootItems || {})) if (!name.startsWith('_') && !(name in wh.items)) wh.items[name] = 99;
    return wh;
  }

  newGame() {
    const roster = [];
    let id = 1;
    for (const s of this.data.economy?.startingRoster || []) {
      roster.push(this.makeClone(s.type, s.name, 'C' + (id++)));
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
    return state;
  }

  makeClone(type, name, id) {
    const def = this.data.units?.[type] || {};
    const loadout = cloneDeep(def.defaultLoadout || {});
    return {
      id, name: name || this.randomName(), type, xp: 0, rank: 0,
      status: 'ready', death: null, recoveryMissions: 0,
      kit: this.defaultKitForType(type),
      equipment: {
        primary: loadout.primary ?? null,
        sidearm: loadout.sidearm ?? null,
        armor: loadout.armor || '标准护甲',
        ammo: loadout.ammo || {},
        items: loadout.items || {}
      },
      wounds: {}
    };
  }

  randomName() {
    return NAMES[Math.floor(Math.random() * NAMES.length)] + '-' + Math.floor(Math.random() * 90 + 10);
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
      cleanRoster.push({
        ...c,
        name: typeof c.name === 'string' && c.name ? c.name : (this.data.units?.[c.type]?.label || c.id),
        xp: finiteNum(c.xp) ? Math.max(0, c.xp) : 0,
        rank: finiteNum(c.rank) ? Math.max(0, Math.floor(c.rank)) : 0,
        status: rawStatus,
        death,
        recoveryMissions: rawStatus === 'recovering' ? nonNegInt(c.recoveryMissions) : 0,
        kit: c.kit || this.defaultKitForType(c.type),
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
      roster: cloneDeep(this.state.roster),
      facilities: cloneDeep(this.facilities),
      upgrades: cloneDeep(this.state.upgrades)
    };
  }

  _restore(snapshot) {
    if (!snapshot) return;
    this.state.started = snapshot.started;
    this.state.warehouse = cloneDeep(snapshot.warehouse);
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

  /** 无限容量仓库布局：只展开堆叠，渲染行数 = 已占行 + 1 个空行。 */
  warehouseLayout(opts = {}) {
    const cols = Math.max(1, Math.floor(opts.cols || WAREHOUSE_COLS));
    const stacks = this.warehouseStacks(opts);
    const occupiedRows = Math.ceil(stacks.length / cols);
    const rows = occupiedRows + 1;
    const slots = new Array(rows * cols).fill(null);
    for (let i = 0; i < stacks.length; i++) slots[i] = stacks[i];
    return { cols, rows, occupiedRows, stacks, slots, capacity: Infinity };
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
    const stacks = this.cloneStacks(clone);
    const occupiedRows = Math.ceil(stacks.length / cols);
    const rows = occupiedRows + 1;
    const slots = new Array(rows * cols).fill(null);
    for (let i = 0; i < stacks.length; i++) slots[i] = stacks[i];
    const mass = this.loadoutMass(clone);
    const capacity = this.capacity(clone);
    return {
      cols, rows, occupiedRows, stacks, slots,
      mass, capacity, over: mass > capacity + 1e-9,
      equipment: clone.equipment
    };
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
    const c = this.makeClone(type, null, 'C' + (this.state.nextCloneId++));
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
