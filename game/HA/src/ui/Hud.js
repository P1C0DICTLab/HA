import { Minimap } from './Minimap.js';
import { activeWeapon, bodyProfile } from '../sim/components/index.js';
import { ammoState } from '../sim/ai/MemberAI.js';
import { weaponAmmoSummary } from '../sim/systems/CombatSystem.js';
import { nextObjectiveTarget } from '../sim/systems/MissionSystem.js';
import { keyLabel, DEFAULT_KEYBINDS } from '../app/Keybinds.js';

const PART_ORDER = ['head', 'chest', 'abdomen', 'handL', 'handR', 'legL', 'legR', 'wingL', 'wingR'];
const BP_TEXT = {
  normal: '正常', hypotensionMild: '轻度低血压', hypotension: '低血压',
  hypertensionMild: '轻度高血压', hypertension: '高血压'
};
const WOUND_TEXT = {
  graze: '擦伤', bullet: '枪伤', bulletDeep: '贯通伤', shrapnel: '破片伤',
  burn: '灼伤', amputate: '断肢', blunt: '钝击伤'
};
const OBJ_TEXT = { recon: '侦察', loot: '回收', eliminate: '清除', control: '控制', survive: '坚守' };
const ROLE_TEXT = {
  line: '普通', medic: '萤火', commander: '精英', radio: '腐化',
  scout: '天翼', heavy: '蜘蛛', marksman: '幻星', laser: '溶解'
};

export class Hud {
  constructor(app) {
    this.app = app;
    this.session = app.session;
    this.world = app.world;
    this.root = document.getElementById('hud');
    this.root.classList.remove('hidden');
    this.root.innerHTML = this.template();
    // 离屏画布负责绘制；DOM 用 img 显示，避开 Chromium 对画布层的重复合成。
    this.minimap = new Minimap(document.createElement('canvas'), this.world, app.view);
    this.minimapImage = this.root.querySelector('#minimap');
    this._mmStamp = 0;
    this.barks = [];
    this._lastPanel = 0;
    this._lastBark = 0;
    this._toastHandler = (e) => this.app.ui.toast(e.text, e.kind || 'info');
    this.world.eventBus.on('notify', this._toastHandler);
    this.world.eventBus.on('bark', (b) => this.addBark(b));
    this.bind();
    this.bindPanels();
    this.restoreLayout();
    this.update(true);
  }

  template() {
    const s = this.session;
    const binds = this.app.keybinds || {};
    return `
      <div class="hud-top">
        <div>
          <div class="mission-name">${s.mission.name}</div>
          <div class="mission-sub">${this.app.data.mapgen.biomes[s.environment.biome]?.name || s.environment.biome} · ${s.mission.id === 'iceRelay' ? '冰下中继' : '战区行动'}</div>
        </div>
        <div class="hud-obj" id="hud-objs"></div>
        <div class="hud-clock"><span id="hud-time">0:00</span><small id="hud-threat">威胁 1.0</small></div>
      </div>
      <div class="mission-overview" id="mission-overview">
        <div class="hud-panel-head" data-drag="mission">
          <span class="panel-glyph">◈</span><span class="panel-title-text">任务概况</span>
          <button class="panel-toggle" data-collapse="mission" title="展开 / 收起">−</button>
        </div>
        <div class="mo-body" id="mission-overview-body"></div>
      </div>
      <div class="squad-panel" id="squad-panel">
        <div class="hud-panel-head" data-drag="squad">
          <span class="panel-glyph">▤</span><span class="panel-title-text">小队成员</span>
          <button class="panel-toggle" data-collapse="squad" title="展开 / 收起">−</button>
        </div>
        <div class="squad-body" id="squad-body"></div>
      </div>
      <div class="unit-panel" id="unit-panel"></div>
      <div class="hud-loot" id="hud-loot"></div>
      <div class="hud-next" id="hud-next"></div>
      <div class="mode-bar" id="mode-bar">
        <span class="mode-label">右键指令</span>
        <button data-mode="move">移动 <b>${keyLabel(binds.modeMove || 'm')}</b></button>
        <button data-mode="march">急行军 <b>${keyLabel(binds.modeMarch || 'n')}</b></button>
        <button data-mode="force">强制令 <b>${keyLabel(binds.modeForce || 'b')}</b></button>
        <span class="mode-status" id="mode-status">低成本路线</span>
        <span class="speed-readout" id="speed-readout">速度 ×1 <small>, . /</small></span>
      </div>
      <div class="command-bar">
        <div class="group">
          <button data-cmd="pause">暂停 <b>${keyLabel(binds.pause || 'p')}</b></button>
          <button data-cmd="view">视角 <b>${keyLabel(binds.view || 'v')}</b></button>
          <button data-cmd="direct">接管 <b>${keyLabel(binds.direct || 'c')}</b></button>
          <button data-cmd="stop">停止 <b>${keyLabel(binds.stop || 'delete')}</b></button>
        </div>
        <div class="group tactics-group" id="tactics-bar">
          <span class="group-label">战术</span>
          <button data-cmd="hold">坚守 <b>${keyLabel(binds.hold || DEFAULT_KEYBINDS.hold)}</b></button>
          <button data-cmd="cover">掩体 <b>${keyLabel(binds.cover || DEFAULT_KEYBINDS.cover)}</b></button>
          <button data-cmd="retreat">后撤 <b>${keyLabel(binds.retreat || DEFAULT_KEYBINDS.retreat)}</b></button>
          <button data-cmd="extract">撤离 <b>${keyLabel(binds.extract || DEFAULT_KEYBINDS.extract)}</b></button>
        </div>
        <div class="group support-group" id="support-bar">
          <span class="group-label">支援</span>
          <button data-cmd="reinforce">增援 <b>${keyLabel(binds.reinforce || DEFAULT_KEYBINDS.reinforce)}</b></button>
          <button data-cmd="returnPod">返回舱 <b>${keyLabel(binds.returnPod || DEFAULT_KEYBINDS.returnPod)}</b></button>
          <button data-cmd="artillery">炮击 <b>${keyLabel(binds.artillery || DEFAULT_KEYBINDS.artillery)}</b></button>
        </div>
        <div class="bar-status">
          <span id="tactics-status"></span>
          <span id="support-status"></span>
        </div>
      </div>
      <div class="minimap-wrap">
        <img id="minimap" alt="战术地图" draggable="false">
        <div class="mm-label"><span>战术地图</span><span id="mm-count"></span></div>
      </div>
      <div class="hud-hint" id="hud-hint">左键框选 · 右键按当前指令行动 · ${keyLabel(binds.modeMove || 'm')}/${keyLabel(binds.modeMarch || 'n')}/${keyLabel(binds.modeForce || 'b')} 切换 · ${keyLabel(binds.selectAll || 'q')} 全选 · ${keyLabel(binds.vision || 'f1')} 视野 · ${keyLabel(binds.direct || 'c')} 接管</div>
    `;
  }

