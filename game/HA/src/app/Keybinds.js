// 统一键位目录：所有键盘动作与鼠标操作在这里集中登记，供输入、HUD 与设置页面复用。

const GROUP_SCOPE = {
  command: 'command', commandMode: 'commandMode', camera: 'camera',
  direct: 'direct', time: 'time', tactics: 'tactics', support: 'support', system: 'system'
};
const def = (id, label, group, defKey, scope = GROUP_SCOPE[group] || 'rts', extra = {}) =>
  ({ id, label, group, default: defKey, scope, ...extra });

export const KEYBIND_GROUPS = [
  { id: 'command', title: '指挥与选择', desc: '全局点选、编队与视角切换' },
  { id: 'commandMode', title: '右键指令与小队', desc: '切换右键指令类型；1–9 直接选择小队' },
  { id: 'camera', title: '镜头', desc: '2.5D / 3D 观察视角的相机操作' },
  { id: 'direct', title: '直接接管', desc: '接管单位后的第一人称操作' },
  { id: 'time', title: '时间流速', desc: '调整仿真推进速度' },
  { id: 'tactics', title: '战术指令', desc: '坚守、掩体、后撤与撤离' },
  { id: 'support', title: '火力与后勤支援', desc: '增援空投、返回舱与炮击' },
  { id: 'system', title: '开发者 / 系统', desc: '固定快捷键，不可修改' }
];

export const KEYBIND_DEFS = {
  selectAll: def('selectAll', '全选小队', 'command', 'q'),
  pause: def('pause', '暂停 / 继续', 'command', 'p'),
  view: def('view', '切换 2.5D / 3D', 'command', 'v'),
  direct: def('direct', '接管 / 退出单位', 'command', 'c'),
  stop: def('stop', '停止当前指令', 'command', 'delete'),
  cycle: def('cycle', '循环选择单位', 'command', 'tab'),
  look: def('look', '观察鼠标方向', 'command', 'x'),
  split: def('split', '拆分小队', 'command', ';'),
  merge: def('merge', '合并小队', 'command', "'"),

  modeMove: def('modeMove', '右键：移动', 'commandMode', 'm'),
  modeMarch: def('modeMarch', '右键：急行军', 'commandMode', 'n'),
  modeForce: def('modeForce', '右键：强制令', 'commandMode', 'b'),

  panForward: def('panForward', '镜头前移', 'camera', 'w'),
  panLeft: def('panLeft', '镜头左移', 'camera', 'a'),
  panBack: def('panBack', '镜头后移', 'camera', 's'),
  panRight: def('panRight', '镜头右移', 'camera', 'd'),
  rotateLeft: def('rotateLeft', '向左旋转', 'camera', '['),
  rotateRight: def('rotateRight', '向右旋转', 'camera', ']'),
  zoomIn: def('zoomIn', '拉近', 'camera', 'shift'),
  zoomOut: def('zoomOut', '拉远', 'camera', 'space'),

  directForward: def('directForward', '前进', 'direct', 'w', 'direct', { altKeys: ['arrowup'] }),
  directBack: def('directBack', '后退', 'direct', 's', 'direct', { altKeys: ['arrowdown'] }),
  directLeft: def('directLeft', '左移', 'direct', 'a', 'direct', { altKeys: ['arrowleft'] }),
  directRight: def('directRight', '右移', 'direct', 'd', 'direct', { altKeys: ['arrowright'] }),
  jump: def('jump', '跳跃', 'direct', 'space', 'direct'),
  stance: def('stance', '切换姿态', 'direct', 'shift', 'direct'),
  reload: def('reload', '装填', 'direct', 'r', 'direct'),
  grenade: def('grenade', '投掷', 'direct', 'g', 'direct'),

  speedDown: def('speedDown', '减速', 'time', ','),
  speedUp: def('speedUp', '加速', 'time', '.'),
  speedReset: def('speedReset', '恢复 ×1', 'time', '/'),

  hold: def('hold', '坚守', 'tactics', 'h'),
  cover: def('cover', '寻找掩体', 'tactics', 'k'),
  retreat: def('retreat', '后撤', 'tactics', 'j'),
  extract: def('extract', '前往撤离点', 'tactics', 'e'),
  reinforce: def('reinforce', '增援空投', 'support', 'f'),
  returnPod: def('returnPod', '呼叫返回舱', 'support', 't'),
  artillery: def('artillery', '炮击支援', 'support', 'y'),

  devConsole: def('devConsole', '开发者控制台', 'system', '`', 'system', { fixed: true }),
  debug: def('debug', '调试面板', 'system', 'f3', 'system', { fixed: true }),
  vision: def('vision', '视野锥', 'system', 'f1', 'system', { fixed: true }),
  feedback: def('feedback', '反馈表单', 'system', 'f4', 'system', { fixed: true }),
  cancel: def('cancel', '取消 / 退出接管', 'system', 'escape', 'system', { fixed: true })
};

