import { Campaign } from '../campaign/Campaign.js';
import { GameSession } from '../campaign/GameSession.js';
import { WorldView } from '../render/WorldView.js';
import { UI } from '../ui/UI.js';
import { Hud } from '../ui/Hud.js';
import { GameLoop } from './GameLoop.js';
import {
  issueMove, issueAttack, issueHold, issueCover, issueSuppress,
  issueRetreat, issueExtract, issueFocus, requestArtillery
} from '../sim/command/SquadCommand.js';
import { startReload, switchWeapon } from '../sim/systems/CombatSystem.js';
import { startTreatment } from '../sim/systems/MedicalSystem.js';
import { throwExplosive } from '../sim/systems/ProjectileSystem.js';
import { finishMission } from '../sim/systems/MissionSystem.js';
import { activeWeapon } from '../sim/components/index.js';
import { clamp } from '../core/math.js';

const DATA_FILES = ['sim', 'units', 'weapons', 'ammo', 'explosives', 'medical', 'ai', 'mapgen', 'factions', 'barks', 'missions', 'economy', 'about'];

export class App {
  constructor() {
    this.data = null;
    this.campaign = null;
    this.ui = null;
    this.session = null;
    this.world = null;
    this.view = null;
    this.hud = null;
    this.loop = null;
    this.selected = new Set();
    this.paused = false;
    this.armedCommand = null;
    this.keys = {};
    this.selectionBox = null;
    this._panStart = null;
    this.hovered = null;
    this.directUnit = null;
    this.directFiring = false;
    this.directPitch = 0.14;
    this.ending = false;
    this.debug = false;
    this._fps = [];
    this._lastFrame = performance.now();
    this._handlersBound = false;
  }

  async boot() {
    try {
      this.data = await this.loadData();
    } catch (e) {
      this.fatal(e);
      return;
    }
    this.campaign = new Campaign(this.data, typeof localStorage !== 'undefined' ? localStorage : null);
    this.ui = new UI(this);
    this.ui.showMainMenu();
    this.bindGlobal();
    setInterval(() => this.updateDebug(), 500);
  }

  async loadData() {
    const entries = await Promise.all(DATA_FILES.map(async (name) => {
      const res = await fetch(`data/${name}.json`, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`加载 data/${name}.json 失败 (${res.status})`);
      return [name, await res.json()];
    }));
    return Object.fromEntries(entries);
  }

  fatal(err) {
    console.error(err);
    document.body.innerHTML = `<div class="screen"><div class="screen-inner"><div class="panel"><h1 class="red">启动失败</h1><pre class="small" style="white-space:pre-wrap;line-height:1.6">${String(err.stack || err)}</pre></div></div></div>`;
  }

  // ---------------------------------------------------------------- mission
  startMission(mission, deployment) {
    this.cleanupMission();
    this.ui.clear();
    try {
      this.session = new GameSession({ data: this.data, mission, deployment, campaign: this.campaign });
    } catch (e) {
      this.fatal(e);
      return;
    }
    this.world = this.session.world;
    this.selected = new Set(this.world.queryTeam('player'));
    this.view = new WorldView(document.getElementById('game-canvas'), this.world, this.data);
    this.view.showVision = this.campaign.state.settings?.showVision === true;
    this.view.setSelection(this.selected);
    this.hud = new Hud(this);
    this.paused = false;
    this.ending = false;
    this.armedCommand = null;
    this.directUnit = null;
    this.focusWorld(this.session.insertionPoint.x, this.session.insertionPoint.z);
    this.world.eventBus.on('missionEnd', (result) => this.endMission(result));
    this.loop = new GameLoop({ fixedStep: 1 / this.data.sim.tickRate });
    this.loop.onTick = (dt) => this.tick(dt);
    this.loop.onRender = () => this.render();
    this.loop.start();
    this.ui.toast(`任务开始：${mission.name}`, 'good');
    this.updateHint();
  }

  tick(dt) {
    if (!this.session || this.paused) return;
    this.updateDirectControl(dt);
    this.applyCameraKeys(dt);
    this.session.tick(dt);
  }

