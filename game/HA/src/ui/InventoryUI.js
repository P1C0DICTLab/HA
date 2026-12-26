import { WAREHOUSE_COLS, BACKPACK_COLS } from '../campaign/Campaign.js';
import { iconFor } from './ItemIcons.js';

const KINDS = ['currency', 'weapons', 'armor', 'ammo', 'items'];
// 所有容器内容均可自由拿起与摆放（含货币）；货币仍只能留在共享仓库，不能放进角色背包。
const MOVABLE_KINDS = KINDS.slice();
const SOURCES = ['warehouse', 'backpack', 'slot'];
const SLOT_LABELS = { primary: '主武器', sidearm: '副武器', armor: '护甲' };
const SLOT_KIND = { primary: 'weapons', sidearm: 'weapons', armor: 'armor' };
const STACK_KINDS_INV = ['ammo', 'items'];

export const WAREHOUSE_TABS = [
  { id: 'all', label: '全部' },
  { id: 'currency', label: '货币' },
  { id: 'weapons', label: '武器' },
  { id: 'armor', label: '护甲' },
  { id: 'ammo', label: '弹药' },
  { id: 'items', label: '物品' }
];

export { WAREHOUSE_COLS, BACKPACK_COLS, SLOT_LABELS };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function warehouseGrid(campaign, { cols = WAREHOUSE_COLS, kind = 'all', search = '' } = {}) {
  if (!campaign || typeof campaign.warehouseLayout !== 'function') {
    return { cols, rows: 1, occupiedRows: 0, stacks: [], slots: new Array(cols).fill(null), capacity: Infinity };
  }
  return campaign.warehouseLayout({ cols, kind, search });
}

export function cloneGrid(campaign, cloneOrId, { cols = BACKPACK_COLS } = {}) {
  if (!campaign || typeof campaign.cloneLayout !== 'function') return null;
  return campaign.cloneLayout(cloneOrId, { cols });
}

/** 数量输入只接受正安全整数；小数、负数、0、NaN、空串全部拒绝。 */
export function parseQuantity(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** 规范化拖拽/转移描述；非法返回 null。 */
export function dropSpec(source, data = {}) {
  if (!SOURCES.includes(source)) return null;
  if (!MOVABLE_KINDS.includes(data.kind)) return null;
  if (typeof data.name !== 'string' || !data.name.trim()) return null;
  const count = data.count === undefined ? 1 : parseQuantity(data.count);
  if (!count) return null;
  const spec = { source, kind: data.kind, name: data.name, count };
  if (data.cloneId) spec.cloneId = String(data.cloneId);
  if (source === 'slot') {
    if (!SLOT_LABELS[data.slot]) return null;
    spec.slot = data.slot;
    spec.count = 1;
  }
  return spec;
}

export function parseDragPayload(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return dropSpec(raw.source, raw);
  } catch {
    return null;
  }
}

/** 纯数据层转移路由：DOM 只负责把拖拽描述交给它。 */
export function applyDrop(campaign, drag, target) {
  if (!campaign) return { ok: false, reason: '缺少战役数据' };
  if (!drag || !SOURCES.includes(drag.source) || !MOVABLE_KINDS.includes(drag.kind) || !drag.name) {
    return { ok: false, reason: '拖拽数据无效' };
  }
  const count = parseQuantity(drag.count ?? 1);
  if (!count) return { ok: false, reason: '数量必须为正整数' };
  if (!target || !SOURCES.includes(target.source)) return { ok: false, reason: '投放目标无效' };

  if (target.source === 'warehouse') {
    if (drag.source === 'warehouse') {
      if (!target.name) return { ok: true, cancelled: true };
      if (target.kind !== drag.kind || target.name !== drag.name) {
        return { ok: false, reason: '只能与同种物品合并' };
      }
      return { ok: true, cancelled: true };
    }
    if (drag.source === 'backpack') {
      return campaign.transferToWarehouse(drag.cloneId, drag.kind, drag.name, count);
    }
    if (drag.source === 'slot') {
      return campaign.unequipToWarehouse(drag.cloneId, drag.slot);
    }
  }

  if (target.source === 'backpack') {
    if (drag.source !== 'warehouse') return { ok: false, reason: '只能从仓库转移到角色背包' };
    if (!target.cloneId) return { ok: false, reason: '未选择角色' };
    return campaign.transferToClone(target.cloneId, drag.kind, drag.name, count);
  }

  if (target.source === 'slot') {
    if (drag.source !== 'warehouse') return { ok: false, reason: '只能从仓库装备到槽位' };
    if (!target.cloneId || !SLOT_LABELS[target.slot]) return { ok: false, reason: '装备槽位无效' };
    const expected = SLOT_KIND[target.slot];
    if (expected !== drag.kind) return { ok: false, reason: '该槽位不接受此类物品' };
    return campaign.equipFromWarehouse(target.cloneId, target.slot, drag.name);
  }

  return { ok: false, reason: '不支持的转移' };
}