  bind() {
    this.root.querySelectorAll('[data-cmd]').forEach(b => {
      b.onclick = () => this.command(b.dataset.cmd);
    });
    this.root.querySelectorAll('[data-mode]').forEach(b => {
      b.onclick = () => this.app.setLeftMode(b.dataset.mode);
    });
    // 面板每 180ms 重建一次；用 pointerdown 立即响应，避免按钮在 mouseup 前被替换。
    this.root.querySelector('#squad-panel').addEventListener('pointerenter', () => { this._squadHover = true; });
    this.root.querySelector('#squad-panel').addEventListener('pointerleave', () => { this._squadHover = false; });
    this.root.querySelector('#unit-panel').addEventListener('pointerenter', () => { this._unitHover = true; });
    this.root.querySelector('#unit-panel').addEventListener('pointerleave', () => { this._unitHover = false; });
    this.root.querySelector('#squad-panel').addEventListener('pointerdown', (ev) => {
      const squad = ev.target.closest('[data-squad]');
      if (squad) { this.app.selectSquad(squad.dataset.squad); return; }
      const card = ev.target.closest('[data-unit]');
      if (!card) return;
      const e = this.world.get(card.dataset.unit);
      if (e) this.app.selectEntity(e, ev.shiftKey);
    });
    this.root.querySelector('#squad-panel').addEventListener('dblclick', (ev) => {
      const card = ev.target.closest('[data-unit]');
      if (!card) return;
      const e = this.world.get(card.dataset.unit);
      if (e) this.app.focusEntity(e);
    });
    this.root.querySelector('#unit-panel').addEventListener('pointerdown', (ev) => {
      const med = ev.target.closest('[data-med]');
      if (med) { this._panelHold = performance.now(); this.app.useMedical(med.dataset.med); return; }
      const sw = ev.target.closest('[data-switch]');
      if (sw) { this._panelHold = performance.now(); this.app.switchWeapon(sw.dataset.switch); return; }
      const focus = ev.target.closest('[data-focus]');
      if (focus) { const e = this.world.get(focus.dataset.focus); if (e) this.app.focusEntity(e); return; }
    });
    this.root.querySelector('#minimap').addEventListener('click', (ev) => {
      const rect = ev.target.getBoundingClientRect();
      const p = this.minimap.worldFromPx((ev.clientX - rect.left) / rect.width * this.minimap.size, (ev.clientY - rect.top) / rect.height * this.minimap.size);
      this.app.focusWorld(p.x, p.z);
    });
  }

  command(cmd) {
    const app = this.app;
    switch (cmd) {
      case 'stop': app.stopSelected(); break;
      case 'direct': app.enterDirectControl(); break;
      case 'pause': app.togglePause(); break;
      case 'view': app.toggleViewMode(); break;
      case 'hold': app.holdSelected(); break;
      case 'cover': app.coverSelected(); break;
      case 'retreat': app.retreatSelected(); break;
      case 'extract': app.extractSelected(); break;
      case 'reinforce': app.armReinforce(); break;
      case 'returnPod': app.armReturnPod(); break;
      case 'artillery': app.armCommand('artillery'); break;
    }
  }

  refreshModes() {
    const mode = this.app.leftMode || 'move';
    const binds = this.app.keybinds || {};
    const keys = { move: binds.modeMove, march: binds.modeMarch, force: binds.modeForce };
    const names = { move: '移动', march: '急行军', force: '强制令' };
    this.root.querySelectorAll('[data-mode]').forEach(btn => {
      const m = btn.dataset.mode;
      btn.classList.toggle('active', m === mode);
      btn.innerHTML = `${names[m] || m} <b>${keyLabel(keys[m] || m[0])}</b>`;
    });
    const status = this.root.querySelector('#mode-status');
    if (status) {
      status.textContent = {
        move: '低成本路线',
        march: '最短路线 / 冲刺',
        force: '不计代价前进'
      }[mode] || '低成本路线';
    }
    this.refreshKeyLabels();
    this.updateTacticalState();
  }

