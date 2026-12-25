import { WAREHOUSE_COLS, BACKPACK_COLS } from '../campaign/Campaign.js';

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
      if (!target.kind || !target.name) return { ok: false, reason: '请拖到仓库中的另一堆叠' };
      if (target.kind !== drag.kind) return { ok: false, reason: '不同分类的堆叠不能合并' };
      return campaign.moveWarehouseStack(drag.kind, drag.name, target.kind, target.name, count);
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

const STATUS_TEXT = { ready: '就绪', recovering: '恢复中' };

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
    const clone = this.selectedClone();
    const wh = warehouseGrid(this.campaign, { kind: this.kind, search: this.search });
    const bp = clone ? cloneGrid(this.campaign, clone) : null;
    const html = this.template(clone, wh, bp);
    ui.show(html, (root) => this.mount(root, clone, wh, bp));
    ui._screenCleanup = () => {
      if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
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
    const equipment = clone?.equipment || {};
    const equipSlots = ['primary', 'sidearm', 'armor'].map(slot => {
      const name = equipment[slot];
      const kind = SLOT_KIND[slot];
      const meta = name ? (c.itemMeta(kind, name) || { label: name, desc: '未知物品', mass: 0 }) : null;
      const stack = name ? { ...meta, kind, name, count: 1 } : null;
      return this.slotHtml(stack, 'slot', { cloneId: clone?.id, slot, kind, emptyHint: SLOT_LABELS[slot] });
    }).join('');
    const backpackSlots = bp ? bp.slots.map(slot => this.slotHtml(slot, 'backpack', { cloneId: clone?.id })).join('') : '';
    const mass = bp?.mass || 0;
    const capacity = bp?.capacity || 0;
    const pct = capacity > 0 ? Math.min(100, Math.max(0, mass / capacity * 100)) : 0;
    const sandboxNote = c.sandbox
      ? '<div class="warning-box" style="margin-bottom:10px">沙盒配装：资金、库存与装备变更只作用于本次演练，不写入正式存档。</div>'
      : '';
    const clonePanel = clone ? `
      <div class="panel inv-role-panel">
        <div class="row between"><div class="panel-title">克隆体配装</div><span class="tiny muted">${STATUS_TEXT[clone.status] || clone.status || ''}</span></div>
        <select id="inv-clone" class="inv-clone-select">${cloneOptions}</select>
        <div class="inv-mass ${bp?.over ? 'over' : ''}">
          <span>负重</span><b>${mass.toFixed(1)} / ${capacity.toFixed(1)} kg</b>
          ${bp?.over ? '<span class="red">超重</span>' : ''}
        </div>
        <div class="inv-mass-bar"><i style="width:${pct.toFixed(1)}%"></i></div>
        <div class="panel-title" style="margin-top:12px">装备槽</div>
        <div class="inv-equip-row">${equipSlots}</div>
        <div class="panel-title" style="margin-top:12px">背包</div>
        <div class="inv-grid backpack-grid" style="--inv-cols:${bp?.cols || BACKPACK_COLS}">${backpackSlots}</div>
      </div>
      <div class="panel tiny muted inv-help">
        拖拽：仓库 ↔ 背包 / 装备槽，仓库内可合并同分类堆叠。<br>
        点击物品可用数量弹窗兜底；数量必须是正整数，超重或库存不足会被拒绝。
      </div>` : '<div class="panel"><div class="empty-note">兵营中没有可配装的克隆体。</div></div>';

    return `
      <div class="screen inventory-screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>仓库与配装<small>WAREHOUSE / LOADOUT</small></h1>
          <div class="head-actions"><span class="amber">${money}</span><button data-a="back">← 返回</button></div>
        </div>
        ${sandboxNote}
        <div class="inventory-layout">
          <div class="panel inv-warehouse-panel">
            <div class="row between">
              <div class="panel-title">共享仓库</div>
              <span class="tiny muted">无限容量 · ${wh.stacks.length} 堆叠</span>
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

  slotHtml(slot, source, opts = {}) {
    const kind = slot?.kind || opts.kind || '';
    const name = slot?.name || '';
    const count = slot?.count || 0;
    const attrs = [
      'class="inv-slot' + (slot ? '' : ' empty') + '"',
      'data-inv-slot="1"',
      `data-source="${source}"`,
      `data-kind="${esc(kind)}"`,
      `data-name="${esc(name)}"`,
      `data-count="${count}"`
    ];
    if (opts.cloneId) attrs.push(`data-clone="${esc(opts.cloneId)}"`);
    if (opts.slot) attrs.push(`data-slot="${esc(opts.slot)}"`);
    if (slot) attrs.push('draggable="true"');
    const title = slot
      ? `${slot.label || slot.name} ×${count}${slot.desc ? ' · ' + slot.desc : ''}`
      : (opts.emptyHint || '空');
    attrs.push(`title="${esc(title)}"`);
    if (!slot) {
      const hint = opts.emptyHint ? `<span class="inv-empty-hint">${esc(opts.emptyHint)}</span>` : '';
      return `<div ${attrs.join(' ')}>${hint}</div>`;
    }
    const label = slot.label || slot.name || '';
    const short = label.length > 4 ? label.slice(0, 4) : label;
    return `<div ${attrs.join(' ')}>
      <span class="inv-icon">${esc(short.slice(0, 1))}</span>
      <span class="inv-count">×${count}</span>
      <span class="inv-label">${esc(short)}</span>
    </div>`;
  }

  mount(root, clone, wh, bp) {
    this.root = root;
    root.querySelector('[data-a="back"]').onclick = () => this.returnTo();
    root.querySelectorAll('[data-tab]').forEach(btn => {
      btn.onclick = () => { this.kind = btn.dataset.tab; this.render(); };
    });
    const search = root.querySelector('#inv-search');
    if (search) {
      search.oninput = () => {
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
    if (select) select.onchange = () => { this.selectedCloneId = select.value; this.render(); };
    root.querySelectorAll('[data-inv-slot]').forEach(el => this.bindSlot(el));
  }

  bindSlot(el) {
    const source = el.dataset.source;
    const kind = el.dataset.kind;
    const name = el.dataset.name;
    const count = Number(el.dataset.count) || 0;
    const cloneId = el.dataset.clone || '';
    const slot = el.dataset.slot || '';
    if (name) {
      el.addEventListener('dragstart', (ev) => {
        const spec = dropSpec(source, { kind, name, count, cloneId, slot });
        if (!spec) { ev.preventDefault(); return; }
        ev.dataTransfer.setData('text/plain', JSON.stringify(spec));
        ev.dataTransfer.effectAllowed = 'move';
        el.classList.add('dragging');
      });
      el.addEventListener('dragend', () => el.classList.remove('dragging'));
      el.addEventListener('click', () => this.openActions(source, { kind, name, count, cloneId, slot }));
    }
    el.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'move';
      el.classList.add('drop-target');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
    el.addEventListener('drop', (ev) => {
      ev.preventDefault();
      el.classList.remove('drop-target');
      const drag = parseDragPayload(ev.dataTransfer.getData('text/plain'));
      const target = { source, kind, name, cloneId, slot };
      const r = applyDrop(this.campaign, drag, target);
      if (!r.ok) this.ui.toast(r.reason || '转移失败', 'bad');
      else this.ui.toast('已转移', 'good');
      this.render();
    });
  }

  openActions(source, { kind, name, count, cloneId, slot }) {
    const c = this.campaign;
    const meta = c.itemMeta(kind, name) || { label: name, desc: '未知物品', price: 0, mass: 0, category: kind };
    const clone = this.selectedClone();
    const targetClone = cloneId ? c.getClone(cloneId) : clone;
    const rows = [`<div class="wh-row"><span>物品</span><span>${esc(meta.label || name)} ×${count}</span></div>`];
    if (meta.category) rows.push(`<div class="wh-row"><span>分类</span><span>${esc(meta.category)}</span></div>`);
    if (meta.price) rows.push(`<div class="wh-row"><span>单价</span><span>₡${meta.price}</span></div>`);
    if (meta.mass) rows.push(`<div class="wh-row"><span>单重</span><span>${meta.mass} kg</span></div>`);
    if (meta.desc) rows.push(`<div class="wh-row"><span>说明</span><span>${esc(meta.desc)}</span></div>`);

    const actions = [];
    if (source === 'warehouse') {
      if ((kind === 'ammo' || kind === 'items') && targetClone) {
        actions.push(`<button class="primary" data-act="to-clone">转移到「${esc(targetClone.name)}」背包</button>`);
      }
      if (kind === 'weapons') {
        if (targetClone) {
          actions.push(`<button data-act="equip-primary">装备到「${esc(targetClone.name)}」主武器</button>`);
          actions.push(`<button data-act="equip-sidearm">装备到副武器</button>`);
        }
      }
      if (kind === 'armor' && targetClone) {
        actions.push(`<button data-act="equip-armor">装备到「${esc(targetClone.name)}」护甲槽</button>`);
      }
      const targets = c.warehouseStacks({ kind }).filter(s => s.name !== name);
      if (targets.length) {
        actions.push(`<div class="inv-move-row"><select id="inv-move-target">${targets.map(t => `<option value="${esc(t.name)}">${esc(t.label || t.name)} ×${t.count}</option>`).join('')}</select><button data-act="move">移动到所选堆叠</button></div>`);
      }
    } else if (source === 'backpack') {
      actions.push('<button class="primary" data-act="to-warehouse">退回共享仓库</button>');
    } else if (source === 'slot') {
      actions.push('<button class="primary" data-act="unequip">卸下并退回仓库</button>');
    }

    const qty = source === 'slot' ? '' : `<div class="inv-qty-row"><span>数量</span><input id="inv-qty" type="number" min="1" step="1" value="${count}"><span class="inv-qty-quick"><button data-qty="all">全部</button><button data-qty="half">一半</button><button data-qty="1">1</button></span></div>`;
    this.ui.modal(`
      <div class="modal panel inv-modal">
        <h2>${esc(meta.label || name)}</h2>
        <div class="warehouse-box">${rows.join('')}</div>
        ${qty}
        <div class="row wrap" style="justify-content:flex-end;margin-top:16px">
          <button data-x="cancel">取消</button>
          ${actions.join('')}
        </div>
      </div>`, (root) => {
      const close = () => this.ui.closeModal();
      const quantity = () => {
        if (source === 'slot') return 1;
        const raw = root.querySelector('#inv-qty')?.value;
        const n = parseQuantity(raw);
        if (!n) { this.ui.toast('数量必须是正整数', 'warn'); return null; }
        if (n > count) { this.ui.toast('数量超过当前堆叠', 'warn'); return null; }
        return n;
      };
      const done = (r) => {
        if (!r?.ok) { this.ui.toast(r?.reason || '操作失败', 'bad'); return; }
        close();
        this.ui.toast('已更新配装', 'good');
        this.render();
      };
      root.querySelector('[data-x="cancel"]').onclick = close;
      root.querySelectorAll('[data-qty]').forEach(btn => {
        btn.onclick = (ev) => {
          ev.preventDefault();
          const input = root.querySelector('#inv-qty');
          if (!input) return;
          const mode = btn.dataset.qty;
          input.value = mode === 'all' ? count : mode === 'half' ? Math.max(1, Math.floor(count / 2)) : 1;
        };
      });
      root.querySelectorAll('[data-act]').forEach(btn => {
        btn.onclick = () => {
          const act = btn.dataset.act;
          if (act === 'to-clone') {
            const n = quantity(); if (!n) return;
            done(c.transferToClone(targetClone.id, kind, name, n));
          } else if (act === 'to-warehouse') {
            const n = quantity(); if (!n) return;
            done(c.transferToWarehouse(cloneId || clone.id, kind, name, n));
          } else if (act === 'equip-primary') {
            done(c.equipFromWarehouse(targetClone.id, 'primary', name));
          } else if (act === 'equip-sidearm') {
            done(c.equipFromWarehouse(targetClone.id, 'sidearm', name));
          } else if (act === 'equip-armor') {
            done(c.equipFromWarehouse(targetClone.id, 'armor', name));
          } else if (act === 'unequip') {
            done(c.unequipToWarehouse(cloneId || clone.id, slot));
          } else if (act === 'move') {
            const n = quantity(); if (!n) return;
            const targetName = root.querySelector('#inv-move-target')?.value;
            if (!targetName) { this.ui.toast('请选择目标堆叠', 'warn'); return; }
            done(c.moveWarehouseStack(kind, name, kind, targetName, n));
          }
        };
      });
    });
  }
}