  render() {
    if (!this.view) return;
    const now = performance.now();
    const dt = Math.min(0.1, (now - this._lastFrame) / 1000);
    this._lastFrame = now;
    this._fps.push(1 / Math.max(0.001, dt));
    if (this._fps.length > 40) this._fps.shift();
    this.view.render(dt);
    if (this.hud) this.hud.update();
  }

  cleanupMission() {
    if (this.loop) { this.loop.stop(); this.loop = null; }
    this.exitDirectControl(true);
    if (this.hud) { this.hud.destroy(); this.hud = null; }
    if (this.view) {
      try { this.view.webgl.dispose(); } catch {}
      this.view = null;
    }
    const barks = document.getElementById('barks');
    if (barks) barks.innerHTML = '';
    const toasts = document.getElementById('toasts');
    if (toasts) toasts.innerHTML = '';
    this.session = null;
    this.world = null;
    this.selected.clear();
    this.paused = false;
    this.armedCommand = null;
    this.selectionBox = null;
    this.hideSelectionBox();
  }

  endMission(result) {
    if (this.ending) return;
    this.ending = true;
    if (this.loop) this.loop.stop();
    try {
      this.campaign.applyResult(result);
      this.campaign.save();
    } catch (e) { console.error(e); }
    const r = result;
    this.cleanupMission();
    this.ui.showAfterAction(r);
    this.ending = false;
  }

  abandonMission() {
    if (!this.session) return;
    this.ui.closeModal();
    this.paused = false;
    finishMission(this.world, this.session.session, false, '主动放弃任务');
  }

  // ------------------------------------------------------------------ input
  bindGlobal() {
    if (this._handlersBound) return;
    this._handlersBound = true;
    const canvas = document.getElementById('game-canvas');
    canvas.addEventListener('mousedown', (ev) => this.onMouseDown(ev));
    canvas.addEventListener('mousemove', (ev) => this.onMouseMove(ev));
    canvas.addEventListener('mouseup', (ev) => this.onMouseUp(ev));
    canvas.addEventListener('mouseleave', () => { this._panStart = null; });
    canvas.addEventListener('contextmenu', (ev) => this.onContextMenu(ev));
    canvas.addEventListener('wheel', (ev) => this.onWheel(ev), { passive: false });
    window.addEventListener('keydown', (ev) => this.onKeyDown(ev));
    window.addEventListener('keyup', (ev) => { this.keys[ev.key.toLowerCase()] = false; });
    window.addEventListener('resize', () => {
      if (this.view) this.view.resize(canvas.clientWidth, canvas.clientHeight);
    });
    document.addEventListener('pointerlockchange', () => {
      if (this.view?.mode === 'direct' && document.pointerLockElement !== canvas) this.exitDirectControl();
    });
  }

  selectedUnits() {
    return [...this.selected].filter(e => e.alive && e.isPlayer() && e.get('unit'));
  }

  onMouseDown(ev) {
    if (!this.session) return;
    if (this.view?.mode === 'direct') {
      if (ev.button === 0 && this.directUnit) { this.directFiring = true; this.directUnit.get('ai').forceFire = true; }
      return;
    }
    if (ev.button === 1) {
      ev.preventDefault();
      this._panStart = { x: ev.clientX, y: ev.clientY };
      return;
    }
    if (ev.button === 0) {
      if (this.armedCommand) { this.executeArmed(ev); return; }
      this.startSelection(ev);
    }
  }

  onMouseMove(ev) {
    if (!this.session || !this.view) return;
    if (this.view.mode === 'direct') {
      if (document.pointerLockElement && this.directUnit) {
        this.directUnit.get('transform').yaw += ev.movementX * 0.0023;
        this.directPitch = clamp(this.directPitch - ev.movementY * 0.0016, -0.35, 0.65);
        this.view.directPitch = this.directPitch;
      }
      return;
    }
    if (this._panStart) {
      const dx = ev.clientX - this._panStart.x;
      const dy = ev.clientY - this._panStart.y;
      this._panStart = { x: ev.clientX, y: ev.clientY };
      this.middlePan(dx, dy);
      return;
    }
    if (this.selectionBox?.active) this.updateSelection(ev);
    const ent = this.view.pickEntity(ev.clientX, ev.clientY, { includeEnemies: true, threshold: 30 });
    this.hovered = ent;
    this.view.hovered = ent;
    const canvas = document.getElementById('game-canvas');
    canvas.style.cursor = ent ? 'pointer' : (this.armedCommand ? 'crosshair' : 'default');
  }

