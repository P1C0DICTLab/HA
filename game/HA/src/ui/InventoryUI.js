import { WAREHOUSE_COLS, BACKPACK_COLS } from '../campaign/Campaign.js';
import { iconFor } from './ItemIcons.js';

const KINDS = ['weapons', 'armor', 'ammo', 'items'];
const SOURCES = ['warehouse', 'backpack', 'slot'];
const SLOT_LABELS = { primary: '主武器', sidearm: '副武器', armor: '护甲' };
const SLOT_KIND = { primary: 'weapons', sidearm: 'weapons', armor: 'armor' };

export const WAREHOUSE_TABS = [
  { id: 'all', label: '全部' },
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
  if (!KINDS.includes(data.kind)) return null;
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
  if (!drag || !SOURCES.includes(drag.source) || !KINDS.includes(drag.kind) || !drag.name) {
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
  if (!held || !SOURCES.includes(held.source) || !KINDS.includes(held.kind) || !held.name) {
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

const STATUS_TEXT = { ready: '就绪', recovering: '恢复中' };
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

  render() {
    const ui = this.ui;
    if (!ui || !this.campaign) return;
    if (this.hand) this.cancelHand();
    const screen = this.root?.querySelector?.('.screen');
    const scrollTop = screen?.scrollTop || 0;
    const clone = this.selectedClone();
    const wh = warehouseGrid(this.campaign, { kind: this.kind, search: this.search });
    const bp = clone ? cloneGrid(this.campaign, clone) : null;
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
    const money = c.sandbox ? '沙盒 · 资金无限' : `₡ ${c.money}`;
    const tabs = WAREHOUSE_TABS.map(t =>
      `<button class="inv-tab${this.kind === t.id ? ' active' : ''}" data-tab="${t.id}">${t.label}</button>`
    ).join('');
    const warehouseSlots = wh.slots.map(slot => this.slotHtml(slot, 'warehouse', { kind: this.kind !== 'all' ? this.kind : '' })).join('');
    const cloneOptions = (c.roster || []).map(cl =>
      `<option value="${esc(cl.id)}"${cl.id === this.selectedCloneId ? ' selected' : ''}>${esc(cl.name)} · ${esc(cl.type)}${cl.status === 'recovering' ? ' · 恢复中' : ''}</option>`
    ).join('');
    const backpackSlots = bp ? bp.slots.map(slot => this.slotHtml(slot, 'backpack', { cloneId: clone?.id })).join('') : '';
    const sandboxNote = c.sandbox
      ? '<div class="warning-box" style="margin-bottom:10px">沙盒配装：资金、库存与装备变更只作用于本次演练，不写入正式存档。</div>'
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
        按住左键拖动，物品会跟随光标；拖到目标格松开即放下。<br>
        点一下拿起后，物品吸附在光标上，再点目标格放下。右键空手拿一半；手持时右键放 1 个。<br>
        Shift + 左键整叠快速转移（武器 / 护甲直接装备）。Esc 或点空白处取消，物品回到原处。<br>
        物品只在放下时结算，超重、库存不足或目标不兼容会被拒绝并保持原状。
      </div>` : '<div class="panel"><div class="empty-note">兵营中没有可配装的克隆体。</div></div>';

    return `
      <div class="screen inventory-screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>仓库与配装<small>WAREHOUSE / LOADOUT</small></h1>
          <div class="head-actions"><span class="amber" data-money>${money}</span><button data-a="back">← 返回</button></div>
        </div>
        ${sandboxNote}
        <div class="inventory-layout">
          <div class="panel inv-warehouse-panel">
            <div class="row between">
              <div class="panel-title">共享仓库</div>
              <span class="tiny muted" data-wh-count>无限容量 · ${wh.stacks.length} 堆叠</span>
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
      const meta = name ? (this.campaign.itemMeta(kind, name) || { label: name, desc: '未知物品', mass: 0 }) : null;
      const stack = name ? { ...meta, kind, name, count: 1 } : null;
      return this.slotHtml(stack, 'slot', { cloneId: clone?.id, slot, kind, emptyHint: SLOT_LABELS[slot] });
    }).join('');
  }

  isHeld(source, info) {
    const h = this.hand;
    if (!h || !info.name) return false;
    return h.source === source && h.kind === info.kind && h.name === info.name
      && (h.cloneId || '') === (info.cloneId || '') && (h.slot || '') === (info.slot || '');
  }

  slotHtml(slot, source, opts = {}) {
    const kind = slot?.kind || opts.kind || '';
    const name = slot?.name || '';
    const count = slot?.count || 0;
    const info = { kind, name, cloneId: opts.cloneId || '', slot: opts.slot || '' };
    const held = this.isHeld(source, info);
    const attrs = [
      'class="inv-slot' + (slot ? '' : ' empty') + (held ? ' held' : '') + '"',
      'data-inv-slot="1"',
      `data-source="${source}"`,
      `data-kind="${esc(kind)}"`,
      `data-name="${esc(name)}"`,
      `data-count="${count}"`
    ];
    if (opts.cloneId) attrs.push(`data-clone="${esc(opts.cloneId)}"`);
    if (opts.slot) attrs.push(`data-slot="${esc(opts.slot)}"`);
    const label = slot ? (slot.label || slot.name || '') : '';
    if (slot) attrs.push(`data-label="${esc(label)}"`);
    const title = slot
      ? `${label}${source === 'slot' ? '' : ` ×${count}`}${slot.desc ? ' · ' + slot.desc : ''}`
      : (opts.emptyHint || '空');
    attrs.push(`title="${esc(title)}"`);
    if (!slot) {
      const hint = opts.emptyHint ? `<span class="inv-empty-hint">${esc(opts.emptyHint)}</span>` : '';
      return `<div ${attrs.join(' ')}>${hint}</div>`;
    }
    const icon = iconFor(kind, name, label || name);
    const badge = source === 'slot' ? '' : `<span class="inv-count">${count}</span>`;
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
      if (this.hand) { this.cancelHand(); return; }
      this.returnTo();
    };
    root.querySelectorAll('[data-tab]').forEach(btn => {
      btn.onclick = () => {
        if (this.hand) this.cancelHand();
        this.kind = btn.dataset.tab;
        this.render();
      };
    });
    const search = root.querySelector('#inv-search');
    if (search) {
      search.oninput = () => {
        if (this.hand) this.cancelHand();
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
        if (this.hand) this.cancelHand();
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
      if (this.hand) this.cancelHand();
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
    return {
      source: el.dataset.source,
      kind: el.dataset.kind || '',
      name: el.dataset.name || '',
      count: Number(el.dataset.count) || 0,
      cloneId: el.dataset.clone || '',
      slot: el.dataset.slot || '',
      label: el.dataset.label || ''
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
    if (ev.shiftKey) { this.quickTransfer(info); return; }
    if (this.hand) { this.place(info, this.hand.count); return; }
    if (!info.name) return;
    this.pick(info, info.count, el, ev);
    this._press = { x: ev.clientX, y: ev.clientY, moved: false };
  }

  onSlotContext(info, el, ev) {
    if (this.hand) { this.place(info, 1); return; }
    if (!info.name) return;
    const n = info.source === 'slot' ? 1 : Math.max(1, Math.floor(info.count / 2));
    this.pick(info, n, el, ev);
  }

  pick(info, count, el, ev) {
    const total = Math.max(1, Math.floor(info.count || 1));
    const n = Math.max(1, Math.min(total, Math.floor(count) || total));
    this.clearHover();
    this.hand = {
      source: info.source, kind: info.kind, name: info.name, count: n,
      cloneId: info.cloneId || '', slot: info.slot || '', label: info.label || info.name
    };
    if (el) el.classList.add('held');
    this.showGhost(ev);
  }

  place(target, count) {
    if (!this.hand) return { ok: false, reason: '手上没有物品' };
    const held = this.hand;
    const plan = planPlacement(held, target, { count });
    if (!plan.ok) {
      this.ui.toast(plan.reason || '放置失败', 'bad');
      return plan;
    }
    if (plan.op === 'cancel') { this.cancelHand(); return plan; }
    const r = applyPlan(this.campaign, plan);
    if (!r.ok) {
      this.ui.toast(r.reason || '放置失败', 'bad');
      return r;
    }
    const stackOp = plan.op === 'transferToClone' || plan.op === 'transferToWarehouse';
    const placed = stackOp ? (plan.args?.[3] || held.count) : held.count;
    if (stackOp) {
      held.count -= placed;
      if (held.count > 0) {
        this.updateGhost();
        this.clearHover();
        this.refresh();
        return r;
      }
    }
    this.clearHand();
    this.refresh();
    return r;
  }

  quickTransfer(info) {
    if (!info.name) return;
    const plan = planQuickTransfer(info, this.selectedCloneId);
    if (!plan.ok) { this.ui.toast(plan.reason || '快速转移失败', 'bad'); return; }
    const r = applyPlan(this.campaign, plan);
    if (!r.ok) { this.ui.toast(r.reason || '快速转移失败', 'bad'); return; }
    this.clearHand();
    this.refresh();
  }

  cancelHand() {
    if (!this.hand) return;
    this.clearHand();
  }

  clearHand() {
    this.hand = null;
    this._press = null;
    this.destroyGhost();
    this.clearHover();
    this.root?.querySelectorAll?.('.inv-slot.held').forEach(el => el.classList.remove('held'));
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
    this.ghost.innerHTML = `<span class="inv-ghost-icon">${icon.svg}</span>${count}`;
  }

  showGhost(ev) {
    this.ensureGhost();
    this.updateGhost();
    this.ghost.style.display = 'block';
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
    const plan = planPlacement(this.hand, this.slotInfo(el), { count: this.hand.count });
    if (plan.ok && plan.op !== 'cancel') el.classList.add('drop-target');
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
    const screen = root.querySelector('.screen');
    const scrollTop = screen?.scrollTop || 0;
    const clone = this.selectedClone();
    const wh = warehouseGrid(this.campaign, { kind: this.kind, search: this.search });
    const bp = clone ? cloneGrid(this.campaign, clone) : null;

    const whGrid = root.querySelector('.warehouse-grid');
    if (whGrid) {
      whGrid.style.setProperty('--inv-cols', wh.cols);
      whGrid.innerHTML = wh.slots.map(slot => this.slotHtml(slot, 'warehouse', { kind: this.kind !== 'all' ? this.kind : '' })).join('');
      this.bindSlots(whGrid);
    }
    const whCount = root.querySelector('[data-wh-count]');
    if (whCount) whCount.textContent = `无限容量 · ${wh.stacks.length} 堆叠`;

    const equipRow = root.querySelector('.inv-equip-row');
    if (equipRow && clone) {
      equipRow.innerHTML = this.equipSlotsHtml(clone);
      this.bindSlots(equipRow);
    }
    const bpGrid = root.querySelector('.backpack-grid');
    if (bpGrid && bp) {
      bpGrid.style.setProperty('--inv-cols', bp.cols);
      bpGrid.innerHTML = bp.slots.map(slot => this.slotHtml(slot, 'backpack', { cloneId: clone?.id })).join('');
      this.bindSlots(bpGrid);
    }
    const massWrap = root.querySelector('.inv-mass-wrap');
    if (massWrap && bp) massWrap.innerHTML = this.massHtml(bp);

    const money = root.querySelector('[data-money]');
    if (money) money.textContent = this.campaign.sandbox ? '沙盒 · 资金无限' : `₡ ${this.campaign.money}`;

    if (screen) screen.scrollTop = scrollTop;
  }

  attachKeys() {
    this.detachKeys();
    this._keyHandler = (ev) => {
      if (!this.hand || (ev.key !== 'Escape' && ev.key !== 'Esc')) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.cancelHand();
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
      if (!this.hand || !press.moved) return;
      const el = this.slotUnder(ev);
      if (!el) { this.cancelHand(); return; }
      const info = this.slotInfo(el);
      if (info.source === 'warehouse' && !info.name) { this.cancelHand(); return; }
      this.place(info, this.hand.count);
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