/** 手持物品放到目标格的纯路由：只算操作，不碰存档；由 applyPlan 统一执行。 */
export function planPlacement(held, target, { count = null } = {}) {
  if (!held || !SOURCES.includes(held.source) || !MOVABLE_KINDS.includes(held.kind) || !held.name) {
    return { ok: false, reason: '手持物品无效' };
  }
  if (!target || !SOURCES.includes(target.source)) return { ok: false, reason: '放置目标无效' };
  const heldCount = Math.max(1, Math.floor(held.count || 1));
  let n = count == null ? heldCount : Math.floor(Number(count));
  if (!(n > 0)) return { ok: false, reason: '数量必须为正整数' };
  n = Math.min(n, heldCount);
  if (held.source === 'slot') n = 1;

  if (target.source === 'warehouse') {
    if (held.source === 'warehouse') {
      if (target.name && (target.kind !== held.kind || target.name !== held.name)) {
        return { ok: false, reason: '只能与同种物品合并' };
      }
      return { ok: true, op: 'cancel' };
    }
    if (held.source === 'backpack') {
      if (!held.cloneId) return { ok: false, reason: '未选择角色' };
      return { ok: true, op: 'transferToWarehouse', args: [held.cloneId, held.kind, held.name, n] };
    }
    if (!held.cloneId || !SLOT_LABELS[held.slot]) return { ok: false, reason: '装备槽位无效' };
    return { ok: true, op: 'unequipToWarehouse', args: [held.cloneId, held.slot] };
  }

  if (target.source === 'backpack') {
    if (held.source === 'slot') return { ok: false, reason: '装备槽物品请先卸下回仓库' };
    if (held.source === 'backpack') return { ok: true, op: 'cancel' };
    if (!target.cloneId) return { ok: false, reason: '未选择角色' };
    return { ok: true, op: 'transferToClone', args: [target.cloneId, held.kind, held.name, n] };
  }

  if (held.source !== 'warehouse') return { ok: false, reason: '只能从仓库装备到槽位' };
  if (!target.cloneId || !SLOT_LABELS[target.slot]) return { ok: false, reason: '装备槽位无效' };
  if (SLOT_KIND[target.slot] !== held.kind) return { ok: false, reason: '该槽位不接受此类物品' };
  return { ok: true, op: 'equipFromWarehouse', args: [target.cloneId, target.slot, held.name] };
}

/** Shift + 左键的整叠快速转移路由。 */
export function planQuickTransfer(stack, cloneId = null) {
  if (!stack || !SOURCES.includes(stack.source) || !KINDS.includes(stack.kind) || !stack.name) {
    return { ok: false, reason: '物品无效' };
  }
  const count = Math.max(1, Math.floor(stack.count || 1));
  if (stack.source === 'warehouse') {
    if (!cloneId) return { ok: false, reason: '请先选择克隆体' };
    if (stack.kind === 'weapons') return { ok: true, op: 'equipFromWarehouse', args: [cloneId, 'primary', stack.name] };
    if (stack.kind === 'armor') return { ok: true, op: 'equipFromWarehouse', args: [cloneId, 'armor', stack.name] };
    return { ok: true, op: 'transferToClone', args: [cloneId, stack.kind, stack.name, count] };
  }
  if (stack.source === 'backpack') {
    if (!stack.cloneId) return { ok: false, reason: '未选择角色' };
    return { ok: true, op: 'transferToWarehouse', args: [stack.cloneId, stack.kind, stack.name, count] };
  }
  if (!stack.cloneId || !SLOT_LABELS[stack.slot]) return { ok: false, reason: '装备槽位无效' };
  return { ok: true, op: 'unequipToWarehouse', args: [stack.cloneId, stack.slot] };
}

/** 执行放置 / 快速转移计划；cancel 只清理手持状态，不改动存档。 */
export function applyPlan(campaign, plan) {
  if (!campaign) return { ok: false, reason: '缺少战役数据' };
  if (!plan || !plan.ok) return { ok: false, reason: plan?.reason || '操作无效' };
  if (plan.op === 'cancel') return { ok: true, cancelled: true };
  const fn = campaign[plan.op];
  if (typeof fn !== 'function') return { ok: false, reason: '缺少仓库接口' };
  try {
    return fn.apply(campaign, plan.args || []);
  } catch (err) {
    return { ok: false, reason: err?.message || '操作失败' };
  }
}

/**
 * 仓库 / 背包格子渲染时的“手持扣除”视图：手持物品被视为已离开源格、占用鼠标上的额外储存格。
 * 只在 UI 层扣除数量（整叠拿空时源格留洞，不回填不重排），战役存档在放下成功前保持原样。
 */
export function overlayHandSlots(slots, hand, source, cloneId = '') {
  if (!hand || hand.source !== source || !Array.isArray(slots)) return slots;
  if (source !== 'warehouse' && (hand.cloneId || '') !== (cloneId || '')) return slots;
  const left = Math.max(1, Math.floor(hand.count || 1));
  if (Number.isInteger(hand.slotIndex)) {
    let changed = false;
    const out = slots.map(slot => {
      if (!slot || slot.slotIndex !== hand.slotIndex) return slot;
      if (slot.kind !== hand.kind || slot.name !== hand.name) return slot;
      changed = true;
      const remain = Math.max(1, Math.floor(slot.count || 1)) - left;
      if (remain <= 0) return null;
      return { ...slot, count: remain };
    });
    return changed ? out : slots;
  }
  return slots;
}

/**
 * MC 式鼠标操作计划（纯函数，不碰存档）：
 *  - 左键空手：整叠拿起；左键手持：空格/同类放下合并，不同类交换（跨容器），装备槽按类型校验。
 *  - 右键空手：拿一半（向上取整）；右键手持：放 1 个。
 *  - 同容器内不同物品重排无意义，返回 noop（继续留在光标上）。
 * 返回 op: 'return'（放回原位/取消）、'noop'（不做任何事）、单步 op（带 args）或 'steps'（原子复合，失败整体回滚）。
 */
