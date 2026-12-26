// 物品图标占位符：用显示名首字生成内联 SVG，同一物品稳定，不同物品可区分。
// 以后接入真实图片时，只需替换这里的 iconFor 返回值，不改动仓库交互逻辑。

const KIND_HUE = { currency: 48, weapons: 214, armor: 140, ammo: 44, items: 336 };
const FALLBACK_HUE = 200;

export function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const escSvg = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function firstChar(text) {
  const chars = Array.from(String(text || '').trim());
  return chars[0] || '?';
}

/** 分类决定主色相，名称哈希决定深浅，让同首字的不同物品也能区分。 */
function colorFor(kind, h) {
  const hue = KIND_HUE[kind] ?? FALLBACK_HUE;
  const light = 40 + (h % 4) * 6;
  const sat = 44 + ((h >>> 4) % 3) * 9;
  return `hsl(${hue}, ${sat}%, ${light}%)`;
}

/** 返回 { key, char, svg, color }；同一物品永远相同，不同物品 key 不同。 */
export function iconFor(kind, name, label) {
  const key = `${kind || ''}:${name || ''}`;
  const h = hashString(key);
  const char = firstChar(label || name);
  const color = colorFor(kind, h);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48" role="img" aria-label="${escSvg(char)}">`
    + `<rect x="1.5" y="1.5" width="45" height="45" rx="9" fill="${color}"/>`
    + '<rect x="1.5" y="1.5" width="45" height="45" rx="9" fill="none" stroke="rgba(255,255,255,.28)" stroke-width="1.5"/>'
    + `<text x="24" y="24" dy=".36em" text-anchor="middle" font-family="'Noto Sans SC','Microsoft YaHei','PingFang SC',sans-serif" font-size="27" font-weight="600" fill="#fff">${escSvg(char)}</text>`
    + '</svg>';
  return { key, char, svg, color };
}