  refreshKeyLabels() {
    const binds = this.app.keybinds || {};
    this.root.querySelectorAll('[data-cmd]').forEach(btn => {
      const b = btn.querySelector('b');
      const key = binds[btn.dataset.cmd] || DEFAULT_KEYBINDS[btn.dataset.cmd];
      if (b && key) b.textContent = keyLabel(key);
    });
  }

  updateTacticalState() {
    const app = this.app;
    const s = this.session;
    if (!s) return;
    const selected = app.selectedUnits ? app.selectedUnits().length : 0;
    const reserve = s.reserve?.length || 0;
    const pods = s.pods?.length || 0;
    const extraction = !!s.extractionUnlocked;
    const cooldown = this.world.artillery?.cooldown || 0;
    const support = !!(s.mission?.support?.artillery || s.mission?.support?.orbital);
    const campaign = app.currentCampaign?.() || app.campaign;
    const econ = app.data.economy || {};
    const free = !!(campaign?.sandbox || s.mission?.sandbox);
    const size = (econ.squadSize || 0) + (campaign?.upgrades?.squad || 0);
    const sendCount = s.reserve?.length ? Math.min(size, s.reserve.length) : 0;
    const cost = free ? 0 : (econ.airdropBase || 0) + (econ.airdropPerPerson || 0) * sendCount;
    const armed = app.armedCommand;
    const setState = (cmd, active, inactive) => {
      const btn = this.root.querySelector(`[data-cmd="${cmd}"]`);
      if (!btn) return;
      btn.classList.toggle('active', !!active);
      btn.classList.toggle('inactive', !!inactive);
    };
    setState('hold', false, selected === 0);
    setState('cover', false, selected === 0);
    setState('retreat', false, selected === 0);
    setState('extract', false, selected === 0 || !extraction);
    setState('reinforce', armed === 'reinforce', reserve === 0);
    setState('returnPod', armed === 'pod', !extraction);
    setState('artillery', armed === 'artillery', !support || cooldown > 0);
    const tEl = this.root.querySelector('#tactics-status');
    if (tEl) tEl.textContent = `预备 ${reserve} 人 · 撤离${extraction ? '已激活' : '未激活'} · 返回舱 ${pods}`;
    const sEl = this.root.querySelector('#support-status');
    if (sEl) {
      const art = !support ? '炮击不可用' : cooldown > 0 ? `炮击冷却 ${Math.ceil(cooldown)}s` : '炮击就绪';
      const reinforceCost = reserve ? (free ? '增援免费' : `增援 ₡${cost}`) : '无预备队';
      const armedText = armed ? ` · 已装配指令 ${armed}` : '';
      sEl.textContent = `${art} · ${reinforceCost}${armedText}`;
    }
  }

  refreshSpeed() {
    const speed = this.app.loop?.timeScale || 1;
    const el = this.root.querySelector('#speed-readout');
    if (el) {
      const b = this.app.keybinds || {};
      el.innerHTML = `速度 ×${speed} <small>${keyLabel(b.speedDown || ',')} ${keyLabel(b.speedUp || '.')} ${keyLabel(b.speedReset || '/')}</small>`;
    }
  }

  refreshUnitPanel() { this._panelDirty = true; }

  addBark(b) {
    const campaign = this.app.currentCampaign?.() || this.app.campaign;
    if (campaign?.state?.settings?.showBarks === false) return;
    const entity = b.entity;
    if (!entity || !entity.alive) return;
    if (this.barks.length > 12) {
      const old = this.barks.shift();
      if (old?.el) old.el.remove();
    }
    const el = document.createElement('div');
    el.className = 'bark';
    el.style.borderColor = b.color || '#7fe3ff';
    el.style.color = b.color || '#d7e6ee';
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = entity.get('team')?.name || '';
    const txt = document.createElement('span');
    txt.textContent = b.text || '';
    el.appendChild(who); el.appendChild(txt);
    document.getElementById('barks').appendChild(el);
    this.barks.push({ entity, el, text: b.text, until: b.until, color: b.color });
  }

  update(force = false) {
    const now = performance.now();
    this.updateTop();
    this.updateBarks();
    if (force || now - this._lastPanel > 180) {
      this._lastPanel = now;
      this.updateSquadPanel();
      this.updateUnitPanel();
      this.updateLoot();
      this.updateMissionOverview();
      this.updateNextObjective();
      this.refreshModes();
      this.updateTacticalState();
      this.refreshSpeed();
      this.minimap.render(true);
      this.syncMinimap();
    } else {
      this.minimap.render();
      this.syncMinimap();
    }
  }

  syncMinimap() {
    if (!this.minimapImage) return;
    const stamp = this.minimap.last;
    if (stamp === this._mmStamp) return;
    this._mmStamp = stamp;
    this.minimapImage.src = this.minimap.canvas.toDataURL('image/png');
  }