export function planGuiAction(held, target, { button = 'left' } = {}) {
  if (!held || !SOURCES.includes(held.source) || !MOVABLE_KINDS.includes(held.kind) || !held.name) {
    return { ok: false, reason: '手持物品无效' };
  }
  if (!target || !SOURCES.includes(target.source)) return { ok: false, reason: '放置目标无效' };
  const heldCount = Math.max(1, Math.floor(held.count || 1));
  const right = button === 'right';
  const n = right ? 1 : heldCount;
  const th = held.cloneId || '';
  const tt = target.cloneId || '';
  const tCount = Math.max(0, Math.floor(target.count || 0));
  const heldIndex = Number.isInteger(held.slotIndex) ? held.slotIndex : null;
  const targetIndex = Number.isInteger(target.index) ? target.index : null;
  const wholeStack = heldCount >= Math.max(1, Math.floor(held.fromCount || heldCount));

  // 放回装备槽原位（该槽位在视图中已被“拿起”留空）
  if (held.source === 'slot' && target.source === 'slot' && held.slot === target.slot && th === tt) {
    return { ok: true, op: 'return' };
  }

  // ---------- 空格：自由摆放到指定格，不自动合并
  if (!target.name) {
    if (target.source === 'slot') {
      if (held.source === 'warehouse') {
        if (!tt || !SLOT_LABELS[target.slot]) return { ok: false, reason: '装备槽位无效' };
        if (SLOT_KIND[target.slot] !== held.kind) return { ok: false, reason: '该槽位不接受此类物品' };
        return { ok: true, op: 'equipFromWarehouse', args: [tt, target.slot, held.name], placed: heldCount, countMode: 'all' };
      }
      return { ok: false, reason: '该槽位不接受此类物品' };
    }
    if (held.source === 'slot') {
      if (target.source !== 'warehouse') return { ok: false, reason: '装备槽物品请先卸下回仓库' };
      return { ok: true, op: 'unequipToWarehouseAt', args: [th, held.slot, targetIndex], placed: heldCount, countMode: 'all' };
    }
    if (held.source === 'warehouse') {
      if (target.source === 'warehouse') {
        if (heldIndex == null || targetIndex == null) return { ok: true, op: 'return' };
        if (heldIndex === targetIndex) return { ok: true, op: 'return' };
        return { ok: true, op: 'warehouseSlotMove', args: [heldIndex, targetIndex, n], placed: n, countMode: 'n' };
      }
      if (target.source === 'backpack') {
        if (!tt) return { ok: false, reason: '未选择角色' };
        if (held.kind === 'currency') return { ok: false, reason: '货币只能留在共享仓库，可自由移动位置，但不能放进角色背包' };
        if (heldIndex == null || targetIndex == null) {
          return { ok: true, op: 'transferToClone', args: [tt, held.kind, held.name, n], placed: n, countMode: 'n' };
        }
        return { ok: true, op: 'warehouseToBackpackSlot', args: [tt, heldIndex, n, targetIndex], placed: n, countMode: 'n' };
      }
    }
    // held backpack
    if (held.kind === 'currency') return { ok: false, reason: '货币不能放入角色背包' };
    if (target.source === 'warehouse') {
      if (heldIndex == null || targetIndex == null) {
        return { ok: true, op: 'transferToWarehouse', args: [th, held.kind, held.name, n], placed: n, countMode: 'n' };
      }
      return { ok: true, op: 'backpackToWarehouseSlot', args: [th, heldIndex, n, targetIndex], placed: n, countMode: 'n' };
    }
    if (target.source === 'backpack') {
      if (!tt) return { ok: false, reason: '未选择角色' };
      if (tt === th) {
        if (heldIndex == null || targetIndex == null) return { ok: true, op: 'return' };
        if (heldIndex === targetIndex) return { ok: true, op: 'return' };
        return { ok: true, op: 'backpackSlotMove', args: [th, heldIndex, targetIndex, n], placed: n, countMode: 'n' };
      }
      if (heldIndex == null || targetIndex == null) {
        return { ok: true, op: 'transferToClone', args: [tt, held.kind, held.name, n], placed: n, countMode: 'n' };
      }
      return { ok: true, op: 'moveBackpackBetweenClones', args: [th, heldIndex, tt, targetIndex, n], placed: n, countMode: 'n' };
    }
    return { ok: false, reason: '不支持的转移' };
  }

  const sameItem = target.kind === held.kind && target.name === held.name;

  // ---------- 装备槽目标
  if (target.source === 'slot') {
    if (held.source === 'warehouse') {
      if (right) return { ok: true, op: 'noop' };
      if (!tt || !SLOT_LABELS[target.slot]) return { ok: false, reason: '装备槽位无效' };
      if (SLOT_KIND[target.slot] !== held.kind) return { ok: false, reason: '该槽位不接受此类物品' };
      return { ok: true, op: 'equipFromWarehouse', args: [tt, target.slot, held.name], placed: heldCount, countMode: 'all' };
    }
    if (held.source === 'slot') {
      if (held.slot === target.slot && th === tt) return { ok: true, op: 'return' };
      if (right) return { ok: true, op: 'noop' };
      if (SLOT_KIND[target.slot] !== SLOT_KIND[held.slot]) return { ok: false, reason: '该槽位不接受此类物品' };
      if (th !== tt) return { ok: false, reason: '请先卸下装备再换给其他角色' };
      return {
        ok: true, op: 'steps', placed: heldCount, countMode: 'all',
        steps: [
          ['unequipToWarehouse', th, held.slot],
          ['unequipToWarehouse', th, target.slot],
          ['equipFromWarehouse', th, target.slot, held.name],
          ['equipFromWarehouse', th, held.slot, target.name]
        ]
      };
    }
    return { ok: false, reason: '装备槽只接受仓库里的武器或护甲' };
  }

  // ---------- 同容器仓库：不自动合并，整叠可交换
  if (held.source === 'warehouse' && target.source === 'warehouse') {
    if (heldIndex == null || targetIndex == null) return { ok: true, op: 'noop' };
    if (heldIndex === targetIndex) return { ok: true, op: 'return' };
    if (sameItem) return { ok: false, reason: '不会自动合并；请放到空格，或使用右上角“一键整理”' };
    if (right || !wholeStack) return { ok: false, reason: '只有整叠拿起时才能与其它物品交换位置' };
    return { ok: true, op: 'warehouseSlotSwap', args: [heldIndex, targetIndex], placed: heldCount, countMode: 'all' };
  }

  // ---------- 跨容器只允许整叠交换或放到空格（不自动合并）
  if (held.source === 'backpack' && target.source === 'warehouse') {
    if (sameItem) return { ok: false, reason: '不会自动合并；请放到仓库空格，或使用右上角“一键整理”' };
    if (right || !wholeStack) return { ok: false, reason: '跨容器交换需要整叠拿起；零散物品请放到空格' };
    if (!STACK_KINDS_INV.includes(target.kind)) return { ok: false, reason: '该物品不能与背包格交换' };
    if (heldIndex == null || targetIndex == null) return { ok: true, op: 'noop' };
    return { ok: true, op: 'swapWarehouseBackpackSlots', args: [th, targetIndex, heldIndex], placed: heldCount, countMode: 'all' };
  }
  if (held.source === 'warehouse' && target.source === 'backpack') {
    if (sameItem) return { ok: false, reason: '不会自动合并；请放到背包空格，或使用右上角“一键整理”' };
    if (right || !wholeStack) return { ok: false, reason: '跨容器交换需要整叠拿起；零散物品请放到空格' };
    if (held.kind === 'currency') return { ok: false, reason: '货币只能留在共享仓库' };
    if (!STACK_KINDS_INV.includes(held.kind)) return { ok: false, reason: '该分类不能放入角色背包' };
    if (!tt) return { ok: false, reason: '未选择角色' };
    if (heldIndex == null || targetIndex == null) return { ok: true, op: 'noop' };
    return { ok: true, op: 'swapWarehouseBackpackSlots', args: [tt, heldIndex, targetIndex], placed: heldCount, countMode: 'all' };
  }
  if (held.source === 'backpack' && target.source === 'backpack') {
    if (!tt) return { ok: false, reason: '未选择角色' };
    if (tt !== th) return { ok: false, reason: '目标格已被占用；跨角色转移请先放到空格' };
    if (sameItem) return { ok: false, reason: '不会自动合并；请放到空格，或使用右上角“一键整理”' };
    if (right || !wholeStack) return { ok: false, reason: '只有整叠拿起时才能与其它物品交换位置' };
    if (heldIndex == null || targetIndex == null) return { ok: true, op: 'noop' };
    return { ok: true, op: 'backpackSlotSwap', args: [th, heldIndex, targetIndex], placed: heldCount, countMode: 'all' };
  }
  if (held.source === 'slot' && target.source === 'warehouse') {
    return { ok: false, reason: '不会自动合并；请把装备卸到仓库空格' };
  }
  return { ok: false, reason: '不支持的转移' };
}

