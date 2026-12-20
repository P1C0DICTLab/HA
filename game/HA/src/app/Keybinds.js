export const DEFAULT_KEYBINDS = {
  pause: 'p',
  view: 'b',
  direct: 'v',
  focus: 'f',
  move: 'm',
  attackMove: 'z',
  stop: 'delete',
  hold: 'h',
  cover: 'c',
  suppress: 'x',
  retreat: 'y',
  extract: 'e',
  reload: 'r',
  artillery: 't',
  reinforce: 'n',
  split: ',',
  merge: '.',
  cycle: 'tab',
  grenade: 'g',
  selectAll: 'q'
};

export const KEYBIND_LABELS = {
  pause: '暂停 / 继续',
  view: '切换 2.5D / 3D',
  direct: '接管 / 退出单位',
  focus: '镜头跟随',
  move: '移动指令',
  attackMove: '攻击移动',
  stop: '停止',
  hold: '坚守',
  cover: '寻找掩体',
  suppress: '压制',
  retreat: '撤退',
  extract: '前往撤离点',
  reload: '装填（接管时）',
  artillery: '炮击',
  reinforce: '增援',
  split: '拆分小队',
  merge: '合并小队',
  cycle: '循环选择单位',
  grenade: '投掷（接管时）',
  selectAll: '全选己方单位'
};

export const KEYBIND_ORDER = Object.keys(DEFAULT_KEYBINDS);

export function normalizeKey(key) {
  if (!key) return '';
  const k = String(key).toLowerCase();
  if (k === ' ') return 'space';
  if (k === 'esc') return 'escape';
  return k;
}

export function keybindsFor(settings) {
  return { ...DEFAULT_KEYBINDS, ...(settings?.keybinds || {}) };
}

export function keyLabel(key) {
  const k = normalizeKey(key);
  const map = {
    delete: 'Del', backspace: 'Backspace', space: 'Space', escape: 'Esc',
    tab: 'Tab', shift: 'Shift', control: 'Ctrl', alt: 'Alt',
    arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→'
  };
  if (map[k]) return map[k];
  return k.length === 1 ? k.toUpperCase() : k.charAt(0).toUpperCase() + k.slice(1);
}