for (let i = 1; i <= 9; i++) {
  KEYBIND_DEFS[`squad${i}`] = def(`squad${i}`, `选择小队 ${i}`, 'commandMode', String(i));
}

export const KEYBIND_ORDER = [
  'selectAll', 'pause', 'view', 'direct', 'stop', 'cycle', 'look', 'split', 'merge',
  'modeMove', 'modeMarch', 'modeForce',
  'squad1', 'squad2', 'squad3', 'squad4', 'squad5', 'squad6', 'squad7', 'squad8', 'squad9',
  'panForward', 'panLeft', 'panBack', 'panRight', 'rotateLeft', 'rotateRight', 'zoomIn', 'zoomOut',
  'directForward', 'directBack', 'directLeft', 'directRight', 'jump', 'stance', 'reload', 'grenade',
  'speedDown', 'speedUp', 'speedReset',
  'hold', 'cover', 'retreat', 'extract', 'reinforce', 'returnPod', 'artillery',
  'devConsole', 'debug', 'vision', 'feedback', 'cancel'
];

export const DEFAULT_KEYBINDS = Object.fromEntries(
  KEYBIND_ORDER.map((id) => [id, KEYBIND_DEFS[id].default])
);

export const FIXED_KEYBINDS = Object.fromEntries(
  KEYBIND_ORDER.filter((id) => KEYBIND_DEFS[id].fixed).map((id) => [id, KEYBIND_DEFS[id].default])
);

export const MOUSE_BINDINGS = [
  { id: 'select', label: '点选 / 框选', binding: '左键', fixed: true },
  { id: 'selectAdd', label: '追加选择', binding: 'Shift + 左键', fixed: true },
  { id: 'command', label: '指令 / 攻击', binding: '右键', fixed: true },
  { id: 'pan', label: '平移镜头', binding: '中键拖拽', fixed: true },
  { id: 'zoom', label: '缩放镜头', binding: '滚轮', fixed: true },
  { id: 'directFire', label: '接管：射击', binding: '左键', fixed: true },
  { id: 'directAim', label: '接管：瞄准', binding: '右键', fixed: true }
];

// 固定功能键占用这些键位，可配置动作不得使用。
export const RESERVED_KEYS = Object.values(FIXED_KEYBINDS).map(normalizeKey);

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

export function isFixedKey(action) {
  return !!KEYBIND_DEFS[action]?.fixed;
}

export function isModifiedKey(action, settings) {
  if (!KEYBIND_DEFS[action] || isFixedKey(action)) return false;
  return keybindsFor(settings)[action] !== DEFAULT_KEYBINDS[action];
}

// 这些作用域在普通战术（RTS）界面会同时生效，彼此不得共用按键。
const RTS_SCOPES = new Set(['rts', 'command', 'commandMode', 'camera', 'time', 'tactics', 'support']);

/** 判断两个动作作用域是否会同时响应输入（从而可能互相遮蔽）。 */
export function scopesConflict(a, b) {
  if (a === b) return true;
  if (a === 'system' || b === 'system') return false;
  if (a === 'direct') return RTS_SCOPES.has(b) && b !== 'camera' && b !== 'commandMode';
  if (b === 'direct') return RTS_SCOPES.has(a) && a !== 'camera' && a !== 'commandMode';
  return RTS_SCOPES.has(a) && RTS_SCOPES.has(b);
}

