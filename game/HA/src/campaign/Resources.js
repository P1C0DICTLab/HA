// 统一资源/费用工具：价格可以写成数字（默认货币金额）或 { currency: {...}, items: {...}, ... } 多资源格式。
export const COST_KINDS = ['currency', 'weapons', 'armor', 'ammo', 'items'];

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);

export function normalizeCost(cost, defaultCurrency = '通用货币') {
  const out = {};
  const add = (kind, name, count) => {
    if (!COST_KINDS.includes(kind) || !name || typeof name !== 'string' || name.startsWith('_')) return;
    if (!Number.isFinite(count) || count <= 0) return;
    if (!out[kind]) out[kind] = {};
    out[kind][name] = (out[kind][name] || 0) + Math.ceil(count);
  };
  if (typeof cost === 'number') {
    add('currency', defaultCurrency, cost);
    return out;
  }
  if (!cost || typeof cost !== 'object') return out;
  for (const kind of COST_KINDS) {
    const part = cost[kind];
    if (!part || typeof part !== 'object') continue;
    for (const [name, value] of Object.entries(part)) add(kind, name, num(Number(value)));
  }
  return out;
}

export function costEntries(cost, defaultCurrency = '通用货币') {
  const normalized = normalizeCost(cost, defaultCurrency);
  const out = [];
  for (const kind of COST_KINDS) {
    for (const [name, count] of Object.entries(normalized[kind] || {})) {
      out.push({ kind, name, count });
    }
  }
  return out;
}

/** 将多资源费用格式化为可读文本；currencyMeta(name) 返回 { symbol }。 */
export function formatCost(cost, defaultCurrency = '通用货币', currencyMeta = null) {
  const entries = costEntries(cost, defaultCurrency);
  if (!entries.length) return '免费';
  return entries.map(e => {
    if (e.kind === 'currency') {
      const meta = currencyMeta?.(e.name) || {};
      const sym = meta.symbol || '';
      if (e.name === defaultCurrency || sym) return `${sym ? sym + ' ' : ''}${e.count}${sym ? '' : ' ' + e.name}`;
      return `${e.name} ×${e.count}`;
    }
    return `${e.name} ×${e.count}`;
  }).join(' + ');
}

/** 费用中通用货币（默认货币）的数量；用于旧代码里的“花费 ₡x”提示。 */
export function costDefaultAmount(cost, defaultCurrency = '通用货币') {
  const normalized = normalizeCost(cost, defaultCurrency);
  return (normalized.currency?.[defaultCurrency] || 0);
}