  onMouseUp(ev) {
    if (!this.session) return;
    if (this.view?.mode === 'direct') {
      if (ev.button === 0 && this.directUnit) { this.directFiring = false; this.directUnit.get('ai').forceFire = false; }
      return;
    }
    if (ev.button === 1) { this._panStart = null; return; }
    if (ev.button === 0 && this.selectionBox?.active) this.finishSelection(ev);
  }

  onContextMenu(ev) {
    ev.preventDefault();
    if (!this.session || this.view?.mode === 'direct') return;
    if (this.armedCommand) { this.armedCommand = null; this.updateHint(); return; }
    const units = this.selectedUnits();
    if (!units.length) return;
    const enemy = this.view.pickEntity(ev.clientX, ev.clientY, { includeEnemies: true, threshold: 34 });
    if (enemy) {
      const ok = issueAttack(this.world, units, enemy.id);
      this.ui.toast(ok ? `攻击：${enemy.get('team').name}` : '指令被拒绝：检查 IRI-4 中继', ok ? 'info' : 'bad');
      return;
    }
    const ground = this.view.screenToGround(ev.clientX, ev.clientY);
    if (!ground) return;
    const type = ev.ctrlKey ? 'attackMove' : 'move';
    const ok = issueMove(this.world, units, ground.x, ground.z, type);
    if (!ok) this.ui.toast('指令被拒绝：检查 IRI-4 中继', 'bad');
  }

  onWheel(ev) {
    if (!this.session || !this.view) return;
    ev.preventDefault();
    if (this.view.mode === 'rts') {
      const cam = this.view.rts;
      cam.setZoom(cam.zoom * (ev.deltaY > 0 ? 1.1 : 0.9));
    } else if (this.view.mode === '3d') {
      this.view.orbit.zoom(ev.deltaY > 0 ? 1.1 : 0.9);
    }
  }

  startSelection(ev) {
    const canvas = document.getElementById('game-canvas');
    const rect = canvas.getBoundingClientRect();
    const x0 = ev.clientX - rect.left, y0 = ev.clientY - rect.top;
    this.selectionBox = { x0, y0, x1: x0, y1: y0, active: true };
    let box = document.getElementById('selection-box');
    if (!box) {
      box = document.createElement('div');
      box.id = 'selection-box';
      document.body.appendChild(box);
    }
    box.style.display = 'block';
    box.style.left = ev.clientX + 'px';
    box.style.top = ev.clientY + 'px';
    box.style.width = '0px';
    box.style.height = '0px';
  }

  updateSelection(ev) {
    const sb = this.selectionBox;
    const canvas = document.getElementById('game-canvas');
    const rect = canvas.getBoundingClientRect();
    sb.x1 = ev.clientX - rect.left;
    sb.y1 = ev.clientY - rect.top;
    if (this.view?.mode === '3d') return;
    const box = document.getElementById('selection-box');
    box.style.left = (Math.min(sb.x0, sb.x1) + rect.left) + 'px';
    box.style.top = (Math.min(sb.y0, sb.y1) + rect.top) + 'px';
    box.style.width = Math.abs(sb.x1 - sb.x0) + 'px';
    box.style.height = Math.abs(sb.y1 - sb.y0) + 'px';
  }