  updateTop() {
    const s = this.session;
    const timeEl = this.root.querySelector('#hud-time');
    if (timeEl) timeEl.textContent = `${Math.floor(s.elapsed / 60)}:${String(Math.floor(s.elapsed % 60)).padStart(2, '0')}`;
    const th = this.root.querySelector('#hud-threat');
    if (th) {
      const enemies = this.world.aliveEnemies().length;
      th.textContent = `威胁 ${s.threat.toFixed(1)} · 敌 ${enemies} · 预备 ${s.reserve?.length || 0} · ${s.extractionUnlocked ? '撤离已激活' : '撤离未激活'}`;
    }
    const objs = this.root.querySelector('#hud-objs');
    if (objs) {
      objs.innerHTML = s.objectives.map(o => {
        let meta = '';
        if (o.type === 'loot' && o.requiresExtraction && o.holderId) meta = ' 已取得 · 带回撤离点';
        else if (o.type === 'loot') meta = ` ${o.progress}/${o.count}`;
        else if (o.type === 'eliminate') meta = ` ${o.progress}/${o.count}`;
        else if (o.type === 'control') meta = ` ${Math.floor(o.progress)}/${o.seconds}s`;
        else if (o.type === 'survive') meta = ` ${Math.floor(o.progress)}/${o.seconds}s`;
        return `<span class="o ${o.done ? 'done' : 'active'}">${o.label}${meta}</span>`;
      }).join('');
    }
  }

  updateSquadPanel() {
    const panel = this.root.querySelector('#squad-body');
    if (!panel || this._squadHover) return;
    const playerUnits = this.world.queryTeam('player');
    const activeIds = new Set(playerUnits.map(e => e.get('team').squadId));
    const squads = (this.session.deployment?.squads || []).map(s => s.id).filter(id => activeIds.has(id));
    const ids = [...new Set([...squads, ...activeIds])];
    let html = '';
    for (const sid of ids) {
      const members = playerUnits.filter(e => e.get('team').squadId === sid);
      const receiver = this.world.squadReceiver(sid);
      const captain = this.world.squadCaptain(sid);
      const delay = this.world.squadLinkDelay(sid);
      const cmd = members.some(e => e.get('unit').def.role === 'commander' && !e.get('health').downed);
      const linkText = receiver
        ? `链路 ${Number.isFinite(delay) ? delay.toFixed(1) + 's' : '--'}${receiver.relay ? ' · 中继' : ''}`
        : '链路中断';
      html += `<div class="squad-head ${receiver ? '' : 'lost'}" data-squad="${sid}" title="点击全选该小队"><span>小队 ${sid}${captain ? ' · ' + captain.get('team').name : ''}</span><span>${linkText}${cmd ? '' : ' · 无精英'} · 全选</span></div>`;
      if (!members.length) {
        html += `<div class="tiny muted" style="padding:2px 4px 6px">全灭 / 已撤离</div>`;
        continue;
      }
      for (const e of members) {
        const h = e.get('health');
        const med = e.get('medical');
        const ai = e.get('ai');
        const def = e.get('unit').def;
        const hp = h ? Math.max(0, h.total / Math.max(1, h.maxTotal)) : 0;
        const blood = med ? Math.max(0, med.BL / med.B) : -1;
        const ammo = ammoState(e);
        const aw = activeWeapon(e);
        const status = this.unitStatus(e);
        html += `<div class="unit-card ${this.app.selected.has(e) ? 'selected' : ''} ${h?.downed ? 'downed' : ''}" data-unit="${e.id}">
          <div class="uc-top"><span>${e.get('team').name}</span><span class="uc-type">${ROLE_TEXT[def.role] || def.label}</span></div>
          <div class="bar"><i style="width:${hp * 100}%;background:${hp > .5 ? '#7dffb0' : hp > .25 ? '#ffc46a' : '#ff6a6a'}"></i></div>
          ${blood >= 0 ? `<div class="bar blood"><i style="width:${Math.min(100, blood * 100)}%"></i></div>` : ''}
          <div class="uc-bottom"><span>${aw ? weaponAmmoSummary(e) : '无武器'}</span><span class="status ${status.cls}">${status.text}</span></div>
        </div>`;
      }
    }
    panel.innerHTML = html;
    const title = this.root.querySelector('#squad-panel .panel-title-text');
    if (title) title.textContent = `小队成员 · ${playerUnits.length}`;
    const count = this.root.querySelector('#mm-count');
    if (count) count.textContent = `${playerUnits.length} 人 · ${this.world.aliveEnemies().length} 敌`;
  }

  unitStatus(e) {
    const h = e.get('health');
    const med = e.get('medical');
    const ai = e.get('ai');
    const ammo = ammoState(e);
    if (h?.downed) return { text: '倒地', cls: 'bad' };
    if (h?.empStun > 0) return { text: 'EMP', cls: 'bad' };
    if (e.isPlayer() && !this.world.squadHasLink(e.get('team')?.squadId)) return { text: '失联', cls: 'bad' };
    if (!ammo.any) return { text: '无弹药', cls: 'bad' };
    if (ai?.treating) return { text: '治疗中', cls: 'good' };
    if (ai?.suppression > 60) return { text: '被压制', cls: 'bad' };
    if (activeWeapon(e)?.state === 'reloading') return { text: '装填', cls: '' };
    if (med && med.bpState !== 'normal') return { text: BP_TEXT[med.bpState] || '异常', cls: 'bad' };
    if (ai?.morale < 25) return { text: '士气低', cls: 'bad' };
    if (ai?.coverQuality > 0.35) return { text: '掩体', cls: 'good' };
    if (ai?.targetId) return { text: '交战', cls: '' };
    return { text: '待命', cls: '' };
  }

