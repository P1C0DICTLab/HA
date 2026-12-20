import { Campaign } from '../campaign/Campaign.js';
import { GameSession } from '../campaign/GameSession.js';
import { WorldView } from '../render/WorldView.js';
import { UI } from '../ui/UI.js';
import { Hud } from '../ui/Hud.js';
import { GameLoop } from './GameLoop.js';
import {
  issueMove, issueAttack, issueHold, issueCover, issueSuppress,
  issueRetreat, issueExtract, issueFocus, requestArtillery, cancelSquadQueue
} from '../sim/command/SquadCommand.js';
import { startReload, switchWeapon } from '../sim/systems/CombatSystem.js';
import { startTreatment } from '../sim/systems/MedicalSystem.js';
import { throwExplosive } from '../sim/systems/ProjectileSystem.js';
import { spawnClone, spawnEnemy } from '../sim/EntityFactory.js';
import { finishMission } from '../sim/systems/MissionSystem.js';
import { activeWeapon } from '../sim/components/index.js';
import { canSeeEntity } from '../sim/systems/PerceptionSystem.js';
import { clamp } from '../core/math.js';
import { keybindsFor } from './Keybinds.js';
import { AudioManager } from '../audio/AudioManager.js';

const DATA_FILES = ['sim', 'units', 'weapons', 'ammo', 'explosives', 'medical', 'ai', 'mapgen', 'factions', 'barks', 'missions', 'economy', 'kits', 'about'];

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
    this.directAiming = false;
    this.directStance = 'stand';
    this.directPitch = 0.14;
    this.ending = false;
    this.debug = false;
    this._fps = [];
    this._lastFrame = performance.now();
    this._qualityAt = 0;
    this._qualityCooldown = 0;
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
    this.keybinds = keybindsFor(this.campaign.state.settings);
    this.audio = await new AudioManager(this.campaign.state.settings?.audio || {}).boot();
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
    this.fatal = false;
    const econ = this.data.economy;
    const count = deployment?.squads?.reduce((n, sq) => n + (sq.units?.length || 0), 0) || 0;
    const cost = (econ.airdropBase || 0) + (econ.airdropPerPerson || 0) * count;
    if (this.campaign.state.money < cost) {
      this.ui.toast(`空投费用不足：需要 ₡${cost}`, 'bad');
      return false;
    }
    this.campaign.state.money -= cost;
    this.campaign.save();
    this.cleanupMission();
    this.ui.clear();
    try {
      this.session = new GameSession({ data: this.data, mission, deployment, campaign: this.campaign });
    } catch (e) {
      this.fatal(e);
      return;
    }
    this.world = this.session.world;
    this.world.session.deploymentCost = cost;
    this.selected = new Set(this.world.queryTeam('player'));
    this.view = new WorldView(document.getElementById('game-canvas'), this.world, this.data);
    this.applyQualityPreference();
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
    this.audio?.playMusic('mission');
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
    this.adaptQuality(dt);
  }

  /** 根据实际帧率自动降级/恢复画质，避免第二、三张大地图被填充率拖死。 */
  adaptQuality(dt) {
    if (!this.view) return;
    if ((this.campaign?.state?.settings?.quality || 'auto') !== 'auto') return;
    const now = performance.now() / 1000;
    if (this._qualityCooldown > 0) { this._qualityCooldown -= dt; return; }
    if (now - this._qualityAt < 3) return;
    const fps = this.loop?.fps || (this._fps.length ? this._fps.reduce((a, b) => a + b, 0) / this._fps.length : 0);
    if (!fps || fps > 200) return;
    this._qualityAt = now;
    const level = this.view.quality;
    if (fps < 24 && level !== 'low') {
      this.view.setQuality('low');
      this._qualityCooldown = 6;
      this.ui?.toast?.('帧率偏低：已自动降低画质', 'warn');
    } else if (fps < 45 && level === 'high') {
      this.view.setQuality('medium');
      this._qualityCooldown = 6;
    } else if (fps > 55 && level === 'low') {
      this.view.setQuality('medium');
      this._qualityCooldown = 8;
    } else if (fps > 70 && level === 'medium') {
      this.view.setQuality('high');
      this._qualityCooldown = 10;
    }
  }

  applyQualityPreference() {
    if (!this.view) return;
    const pref = this.campaign?.state?.settings?.quality || 'auto';
    this._qualityAt = performance.now() / 1000;
    this._qualityCooldown = 0;
    if (pref !== 'auto') this.view.setQuality(pref);
  }

  cleanupMission() {
    if (this.loop) { this.loop.stop(); this.loop = null; }
    this.audio?.playMusic('menu');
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
      this.campaign.returnMissionKits(result);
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

  refreshKeybinds() {
    this.keybinds = keybindsFor(this.campaign.state.settings);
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
    window.addEventListener('mouseup', () => { this._panStart = null; });
    canvas.addEventListener('contextmenu', (ev) => this.onContextMenu(ev));
    canvas.addEventListener('wheel', (ev) => this.onWheel(ev), { passive: false });
    window.addEventListener('keydown', (ev) => this.onKeyDown(ev));
    window.addEventListener('keydown', (ev) => {
      if (ev.key === '`' || ev.key === '~') {
        ev.preventDefault();
        ev.stopPropagation();
        this.toggleDevConsole();
      }
      // F3 在任何界面都可用：主菜单、部署、任务内都能查看性能。
      if (ev.key === 'F3') {
        ev.preventDefault();
        ev.stopPropagation();
        this.toggleDebug();
      }
    }, true);
    window.addEventListener('keyup', (ev) => { this.keys[ev.key.toLowerCase()] = false; });
    window.addEventListener('pointerdown', (ev) => {
      this.audio?.unlock();
      if (ev.target?.closest?.('button, .btn')) this.audio?.playSfx('ui-click');
    }, { capture: true });
    window.addEventListener('blur', () => { this.keys = {}; this._panStart = null; });
    window.addEventListener('resize', () => {
      if (this.view) this.view.resize(canvas.clientWidth, canvas.clientHeight);
    });
    // 指针锁可能被浏览器策略或用户切换窗口释放；直接控制不应因此突然退出。

  }

  selectedUnits() {
    return [...this.selected].filter(e => e.alive && e.isPlayer() && e.get('unit'));
  }

  onMouseDown(ev) {
    if (!this.session) return;
    if (this.view?.mode === 'direct') {
      const canvasEl = document.getElementById('game-canvas');
      if (!document.pointerLockElement) { try { canvasEl.requestPointerLock(); } catch {} }
      if (ev.button === 0 && this.directUnit) {
        const ai = this.directUnit.get('ai');
        const canvas = document.getElementById('game-canvas');
        const picked = this.view.pickEntity(canvas.clientWidth / 2, canvas.clientHeight / 2, { includeEnemies: true, threshold: 90 });
        const valid = picked && picked.get('health')
          && picked.get('team')?.faction !== this.directUnit.get('team').faction
          && canSeeEntity(this.world, this.directUnit, picked);
        ai.targetId = valid ? picked.id : null;
        ai.targetPos = valid ? { x: picked.get('transform').x, z: picked.get('transform').z } : null;
        this.directFiring = true;
        ai.forceFire = true;
      }
      if (ev.button === 2) { ev.preventDefault(); this.directAiming = true; if (this.view) this.view.directAiming = true; document.getElementById('crosshair')?.classList.add('aiming'); }
      return;
    }
    if (this.view?.mode === '3d') {
      if (ev.button === 1) { ev.preventDefault(); this._panStart = { x: ev.clientX, y: ev.clientY }; }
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
      // 指针锁不可用时，按住右键也能瞄准。
      if (this.directUnit && (document.pointerLockElement || this.directAiming)) {
        this.directUnit.get('transform').yaw -= ev.movementX * 0.0023;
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
    canvas.classList.toggle('cursor-pointer', !!ent);
    canvas.classList.toggle('cursor-crosshair', !ent && !!this.armedCommand);
  }

  onMouseUp(ev) {
    if (!this.session) return;
    if (this.view?.mode === 'direct') {
      const canvasEl = document.getElementById('game-canvas');
      if (!document.pointerLockElement) { try { canvasEl.requestPointerLock(); } catch {} }
      if (ev.button === 0 && this.directUnit) { this.directFiring = false; this.directUnit.get('ai').forceFire = false; }
      if (ev.button === 2) { this.directAiming = false; if (this.view) this.view.directAiming = false; document.getElementById('crosshair')?.classList.remove('aiming'); }
      return;
    }
    if (ev.button === 1) { this._panStart = null; return; }
    if (ev.button === 0 && this.selectionBox?.active) this.finishSelection(ev);
  }

  onContextMenu(ev) {
    ev.preventDefault();
    if (!this.session || this.view?.mode === 'direct' || this.view?.mode === '3d') return;
    if (this.armedCommand) { this.armedCommand = null; this.updateHint(); return; }
    const units = this.selectedUnits();
    if (!units.length) return;
    const enemy = this.view.pickEntity(ev.clientX, ev.clientY, { includeEnemies: true, threshold: 34 });
    if (enemy) {
      const ok = issueAttack(this.world, units, enemy.id);
      this.ui.toast(ok ? `攻击：${enemy.get('team').name}` : '指令被拒绝：检查通讯链路', ok ? 'info' : 'bad');
      return;
    }
    const ground = this.view.screenToGround(ev.clientX, ev.clientY);
    if (!ground) return;
    const type = ev.ctrlKey ? 'attackMove' : 'move';
    const ok = issueMove(this.world, units, ground.x, ground.z, type);
    if (!ok) this.ui.toast('指令被拒绝：检查通讯链路', 'bad');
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
    const binds = this.keybinds || keybindsFor(this.campaign?.state?.settings);
    if ((ev.ctrlKey || ev.metaKey) && k === 'a') {
      ev.preventDefault();
      this.selectAll();
      return;
    }
    if (!(ev.ctrlKey || ev.metaKey) && ['w', 'a', 's', 'd', '[', ']', 'shift'].includes(k)) this.keys[k] = true;
    if (this.view?.mode === 'direct' && ['arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) {
      ev.preventDefault();
      this.keys[k] = true;
      return;
    }
    if (k === 'shift' && this.view?.mode === 'direct' && !ev.repeat) {
      ev.preventDefault();
      this.cycleDirectStance();
      return;
    }
    if (k === binds.pause) { ev.preventDefault(); this.togglePause(); return; }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (this.view?.mode === 'direct') this.exitDirectControl();
      else this.togglePause();
      return;
    }
    if (k === binds.view) { this.toggleViewMode(); return; }
    if (this.view?.mode === '3d') {
      if (ev.key !== 'F3' && !['tab', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].includes(k)) {
        if (!this._3dHintAt || performance.now() - this._3dHintAt > 1600) {
          this._3dHintAt = performance.now();
          this.ui.toast('3D 观察模式：只能观察，按 B 返回战术视角', 'warn');
        }
        return;
      }
    }
    if (k === binds.direct) {
      if (this.view?.mode === 'direct') this.exitDirectControl();
      else this.enterDirectControl();
      return;
    }
    if (k === binds.focus) { this.focusSelected(); return; }
    if (k === binds.move) { this.armCommand('move'); return; }
    if (k === binds.attackMove) { this.armCommand('attackMove'); return; }
    if (k === binds.stop || k === 'backspace') { ev.preventDefault(); this.stopSelected(); return; }
    if (k === binds.hold) { this.holdSelected(); return; }
    if (k === binds.cover) { this.coverSelected(); return; }
    if (k === binds.suppress) { this.armCommand('suppress'); return; }
    if (k === binds.retreat) { this.retreatSelected(); return; }
    if (k === binds.extract) { this.extractSelected(); return; }
    if (k === binds.reload) { this.reloadSelected(); return; }
    if (k === binds.artillery) { this.armCommand('artillery'); return; }
    if (k === binds.grenade) {
      if (this.view?.mode === 'direct' && this.directUnit) this.directGrenade();
      else this.ui.toast('投掷由 AI 自动决策；接管单位后可手动投掷', 'warn');
      return;
    }
    if (k === binds.reinforce) { this.reinforce(); return; }
    if (k === binds.split) { this.splitSquad(); return; }
    if (k === binds.merge) { this.mergeSquads(); return; }
    if (k === binds.cycle) { ev.preventDefault(); this.cycleUnit(ev.shiftKey ? -1 : 1); return; }
    if (k === binds.selectAll) { ev.preventDefault(); this.selectAll(); return; }
    if (k >= '1' && k <= '9') { this.selectSquadIndex(parseInt(k, 10)); return; }
    if (ev.key === 'F3') { ev.preventDefault(); this.toggleDebug(); }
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
      cam.pan((-r.x * dx + f.x * dy) * wpp * 1.4, (-r.z * dx + f.z * dy) * wpp * 1.4);
    } else if (this.view.mode === '3d') {
      const c = this.view.orbit;
      const f = c.getForward(), r = c.getRight();
      const factor = c.radius * 0.0022;
      c.pan(-r.x * dx * factor - f.x * dy * factor, -r.z * dx * factor - f.z * dy * factor);
    }
  }

  // ---------------------------------------------------------------- commands
  armCommand(cmd) {
    if (this.view?.mode === '3d') { this.ui.toast('3D 观察模式不能下达指挥', 'warn'); return; }
    if (!this.selectedUnits().length) { this.ui.toast('先选择单位', 'warn'); return; }
    this.armedCommand = cmd;
    this.updateHint();
    this.ui.toast({
      move: '选择地面位置移动', attackMove: '选择地面位置攻击移动',
      attack: '选择敌方单位攻击', focus: '选择敌方单位集火',
      suppress: '选择敌方单位压制', artillery: '选择炮击坐标'
    }[cmd] || '选择目标', 'info');
  }

  executeArmed(ev) {
    if (this.view?.mode === '3d') { this.armedCommand = null; this.updateHint(); return; }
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
      if (!ok) this.ui.toast('指令被拒绝：检查通讯链路', 'bad');
      return;
    }
    const ground = this.view.screenToGround(ev.clientX, ev.clientY);
    if (!ground) return;
    if (cmd === 'move') {
      if (!issueMove(this.world, units, ground.x, ground.z, 'move')) this.ui.toast('指令被拒绝：检查通讯链路', 'bad');
    } else if (cmd === 'attackMove') {
      if (!issueMove(this.world, units, ground.x, ground.z, 'attackMove')) this.ui.toast('指令被拒绝：检查通讯链路', 'bad');
    } else if (cmd === 'artillery') {
      requestArtillery(this.world, ground.x, ground.z);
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
    for (const sid of squads) { this.world.squadOrders.delete(sid); cancelSquadQueue(this.world, sid); }
    this.ui.toast('停止', 'info');
  }

  holdSelected() {
    const ok = issueHold(this.world, this.selectedUnits());
    this.ui.toast(ok ? '坚守' : '指令被拒绝：检查通讯链路', ok ? 'info' : 'bad');
  }

  coverSelected() {
    const ok = issueCover(this.world, this.selectedUnits());
    this.ui.toast(ok ? '寻找掩体' : '指令被拒绝：检查通讯链路', ok ? 'info' : 'bad');
  }

  retreatSelected() {
    const ok = issueRetreat(this.world, this.selectedUnits());
    this.ui.toast(ok ? '后撤' : '指令被拒绝：检查通讯链路', ok ? 'info' : 'bad');
  }

  extractSelected() {
    const s = this.session;
    if (!s?.extractionUnlocked) { this.ui.toast('撤离点尚未激活：先完成目标', 'warn'); return; }
    const ok = issueExtract(this.world, this.selectedUnits());
    this.ui.toast(ok ? '前往撤离点' : '指令被拒绝：检查通讯链路', ok ? 'good' : 'bad');
  }

  reloadSelected() {
    if (this.view?.mode !== 'direct' || !this.directUnit) {
      this.ui.toast('装填由 AI 自动处理；接管单位后可手动装填', 'warn');
      return;
    }
    const ok = startReload(this.world, this.directUnit);
    this.ui.toast(ok ? '装填中' : '无需装填或没有备弹', ok ? 'info' : 'warn');
  }

  splitSquad() {
    const selected = this.selectedUnits();
    if (!selected.length) { this.ui.toast('先选择要拆分的成员', 'warn'); return false; }
    const groups = new Map();
    for (const e of selected) {
      const sid = e.get('team')?.squadId;
      if (!groups.has(sid)) groups.set(sid, []);
      groups.get(sid).push(e);
    }
    let oldId = null, members = null;
    for (const [sid, list] of groups) {
      const total = this.world.querySquad(sid, 'player').length;
      if (total >= 2 && list.length < total) { oldId = sid; members = list; break; }
    }
    if (!oldId) {
      for (const [sid, list] of groups) {
        const total = this.world.querySquad(sid, 'player');
        if (total.length >= 2) { oldId = sid; members = total.slice(0, Math.ceil(total.length / 2)); break; }
      }
    }
    if (!oldId || !members?.length) { this.ui.toast('至少需要 2 名成员才能拆分', 'warn'); return false; }
    const newId = this.nextSquadId();
    const oldCaptainId = this.world.squadCaptains.get(oldId);
    for (const e of members) this.moveSquadEntity(e, newId);
    this.world.squadOrders.delete(newId);
    cancelSquadQueue(this.world, newId);
    this.world.squadCaptains.set(newId, this.pickCaptain(members).id);
    if (oldCaptainId && members.some(e => e.id === oldCaptainId)) this.world.squadCaptains.delete(oldId);
    const remaining = this.world.querySquad(oldId, 'player');
    if (remaining.length) this.world.squadCaptains.set(oldId, this.pickCaptain(remaining).id);
    this.selected = new Set(members);
    this.view?.setSelection(this.selected);
    this.ui.toast(`已拆分：小队 ${oldId} / 小队 ${newId}`, 'good');
    this.hud?.refreshUnitPanel();
    return true;
  }

  mergeSquads() {
    const selected = this.selectedUnits();
    if (!selected.length) { this.ui.toast('先选择要合并的成员', 'warn'); return false; }
    const ids = [...new Set(selected.map(e => e.get('team')?.squadId))];
    if (ids.length < 2) { this.ui.toast('至少选择两个小队', 'warn'); return false; }
    const targetId = ids[0];
    const moved = [];
    for (const sid of ids.slice(1)) {
      for (const e of this.world.querySquad(sid, 'player')) {
        this.moveSquadEntity(e, targetId);
        moved.push(e);
      }
      this.world.squadOrders.delete(sid);
      cancelSquadQueue(this.world, sid);
      this.world.squadCaptains.delete(sid);
    }
    const all = this.world.querySquad(targetId, 'player');
    this.world.squadCaptains.set(targetId, this.pickCaptain(all).id);
    this.selected = new Set(all);
    this.view?.setSelection(this.selected);
    this.ui.toast(`已合并 ${ids.length} 支小队 → 小队 ${targetId}`, 'good');
    this.hud?.refreshUnitPanel();
    return true;
  }

  nextSquadId() {
    const used = new Set(this.world.queryTeam('player').map(e => e.get('team')?.squadId));
    let i = 1;
    while (used.has('S' + i)) i++;
    return 'S' + i;
  }

  pickCaptain(members) {
    return members.find(e => e.get('unit')?.def?.role === 'commander' && !e.get('health')?.downed)
      || members.find(e => e.get('unit')?.def?.comms?.receiver && !e.get('health')?.downed)
      || members.find(e => !e.get('health')?.downed)
      || members[0];
  }

  moveSquadEntity(entity, squadId) {
    const team = entity.get('team');
    const ai = entity.get('ai');
    if (team) team.squadId = squadId;
    if (ai) {
      ai.squadId = squadId;
      ai.order = null;
      ai.orderType = null;
      ai.autonomous = false;
    }
  }

  reinforce() {
    const s = this.session?.session;
    if (!s || s.status !== 'active') return false;
    if (!s.reserve?.length) { this.ui.toast('没有可用的预备队', 'warn'); return false; }
    const size = this.data.economy.squadSize + (this.campaign.upgrades.squad || 0);
    const ids = s.reserve.slice(0, size);
    const econ = this.data.economy;
    const cost = (econ.airdropBase || 0) + (econ.airdropPerPerson || 0) * ids.length;
    if (this.campaign.state.money < cost) { this.ui.toast(`增援空投费用不足：需要 ₡${cost}`, 'bad'); return false; }
    this.campaign.state.money -= cost;
    this.campaign.save();
    const sid = 'R' + (s.nextReinforceSquad = (s.nextReinforceSquad || 0) + 1);
    const center = s.insertionPoint;
    let first = null;
    ids.forEach((rid, i) => {
      const clone = this.campaign.getClone(rid);
      if (!clone) return;
      const ang = (i / Math.max(1, ids.length)) * Math.PI * 2;
      const r = 5 + Math.sqrt(i) * 2.2;
      let x = center.x + Math.cos(ang) * r;
      let z = center.z + Math.sin(ang) * r;
      if (this.world.mapService.isBlocked(x, z) || this.world.mapService.isDeepWater(x, z)) {
        const open = this.world.pathService.findNearbyOpen(x, z, 12);
        x = open.x; z = open.z;
      }
      const e = spawnClone(this.world, {
        id: 'P-' + clone.id,
        rosterId: clone.id,
        type: clone.type,
        squadId: sid,
        x, z,
        loadout: clone.equipment,
        xp: clone.xp,
        rank: clone.rank,
        wounds: clone.wounds
      });
      s.playerUnitIds.add(e.id);
      if (!first) first = e;
    });
    s.reserve = s.reserve.filter(id => !ids.includes(id));
    if (first) {
      this.world.squadCaptains.set(sid, first.id);
      this.selected = new Set([first]);
      this.view?.setSelection(this.selected);
    }
    this.ui.toast(`增援抵达：${ids.length} 人 · 费用 ₡${cost}`, 'good');
    this.world.notify(`增援小队 ${sid} 已空投`, 'good');
    this.hud?.refreshUnitPanel();
    return true;
  }

  throwGrenadeAt(x, z) {
    if (this.view?.mode !== 'direct' || !this.directUnit) {
      this.ui.toast('投掷由 AI 自动决策；接管单位后可手动投掷', 'warn');
      return false;
    }
    const e = this.directUnit;
    const inv = e.get('inventory');
    if (!inv) return false;
    const item = ['进攻手榴弹', '防御手榴弹', '燃烧瓶', 'FCG-emp', '炸药块'].find(k => (inv.items[k] || 0) > 0);
    if (!item) { this.ui.toast('没有可投掷的爆炸物', 'warn'); return false; }
    const r = throwExplosive(this.world, e, item, x, z);
    this.ui.toast(r.ok ? `投掷 ${item}` : (r.reason || '投掷失败'), r.ok ? 'info' : 'warn');
    return r.ok;
  }

  directGrenade() {
    if (!this.directUnit || !this.view) return;
    const canvas = document.getElementById('game-canvas');
    const rect = canvas.getBoundingClientRect();
    const ground = this.view.screenToGround(rect.left + canvas.clientWidth / 2, rect.top + canvas.clientHeight / 2);
    if (ground) this.throwGrenadeAt(ground.x, ground.z);
  }

  useMedical(item) {
    if (this.view?.mode !== 'direct' || !this.directUnit) {
      this.ui.toast('医疗由 AI 自动决策；接管单位后可手动处理', 'warn');
      return;
    }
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
    if (this.view?.mode !== 'direct' || !this.directUnit) {
      this.ui.toast('换武器由 AI 自动决策；接管单位后可手动切换', 'warn');
      return;
    }
    const units = this.selectedUnits();
    if (units.length !== 1) return;
    if (switchWeapon(this.world, units[0], slot)) { this.ui.toast('切换武器', 'info'); this.hud?.refreshUnitPanel(); }
    else this.ui.toast('没有可用武器', 'warn');
  }

  // --------------------------------------------------------------- selection
  selectEntity(e, additive = false) {
    if (this.view?.mode === 'direct' && e !== this.directUnit) this.exitDirectControl(true);
    if (additive) {
      if (this.selected.has(e)) this.selected.delete(e); else this.selected.add(e);
    } else {
      this.selected.clear();
      this.selected.add(e);
    }
    if (this.view) this.view.setSelection(this.selected);
  }

  selectAll() {
    if (this.view?.mode === 'direct') this.exitDirectControl(true);
    this.selected = new Set(this.world.queryTeam('player'));
    this.view?.setSelection(this.selected);
  }

  selectSquadIndex(n) {
    if (this.view?.mode === 'direct') this.exitDirectControl(true);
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
    if (this.view?.mode === '3d') { this.ui.toast('3D 观察模式不能接管单位', 'warn'); return; }
    const units = this.selectedUnits();
    if (!units.length) { this.ui.toast('先选择要接管的单位', 'warn'); return; }
    const e = units[0];
    const sid = e.get('team')?.squadId;
    if (!this.world.squadHasLink(sid)) {
      this.ui.toast('该小队已失联，无法直接接管', 'bad');
      return;
    }
    this.directUnit = e;
    // 接管时只保留该单位，右侧面板才能显示医疗/武器等直接操作。
    this.selected.clear();
    this.selected.add(e);
    if (this.view) this.view.setSelection(this.selected);
    this.directPending = null;
    this.directDesiredSig = '';
    this.directStance = e.get('ai').stance || 'stand';
    this.directAiming = false;
    this.directPitch = 0.16;
    if (this.view) this.view.directPitch = 0.16;
    e.get('ai').directControl = true;
    e.get('ai').input = { x: 0, z: 0, sprint: false };
    this.view.setDirectUnit(e);
    this.armedCommand = null;
    this.updateHint();
    const c = document.getElementById('crosshair');
    if (c) c.classList.remove('hidden');
    try { document.getElementById('game-canvas').requestPointerLock(); } catch {}
    this.ui.toast(`已接管 ${e.get('team').name} · 直接链路就绪 · WASD/方向键移动 · 左键射击 · 右键瞄准 · Shift 姿态 · G 投掷 · V/Esc 退出`, 'good');
  }

  exitDirectControl(silent = false) {
    if (this.directUnit) {
      const ai = this.directUnit.get('ai');
      if (ai) { ai.directControl = false; ai.input = { x: 0, z: 0, sprint: false }; ai.forceFire = false; ai.trigger = false; }
      this.directFiring = false;
      this.directAiming = false;
      this.directPending = null;
      this.directDesiredSig = '';
      this.directUnit = null;
    }
    if (this.view && this.view.mode === 'direct') this.view.setDirectUnit(null);
    const c = document.getElementById('crosshair');
    if (c) { c.classList.add('hidden'); c.classList.remove('aiming'); }
    if (document.pointerLockElement) { try { document.exitPointerLock(); } catch {} }
    if (!silent) this.ui.toast('已退出直接控制', 'info');
    this.updateHint();
  }

  updateDirectControl(dt) {
    if (!this.directUnit || !this.view) return;
    if (!this.directUnit.alive || this.directUnit.get('health')?.downed) { this.exitDirectControl(); return; }
    if (!this.world.squadHasLink(this.directUnit.get('team')?.squadId)) {
      this.ui.toast('通讯中断，直接控制已释放', 'bad');
      this.exitDirectControl(true);
      return;
    }
    const ai = this.directUnit.get('ai');
    const fwd = ((this.keys.w || this.keys.arrowup) ? 1 : 0) - ((this.keys.s || this.keys.arrowdown) ? 1 : 0);
    // 第一人称相机朝 +Z 时，屏幕右侧是世界 -X；因此本地横移取反。
    const strafe = ((this.keys.a || this.keys.arrowleft) ? 1 : 0) - ((this.keys.d || this.keys.arrowright) ? 1 : 0);
    const canvas = document.getElementById('game-canvas');
    const rect = canvas.getBoundingClientRect();
    const picked = this.view.pickEntity(rect.left + canvas.clientWidth / 2, rect.top + canvas.clientHeight / 2, { includeEnemies: true, threshold: 90 });
    const tgt = picked && picked.get('health')
      && picked.get('team')?.faction !== this.directUnit.get('team').faction
      && canSeeEntity(this.world, this.directUnit, picked) ? picked : null;
    const desired = {
      x: strafe, z: fwd, sprint: this.directStance === 'run',
      stance: this.directStance,
      targetId: tgt?.id || null,
      targetPos: tgt ? { x: tgt.get('transform').x, z: tgt.get('transform').z } : null,
      fire: !!tgt && !!this.directFiring
    };
    const sig = `${desired.x},${desired.z},${desired.stance},${desired.targetId},${desired.fire}`;
    // 接管是近实时直连，不套用班组命令的 5–10s 延迟，否则瞄准和射击无法操作。
    const delay = 0.12;
    if (sig !== this.directDesiredSig) {
      this.directDesiredSig = sig;
      this.directPending = { ...desired, at: this.world.time + delay };
    }
    if (this.directPending && this.world.time >= this.directPending.at) {
      const d = this.directPending;
      ai.input = { x: d.x, z: d.z, sprint: d.sprint };
      ai.stance = d.stance;
      ai.targetId = d.targetId;
      ai.targetPos = d.targetPos;
      ai.trigger = d.fire;
      ai.forceFire = d.fire;
      this.directPending = null;
    }
  }

  cycleDirectStance() {
    if (!this.directUnit) return;
    const order = ['crouch', 'stand', 'run'];
    const idx = order.indexOf(this.directStance);
    this.directStance = order[(idx + 1) % order.length];
    this.directUnit.get('ai').stance = this.directStance;
    const label = { crouch: '下蹲', stand: '正常', run: '奔跑' }[this.directStance];
    this.updateHint();
    this.ui.toast(`姿态：${label}`, 'info');
  }

  // ------------------------------------------------------------- dev console
  toggleDevConsole(force = null) {
    const el = document.getElementById('dev-console');
    const input = document.getElementById('dev-input');
    if (!el) return;
    const show = force === null ? el.classList.contains('hidden') : force;
    el.classList.toggle('hidden', !show);
    if (show) {
      if (!this._devBound) {
        this._devBound = true;
        input.addEventListener('keydown', (ev) => {
          ev.stopPropagation();
          if (ev.key === 'Enter') {
            const cmd = input.value;
            input.value = '';
            this.devCommand(cmd);
          }
        });
      }
      setTimeout(() => input.focus(), 0);
    } else {
      input.blur();
    }
  }

  devLog(text, kind = '') {
    const log = document.getElementById('dev-log');
    if (!log) return;
    const line = document.createElement('div');
    line.className = kind;
    line.textContent = text;
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  }

  devCommand(raw) {
    const text = String(raw || '').trim();
    if (!text) return;
    this.devLog(`> ${text}`, 'cmd');
    const [cmd, ...args] = text.split(/\s+/);
    const w = this.world;
    const s = this.session?.session;
    try {
      switch (cmd.toLowerCase()) {
        case 'help':
          this.devLog('命令：money <n> · spawn <type> [n] · killall · win · lose · objective · end · tp <x> <z> · give <item> [n] · ammo <name> [n] · heal · god · time <s> · pause · stance <crouch|stand|run> · clear');
          this.devLog('单位类型：' + Object.keys(this.data.units).filter(k => this.data.units[k]?.kind).join(', '));
          break;
        case 'money':
          this.campaign.state.money = Math.max(0, Number(args[0] || 0));
          this.campaign.save();
          this.devLog(`资金 = ₡${this.campaign.state.money}`, 'ok');
          break;
        case 'spawn': {
          if (!w || !s) { this.devLog('当前不在任务中', 'err'); break; }
          const type = args[0];
          if (!this.data.units[type]) { this.devLog(`未知单位：${type}`, 'err'); break; }
          const n = Math.max(1, Math.min(20, Number(args[1] || 1)));
          const base = this.directUnit?.get('transform') || s.insertionPoint;
          for (let i = 0; i < n; i++) {
            const x = base.x + (Math.random() - 0.5) * 12;
            const z = base.z + (Math.random() - 0.5) * 12;
            const def = this.data.units[type];
            if (def.kind === 'clone' && def.cost) {
              spawnClone(w, { type, x, z, squadId: 'DEV', name: `调试-${type}` });
            } else {
              spawnEnemy(w, type, x, z, 'DEV');
            }
          }
          this.devLog(`生成 ${type} ×${n}`, 'ok');
          break;
        }
        case 'killall':
          if (!w) break;
          for (const e of w.aliveEnemies()) e.alive = false, w.remove(e.id);
          this.devLog('已清除所有敌军', 'ok');
          break;
        case 'objective':
          if (!s) break;
          for (const o of s.objectives) o.done = true;
          s.extractionUnlocked = true;
          this.devLog('所有目标已标记完成，撤离已激活', 'ok');
          break;
        case 'win':
          if (!s) break;
          for (const o of s.objectives) o.done = true;
          s.extractionUnlocked = true;
          this.devLog('目标完成；前往撤离点即可结算', 'ok');
          break;
        case 'lose':
          if (!s) break;
          finishMission(w, s, false, '开发者指令：任务失败');
          this.devLog('任务已判定失败', 'ok');
          break;
        case 'end':
          if (!s) break;
          for (const o of s.objectives) o.done = true;
          finishMission(w, s, true, '开发者指令：任务完成');
          this.devLog('任务已结算', 'ok');
          break;
        case 'tp': {
          if (!w) break;
          const x = Number(args[0]), z = Number(args[1]);
          if (!Number.isFinite(x) || !Number.isFinite(z)) { this.devLog('用法：tp <x> <z>', 'err'); break; }
          const units = this.selectedUnits().length ? this.selectedUnits() : (this.directUnit ? [this.directUnit] : []);
          for (const e of units) {
            const tr = e.get('transform');
            if (tr) { tr.x = x; tr.z = z; tr.y = w.mapService.getHeightAt(x, z); }
          }
          this.devLog(`传送 ${units.length} 个单位到 (${x}, ${z})`, 'ok');
          break;
        }
        case 'give': {
          if (!w) break;
          const item = args[0], n = Math.max(1, Number(args[1] || 1));
          const units = this.selectedUnits().length ? this.selectedUnits() : (this.directUnit ? [this.directUnit] : []);
          for (const e of units) {
            const inv = e.get('inventory');
            if (inv) inv.items[item] = (inv.items[item] || 0) + n;
          }
          this.devLog(`给予 ${item} ×${n}`, 'ok');
          break;
        }
        case 'ammo': {
          if (!w) break;
          const name = args[0], n = Math.max(1, Number(args[1] || 30));
          const units = this.selectedUnits().length ? this.selectedUnits() : (this.directUnit ? [this.directUnit] : []);
          for (const e of units) {
            const inv = e.get('inventory');
            if (inv) inv.ammo[name] = (inv.ammo[name] || 0) + n;
          }
          this.devLog(`给予弹药 ${name} ×${n}`, 'ok');
          break;
        }
        case 'heal': {
          if (!w) break;
          const units = this.selectedUnits().length ? this.selectedUnits() : (this.directUnit ? [this.directUnit] : []);
          for (const e of units) {
            const h = e.get('health'), med = e.get('medical');
            if (h) { for (const p of Object.values(h.parts)) { p.hp = p.max; p.disabled = false; } h.total = h.maxTotal; h.downed = false; }
            if (med) { med.BL = med.B; med.PBC = 1; med.PO = med.B; med.pain = 0; med.wounds = []; med.canFight = true; med.downed = false; }
          }
          this.devLog('已治疗选中单位', 'ok');
          break;
        }
        case 'god':
          if (!w) break;
          w.god = !w.god;
          this.devLog(`无敌模式：${w.god ? '开' : '关'}`, 'ok');
          break;
        case 'time':
          if (!s) break;
          s.elapsed = Math.max(0, Number(args[0] || 0));
          if (w) w.time = s.elapsed;
          this.devLog(`任务时间 = ${s.elapsed}s`, 'ok');
          break;
        case 'pause':
          this.togglePause();
          this.devLog('切换暂停', 'ok');
          break;
        case 'stance': {
          const stance = args[0];
          if (this.directUnit && ['crouch', 'stand', 'run'].includes(stance)) {
            this.directStance = stance;
            this.directUnit.get('ai').stance = stance;
            this.devLog(`姿态 = ${stance}`, 'ok');
          } else this.devLog('需要接管单位，且姿态为 crouch/stand/run', 'err');
          break;
        }
        case 'clear':
          document.getElementById('dev-log').innerHTML = '';
          break;
        case 'close':
          this.toggleDevConsole(false);
          break;
        default:
          this.devLog(`未知命令：${cmd}（输入 help）`, 'err');
      }
    } catch (e) {
      this.devLog(`执行失败：${e.message}`, 'err');
    }
  }

  // ------------------------------------------------------------------ misc
  toggleViewMode() {
    if (!this.view) return;
    if (this.view.mode === 'direct') { this.exitDirectControl(); return; }
    const next = this.view.mode === 'rts' ? '3d' : 'rts';
    this.view.setMode(next);
    if (next === '3d') this.view.orbit.setTarget(this.view.rts.target.x, this.view.rts.target.z, this.view.map.getHeightAt(this.view.rts.target.x, this.view.rts.target.z) + 2);
    document.getElementById('hud')?.classList.toggle('view-3d', next === '3d');
    this.ui.toast(next === '3d' ? '3D 观察视角（仅观察）' : '2.5D 战术视角', 'info');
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
          B 切换视角 · V 接管单位 · P 暂停 · F3 调试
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
            B 切换 2.5D/3D（3D 仅观察）；V 接管单个单位（WASD 移动，鼠标瞄准，左键射击，右键瞄准，Shift 切换姿态）。<br>
            C 找掩体 · X 压制 · H 坚守 · Y 撤退 · E 前往撤离点 · T 炮击。<br>
            装填、医疗、换武器、投掷由 AI 自动决策；接管时可在右侧面板或按 R/G 手动操作。<br>
            没有 IRI-4 时指令仍会生效，但链路延迟约 5–10 秒。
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
      const stance = { crouch: '下蹲', stand: '正常', run: '奔跑' }[this.directStance] || '正常';
      el.textContent = `第一人称接管 · ${stance} · WASD 移动 · 右键瞄准 · 左键射击 · Shift 姿态 · R 装填 · G 投掷 · V/Esc 退出`;
      el.style.color = '';
      return;
    }
    if (this.armedCommand) {
      el.textContent = {
        move: '移动：点击地面', attackMove: '攻击移动：点击地面',
        attack: '攻击：点击敌人', focus: '集火：点击敌人',
        suppress: '压制：点击敌人', artillery: '炮击：点击坐标（8 秒后弹着）'
      }[this.armedCommand] || '选择目标';
      el.style.color = 'var(--amber)';
      return;
    }
    if (this.view?.mode === '3d') {
      el.textContent = '3D 观察模式：左键拖动旋转 · 滚轮缩放 · 中键平移 · B 返回战术视角';
      el.style.color = 'var(--amber)';
      return;
    }
    el.textContent = '左键框选 · 右键移动/攻击 · 中键或 WASD 平移 · [ ] 旋转 · Q/Ctrl+A 全选 · B 切换视角 · V 接管';
    el.style.color = '';
  }

  toggleDebug() {
    this.debug = !this.debug;
    const panel = document.getElementById('debug-panel');
    if (panel) panel.classList.toggle('hidden', !this.debug);
    this.updateDebug();
  }

  updateDebug() {
    const panel = document.getElementById('debug-panel');
    if (!panel || !this.debug) return;
    const fps = this.loop?.fps || (this._fps.length ? this._fps.reduce((a, b) => a + b, 0) / this._fps.length : 0);
    const lines = [];
    lines.push(`<b>FPS</b> ${fps.toFixed(1)} · <b>TPS</b> ${(this.loop?.tps || 0).toFixed(1)} · <b>丢弃 tick</b> ${this.loop?.droppedTicks || 0}`);
    lines.push(`<b>界面</b> ${this.session ? '任务' : (this.ui?.current ? '菜单/部署' : '启动中')} · <b>画质</b> ${this.view?.quality || '-'} · <b>debug</b> F3`);
    if (!this.world) {
      lines.push(`<b>资金</b> ₡${this.campaign?.money ?? 0} · <b>兵营</b> ${this.campaign?.roster?.length ?? 0} 人`);
      panel.innerHTML = lines.join('<br>');
      return;
    }
    const players = this.world.queryTeam('player');
    const enemies = this.world.aliveEnemies();
    const sel = this.selectedUnits();
    lines.push(`<b>tick</b> ${this.world.tick} · t=${this.world.time.toFixed(2)}`);
    lines.push(`<b>entities</b> ${this.world.entities.size} · P ${players.length} · E ${enemies.length}`);
    lines.push(`<b>dataLine</b> ${this.world.dataLine.length} · rays ${this.world.activeRays.length} · fx ${this.world.effects.length} · proj ${this.world.projectiles.length}`);
    lines.push(`<b>selected</b> ${sel.length} · <b>mode</b> ${this.view?.mode} · <b>paused</b> ${this.paused}`);
    if (this.session) lines.push(`<b>status</b> ${this.session.status} · threat ${this.session.threat.toFixed(2)} · extraction ${this.session.extractionUnlocked}`);
    const perf = [...(this.world.perfStats?.values?.() || [])]
      .map(r => ({ ...r, avg: r.samples.length ? r.samples.reduce((a, b) => a + b, 0) / r.samples.length : 0 }))
      .sort((a, b) => b.avg - a.avg)
      .slice(0, 10);
    lines.push('<hr><b>世界循环 Top 10（ms）</b>');
    if (perf.length) {
      for (const r of perf) lines.push(`${r.name} · 平均 ${r.avg.toFixed(3)} · 最小 ${r.min.toFixed(3)} · 最大 ${r.max.toFixed(3)} · 上次 ${r.last.toFixed(3)} · n=${r.count}`);
    } else {
      lines.push('尚无采样');
    }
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