  finishSelection(ev) {
    const sb = this.selectionBox;
    sb.active = false;
    this.hideSelectionBox();
    const dx = Math.abs(sb.x1 - sb.x0), dy = Math.abs(sb.y1 - sb.y0);
    if (this.view?.mode === '3d' && (dx >= 6 || dy >= 6)) return;
    if (dx < 6 && dy < 6) {
      const ent = this.view.pickEntity(ev.clientX, ev.clientY, { includeEnemies: false, threshold: 30 });
      if (ent) this.selectEntity(ent, ev.shiftKey);
      else if (!ev.shiftKey) { this.selected.clear(); this.view.setSelection(this.selected); }
    } else {
      const minX = Math.min(sb.x0, sb.x1), maxX = Math.max(sb.x0, sb.x1);
      const minY = Math.min(sb.y0, sb.y1), maxY = Math.max(sb.y0, sb.y1);
      if (!ev.shiftKey) this.selected.clear();
      for (const e of this.world.queryTeam('player')) {
        const t = e.get('transform');
        if (!t) continue;
        const p = this.view.worldToScreen(t.x, t.y + 1.1, t.z);
        if (p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY) this.selected.add(e);
      }
      this.view.setSelection(this.selected);
    }
    this.selectionBox = null;
  }

  hideSelectionBox() {
    const box = document.getElementById('selection-box');
    if (box) box.style.display = 'none';
  }