  updateUnitPanel() {
    const panel = this.root.querySelector('#unit-panel');
    if (!panel) return;
    if (this._unitHover && !this._panelDirty) return;
    if (this._panelHold && performance.now() - this._panelHold < 450) return;
    this._panelDirty = false;
    const sel = [...this.app.selected].filter(e => e.alive);
    if (!sel.length) { panel.innerHTML = this.overviewHtml(); return; }
    if (sel.length > 1) {
      panel.innerHTML = `<h3>已选择 ${sel.length} 个单位</h3><div class="sub">多选状态</div>
        <div class="sep"></div>
        <div class="stack">${sel.map(e => {
          const h = e.get('health');
          const hp = h ? h.total / Math.max(1, h.maxTotal) : 0;
          const st = this.unitStatus(e);
          return `<div class="row between small"><span>${e.get('team').name} <span class="muted">${ROLE_TEXT[e.get('unit').def.role] || ''}</span></span><span class="${st.cls}">${st.text} ${(hp * 100).toFixed(0)}%</span></div>`;
        }).join('')}</div>
        <div class="sep"></div>
        <div class="tiny muted">左键框选 · 右键按当前指令行动 · ${['modeMove', 'modeMarch', 'modeForce'].map(a => keyLabel(this.app.keybinds?.[a] || 'm')).join('/')} 切换</div>`;
      return;
    }
    const e = sel[0];
    const def = e.get('unit').def;
    const h = e.get('health');
    const med = e.get('medical');
    const ai = e.get('ai');
    const inv = e.get('inventory');
    const w = e.get('weapon');
    const aw = activeWeapon(e);
    const hp = h ? h.total / Math.max(1, h.maxTotal) : 0;
    const status = this.unitStatus(e);
    const parts = PART_ORDER.filter(k => h?.parts[k] && h.parts[k].max > 0).map(k => {
      const p = h.parts[k];
      const r = p.hp / p.max;
      return `<div class="part ${p.disabled ? 'disabled' : ''}"><span style="width:26px">${this.partName(k)}</span><div class="pbar"><i style="width:${r * 100}%;background:${r > .5 ? '#7dffb0' : r > .25 ? '#ffc46a' : '#ff6a6a'}"></i></div><span>${Math.ceil(p.hp)}</span></div>`;
    }).join('');
    const medButtons = Object.entries(this.app.data.medical.treatments).filter(([k]) => !k.startsWith('_')).map(([k, t]) => {
      const n = inv?.items[k] || 0;
      const cd = med?.cooldowns[k] || 0;
      return `<button data-med="${k}" ${n <= 0 || cd > 0 ? 'disabled' : ''} title="${escAttr(t.desc)}">${k} ${n > 0 ? '×' + n : ''}${cd > 0 ? ' <span class="cd">' + Math.ceil(cd) + 's</span>' : ''}</button>`;
    }).join('');
    const wounds = med?.wounds?.length ? med.wounds.map(w => `<span class="w">${this.partName(w.part)} ${WOUND_TEXT[w.kind] || w.kind}${w.large ? '（大创口）' : ''}${w.treated ? '·已处理' : ''}</span>`).join('<br>') : '<span class="muted">无创口</span>';
    const ammoList = Object.entries(inv?.ammo || {}).filter(([, n]) => n > 0).map(([k, n]) => `${k} ×${n}`).join(' · ') || '无';
    const itemList = Object.entries(inv?.items || {}).filter(([, n]) => n > 0).map(([k, n]) => `${k} ×${n}`).join(' · ') || '无';
    const lootItems = Object.entries(inv?.lootItems || {}).map(([k, n]) => `${k} ×${n}`).join(' · ') || '无';
    const target = ai?.targetId ? this.world.get(ai.targetId) : null;
    panel.innerHTML = `
      <h3>${e.get('team').name}</h3>
      <div class="sub">${def.name} · ${ROLE_TEXT[def.role] || def.label} · 等级 ${ai?.rank || 0} · ${ai?.xp || 0} 经验</div>
      <div class="row between small"><span>生命 ${Math.ceil(h?.total || 0)} / ${Math.ceil(h?.maxTotal || 0)}</span><span class="${status.cls}">${status.text}</span></div>
      <div class="stat-bar"><i style="width:${hp * 100}%;background:${hp > .5 ? '#7dffb0' : hp > .25 ? '#ffc46a' : '#ff6a6a'}"></i></div>
      <div class="parts-grid">${parts}</div>
      <div class="sep"></div>
      ${med ? `
        <div class="stat-line"><span>血容 BL</span><b>${med.BL.toFixed(2)} / ${med.B.toFixed(2)} L</b></div>
        <div class="stat-bar"><i style="width:${Math.min(100, med.BL / med.B * 100)}%;background:#4aa0e0"></i></div>
        <div class="stat-line"><span>血细胞 PBC / 血氧 PO</span><b>${med.PBC.toFixed(2)} / ${med.PO.toFixed(2)}</b></div>
        <div class="stat-line"><span>失血 / 止血</span><b class="red">${med.lossB.toFixed(3)}</b> / <b class="green">${med.stopB.toFixed(3)}</b> L/s</div>
        <div class="stat-line"><span>血压</span><b>${BP_TEXT[med.bpState] || med.bpState}</b></div>
        <div class="stat-line"><span>疼痛 / AP 因子</span><b>${Math.round(med.pain)} / ${Math.round(med.AP)}</b></div>
        <div class="stat-line"><span>体能</span><b>${Math.round(med.stamina)}</b></div>
        <div class="wounds">${wounds}</div>
        <div class="med-grid">${medButtons}</div>
      ` : '<div class="small muted">机械单位：无血液/医疗系统</div>'}
      <div class="sep"></div>
      <div class="stat-line"><span>主武器</span><b>${w?.primary ? w.primary.def.name : '无'}</b></div>
      <div class="stat-line"><span>副武器</span><b>${w?.sidearm ? w.sidearm.def.name : '无'}</b></div>
      ${aw ? `<div class="stat-line"><span>当前 / 弹药</span><b>${aw.def.name} ${aw.def.builtin ? '∞' : aw.mag + '/' + (inv?.ammo[aw.def.ammo] || 0)}</b></div>
      <div class="stat-line"><span>耐久</span><b>${Math.max(0, Math.round(aw.durability))} / ${aw.maxDurability}</b></div>` : ''}
      <div class="row" style="margin:6px 0">
        <button class="small-btn" data-switch="primary" ${!w?.primary ? 'disabled' : ''}>主武器</button>
        <button class="small-btn" data-switch="sidearm" ${!w?.sidearm ? 'disabled' : ''}>副武器</button>
      </div>
      <div class="stat-line"><span>士气 / 压制</span><b>${Math.round(ai?.morale || 0)} / ${Math.round(ai?.suppression || 0)}</b></div>
      <div class="stat-line"><span>姿态 / 掩体</span><b>${{ crouch: '下蹲', stand: '正常', run: '奔跑' }[ai?.stance] || '正常'} / ${Math.round((ai?.coverQuality || 0) * 100)}%</b></div>
      <div class="stat-line"><span>碰撞体</span><b>直径 ${bodyProfile(e).diameter.toFixed(1)}m · 高 ${bodyProfile(e).height.toFixed(1)}m</b></div>
      <div class="stat-line"><span>基础命中</span><b>${def.accuracy ? Math.round(def.accuracy * 100) + '%' : '标准'}</b></div>
      <div class="stat-line"><span>目标</span><b>${target ? target.get('team').name : '无'}</b></div>
      <div class="stat-line"><span>负重</span><b>${(inv?.mass || 0).toFixed(1)} / ${(inv?.capacity || 0).toFixed(1)} kg</b></div>
      <div class="tiny muted" style="line-height:1.6;margin-top:4px">弹药：${ammoList}<br>物品：${itemList}<br>战利品：${lootItems}${inv?.lootMoney ? ' · ₡' + inv.lootMoney : ''}</div>
      <div class="row" style="margin-top:8px"><button class="small-btn" data-focus="${e.id}">镜头跟随</button></div>
    `;
  }

