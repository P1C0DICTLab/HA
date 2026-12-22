export const DEFAULT_KEYBINDS = {
  pause: 'p',
  view: 'b',
  direct: 'v',
  stop: 'delete',
  modeMove: 'm',
  modeMarch: 'n',
  modeForce: 'l',
  split: 'f',
  merge: 'j',
  reload: 'r',
  cycle: 'tab',
  grenade: 'g',
  look: 'x'
};

export const KEYBIND_LABELS = {
  pause: '暂停 / 继续',
  view: '切换 2.5D / 3D',
  direct: '接管 / 退出单位',
  stop: '停止当前指令',
  modeMove: '右键：移动',
  modeMarch: '右键：急行军',
  modeForce: '右键：强制令',
  split: '拆分小队（固定 F）',
  merge: '合并小队（固定 J）',
  reload: '装填（接管时）',
  cycle: '循环选择单位',
  grenade: '投掷（接管时）',
  look: '观察鼠标方向（X）'
};

export const KEYBIND_ORDER = ['pause', 'view', 'direct', 'stop', 'modeMove', 'modeMarch', 'modeForce', 'reload', 'cycle', 'grenade', 'look'];
export const FIXED_KEYBINDS = { split: 'f', merge: 'j' };

export function normalizeKey(key) {
  if (!key) return '';
  const k = String(key).toLowerCase();
  if (k === ' ') return 'space';
  if (k === 'esc') return 'escape';
  return k;
}

export function keybindsFor(settings) {
  return { ...DEFAULT_KEYBINDS, ...(settings?.keybinds || {}), ...FIXED_KEYBINDS };
}

export function keyLabel(key) {
  const k = normalizeKey(key);
  const map = {
    delete: 'Del', backspace: 'Backspace', space: 'Space', escape: 'Esc',
    tab: 'Tab', shift: 'Shift', control: 'Ctrl', alt: 'Alt',
    arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→',
    ',': ',', '.': '.', '/': '/'
  };
  if (map[k]) return map[k];
  return k.length === 1 ? k.toUpperCase() : k.charAt(0).toUpperCase() + k.slice(1);
}