/** 执行 GUI 操作计划；复合步骤用快照保证原子性（超重 / 类型不符整体回滚）。 */
export function applyGuiPlan(campaign, plan) {
  if (!campaign) return { ok: false, reason: '缺少战役数据' };
  if (!plan || !plan.ok) return { ok: false, reason: plan?.reason || '操作无效' };
  if (plan.op === 'return' || plan.op === 'noop') return { ok: true, unchanged: true };
  if (plan.op === 'steps') {
    const snap = typeof campaign._snapshot === 'function' ? campaign._snapshot() : null;
    const rollback = () => {
      if (snap && typeof campaign._restore === 'function') {
        campaign._restore(snap);
        if (typeof campaign.save === 'function') campaign.save();
      }
    };
    for (const [op, ...args] of plan.steps) {
      const fn = campaign[op];
      if (typeof fn !== 'function') { rollback(); return { ok: false, reason: '缺少仓库接口' }; }
      let r;
      try { r = fn.apply(campaign, args); } catch (err) { r = { ok: false, reason: err?.message || '操作失败' }; }
      if (!r || !r.ok) { rollback(); return r || { ok: false, reason: '操作失败' }; }
    }
    return { ok: true };
  }
  return applyPlan(campaign, plan);
}

const STATUS_TEXT = { ready: '就绪', recovering: '恢复中', dead: '阵亡 · 可在克隆机复活' };
const DRAG_THRESHOLD = 4;

export class InventoryUI {
  constructor(ui, { campaign, returnTo, cloneId = null } = {}) {
    this.ui = ui;
    this.campaign = campaign || ui?.campaign;
    this.returnTo = typeof returnTo === 'function' ? returnTo : () => this.ui.showMainMenu();
    this.kind = 'all';
    this.search = '';
    this.selectedCloneId = cloneId || ui?.deployment?.selectedCloneId || this.campaign?.roster?.[0]?.id || null;
    this._focusSearch = false;
    this.root = null;
    this.hand = null;
    this.ghost = null;
    this._press = null;
    this._hoverEl = null;
    this._keyHandler = null;
    this._pointerMove = null;
    this._pointerUp = null;
    this._searchTimer = null;
  }

  selectedClone() {
    const roster = this.campaign?.roster || [];
    if (!roster.length) return null;
    if (!this.selectedCloneId || !this.campaign.getClone(this.selectedCloneId)) {
      this.selectedCloneId = roster[0].id;
    }
    return this.campaign.getClone(this.selectedCloneId);
  }

  /** 当前视图（含手持扣除）的仓库 / 背包布局。 */
  viewLayouts(clone) {
    const whBase = warehouseGrid(this.campaign, { kind: this.kind, search: this.search });
    const bpBase = clone ? cloneGrid(this.campaign, clone) : null;
    const wh = { ...whBase, slots: overlayHandSlots(whBase.slots, this.hand, 'warehouse') };
    const bp = bpBase ? { ...bpBase, slots: overlayHandSlots(bpBase.slots, this.hand, 'backpack', clone?.id || '') } : null;
    return { wh, bp };
  }

