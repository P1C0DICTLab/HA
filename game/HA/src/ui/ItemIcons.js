// 物品图标占位符：按分类 + 名称生成稳定且互相可区分的图标。
// 以后接入真实图片时，只需替换这里的 iconFor 返回值，不改动仓库交互逻辑。

const PALETTE = [
  '#4f7cd8', '#d06a48', '#3f9e63', '#bd9b2c',
  '#8465c9', '#2f9aa8', '#c05478', '#6f8095',
  '#4f8f5a', '#a8622c', '#5f5bc4', '#2c8b86'
];

const KIND_GLYPH = { weapons: '刃', armor: '盾', ammo: '弹', items: '物' };

export function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 返回 { key, color, accent, glyph, code }；同一物品永远相同，不同物品尽量不同。 */
export function iconFor(kind, name) {
  const key = `${kind || ''}:${name || ''}`;
  const h = hashString(key);
  const color = PALETTE[h % PALETTE.length];
  const accent = PALETTE[(h >>> 5) % PALETTE.length];
  const glyph = KIND_GLYPH[kind] || '?';
  const code = (h % 1296).toString(36).toUpperCase().padStart(2, '0');
  return { key, color, accent, glyph, code };
}