  overviewHtml() {
    const s = this.session;
    const env = s.environment;
    const sel = this.world.queryTeam('player');
    return `<h3>任务概览</h3><div class="sub">${s.mission.name}</div>
      <div class="sep"></div>
      <div class="panel-title">目标</div>
      <div class="objective-list">${s.objectives.map(o => {
        const meta = o.type === 'loot' && o.requiresExtraction && o.holderId
          ? '已取得 · 带回撤离点'
          : o.type === 'loot' ? `${o.progress}/${o.count}` : o.type === 'eliminate' ? `${o.progress}/${o.count}` : o.type === 'control' || o.type === 'survive' ? `${Math.floor(o.progress)}/${o.seconds}s` : '';
        return `<div class="obj ${o.done ? 'done' : ''}"><div class="label">${o.label}</div><div class="meta">${OBJ_TEXT[o.type] || o.type} ${meta}</div></div>`;
      }).join('')}</div>
      <div class="sep"></div>
      <div class="stat-line"><span>撤离</span><b class="${s.extractionUnlocked ? 'green' : 'amber'}">${s.extractionUnlocked ? '已激活' : '完成目标后激活'}</b></div>
      ${s.extractionAntiAir ? '<div class="stat-line"><span>撤离风险</span><b class="red">防空火力覆盖</b></div>' : ''}
      <div class="stat-line"><span>存活单位</span><b>${sel.length}</b></div>
      <div class="stat-line"><span>环境</span><b>氧 ${Math.round(env.oxygen * 100)}% · 沙暴 ${Math.round((env.sandstorm || 0) * 100)}%</b></div>
      <div class="sep"></div>
      <div class="tiny muted" style="line-height:1.8">
        左键永久点选 / 框选；右键执行当前指令或攻击敌人。${keyLabel(this.app.keybinds?.zoomOut || 'space')} 缩小地图，${keyLabel(this.app.keybinds?.zoomIn || 'shift')} 放大地图。<br>
        ${keyLabel(this.app.keybinds?.modeMove || 'm')} 移动 / ${keyLabel(this.app.keybinds?.modeMarch || 'n')} 急行军 / ${keyLabel(this.app.keybinds?.modeForce || 'b')} 强制令，底部显示当前右键指令。<br>
        选择单位后可查看部位损伤与医疗物品。<br>
        任务目标完成后，把单位移动到撤离点并停留数秒。
      </div>`;
  }