  render() {
    const ui = this.ui;
    if (!ui || !this.campaign) return;
    if (this.hand) this.clearHand();
    const screen = this.root?.querySelector?.('.screen');
    const scrollTop = screen?.scrollTop || 0;
    const clone = this.selectedClone();
    const { wh, bp } = this.viewLayouts(clone);
    const html = this.template(clone, wh, bp);
    ui.show(html, (root) => this.mount(root, clone, wh, bp));
    const next = this.root?.querySelector?.('.screen');
    if (next) next.scrollTop = scrollTop;
    ui._screenCleanup = () => {
      if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
      this.detachKeys();
      this.detachPointer();
      this.destroyGhost();
      this.root = null;
    };
  }

  template(clone, wh, bp) {
    const c = this.campaign;
    const money = c.sandbox ? '沙盒 · 货币无限' : (c.currencyList?.().filter(x => x.count > 0).map(x => `${x.symbol || ''}${x.symbol ? ' ' : ''}${x.count}${x.symbol ? '' : ' ' + x.name}`).join(' · ') || '₡ 0');
    const tabs = WAREHOUSE_TABS.map(t =>
      `<button class="inv-tab${this.kind === t.id ? ' active' : ''}" data-tab="${t.id}">${t.label}</button>`
    ).join('');
    const warehouseSlots = wh.slots.map((slot, i) => this.slotHtml(slot, 'warehouse', {
      kind: this.kind !== 'all' ? this.kind : '',
      index: Number.isInteger(slot?.slotIndex) ? slot.slotIndex : (wh.fullView ? i : null)
    })).join('');
    const cloneOptions = (c.roster || []).map(cl =>
      `<option value="${esc(cl.id)}"${cl.id === this.selectedCloneId ? ' selected' : ''}>${esc(cl.name)} · ${esc(cl.type)}${cl.status === 'dead' ? ' · 阵亡' : cl.status === 'recovering' ? ' · 恢复中' : ''}</option>`
    ).join('');
    const backpackSlots = bp ? bp.slots.map((slot, i) => this.slotHtml(slot, 'backpack', {
      cloneId: clone?.id,
      index: Number.isInteger(slot?.slotIndex) ? slot.slotIndex : i
    })).join('') : '';
    const sandboxNote = c.sandbox
      ? '<div class="warning-box" style="margin-bottom:10px">沙盒配装：货币、库存与装备变更只作用于本次演练，不写入正式存档。</div>'
      : '';
    const clonePanel = clone ? `
      <div class="panel inv-role-panel">
        <div class="row between"><div class="panel-title">克隆体配装</div><span class="tiny muted">${STATUS_TEXT[clone.status] || clone.status || ''}</span></div>
        <select id="inv-clone" class="inv-clone-select">${cloneOptions}</select>
        <div class="inv-mass-wrap">${this.massHtml(bp)}</div>
        <div class="panel-title" style="margin-top:12px">装备槽</div>
        <div class="inv-equip-row">${this.equipSlotsHtml(clone)}</div>
        <div class="panel-title" style="margin-top:12px">背包</div>
        <div class="inv-grid backpack-grid" style="--inv-cols:${bp?.cols || BACKPACK_COLS}">${backpackSlots}</div>
      </div>
      <div class="panel tiny muted inv-help">
        所有容器都采用散乱格位：物品可以拿起放到任意空格或整叠交换位置，<b>不会自动合并</b>；货币也可以拿起在仓库内自由摆放。需要合并分堆时使用右上角「一键整理」。<br>
        左键点击拿起整叠，再左键点击目标格放下；右键空手拿一半，手持右键放 1 个。按住左键拖到别的格子松手也会放下。装备槽只接受对应类型，货币只能留在共享仓库。<br>
        Shift + 左键整叠快速转移（武器 / 护甲直接装备，背包物品进入第一个空格）。Esc 或点空白处把物品放回原位；超重或不兼容会被拒绝并保持原状。
      </div>` : '<div class="panel"><div class="empty-note">兵营中没有可配装的克隆体。</div></div>';

    return `
      <div class="screen inventory-screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>仓库与配装<small>WAREHOUSE / LOADOUT</small></h1>
          <div class="head-actions"><span class="amber" data-money>${money}</span><button data-a="tidy" title="合并重复堆叠并紧凑排序（共享仓库与所有克隆体背包）">一键整理</button><button data-a="back">← 返回</button></div>
        </div>
        ${sandboxNote}
        <div class="inventory-layout">
          <div class="panel inv-warehouse-panel">
            <div class="row between">
              <div class="panel-title">共享仓库</div>
              <span class="tiny muted" data-wh-count>无限容量 · ${wh.slots.filter(Boolean).length} 堆叠</span>
            </div>
            <div class="inv-tabs">${tabs}</div>
            <input id="inv-search" class="inv-search" type="search" placeholder="搜索物品、分类或描述" autocomplete="off" spellcheck="false" value="${esc(this.search)}">
            <div class="inv-grid warehouse-grid" style="--inv-cols:${wh.cols}">${warehouseSlots}</div>
            <div class="tiny muted" style="margin-top:8px">只渲染已占用行 + 1 个空行。仓库容量没有上限。</div>
          </div>
          <div class="stack">${clonePanel}</div>
        </div>
      </div></div>`;
  }

  massHtml(bp) {
    const mass = bp?.mass || 0;
    const capacity = bp?.capacity || 0;
    const pct = capacity > 0 ? Math.min(100, Math.max(0, mass / capacity * 100)) : 0;
    return `<div class="inv-mass ${bp?.over ? 'over' : ''}">
        <span>负重</span><b>${mass.toFixed(1)} / ${capacity.toFixed(1)} kg</b>
        ${bp?.over ? '<span class="red">超重</span>' : ''}
      </div>
      <div class="inv-mass-bar"><i style="width:${pct.toFixed(1)}%"></i></div>`;
  }