  onKeyDown(ev) {
    if (!this.session) return;
    const tag = ev.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const k = ev.key.toLowerCase();
    if (['w', 'a', 's', 'd', '[', ']', 'shift'].includes(k)) this.keys[k] = true;
    if (k === ' ') { ev.preventDefault(); this.togglePause(); return; }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (this.view?.mode === 'direct') this.exitDirectControl();
      else this.togglePause();
      return;
    }
    if (k === 'b') { this.toggleViewMode(); return; }
    if (k === 'v') {
      if (this.view?.mode === 'direct') this.exitDirectControl();
      else this.enterDirectControl();
      return;
    }
    if (k === 'f') { this.focusSelected(); return; }
    if (k === 'm') { this.armCommand('move'); return; }
    if (k === 'z') { this.armCommand('attackMove'); return; }
    if (k === 'delete' || k === 'backspace') { ev.preventDefault(); this.stopSelected(); return; }
    if (k === 'h') { this.holdSelected(); return; }
    if (k === 'c') { this.coverSelected(); return; }
    if (k === 'x') { this.armCommand('suppress'); return; }
    if (k === 'y') { this.retreatSelected(); return; }
    if (k === 'e') { this.extractSelected(); return; }
    if (k === 'r') { this.reloadSelected(); return; }
    if (k === 't') { this.armCommand('artillery'); return; }
    if (k === 'g') { this.armCommand('grenade'); return; }
    if (k === 'tab') { ev.preventDefault(); this.cycleUnit(ev.shiftKey ? -1 : 1); return; }
    if (ev.ctrlKey && k === 'a') { ev.preventDefault(); this.selectAll(); return; }
    if (k >= '1' && k <= '9') { this.selectSquadIndex(parseInt(k, 10)); return; }
    if (k === '0') { this.selectAll(); return; }
    if (ev.key === 'F3') {
      ev.preventDefault();
      this.debug = !this.debug;
      document.getElementById('debug-panel').classList.toggle('hidden', !this.debug);
      this.updateDebug();
    }
  }

  applyCameraKeys(dt) {
    if (!this.view) return;
    const ix = (this.keys.d ? 1 : 0) - (this.keys.a ? 1 : 0);
    const iz = (this.keys.w ? 1 : 0) - (this.keys.s ? 1 : 0);
    if (this.view.mode === 'rts') {
      if (this.keys['[']) this.view.rts.rotate(-dt * 1.2);
      if (this.keys[']']) this.view.rts.rotate(dt * 1.2);
      if (ix || iz) {
        const speed = this.view.rts.zoom * 1.35 * dt;
        const f = this.view.rts.forward(), r = this.view.rts.right();
        this.view.rts.pan((r.x * ix + f.x * iz) * speed, (r.z * ix + f.z * iz) * speed);
      }
    } else if (this.view.mode === '3d') {
      if (ix || iz) {
        const c = this.view.orbit;
        const f = c.getForward(), r = c.getRight();
        c.pan((r.x * ix + f.x * iz) * c.radius * 0.9 * dt, (r.z * ix + f.z * iz) * c.radius * 0.9 * dt);
      }
    }
  }

  middlePan(dx, dy) {
    if (!this.view) return;
    if (this.view.mode === 'rts') {
      const cam = this.view.rts;
      const wpp = (2 * cam.zoom) / document.getElementById('game-canvas').clientHeight;
      const f = cam.forward(), r = cam.right();
      cam.pan((-r.x * dx + f.x * -dy) * wpp * 1.4, (-r.z * dx + f.z * -dy) * wpp * 1.4);
    } else if (this.view.mode === '3d') {
      const c = this.view.orbit;
      const f = c.getForward(), r = c.getRight();
      const factor = c.radius * 0.0022;
      c.pan(-r.x * dx * factor + f.x * dy * factor, -r.z * dx * factor + f.z * dy * factor);
    }
  }

  // ---------------------------------------------------------------- commands
  armCommand(cmd) {
    if (!this.selectedUnits().length) { this.ui.toast('先选择单位', 'warn'); return; }
    this.armedCommand = cmd;
    this.updateHint();
    this.ui.toast({
      move: '选择地面位置移动', attackMove: '选择地面位置攻击移动',
      attack: '选择敌方单位攻击', focus: '选择敌方单位集火',
      suppress: '选择敌方单位压制', artillery: '选择炮击坐标',
      grenade: '选择投掷坐标'
    }[cmd] || '选择目标', 'info');
  }

  executeArmed(ev) {
    const cmd = this.armedCommand;
    this.armedCommand = null;
    this.updateHint();
    const units = this.selectedUnits();
    if (!units.length) return;
    if (cmd === 'attack' || cmd === 'focus' || cmd === 'suppress') {
      const enemy = this.view.pickEntity(ev.clientX, ev.clientY, { includeEnemies: true, threshold: 36 });
      if (!enemy) { this.ui.toast('没有选中敌方单位', 'warn'); return; }
      let ok = false;
      if (cmd === 'attack') ok = issueAttack(this.world, units, enemy.id);
      else if (cmd === 'focus') ok = issueFocus(this.world, units, enemy.id);
      else ok = issueSuppress(this.world, units, enemy.id);
      if (!ok) this.ui.toast('指令被拒绝：检查 IRI-4 中继', 'bad');
      return;
    }
    const ground = this.view.screenToGround(ev.clientX, ev.clientY);
    if (!ground) return;
    if (cmd === 'move') {
      if (!issueMove(this.world, units, ground.x, ground.z, 'move')) this.ui.toast('指令被拒绝：检查 IRI-4 中继', 'bad');
    } else if (cmd === 'attackMove') {
      if (!issueMove(this.world, units, ground.x, ground.z, 'attackMove')) this.ui.toast('指令被拒绝：检查 IRI-4 中继', 'bad');
    } else if (cmd === 'artillery') {
      requestArtillery(this.world, ground.x, ground.z);
    } else if (cmd === 'grenade') {
      this.throwGrenadeAt(ground.x, ground.z);
    }
  }

  stopSelected() {
    const squads = new Set();
    for (const e of this.selectedUnits()) {
      const ai = e.get('ai');
      const t = e.get('team');
      if (t) squads.add(t.squadId);
      if (ai) {
        ai.order = null; ai.orderType = null;
        ai.moveTarget = null; ai.path = null; ai.pathIndex = 0; ai.pathGoal = null;
        ai.trigger = false; ai.coverPoint = null;
      }
    }
    for (const sid of squads) this.world.squadOrders.delete(sid);
    this.ui.toast('停止', 'info');
  }

  holdSelected() {
    const ok = issueHold(this.world, this.selectedUnits());
    this.ui.toast(ok ? '坚守' : '指令被拒绝：检查 IRI-4 中继', ok ? 'info' : 'bad');
  }

  coverSelected() {
    const ok = issueCover(this.world, this.selectedUnits());
    this.ui.toast(ok ? '寻找掩体' : '指令被拒绝：检查 IRI-4 中继', ok ? 'info' : 'bad');
  }

  retreatSelected() {
    const ok = issueRetreat(this.world, this.selectedUnits());
    this.ui.toast(ok ? '后撤' : '指令被拒绝：检查 IRI-4 中继', ok ? 'info' : 'bad');
  }

  extractSelected() {
    const s = this.session;
    if (!s?.extractionUnlocked) { this.ui.toast('撤离点尚未激活：先完成目标', 'warn'); return; }
    const ok = issueExtract(this.world, this.selectedUnits());
    this.ui.toast(ok ? '前往撤离点' : '指令被拒绝：检查 IRI-4 中继', ok ? 'good' : 'bad');
  }

  reloadSelected() {
    const units = this.selectedUnits();
    let any = false;
    for (const e of units) if (startReload(this.world, e)) any = true;
    this.ui.toast(any ? '装填中' : '无需装填或没有备弹', any ? 'info' : 'warn');
  }

  throwGrenadeAt(x, z) {
    for (const e of this.selectedUnits()) {
      const inv = e.get('inventory');
      if (!inv) continue;
      const item = ['进攻手榴弹', '防御手榴弹', '燃烧瓶', 'FCG-emp', '炸药块'].find(k => (inv.items[k] || 0) > 0);
      if (!item) continue;
      const r = throwExplosive(this.world, e, item, x, z);
      this.ui.toast(r.ok ? `投掷 ${item}` : (r.reason || '投掷失败'), r.ok ? 'info' : 'warn');
      return;
    }
    this.ui.toast('没有可投掷的爆炸物', 'warn');
  }

  useMedical(item) {
    const units = this.selectedUnits();
    if (units.length !== 1) { this.ui.toast('请选择单个单位', 'warn'); return; }
    const e = units[0];
    const med = e.get('medical');
    if (!med) { this.ui.toast('机械单位无法使用医疗物品', 'warn'); return; }
    const part = med.wounds.find(w => !w.bandaged)?.part || null;
    const r = startTreatment(this.world, e, item, part);
    this.ui.toast(r.ok ? `使用 ${item}` : (r.reason || '无法使用'), r.ok ? 'good' : 'warn');
    if (r.ok) this.hud?.refreshUnitPanel();
  }

  switchWeapon(slot) {
    const units = this.selectedUnits();
    if (units.length !== 1) return;
    if (switchWeapon(this.world, units[0], slot)) { this.ui.toast('切换武器', 'info'); this.hud?.refreshUnitPanel(); }
    else this.ui.toast('没有可用武器', 'warn');
  }

  // --------------------------------------------------------------- selection
  selectEntity(e, additive = false) {
    if (additive) {
      if (this.selected.has(e)) this.selected.delete(e); else this.selected.add(e);
    } else {
      this.selected.clear();
      this.selected.add(e);
    }
    if (this.view) this.view.setSelection(this.selected);
  }

  selectAll() {
    this.selected = new Set(this.world.queryTeam('player'));
    this.view?.setSelection(this.selected);
  }

  selectSquadIndex(n) {
    const ids = [...new Set(this.world.queryTeam('player').map(e => e.get('team').squadId))].sort();
    const id = ids[n - 1];
    if (!id) return;
    this.selected = new Set(this.world.queryTeam('player').filter(e => e.get('team').squadId === id));
    this.view?.setSelection(this.selected);
    this.ui.toast(`选择小队 ${id}`, 'info');
  }

  cycleUnit(dir = 1) {
    const all = this.world.queryTeam('player');
    if (!all.length) return;
    const cur = [...this.selected][0];
    let idx = cur ? all.indexOf(cur) : -1;
    idx = (idx + dir + all.length) % all.length;
    this.selected = new Set([all[idx]]);
    this.view?.setSelection(this.selected);
    this.focusEntity(all[idx]);
  }

  focusSelected() {
    const e = [...this.selected][0];
    if (e) this.focusEntity(e);
  }

  focusEntity(e) {
    const t = e.get('transform');
    if (!t) return;
    this.focusWorld(t.x, t.z);
  }

  focusWorld(x, z) {
    if (!this.view) return;
    this.view.focusOn(x, z);
  }

  // ----------------------------------------------------------- direct control
  enterDirectControl() {
    const units = this.selectedUnits();
    if (!units.length) { this.ui.toast('先选择要接管的单位', 'warn'); return; }
    const e = units[0];
    this.directUnit = e;
    e.get('ai').directControl = true;
    e.get('ai').input = { x: 0, z: 0, sprint: false };
    this.view.setDirectUnit(e);
    this.armedCommand = null;
    this.updateHint();
    const c = document.getElementById('crosshair');
    if (c) c.classList.remove('hidden');
    try { document.getElementById('game-canvas').requestPointerLock(); } catch {}
    this.ui.toast(`已接管 ${e.get('team').name} · WASD 移动 · 鼠标瞄准 · 左键射击 · V/Esc 退出`, 'good');
  }

  exitDirectControl(silent = false) {
    if (this.directUnit) {
      const ai = this.directUnit.get('ai');
      if (ai) { ai.directControl = false; ai.input = { x: 0, z: 0, sprint: false }; ai.forceFire = false; ai.trigger = false; }
      this.directFiring = false;
      this.directUnit = null;
    }
    if (this.view && this.view.mode === 'direct') this.view.setDirectUnit(null);
    const c = document.getElementById('crosshair');
    if (c) c.classList.add('hidden');
    if (document.pointerLockElement) { try { document.exitPointerLock(); } catch {} }
    if (!silent) this.ui.toast('已退出直接控制', 'info');
    this.updateHint();
  }

  updateDirectControl(dt) {
    if (!this.directUnit || !this.view) return;
    if (!this.directUnit.alive || this.directUnit.get('health')?.downed) { this.exitDirectControl(); return; }
    const ai = this.directUnit.get('ai');
    const fwd = (this.keys.w ? 1 : 0) - (this.keys.s ? 1 : 0);
    const strafe = (this.keys.d ? 1 : 0) - (this.keys.a ? 1 : 0);
    ai.input = { x: strafe, z: fwd, sprint: !!this.keys.shift };
    const canvas = document.getElementById('game-canvas');
    const rect = canvas.getBoundingClientRect();
    const picked = this.view.pickEntity(rect.left + canvas.clientWidth / 2, rect.top + canvas.clientHeight / 2, { includeEnemies: true, threshold: 90 });
    const tgt = picked && picked.get('health') && picked.get('team')?.faction !== this.directUnit.get('team').faction ? picked : null;
    if (tgt) { ai.targetId = tgt.id; ai.targetPos = { x: tgt.get('transform').x, z: tgt.get('transform').z }; }
    else ai.targetId = null;
    ai.trigger = !!tgt && !!this.directFiring;
  }

  // ------------------------------------------------------------------ misc
  toggleViewMode() {
    if (!this.view) return;
    if (this.view.mode === 'direct') { this.exitDirectControl(); return; }
    const next = this.view.mode === 'rts' ? '3d' : 'rts';
    this.view.setMode(next);
    if (next === '3d') this.view.orbit.setTarget(this.view.rts.target.x, this.view.rts.target.z);
    this.ui.toast(next === '3d' ? '3D 视角' : '2.5D 战术视角', 'info');
    this.updateHint();
  }

  togglePause() {
    if (!this.session) return;
    if (this.paused) {
      this.paused = false;
      this.ui.closeModal();
      return;
    }
    this.paused = true;
    this.ui.modal(`
      <div class="modal panel pause-card">
        <h2>暂停</h2>
        <div class="small muted" style="line-height:1.8;margin-bottom:14px">仿真已暂停。单位不会移动、射击或流血。</div>
        <div class="stack">
          <button data-p="resume">继续</button>
          <button data-p="help">操作说明</button>
          <button data-p="abandon" class="danger">放弃任务</button>
        </div>
        <div class="sep"></div>
        <div class="tiny muted" style="line-height:1.7">
          左键框选 · 右键移动/攻击 · 中键拖拽/WASD 平移 · [ ] 旋转 · 滚轮缩放<br>
          B 切换视角 · V 接管单位 · 空格暂停 · F3 调试
        </div>
      </div>`, (root) => {
      root.querySelector('[data-p="resume"]').onclick = () => this.togglePause();
      root.querySelector('[data-p="help"]').onclick = () => {
        root.querySelector('.pause-card').innerHTML = `
          <h2>操作说明</h2>
          <div class="small muted" style="line-height:1.9">
            左键拖拽框选，点击选择单个单位；Shift 追加选择。<br>
            右键地面：移动；右键敌人：攻击；Ctrl+右键：攻击移动。<br>
            中键拖拽或 WASD 平移，滚轮缩放，[ ] 旋转视角。<br>
            B 切换 2.5D/3D；V 接管单个单位（WASD 移动，鼠标瞄准，左键射击）。<br>
            R 装填 · C 找掩体 · X 压制 · H 坚守 · Y 撤退 · E 前往撤离点 · T 炮击 · G 投掷。<br>
            医疗物品在右侧单位面板中点击使用；IRI-2 会自动救治伤员。<br>
            失去 IRI-4 的小队无法接受玩家指令；失去 IRI-3 后不再自动分配目标。
          </div>
          <div class="row" style="justify-content:flex-end;margin-top:16px"><button data-p="resume">继续</button></div>`;
        root.querySelector('[data-p="resume"]').onclick = () => this.togglePause();
      };
      root.querySelector('[data-p="abandon"]').onclick = () => {
        root.querySelector('.pause-card').innerHTML = `
          <h2 class="red">放弃任务</h2>
          <div class="small muted" style="line-height:1.8;margin-bottom:14px">未撤离的单位与战利品将全部损失。确定放弃？</div>
          <div class="row" style="justify-content:flex-end"><button data-p="resume">取消</button><button class="danger" data-p="confirm">确定放弃</button></div>`;
        root.querySelector('[data-p="resume"]').onclick = () => this.togglePause();
        root.querySelector('[data-p="confirm"]').onclick = () => this.abandonMission();
      };
    });
  }

  updateHint() {
    const el = document.getElementById('hud-hint');
    if (!el) return;
    if (this.view?.mode === 'direct') {
      el.textContent = '直接控制：WASD 移动 · 鼠标瞄准 · 左键射击 · R 装填 · V/Esc 退出';
      el.style.color = '';
      return;
    }
    if (this.armedCommand) {
      el.textContent = {
        move: '移动：点击地面', attackMove: '攻击移动：点击地面',
        attack: '攻击：点击敌人', focus: '集火：点击敌人',
        suppress: '压制：点击敌人', artillery: '炮击：点击坐标（8 秒后弹着）',
        grenade: '投掷：点击坐标'
      }[this.armedCommand] || '选择目标';
      el.style.color = 'var(--amber)';
      return;
    }
    el.textContent = '左键框选 · 右键移动/攻击 · 中键或 WASD 平移 · [ ] 旋转 · B 切换视角 · V 接管';
    el.style.color = '';
  }

  updateDebug() {
    const panel = document.getElementById('debug-panel');
    if (!panel || !this.debug || !this.world) return;
    const fps = this._fps.length ? this._fps.reduce((a, b) => a + b, 0) / this._fps.length : 0;
    const players = this.world.queryTeam('player');
    const enemies = this.world.aliveEnemies();
    const sel = this.selectedUnits();
    const lines = [];
    lines.push(`<b>FPS</b> ${fps.toFixed(1)} · <b>tick</b> ${this.world.tick} · t=${this.world.time.toFixed(2)}`);
    lines.push(`<b>entities</b> ${this.world.entities.size} · P ${players.length} · E ${enemies.length}`);
    lines.push(`<b>dataLine</b> ${this.world.dataLine.length} · rays ${this.world.activeRays.length} · fx ${this.world.effects.length} · proj ${this.world.projectiles.length}`);
    lines.push(`<b>selected</b> ${sel.length} · <b>mode</b> ${this.view?.mode} · <b>paused</b> ${this.paused}`);
    if (this.session) lines.push(`<b>status</b> ${this.session.status} · threat ${this.session.threat.toFixed(2)} · extraction ${this.session.extractionUnlocked}`);
    lines.push('<hr>');
    for (const e of players) {
      const t = e.get('transform'), h = e.get('health'), ai = e.get('ai');
      if (!t || !h || !ai) continue;
      const aw = activeWeapon(e);
      lines.push(`${this.selected.has(e) ? '★' : ' '}${e.get('team').name}: hp ${Math.round(h.total)}/${Math.round(h.maxTotal)} · mor ${Math.round(ai.morale)} · sup ${Math.round(ai.suppression)} · ${aw ? aw.def.name + ' ' + aw.mag : '无'} · ${ai.state}`);
    }
    panel.innerHTML = lines.join('<br>');
  }
}