  partName(k) {
    return { head: '头', chest: '躯干', abdomen: '腹', handL: '左臂', handR: '右臂', legL: '左腿', legR: '右腿', wingL: '左翅', wingR: '右翅' }[k] || k;
  }

  updateLoot() {
    const el = this.root.querySelector('#hud-loot');
    if (!el) return;
    let money = 0;
    const items = {};
    for (const e of this.world.queryTeam('player')) {
      const inv = e.get('inventory');
      if (!inv) continue;
      money += inv.lootMoney || 0;
      for (const [k, n] of Object.entries(inv.lootItems || {})) items[k] = (items[k] || 0) + n;
    }
    const itemText = Object.entries(items).map(([k, n]) => `${k}×${n}`).join(' · ') || '—';
    el.innerHTML = `携带战利品<br><b>₡ ${money}</b><br><span class="tiny">${itemText}</span><br><span class="tiny muted">撤离后结算</span>`;
  }

  updateBarks() {
    const now = this.world.time;
    for (let i = this.barks.length - 1; i >= 0; i--) {
      const b = this.barks[i];
      const e = b.entity;
      if (!e || !e.alive || now > b.until) {
        b.el.style.opacity = '0';
        const el = b.el;
        setTimeout(() => el.remove(), 220);
        this.barks.splice(i, 1);
        continue;
      }
      const t = e.get('transform');
      if (!t) continue;
      const p = this.app.view.worldToScreen(t.x, t.y + 2.7, t.z);
      if (!p.visible || p.x < -50 || p.y < -50 || p.x > window.innerWidth + 50 || p.y > window.innerHeight + 50) {
        b.el.style.display = 'none';
      } else {
        b.el.style.display = 'block';
        b.el.style.left = p.x + 'px';
        b.el.style.top = p.y + 'px';
      }
    }
  }