  equipSlotsHtml(clone) {
    const equipment = clone?.equipment || {};
    return ['primary', 'sidearm', 'armor'].map(slot => {
      const name = equipment[slot];
      const kind = SLOT_KIND[slot];
      const heldHere = !!(this.hand && this.hand.source === 'slot' && (this.hand.cloneId || '') === (clone?.id || '') && this.hand.slot === slot);
      const meta = (name && !heldHere) ? (this.campaign.itemMeta(kind, name) || { label: name, desc: '未知物品', mass: 0 }) : null;
      const stack = meta ? { ...meta, kind, name, count: 1 } : null;
      return this.slotHtml(stack, 'slot', { cloneId: clone?.id, slot, kind, emptyHint: SLOT_LABELS[slot] });
    }).join('');
  }

  slotHtml(slot, source, opts = {}) {
    const kind = slot?.kind || opts.kind || '';
    const name = slot?.name || '';
    const count = slot?.count || 0;
    const slotIndex = Number.isInteger(slot?.slotIndex) ? slot.slotIndex : opts.index;
    const attrs = [
      'class="inv-slot' + (slot ? '' : ' empty') + '"',
      'data-inv-slot="1"',
      `data-source="${source}"`,
      `data-kind="${esc(kind)}"`,
      `data-name="${esc(name)}"`,
      `data-count="${count}"`
    ];
    if (Number.isInteger(slotIndex)) attrs.push(`data-index="${slotIndex}"`);
    if (opts.cloneId) attrs.push(`data-clone="${esc(opts.cloneId)}"`);
    if (opts.slot) attrs.push(`data-slot="${esc(opts.slot)}"`);
    const label = slot ? (slot.label || slot.name || '') : '';
    if (slot) attrs.push(`data-label="${esc(label)}"`);
    const unlimited = this.campaign?.sandbox && source === 'warehouse' && count >= 1000000;
    const shownCount = unlimited ? '∞' : count;
    const title = slot
      ? `${label}${source === 'slot' ? '' : ` ×${shownCount}`}${slot.desc ? ' · ' + slot.desc : ''}`
      : (opts.emptyHint || '空');
    attrs.push(`title="${esc(title)}"`);
    if (!slot) {
      const hint = opts.emptyHint ? `<span class="inv-empty-hint">${esc(opts.emptyHint)}</span>` : '';
      return `<div ${attrs.join(' ')}>${hint}</div>`;
    }
    const icon = iconFor(kind, name, label || name);
    const badge = source === 'slot' ? '' : `<span class="inv-count">${shownCount}</span>`;
    return `<div ${attrs.join(' ')}>
      <span class="inv-icon">${icon.svg}</span>
      ${badge}
      <span class="inv-label">${esc(label)}</span>
    </div>`;
  }

