// 可抽调旧版兼容层：只负责 ha_campaign_v1（state.version === 1）→ v2 的结构迁移。
// 对外发行时删除整个 src/campaign/legacy/ 目录并去掉 App.js 里的 legacy 注入即可。

const OLD_KEY = 'ha_campaign_v1';
const KINDS = ['currency', 'weapons', 'armor', 'ammo', 'items'];
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const cloneDeep = (v) => JSON.parse(JSON.stringify(v));

function normMapLenient(map) {
  const out = {};
  if (!isObj(map)) return out;
  for (const [k, v] of Object.entries(map)) {
    if (!k || k.startsWith('_')) continue;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) out[k] = Math.floor(n);
  }
  return out;
}

function migrateState(raw, data, strict) {
  if (!isObj(raw) || raw.version !== 1) {
    if (strict) throw new Error('旧存档版本无效');
    return null;
  }
  const s = cloneDeep(raw);
  const defaultCurrency = data?.economy?.defaultCurrency || '通用货币';
  const defs = data?.economy?.currencies || {};
  const currencyName = defs[defaultCurrency] ? defaultCurrency : (Object.keys(defs).find(k => !k.startsWith('_')) || '通用货币');

  let money = 0;
  if (s.money !== undefined) {
    if (typeof s.money !== 'number' || !Number.isFinite(s.money) || s.money < 0) {
      if (strict) throw new Error('旧存档资金数据无效');
    } else {
      money = Math.floor(s.money);
    }
  }

  const oldWh = isObj(s.warehouse) ? s.warehouse : {};
  const oldArmory = isObj(s.armory) ? s.armory : {};
  const wh = {};
  for (const kind of KINDS) wh[kind] = {};
  for (const kind of ['weapons', 'armor', 'ammo', 'items']) {
    const fromWh = normMapLenient(oldWh[kind]);
    const fromArmory = normMapLenient(oldArmory[kind]);
    for (const [name, n] of Object.entries(fromWh)) wh[kind][name] = (wh[kind][name] || 0) + n;
    for (const [name, n] of Object.entries(fromArmory)) wh[kind][name] = (wh[kind][name] || 0) + n;
  }
  for (const [name, n] of Object.entries(normMapLenient(oldWh.currency))) wh.currency[name] = n;
  if (money > 0) wh.currency[currencyName] = (wh.currency[currencyName] || 0) + money;

  s.warehouse = wh;
  delete s.money;
  delete s.armory;
  s.version = 2;
  s.facilities = { trainingGround: 0, ...(isObj(s.facilities) ? s.facilities : {}) };
  if (Array.isArray(s.roster)) {
    s.roster = s.roster.filter(c => isObj(c) && typeof c.id === 'string' && c.id).map(c => {
      const status = c.status === 'recovering' ? 'recovering' : 'ready';
      return { ...c, status, death: null, recoveryMissions: status === 'recovering' ? Math.max(0, Math.floor(Number(c.recoveryMissions) || 0)) : 0 };
    });
  }
  return s;
}

export function canMigrateLegacy(raw) {
  if (!isObj(raw)) return false;
  const st = isObj(raw.state) ? raw.state : raw;
  if (isObj(raw) && raw.format !== undefined && raw.format !== 'ha-irikuria-save') return false;
  return isObj(st) && st.version === 1;
}

export function migrateLegacy(raw, data, { strict = false } = {}) {
  if (!isObj(raw)) {
    if (strict) throw new Error('旧存档格式无效');
    return null;
  }
  if (raw.format !== undefined && raw.format !== 'ha-irikuria-save') {
    if (strict) throw new Error('存档格式标识无效');
    return null;
  }
  const st = isObj(raw.state) ? raw.state : raw;
  return migrateState(st, data, strict);
}

export function loadLegacyAndMigrate(storage, data) {
  if (!storage) return null;
  let text = null;
  try { text = storage.getItem(OLD_KEY); } catch { return null; }
  if (!text) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('旧存档 JSON 无法解析'); }
  const migrated = migrateLegacy(parsed, data, { strict: true });
  return migrated || null;
}

export const legacySave = {
  storageKey: OLD_KEY,
  canMigrate: canMigrateLegacy,
  migrate: migrateLegacy,
  loadAndMigrate: loadLegacyAndMigrate
};