/** 检查把 action 绑定到 key 时的冲突；同/同时生效作用域重复、保留键与固定键占用都会被拒绝。 */
export function bindConflict(binds, action, key) {
  const def = KEYBIND_DEFS[action];
  if (!def || def.fixed) return { kind: 'fixed' };
  const k = normalizeKey(key);
  if (!k) return { kind: 'invalid' };
  if (RESERVED_KEYS.includes(k)) return { kind: 'reserved', key: k };
  for (const id of KEYBIND_ORDER) {
    const other = KEYBIND_DEFS[id];
    if (id === action || !scopesConflict(def.scope, other.scope)) continue;
    if (normalizeKey(binds[id]) === k || (other.altKeys || []).map(normalizeKey).includes(k)) {
      return { kind: 'conflict', action: id, label: other.label, scope: other.scope };
    }
  }
  return null;
}

export function conflictText(conflict, key) {
  if (!conflict) return '';
  if (conflict.kind === 'reserved') return `「${keyLabel(key)}」是固定功能键，不能绑定`;
  if (conflict.kind === 'conflict') return `「${keyLabel(key)}」已被「${conflict.label}」占用，会遮蔽该动作`;
  if (conflict.kind === 'invalid') return '该按键无效';
  return '该按键为固定键，不能修改';
}

/** 校验并生成新的键位设置（不原地修改入参）；失败返回原因。 */
export function applyKeybind(settings, action, key) {
  const def = KEYBIND_DEFS[action];
  if (!def) return { ok: false, reason: '未知按键动作' };
  if (def.fixed) return { ok: false, reason: conflictText({ kind: 'fixed' }, key) };
  const k = normalizeKey(key);
  if (!k) return { ok: false, reason: '无效按键' };
  const binds = keybindsFor(settings);
  const conflict = bindConflict(binds, action, k);
  if (conflict) return { ok: false, reason: conflictText(conflict, k), conflict };
  return {
    ok: true,
    key: k,
    settings: { ...(settings || {}), keybinds: { ...(settings?.keybinds || {}), [action]: k } }
  };
}

/** 单项恢复默认：若默认键已被其他会同时生效的动作占用，则拒绝而不是制造冲突。 */
export function resetKeybind(settings, action) {
  const def = KEYBIND_DEFS[action];
  if (!def) return { ok: false, reason: '未知按键动作' };
  if (def.fixed) return { ok: false, reason: conflictText({ kind: 'fixed' }, '') };
  const binds = keybindsFor(settings);
  const target = DEFAULT_KEYBINDS[action];
  if (normalizeKey(binds[action]) === normalizeKey(target)) {
    const keybinds = { ...(settings?.keybinds || {}) };
    delete keybinds[action];
    return { ok: true, unchanged: true, key: target, settings: { ...(settings || {}), keybinds } };
  }
  const conflict = bindConflict(binds, action, target);
  if (conflict) {
    return { ok: false, reason: `无法恢复默认：${conflictText(conflict, target)}`, conflict };
  }
  const keybinds = { ...(settings?.keybinds || {}) };
  delete keybinds[action];
  return { ok: true, key: target, settings: { ...(settings || {}), keybinds } };
}

export function keyLabel(key) {
  const k = normalizeKey(key);
  const map = {
    delete: 'Del', backspace: 'Backspace', space: 'Space', escape: 'Esc',
    tab: 'Tab', shift: 'Shift', control: 'Ctrl', alt: 'Alt', enter: 'Enter',
    arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→',
    ',': ',', '.': '.', '/': '/', ';': ';', "'": "'", '`': '`', '[': '[', ']': ']'
  };
  if (map[k]) return map[k];
  return k.length === 1 ? k.toUpperCase() : k.charAt(0).toUpperCase() + k.slice(1);
}