  bindPanels() {
    this.root.querySelectorAll('[data-collapse]').forEach(btn => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const key = btn.dataset.collapse;
        const panel = key === 'mission' ? this.root.querySelector('#mission-overview') : this.root.querySelector('#squad-panel');
        if (!panel) return;
        panel.classList.toggle('collapsed');
        btn.textContent = panel.classList.contains('collapsed') ? '+' : '−';
        this.saveLayout();
      };
    });
    this.root.querySelectorAll('[data-drag]').forEach(handle => {
      const panel = handle.closest('.mission-overview, .squad-panel');
      if (panel) this.makeDraggable(panel, handle);
    });
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => {
        clearTimeout(this._layoutTimer);
        this._layoutTimer = setTimeout(() => this.saveLayout(), 250);
      });
      for (const el of this.root.querySelectorAll('.mission-overview, .squad-panel')) this._ro.observe(el);
    }
  }

  layoutKey() { return 'ha_hud_layout_v1'; }

  restoreLayout() {
    let data = null;
    try { data = JSON.parse(localStorage.getItem(this.layoutKey()) || 'null'); } catch {}
    if (!data) return;
    for (const key of ['mission', 'squad']) {
      const panel = this.root.querySelector(key === 'mission' ? '#mission-overview' : '#squad-panel');
      const l = data[key];
      if (!panel || !l) continue;
      if (Number.isFinite(l.left)) panel.style.left = l.left + 'px';
      if (Number.isFinite(l.top)) panel.style.top = l.top + 'px';
      if (Number.isFinite(l.width) && l.width > 120) panel.style.width = l.width + 'px';
      if (Number.isFinite(l.height) && l.height > 60) panel.style.height = l.height + 'px';
      if (l.collapsed) {
        panel.classList.add('collapsed');
        const btn = panel.querySelector('[data-collapse]');
        if (btn) btn.textContent = '+';
      }
    }
  }

  saveLayout() {
    const data = {};
    for (const [key, sel] of [['mission', '#mission-overview'], ['squad', '#squad-panel']]) {
      const el = this.root.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      data[key] = {
        left: Math.round(r.left), top: Math.round(r.top),
        width: Math.round(r.width), height: Math.round(r.height),
        collapsed: el.classList.contains('collapsed')
      };
    }
    try { localStorage.setItem(this.layoutKey(), JSON.stringify(data)); } catch {}
  }

  makeDraggable(panel, handle) {
    handle.style.cursor = 'grab';
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('button')) return;
      ev.preventDefault();
      const rect = panel.getBoundingClientRect();
      const sx = ev.clientX, sy = ev.clientY;
      const left = rect.left, top = rect.top;
      let moved = false;
      panel.classList.add('dragging');
      handle.style.cursor = 'grabbing';
      const move = (e) => {
        if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) > 4) moved = true;
        const nx = Math.max(0, Math.min(innerWidth - 90, left + e.clientX - sx));
        const ny = Math.max(0, Math.min(innerHeight - 44, top + e.clientY - sy));
        panel.style.left = nx + 'px';
        panel.style.top = ny + 'px';
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        panel.classList.remove('dragging');
        handle.style.cursor = 'grab';
        // 收起后只剩图标，点击图标即可重新展开。
        if (!moved && panel.classList.contains('collapsed')) {
          panel.classList.remove('collapsed');
          const btn = panel.querySelector('[data-collapse]');
          if (btn) btn.textContent = '−';
        }
        this.saveLayout();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  }

  updateNextObjective() {
    const el = this.root.querySelector('#hud-next');
    if (!el) return;
    const target = nextObjectiveTarget(this.world, this.session);
    const players = this.world.queryTeam('player');
    if (!target || !players.length) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    const cx = players.reduce((a, e) => a + (e.get('transform')?.x || 0), 0) / players.length;
    const cz = players.reduce((a, e) => a + (e.get('transform')?.z || 0), 0) / players.length;
    const dx = target.x - cx, dz = target.z - cz;
    const dist = Math.hypot(dx, dz);
    let forward, right;
    if (this.app.view?.mode === 'direct' && this.app.directUnit) {
      const yaw = this.app.directUnit.get('transform')?.yaw || 0;
      forward = { x: Math.sin(yaw), z: Math.cos(yaw) };
      right = { x: Math.cos(yaw), z: -Math.sin(yaw) };
    } else if (this.app.view?.mode === '3d') {
      forward = this.app.view.orbit.getForward();
      right = this.app.view.orbit.getRight();
    } else {
      forward = this.app.view?.rts?.forward() || { x: 0, z: -1 };
      right = this.app.view?.rts?.right() || { x: 1, z: 0 };
    }
    const angle = Math.atan2(dx * right.x + dz * right.z, dx * forward.x + dz * forward.z);
    el.innerHTML = `<span class="hn-arrow" style="transform:rotate(${angle}rad)">▲</span>
      <span class="hn-text">下一步 · ${escAttr(target.label)}</span>
      <span class="hn-dist">${Math.round(dist)}m</span>`;
  }

  updateMissionOverview() {
    const body = this.root.querySelector('#mission-overview-body');
    if (!body) return;
    const s = this.session;
    const players = this.world.queryTeam('player');
    const enemies = this.world.aliveEnemies();
    const rows = (s.objectives || []).map(o => {
      let meta = '';
      let ratio = o.done ? 1 : 0;
      if (o.type === 'loot' && o.requiresExtraction && o.holderId) {
        ratio = 1;
        meta = '已取得 · 带回撤离点';
      } else if (o.type === 'loot' || o.type === 'eliminate') {
        ratio = o.count ? Math.min(1, o.progress / o.count) : 0;
        meta = `${o.progress}/${o.count}`;
      } else if (o.type === 'control' || o.type === 'survive') {
        ratio = o.seconds ? Math.min(1, o.progress / o.seconds) : 0;
        meta = `${Math.floor(o.progress)}/${o.seconds}s`;
      }
      return `<div class="mo-obj ${o.done ? 'done' : ''}">
        <div class="row between tiny"><span>${o.done ? '✓ ' : ''}${escAttr(o.label)}</span><span>${meta}</span></div>
        <div class="mo-bar"><i style="width:${Math.round(ratio * 100)}%"></i></div>
      </div>`;
    }).join('');
    const link = players.length
      ? players.map(e => {
          const sid = e.get('team').squadId;
          return this.world.squadHasLink(sid) ? `小队 ${sid} 链路正常` : `小队 ${sid} 失联`;
        }).filter((v, i, a) => a.indexOf(v) === i).join(' · ')
      : '无地面单位';
    body.innerHTML = `
      <div class="mo-line"><span>行动时间</span><b>${Math.floor(s.elapsed / 60)}:${String(Math.floor(s.elapsed % 60)).padStart(2, '0')}</b></div>
      <div class="mo-line"><span>威胁等级</span><b>${s.threat.toFixed(2)}</b></div>
      <div class="mo-line"><span>敌军 / 预备</span><b>${enemies.length} / ${s.reserve?.length || 0}</b></div>
      <div class="mo-line"><span>撤离窗口</span><b class="${s.extractionUnlocked ? 'green' : 'muted'}">${s.extractionUnlocked ? '已激活' : '未激活'}</b></div>
      <div class="mo-line"><span>通讯</span><b class="tiny">${escAttr(link)}</b></div>
      <div class="mo-sep"></div>
      <div class="tiny muted" style="margin-bottom:4px">目标进度</div>
      ${rows || '<div class="tiny muted">无目标</div>'}
      <div class="mo-sep"></div>
      <div class="tiny muted">左键框选 · 右键指令 · ${keyLabel(this.app.keybinds?.zoomOut || 'space')} 缩小 / ${keyLabel(this.app.keybinds?.zoomIn || 'shift')} 放大 · ${keyLabel(this.app.keybinds?.feedback || 'f4')} 反馈 · ${keyLabel(this.app.keybinds?.selectAll || 'q')} 全选 · ${keyLabel(this.app.keybinds?.vision || 'f1')} 视野 · ${keyLabel(this.app.keybinds?.direct || 'c')} 接管 · ${keyLabel(this.app.keybinds?.view || 'v')} 视角</div>`;
  }

  destroy() {
    this._ro?.disconnect();
    clearTimeout(this._layoutTimer);
    this.world.eventBus.off('notify', this._toastHandler);
    this.root.classList.add('hidden');
    this.root.innerHTML = '';
    document.getElementById('barks').innerHTML = '';
    this.barks = [];
  }
}

function escAttr(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