  mount(root, clone, wh, bp) {
    this.root = root;
    const back = root.querySelector('[data-a="back"]');
    if (back) back.onclick = () => {
      this.clearHand(); // 有手持先放回（不落存档），返回一次完成
      this.returnTo();
    };
    root.querySelector('[data-a="tidy"]').onclick = () => {
      this.clearHand();
      const r = this.campaign.tidyAllContainers();
      if (!r || !r.ok) this.ui.toast(r?.reason || '整理失败', 'bad');
      else this.ui.toast('已整理共享仓库与所有克隆体背包', 'good');
      this.refresh();
    };
    root.querySelectorAll('[data-tab]').forEach(btn => {
      btn.onclick = () => {
        this.dropHandSilently();
        this.kind = btn.dataset.tab;
        this.render();
      };
    });
    const search = root.querySelector('#inv-search');
    if (search) {
      search.oninput = () => {
        this.dropHandSilently();
        this.search = search.value;
        if (this._searchTimer) clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => {
          this._searchTimer = null;
          this._focusSearch = true;
          this.render();
        }, 220);
      };
      search.onkeydown = (ev) => {
        if (ev.key !== 'Enter') return;
        ev.preventDefault();
        this.dropHandSilently();
        if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
        this._focusSearch = true;
        this.render();
      };
      if (this._focusSearch) {
        search.focus();
        search.setSelectionRange(search.value.length, search.value.length);
        this._focusSearch = false;
      }
    }
    const select = root.querySelector('#inv-clone');
    if (select) select.onchange = () => {
      this.dropHandSilently();
      this.selectedCloneId = select.value;
      this.render();
    };
    root.addEventListener('mousedown', (ev) => {
      if (!this.hand) return;
      if (ev.target.closest?.('[data-inv-slot], button, input, select, label, .inv-ghost')) return;
      this.cancelHand();
    });
    this.attachKeys();
    this.attachPointer();
    this.bindSlots(root);
  }

  bindSlots(scope) {
    scope.querySelectorAll('[data-inv-slot]').forEach(el => this.bindSlot(el));
  }

  slotInfo(el) {
    const rawIndex = el.dataset.index;
    const index = rawIndex !== undefined && rawIndex !== '' && Number.isInteger(Number(rawIndex)) ? Number(rawIndex) : null;
    return {
      source: el.dataset.source,
      kind: el.dataset.kind || '',
      name: el.dataset.name || '',
      count: Number(el.dataset.count) || 0,
      cloneId: el.dataset.clone || '',
      slot: el.dataset.slot || '',
      label: el.dataset.label || '',
      index
    };
  }

  bindSlot(el) {
    const info = this.slotInfo(el);
    el.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.onSlotMouseDown(info, el, ev);
    });
    el.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.onSlotContext(info, el, ev);
    });
  }

  onSlotMouseDown(info, el, ev) {
    if (ev.shiftKey) {
      if (this.hand) this.cancelHand();
      this.quickTransfer(info);
      return;
    }
    if (this.hand) {
      // MC 式：手持时左键点目标立即放下/合并/交换
      this._press = null;
      this.place(info, 'left');
      return;
    }
    if (!info.name) return;
    this.pick(info, info.count, ev);
    this._press = { x: ev.clientX, y: ev.clientY, moved: false };
  }

  onSlotContext(info, el, ev) {
    if (this.hand) { this.place(info, 'right'); return; }
    if (!info.name) return;
    const n = info.source === 'slot' ? 1 : Math.max(1, Math.ceil((info.count || 1) / 2));
    this.pick(info, n, ev);
  }

  sandboxUnlimitedCount(info) {
    return !!(this.campaign?.sandbox && info.source === 'warehouse' && (info.count || 0) >= 1000000);
  }

  pick(info, count, ev) {
    const total = Math.max(1, Math.floor(info.count || 1));
    let n = Math.max(1, Math.min(total, Math.floor(count) || total));
    // 沙盒仓库显示为 ∞：每次拿取给出适合配置的数量，避免一次拿走上亿发弹药导致超重或被拒绝。
    if (this.sandboxUnlimitedCount(info)) {
      n = info.kind === 'ammo' ? Math.min(total, 60) : info.kind === 'currency' ? Math.min(total, 1000) : 1;
    }
    this.clearHover();
    this.hand = {
      source: info.source, kind: info.kind, name: info.name, count: n,
      cloneId: info.cloneId || '', slot: info.slot || '', label: info.label || info.name,
      slotIndex: Number.isInteger(info.index) ? info.index : null,
      fromCount: info.source === 'slot' ? 1 : total
    };
    // 视图层立即扣除源格（源格变空、不回填不重排），再显示光标上的手持图标
    this.refresh();
    this.showGhost(ev);
  }

  place(target, button = 'left') {
    if (!this.hand) return { ok: false, reason: '手上没有物品' };
    const held = this.hand;
    let adjusted = target;
    // 筛选视图里的空格没有原始格号：仓库落到首个空位，背包落到视图格号即可
    if (target.source === 'warehouse' && !target.name && !Number.isInteger(target.index)) {
      const slots = this.campaign._ensureWarehouseSlots?.();
      if (Array.isArray(slots) && typeof this.campaign._firstEmptySlotIndex === 'function') {
        adjusted = { ...target, index: this.campaign._firstEmptySlotIndex(slots) };
      }
    }
    const plan = planGuiAction(held, adjusted, { button });
    if (!plan.ok) {
      if (plan.reason) this.ui.toast(plan.reason, 'bad');
      return plan;
    }
    if (plan.op === 'noop') return plan;
    if (plan.op === 'return') {
      this.clearHand();
      this.refresh();
      return plan;
    }
    const r = applyGuiPlan(this.campaign, plan);
    if (!r || !r.ok) {
      this.ui.toast(r?.reason || '放置失败', 'bad');
      this.refresh();
      return r || { ok: false, reason: '放置失败' };
    }
    const placed = plan.placed || held.count;
    const remaining = plan.countMode === 'all' ? 0 : Math.max(0, held.count - placed);
    if (remaining > 0) {
      held.count = remaining;
      this.clearHover();
      this.refresh();
      this.updateGhost();
    } else {
      this.clearHand();
      this.refresh();
    }
    return r;
  }

  quickTransfer(info) {
    if (!info.name) return;
    let r = null;
    const bad = (reason) => { this.ui.toast(reason || '快速转移失败', 'bad'); return; };
    if (info.source === 'warehouse') {
      const clone = this.selectedClone();
      if (!clone) return bad('请先选择克隆体');
      if (info.kind === 'currency') return bad('货币不能转移到角色背包，可拿起自由移动或使用一键整理');
      // 沙盒无限堆：快速转移只取合理数量，避免超重失败。
      if (this.sandboxUnlimitedCount(info) && info.kind !== 'weapons' && info.kind !== 'armor') {
        const take = info.kind === 'ammo' ? 60 : 1;
        r = this.campaign.transferToClone(clone.id, info.kind, info.name, take);
        if (r && r.ok) { this.ui.toast(`已转移 ${info.name} ×${take}`, 'good'); this.refresh(); }
        else bad(r?.reason);
        return r;
      }
      if (info.kind === 'weapons') r = this.campaign.equipFromWarehouse(clone.id, 'primary', info.name);
      else if (info.kind === 'armor') r = this.campaign.equipFromWarehouse(clone.id, 'armor', info.name);
      else if (Number.isInteger(info.index)) r = this.campaign.warehouseToBackpackAuto(clone.id, info.index, info.count);
      else {
        const plan = planQuickTransfer(info, this.selectedCloneId);
        if (!plan.ok) return bad(plan.reason);
        r = applyPlan(this.campaign, plan);
      }
    } else if (info.source === 'backpack') {
      if (info.kind === 'currency') return bad('货币不能从背包取回');
      if (Number.isInteger(info.index)) r = this.campaign.backpackToWarehouseAuto(info.cloneId || this.selectedCloneId, info.index, info.count);
      else {
        const plan = planQuickTransfer(info, this.selectedCloneId);
        if (!plan.ok) return bad(plan.reason);
        r = applyPlan(this.campaign, plan);
      }
    } else {
      const plan = planQuickTransfer(info, this.selectedCloneId);
      if (!plan.ok) return bad(plan.reason);
      r = applyPlan(this.campaign, plan);
    }
    if (!r || !r.ok) return bad(r?.reason);
    this.clearHand();
    this.refresh();
  }

  dropHandSilently() {
    if (!this.hand) return;
    this.clearHand();
    this.refresh();
  }

  cancelHand() {
    if (!this.hand) return;
    this.clearHand();
    this.refresh();
  }

  clearHand() {
    this.hand = null;
    this._press = null;
    this.destroyGhost();
    this.clearHover();
  }

  ensureGhost() {
    if (!this.ghost) {
      this.ghost = document.createElement('div');
      this.ghost.className = 'inv-ghost';
      this.ghost.setAttribute('aria-hidden', 'true');
      document.body.appendChild(this.ghost);
    }
    return this.ghost;
  }

  updateGhost() {
    if (!this.ghost || !this.hand) return;
    const icon = iconFor(this.hand.kind, this.hand.name, this.hand.label);
    const count = this.hand.count > 1 ? `<span class="inv-ghost-count">${this.hand.count}</span>` : '';
    this.ghost.innerHTML = `<span class="inv-ghost-icon">${icon.svg}</span>${count}<span class="inv-ghost-label">${esc(this.hand.label || '')}</span>`;
  }

  showGhost(ev) {
    this.ensureGhost();
    this.updateGhost();
    this.ghost.style.display = 'flex';
    if (ev) this.moveGhost(ev);
  }

  moveGhost(ev) {
    if (!this.ghost) return;
    this.ghost.style.left = `${ev.clientX}px`;
    this.ghost.style.top = `${ev.clientY}px`;
  }

  destroyGhost() {
    if (this.ghost) { this.ghost.remove(); this.ghost = null; }
  }

  slotUnder(ev) {
    if (!ev || typeof document.elementFromPoint !== 'function') return null;
    const node = document.elementFromPoint(ev.clientX, ev.clientY);
    return node?.closest?.('[data-inv-slot]') || null;
  }

  updateHover(ev) {
    const el = this.slotUnder(ev);
    if (this._hoverEl && this._hoverEl !== el) {
      this._hoverEl.classList.remove('drop-target', 'drop-invalid');
      this._hoverEl = null;
    }
    if (!el || !this.hand || this._hoverEl === el) return;
    const plan = planGuiAction(this.hand, this.slotInfo(el), { button: 'left' });
    if (plan.ok && plan.op !== 'noop') el.classList.add('drop-target');
    else if (!plan.ok) el.classList.add('drop-invalid');
    this._hoverEl = el;
  }

  clearHover() {
    if (!this._hoverEl) return;
    this._hoverEl.classList.remove('drop-target', 'drop-invalid');
    this._hoverEl = null;
  }

  refresh() {
    const root = this.root;
    if (!root) return;
    this.clearHover();
    const screen = root.querySelector('.screen');
    const scrollTop = screen?.scrollTop || 0;
    const clone = this.selectedClone();
    const { wh, bp } = this.viewLayouts(clone);

    const whGrid = root.querySelector('.warehouse-grid');
    if (whGrid) {
      whGrid.style.setProperty('--inv-cols', wh.cols);
      whGrid.innerHTML = wh.slots.map((slot, i) => this.slotHtml(slot, 'warehouse', {
        kind: this.kind !== 'all' ? this.kind : '',
        index: Number.isInteger(slot?.slotIndex) ? slot.slotIndex : (wh.fullView ? i : null)
      })).join('');
      this.bindSlots(whGrid);
    }
    const whCount = root.querySelector('[data-wh-count]');
    if (whCount) whCount.textContent = `无限容量 · ${wh.slots.filter(Boolean).length} 堆叠`;

    const equipRow = root.querySelector('.inv-equip-row');
    if (equipRow && clone) {
      equipRow.innerHTML = this.equipSlotsHtml(clone);
      this.bindSlots(equipRow);
    }
    const bpGrid = root.querySelector('.backpack-grid');
    if (bpGrid && bp) {
      bpGrid.style.setProperty('--inv-cols', bp.cols);
      bpGrid.innerHTML = bp.slots.map((slot, i) => this.slotHtml(slot, 'backpack', {
        cloneId: clone?.id,
        index: Number.isInteger(slot?.slotIndex) ? slot.slotIndex : i
      })).join('');
      this.bindSlots(bpGrid);
    }
    const massWrap = root.querySelector('.inv-mass-wrap');
    if (massWrap && bp) massWrap.innerHTML = this.massHtml(bp);

    const money = root.querySelector('[data-money]');
    if (money) money.textContent = this.campaign.sandbox ? '沙盒 · 货币无限' : (this.campaign.currencyList().filter(x => x.count > 0).map(x => `${x.symbol || ''}${x.symbol ? ' ' : ''}${x.count}${x.symbol ? '' : ' ' + x.name}`).join(' · ') || '₡ 0');

    if (screen) screen.scrollTop = scrollTop;
  }

  attachKeys() {
    this.detachKeys();
    this._keyHandler = (ev) => {
      if (ev.key !== 'Escape' && ev.key !== 'Esc') return;
      ev.preventDefault();
      ev.stopPropagation();
      if (this.hand) { this.cancelHand(); return; } // 有手持：只放回，不离开
      this.returnTo(); // 空手：等同返回
    };
    document.addEventListener('keydown', this._keyHandler, true);
  }

  detachKeys() {
    if (!this._keyHandler) return;
    document.removeEventListener('keydown', this._keyHandler, true);
    this._keyHandler = null;
  }

  attachPointer() {
    this.detachPointer();
    this._pointerMove = (ev) => {
      if (this._press) {
        const dx = ev.clientX - this._press.x;
        const dy = ev.clientY - this._press.y;
        if (!this._press.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) this._press.moved = true;
      }
      if (!this.hand) return;
      this.moveGhost(ev);
      this.updateHover(ev);
    };
    this._pointerUp = (ev) => {
      const press = this._press;
      if (!press) return;
      this._press = null;
      if (!this.hand || !press.moved) return; // 仅点击未拖动：物品留在光标上
      const el = this.slotUnder(ev);
      if (!el) { this.cancelHand(); return; }
      this.place(this.slotInfo(el), 'left');
    };
    document.addEventListener('pointermove', this._pointerMove);
    document.addEventListener('pointerup', this._pointerUp);
  }

  detachPointer() {
    if (this._pointerMove) document.removeEventListener('pointermove', this._pointerMove);
    if (this._pointerUp) document.removeEventListener('pointerup', this._pointerUp);
    this._pointerMove = null;
    this._pointerUp = null;
    this._press = null;
  }
}