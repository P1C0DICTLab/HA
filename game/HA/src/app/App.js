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
import { spawnClone, spawnEnemy, spawnZone } from '../sim/EntityFactory.js';
import { finishMission } from '../sim/systems/MissionSystem.js';
import { activeWeapon } from '../sim/components/index.js';
import { canSeeEntity } from '../sim/systems/PerceptionSystem.js';
import { clamp, normAngle, yawTo } from '../core/math.js';
import { KEYBIND_DEFS, keybindsFor, keyLabel, normalizeKey } from './Keybinds.js';
import { AudioManager, SfxRouter } from '../audio/AudioManager.js';

const DATA_FILES = ['sim', 'units', 'weapons', 'ammo', 'explosives', 'medical', 'ai', 'mapgen', 'factions', 'barks', 'missions', 'economy', 'kits', 'about'];
const DATA_LABELS = {
  sim: '战术参数', units: '单位档案', weapons: '武器数据', ammo: '弹药数据',
  explosives: '爆炸物', medical: '医疗资料', ai: 'AI 参数', mapgen: '地形生成',
  factions: '阵营资料', barks: '语音台词', missions: '行动档案', economy: '经济与升级',
  kits: '套装模板', about: '版本信息'
};
const LOAD_STEPS = DATA_FILES.length + 4;
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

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
    this.leftMode = 'move';
    this.keys = {};
    this.selectionBox = null;
    this._panStart = null;
    this.hovered = null;
    this.directUnit = null;
    this.directFiring = false;
    this.directFireLatchUntil = 0;
    this.directAiming = false;
    this.mouse = null;
    this.directStance = 'stand';
    this.directPitch = 0.14;
    this.ending = false;
    this.debug = false;
    this._fps = [];
    this._lastFrame = performance.now();
    this._qualityAt = 0;
    this._qualityCooldown = 0;
    this._handlersBound = false;
    this.keyCapture = null;
    this.missionCampaign = null;
    this.sfxRouter = null;
  }

  /** 当前界面/任务实际操作的战役：任务期间使用任务战役，沙盒部署期间使用沙盒战役。 */
  currentCampaign() {
    return this.missionCampaign || this.ui?.campaign || this.campaign;
  }

  async boot() {
    this.setLoading(0, LOAD_STEPS, '正在启动战术终端', '正在连接本地数据…');
    try {
      this.data = await this.loadData((done, total, name) => {
        this.setLoading(done, LOAD_STEPS, `正在加载${DATA_LABELS[name] || name}`,
          `data/${name}.json · 已加载 ${Math.round(done / total * 100)}%`);
      });
    } catch (e) {
      this.fatal(e);
      return;
    }
    this.setLoading(DATA_FILES.length + 1, LOAD_STEPS, '正在建立战役档案', '读取兵营、仓库与行动记录…');
    this.campaign = new Campaign(this.data, typeof localStorage !== 'undefined' ? localStorage : null);
    this.keybinds = keybindsFor(this.campaign.state.settings);
    this.setLoading(DATA_FILES.length + 2, LOAD_STEPS, '正在准备音频', '读取音频清单…');
    this.audio = await new AudioManager(this.campaign.state.settings?.audio || {}).boot();
    this.setLoading(DATA_FILES.length + 3, LOAD_STEPS, '正在构建战术界面', '生成主菜单与操作终端…');
    this.ui = new UI(this);
    this.campaign.onSaveError = (e) => this.ui?.toast?.(`存档写入失败：${e?.message || e}`, 'bad');
    this.ui.showMainMenu();
    this.bindGlobal();
    this.finishLoading();
    setInterval(() => this.updateDebug(), 500);
  }

  setLoading(step, total, label, hint) {
    const fill = document.getElementById('loading-fill');
    const stepEl = document.getElementById('loading-step');
    const countEl = document.getElementById('loading-count');
    const hintEl = document.getElementById('loading-hint');
    const pct = total > 0 ? Math.max(0, Math.min(100, step / total * 100)) : 0;
    if (fill) fill.style.width = `${pct}%`;
    if (stepEl) stepEl.textContent = label || '正在加载';
    if (countEl) countEl.textContent = `${step} / ${total}`;
    if (hintEl) hintEl.textContent = hint || '';
  }

  finishLoading() {
    this.setLoading(LOAD_STEPS, LOAD_STEPS, '加载完成', '正在进入伊利卡拉…');
    const el = document.getElementById('loading-screen');
    if (!el) return;
    setTimeout(() => el.classList.add('done'), 160);
    setTimeout(() => el.remove(), 700);
  }

  async loadData(onProgress) {
    const results = new Array(DATA_FILES.length);
    let done = 0;
    await Promise.all(DATA_FILES.map(async (name, index) => {
      const res = await fetch(`data/${name}.json`, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`加载 data/${name}.json 失败 (${res.status})`);
      results[index] = [name, await res.json()];
      done++;
      onProgress?.(done, DATA_FILES.length, name);
    }));
    return Object.fromEntries(results);
  }

  fatal(err) {
    console.error(err);
    document.body.innerHTML = `<div class="screen"><div class="screen-inner"><div class="panel"><h1 class="red">启动失败</h1><pre class="small" style="white-space:pre-wrap;line-height:1.6">${String(err.stack || err)}</pre></div></div></div>`;
  }

  // ---------------------------------------------------------------- mission
  startMission(mission, deployment) {
    const campaign = deployment?.campaign || this.ui?.campaign || this.campaign;
    const sandbox = !!mission?.sandbox || !!campaign?.sandbox;
    const econ = this.data.economy;
    let tx = deployment?.tx;
    let quote = deployment?.quote;
    if (!sandbox && !tx) {
      const r = campaign.beginDeployment(deployment?.squads || [], mission, { buyShortages: !!deployment?.buyShortages });
      if (!r.ok) {
        this.ui.toast(r.reason || '部署失败', 'bad');
        return false;
      }
      tx = r.tx;
      quote = r.quote;
    }
    this.cleanupMission();
    this.ui.clear();
    try {
      this.session = new GameSession({ data: this.data, mission, deployment, campaign });
    } catch (e) {
      console.error(e);
      try { campaign.rollbackDeployment?.(tx); } catch {}
      this.ui.toast(`任务启动失败：${e?.message || e}`, 'bad');
      try {
        if (this.ui?.deployment) this.ui.renderDeployment();
        else this.ui?.showMainMenu?.();
      } catch {}
      return false;
    }
    const committed = campaign.commitDeployment?.(tx);
    if (committed && committed.ok === false) {
      this.ui.toast(`存档失败：${committed.reason || committed.error?.message || '未知错误'}`, 'warn');
    }
    this.missionCampaign = campaign;
    this.world = this.session.world;
    const cost = sandbox ? 0 : (tx?.quote?.airdropCost ?? quote?.airdropCost ?? 0);
    this.world.session.deploymentCost = cost;
    if (this.world.eventBus) {
      this.sfxRouter = new SfxRouter({
        play: (sfx) => { try { this.audio?.playSfx?.(sfx); } catch {} },
        listener: () => {
          const t = this.directUnit?.get?.('transform') || this.view?.rts?.target || null;
          return t && Number.isFinite(t.x) && Number.isFinite(t.z) ? { x: t.x, z: t.z } : null;
        }
      }).attach(this.world.eventBus);
    }
    this.selected = new Set(this.world.queryTeam('player'));
    this.view = new WorldView(document.getElementById('game-canvas'), this.world, this.data);
    this.view.setRenderResolution(campaign.state.settings?.renderResolution || '1080p');
    this.applyQualityPreference();
    this.view.showVision = campaign.state.settings?.showVision === true;
    this.view.setSelection(this.selected);
    this.hud = new Hud(this);
    this.paused = false;
    this.ending = false;
    this.armedCommand = null;
    this.leftMode = 'move';
    this.directUnit = null;
    this.focusWorld(this.session.insertionPoint.x, this.session.insertionPoint.z);
    this.world.eventBus.on('missionEnd', (result) => this.endMission(result));
    this.loop = new GameLoop({ fixedStep: 1 / this.data.sim.tickRate });
    this.loop.timeScale = 1;
    this.loop.onTick = (dt) => this.tick(dt);
    this.loop.onRender = () => this.render();
    this.loop.start();
    this.audio?.playMusic('mission');
    this.ui.toast(sandbox ? `沙盒开始：${mission.name}` : `任务开始：${mission.name}`, 'good');
    this.updateHint();
    this.hud?.refreshModes?.();
    this.hud?.refreshSpeed?.();
    return true;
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
    if ((this.currentCampaign()?.state?.settings?.quality || 'auto') !== 'auto') return;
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
    const pref = this.currentCampaign()?.state?.settings?.quality || 'auto';
    this._qualityAt = performance.now() / 1000;
    this._qualityCooldown = 0;
    if (pref !== 'auto') this.view.setQuality(pref);
  }

  cleanupMission() {
    this.sfxRouter?.detach();
    this.sfxRouter = null;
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
    this.leftMode = 'move';
    this.selectionBox = null;
    this.hideSelectionBox();
    this.missionCampaign = null;
  }

  endMission(result) {
    if (this.ending) return;
    this.ending = true;
    const campaign = this.missionCampaign || this.ui?.campaign || this.campaign;
    const sandbox = !!this.session?.mission?.sandbox || !!campaign?.sandbox;
    if (this.loop) this.loop.stop();
    if (!sandbox) {
      try {
        campaign.applyResult(result);
        campaign.returnMissionKits(result);
        campaign.save();
      } catch (e) { console.error(e); }
    }
    const r = result;
    this.cleanupMission();
    this.ui.showAfterAction(r, sandbox);
    this.ending = false;
  }

  abandonMission() {
    if (!this.session) return;
    this.ui.closeModal();
    this.paused = false;
    finishMission(this.world, this.session.session, false, '主动放弃任务');
  }

  refreshKeybinds() {
    this.keybinds = keybindsFor(this.currentCampaign().state.settings);
    this.hud?.refreshModes?.();
    this.hud?.refreshKeyLabels?.();
    if (this.session) this.updateHint();
  }

  beginKeyCapture(callback) {
    this.keyCapture = callback;
  }

  endKeyCapture() {
    this.keyCapture = null;
  }

  /** 松开按键时清除所有匹配的动作状态（含方向键别名）。 */
  releaseKey(ev) {
    const nk = normalizeKey(ev.key);
    this.keys[ev.key.toLowerCase()] = false;
    const binds = this.keybinds || {};
    for (const id of Object.keys(KEYBIND_DEFS)) {
      const def = KEYBIND_DEFS[id];
      if (normalizeKey(binds[id]) === nk || (def.altKeys || []).map(normalizeKey).includes(nk)) {
        this.keys[id] = false;
      }
    }
  }

  /** 是否有全屏界面或模态窗口占据输入焦点；此时战场快捷键不应响应。 */
  isUiBlocking() {
    if (this.ui?.root?.children?.length) return true;
    if (this.ui?.modalRoot?.children?.length) return true;
    return false;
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
    // 屏蔽浏览器原生右键菜单、拖拽与复制，避免玩家误操作离开战术界面。
    document.addEventListener('contextmenu', (ev) => ev.preventDefault(), true);
    document.addEventListener('dragstart', (ev) => {
      if (ev.target?.closest?.('.inv-slot, [draggable="true"]')) return;
      ev.preventDefault();
    }, true);
    document.addEventListener('selectstart', (ev) => {
      if (!ev.target?.closest?.('input, textarea')) ev.preventDefault();
    }, true);
    document.addEventListener('copy', (ev) => {
      if (!ev.target?.closest?.('input, textarea')) ev.preventDefault();
    }, true);
    window.addEventListener('keydown', (ev) => this.onKeyDown(ev));
    window.addEventListener('keydown', (ev) => {
      // 设置页面捕获新按键时，所有全局快捷键都必须让路。
      if (this.keyCapture) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        this.keyCapture(ev);
        return;
      }
      if (ev.key === '`' || ev.key === '~') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        this.toggleDevConsole();
      }
      // F4 在任何界面都打开反馈表单。
      if (ev.key === 'F4' && !ev.repeat) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        this.openFeedback();
      }
      // F1 视野锥在任何界面都可切换；任务内即时生效。
      if (ev.key === 'F1') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        this.toggleVision();
      }
      // F3 在任何界面都可用：主菜单、部署、任务内都能查看性能。
      if (ev.key === 'F3') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        this.toggleDebug();
      }
    }, true);
    window.addEventListener('keyup', (ev) => this.releaseKey(ev));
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
        const picked = this.directTargetAtCrosshair();
        ai.targetId = picked?.id || null;
        ai.targetPos = picked ? { x: picked.get('transform').x, z: picked.get('transform').z } : null;
        this.directFiring = true;
        // 点击可能短于 0.12s 链路延迟；用短暂锁存保证左键单击一定打出子弹。
        this.directFireLatchUntil = this.world.time + 0.2;
        ai.forceFire = true;
        ai.trigger = true;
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
      this.startSelection(ev);
    }
  }

  onMouseMove(ev) {
    this.mouse = { x: ev.clientX, y: ev.clientY };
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
    canvas.classList.toggle('cursor-crosshair', false);
  }

  onMouseUp(ev) {
    if (!this.session) return;
    if (this.view?.mode === 'direct') {
      const canvasEl = document.getElementById('game-canvas');
      if (!document.pointerLockElement) { try { canvasEl.requestPointerLock(); } catch {} }
      if (ev.button === 0) this.directFiring = false;
      if (ev.button === 2) { this.directAiming = false; if (this.view) this.view.directAiming = false; document.getElementById('crosshair')?.classList.remove('aiming'); }
      return;
    }
    if (ev.button === 1) { this._panStart = null; return; }
    if (ev.button === 0 && this.selectionBox?.active) this.finishSelection(ev);
  }

  onContextMenu(ev) {
    ev.preventDefault();
    if (!this.session || this.view?.mode === 'direct' || this.view?.mode === '3d') return;
    if (this.armedCommand) { this.executeArmed(ev); return; }
    const units = this.selectedUnits();
    if (!units.length) return;
    const enemy = this.view.pickEntity(ev.clientX, ev.clientY, { includeEnemies: true, threshold: 34 });
    if (enemy) {
      const ok = issueAttack(this.world, units, enemy.id);
      this.ui.toast(ok ? `攻击：${enemy.get('team').name}` : '指令被拒绝：检查通讯链路', ok ? 'info' : 'bad');
      return;
    }
    this.issueModeCommand(ev);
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
    if (this.keyCapture) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      this.keyCapture(ev);
      return;
    }
    const tag = ev.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const binds = this.keybinds || keybindsFor(this.currentCampaign()?.state?.settings);
    if (this.isUiBlocking()) {
      // 只有暂停菜单（模态窗口）允许用暂停键 / Esc 恢复；全屏设置页不响应战场快捷键。
      const modalOnly = this.ui?.modalRoot?.children?.length && !this.ui?.root?.children?.length;
      if (modalOnly && this.paused) {
        const nk = normalizeKey(ev.key);
        if (nk === normalizeKey(binds.pause) || nk === normalizeKey(binds.cancel)) {
          ev.preventDefault();
          this.togglePause();
        }
      }
      return;
    }
    const nk = normalizeKey(ev.key);
    const uiFocused = ev.target?.closest?.('input, textarea, select, button');
    const direct = this.view?.mode === 'direct';
    const observe3d = this.view?.mode === '3d';

    // 接管作用域优先：与全局/镜头共用按键时由接管独占输入。
    if (direct && !uiFocused && !(ev.ctrlKey || ev.metaKey)) {
      const moveHeld = ['directForward', 'directBack', 'directLeft', 'directRight'];
      const hit = moveHeld.find(a => normalizeKey(binds[a]) === nk || (KEYBIND_DEFS[a].altKeys || []).map(normalizeKey).includes(nk));
      if (hit) {
        ev.preventDefault();
        this.keys[hit] = true;
        return;
      }
      if (nk === normalizeKey(binds.jump)) {
        ev.preventDefault();
        if (!ev.repeat) this.directJump();
        return;
      }
      if (nk === normalizeKey(binds.stance)) {
        ev.preventDefault();
        if (!ev.repeat) this.cycleDirectStance();
        return;
      }
      if (nk === normalizeKey(binds.reload)) {
        ev.preventDefault();
        if (!ev.repeat) this.reloadSelected();
        return;
      }
      if (nk === normalizeKey(binds.grenade)) {
        ev.preventDefault();
        if (!ev.repeat) this.directGrenade();
        return;
      }
      if (nk === normalizeKey(binds.direct)) {
        ev.preventDefault();
        if (!ev.repeat) this.exitDirectControl();
        return;
      }
      if (nk === normalizeKey(binds.cancel)) {
        ev.preventDefault();
        if (!ev.repeat) this.exitDirectControl();
        return;
      }
    }

    if (!ev.ctrlKey && !ev.metaKey) {
      if (nk === normalizeKey(binds.speedReset)) { ev.preventDefault(); this.setSpeed(1); return; }
      if (nk === normalizeKey(binds.speedUp)) { ev.preventDefault(); this.adjustSpeed(1); return; }
      if (nk === normalizeKey(binds.speedDown)) { ev.preventDefault(); this.adjustSpeed(-1); return; }
      if (nk === normalizeKey(binds.selectAll)) { ev.preventDefault(); this.selectAll(); return; }
    }

    // 镜头键：在 2.5D / 3D 视角按住生效。
    if (!direct && !uiFocused && !(ev.ctrlKey || ev.metaKey)) {
      const cameraHeld = ['panForward', 'panLeft', 'panBack', 'panRight', 'rotateLeft', 'rotateRight', 'zoomIn', 'zoomOut'];
      const hit = cameraHeld.find(a => normalizeKey(binds[a]) === nk);
      if (hit) {
        this.keys[hit] = true;
        if (hit === 'zoomIn' || hit === 'zoomOut') ev.preventDefault();
        return;
      }
    }

    if (!direct && !ev.repeat) {
      if (nk === normalizeKey(binds.modeMove)) { ev.preventDefault(); this.setLeftMode('move'); return; }
      if (nk === normalizeKey(binds.modeMarch)) { ev.preventDefault(); this.setLeftMode('march'); return; }
      if (nk === normalizeKey(binds.modeForce)) { ev.preventDefault(); this.setLeftMode('force'); return; }
    }
    if (nk === normalizeKey(binds.pause)) { ev.preventDefault(); this.togglePause(); return; }
    if (nk === normalizeKey(binds.cancel)) {
      ev.preventDefault();
      if (direct) this.exitDirectControl();
      else this.togglePause();
      return;
    }
    if (nk === normalizeKey(binds.view)) { this.toggleViewMode(); return; }
    if (nk === normalizeKey(binds.look) && !ev.repeat && !uiFocused) {
      ev.preventDefault();
      this.lookSelectedAtMouse();
      return;
    }
    if (observe3d) {
      // 3D 观察仍允许相机操作与选择小队；其它指令拦截，避免误触。
      const allowed = [normalizeKey(binds.cycle)];
      for (let i = 1; i <= 9; i++) allowed.push(normalizeKey(binds[`squad${i}`]));
      if (!allowed.includes(nk)) {
        if (!this._3dHintAt || performance.now() - this._3dHintAt > 1600) {
          this._3dHintAt = performance.now();
          this.ui.toast(`3D 观察模式：只能观察，按 ${keyLabel(binds.view)} 返回战术视角`, 'warn');
        }
        return;
      }
    }
    // B2 战术指令与 B3 支援：瞬发动作忽略按键重复。
    if (!ev.repeat) {
      if (nk === normalizeKey(binds.hold)) { ev.preventDefault(); this.holdSelected(); return; }
      if (nk === normalizeKey(binds.cover)) { ev.preventDefault(); this.coverSelected(); return; }
      if (nk === normalizeKey(binds.retreat)) { ev.preventDefault(); this.retreatSelected(); return; }
      if (nk === normalizeKey(binds.extract)) { ev.preventDefault(); this.extractSelected(); return; }
      if (nk === normalizeKey(binds.reinforce)) { ev.preventDefault(); this.armReinforce(); return; }
      if (nk === normalizeKey(binds.returnPod)) { ev.preventDefault(); this.armReturnPod(); return; }
      if (nk === normalizeKey(binds.artillery)) {
        ev.preventDefault();
        if (direct) { this.ui.toast('先退出接管再呼叫炮击', 'warn'); return; }
        this.armCommand('artillery');
        return;
      }
    }
    if (nk === normalizeKey(binds.direct)) {
      if (direct) this.exitDirectControl();
      else this.enterDirectControl();
      return;
    }
    if (nk === normalizeKey(binds.stop)) { ev.preventDefault(); this.stopSelected(); return; }
    if (nk === normalizeKey(binds.split)) { this.splitSquad(); return; }
    if (nk === normalizeKey(binds.merge)) { this.mergeSquads(); return; }
    if (nk === normalizeKey(binds.reload)) { this.reloadSelected(); return; }
    if (nk === normalizeKey(binds.grenade)) {
      if (direct && this.directUnit) this.directGrenade();
      else this.ui.toast('投掷由 AI 自动决策；接管单位后可手动投掷', 'warn');
      return;
    }
    if (nk === normalizeKey(binds.cycle)) { ev.preventDefault(); this.cycleUnit(ev.shiftKey ? -1 : 1); return; }
    for (let i = 1; i <= 9; i++) {
      if (nk === normalizeKey(binds[`squad${i}`])) { this.selectSquadIndex(i); return; }
    }
  }

  lookSelectedAtMouse() {
    if (!this.session || !this.view) return;
    const units = this.selectedUnits();
    if (!units.length) { this.ui.toast(`先选择单位，再按 ${keyLabel(this.keybinds?.look || 'x')} 观察鼠标方向`, 'warn'); return; }
    const canvas = document.getElementById('game-canvas');
    const rect = canvas.getBoundingClientRect();
    const mx = this.mouse?.x ?? (rect.left + canvas.clientWidth / 2);
    const my = this.mouse?.y ?? (rect.top + canvas.clientHeight / 2);
    const p = this.view.screenToGround(mx, my);
    if (!p) { this.ui.toast('鼠标位置没有可观察的地面', 'warn'); return; }
    let ordered = 0;
    let maxDelay = 0;
    for (const e of units) {
      const sid = e.get('team')?.squadId;
      if (!this.world.squadHasLink(sid)) continue;
      const tr = e.get('transform');
      const ai = e.get('ai');
      if (!tr || !ai) continue;
      const delay = Math.min(10, this.world.squadLinkDelay(sid) || 0.3);
      ai.lookAtPending = {
        yaw: yawTo(p.x - tr.x, p.z - tr.z),
        at: this.world.time + delay
      };
      ordered++;
      maxDelay = Math.max(maxDelay, delay);
    }
    if (!ordered) { this.ui.toast('通讯链路中断：无法下达观察指令', 'bad'); return; }
    this.ui.toast(`观察指令已发送${maxDelay > 0.35 ? `（延迟 ${maxDelay.toFixed(1)} 秒）` : ''}`, 'info');
  }

  directTargetAtCrosshair() {
    if (!this.directUnit || !this.view) return null;
    const canvas = document.getElementById('game-canvas');
    const rect = canvas.getBoundingClientRect();
    const cx = rect.left + canvas.clientWidth / 2;
    const cy = rect.top + canvas.clientHeight / 2;
    const picked = this.view.pickEntity(cx, cy, { includeEnemies: true, threshold: 150 });
    if (picked && picked.get('health') && picked.get('team')?.faction !== this.directUnit.get('team').faction
      && canSeeEntity(this.world, this.directUnit, picked)) return picked;
    // 准星没有精确压在敌人身上时，在视线前方一个较窄的锥形内自动捕获目标。
    const tr = this.directUnit.get('transform');
    if (!tr) return null;
    let best = null, bestScore = Infinity;
    for (const e of this.world.entities.values()) {
      if (!e.alive || e === this.directUnit || !e.get('unit') || !e.get('health')) continue;
      if (e.get('team')?.faction === this.directUnit.get('team').faction) continue;
      const et = e.get('transform');
      if (!et) continue;
      const d = Math.hypot(et.x - tr.x, et.z - tr.z);
      if (d > 420) continue;
      const angle = Math.abs(normAngle(yawTo(et.x - tr.x, et.z - tr.z) - tr.yaw));
      if (angle > 0.22) continue;
      if (!canSeeEntity(this.world, this.directUnit, e)) continue;
      const score = angle * 120 + d * 0.02;
      if (score < bestScore) { bestScore = score; best = e; }
    }
    return best;
  }

  applyCameraKeys(dt) {
    if (!this.view) return;
    const ix = (this.keys.panRight ? 1 : 0) - (this.keys.panLeft ? 1 : 0);
    const iz = (this.keys.panForward ? 1 : 0) - (this.keys.panBack ? 1 : 0);
    // 拉近 / 拉远；接管模式下这些键由 direct 作用域接管，不会触发镜头。
    const zoomDir = (this.keys.zoomIn ? 1 : 0) - (this.keys.zoomOut ? 1 : 0);
    const zoomStep = Math.exp(-zoomDir * dt * 1.8);
    if (this.view.mode === 'rts') {
      if (this.keys.rotateLeft) this.view.rts.rotate(-dt * 1.2);
      if (this.keys.rotateRight) this.view.rts.rotate(dt * 1.2);
      if (zoomDir) this.view.rts.setZoom(this.view.rts.zoom * zoomStep);
      if (ix || iz) {
        const speed = this.view.rts.zoom * 1.35 * dt;
        const f = this.view.rts.forward(), r = this.view.rts.right();
        this.view.rts.pan((r.x * ix + f.x * iz) * speed, (r.z * ix + f.z * iz) * speed);
      }
    } else if (this.view.mode === '3d') {
      // 3D 观察：Space/Shift 调整相机高度轴，而不是改变轨道半径。
      if (zoomDir) this.view.orbit.elevate(-zoomDir * dt * 1.2);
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
  setLeftMode(mode) {
    if (!['move', 'march', 'force'].includes(mode)) return;
    if (this.view?.mode === 'direct') this.exitDirectControl(true);
    this.leftMode = mode;
    this.armedCommand = null;
    this.selectionBox = null;
    this.hideSelectionBox();
    this.hud?.refreshModes?.();
    this.updateHint();
    this.ui?.toast?.({
      move: '右键指令：移动（低成本路线，可被战斗打断）',
      march: '右键指令：急行军（最短路线，可冲刺）',
      force: '右键指令：强制令（不计代价，只做必要反击）'
    }[mode], 'info');
  }

  issueModeCommand(ev) {
    if (this.view?.mode === '3d') { this.ui.toast('3D 观察模式不能下达指挥', 'warn'); return; }
    const units = this.selectedUnits();
    if (!units.length) { this.ui.toast('先框选单位，再右键下达指令', 'warn'); return; }
    const ground = this.view.screenToGround(ev.clientX, ev.clientY);
    if (!ground) return;
    const type = this.leftMode || 'move';
    const ok = issueMove(this.world, units, ground.x, ground.z, type);
    if (!ok) this.ui.toast('指令被拒绝：检查通讯链路或目标是否可达', 'bad');
  }

  setSpeed(mult) {
    const speeds = [0.25, 0.5, 1, 2, 5];
    const speed = speeds.reduce((a, b) => Math.abs(b - mult) < Math.abs(a - mult) ? b : a, 1);
    if (this.loop) this.loop.timeScale = speed;
    this.hud?.refreshSpeed?.();
    this.ui?.toast?.(`仿真速度 ×${speed}`, 'info');
  }

  adjustSpeed(dir) {
    const speeds = [0.25, 0.5, 1, 2, 5];
    const cur = this.loop?.timeScale || 1;
    const idx = speeds.findIndex(v => Math.abs(v - cur) < 0.01);
    const next = speeds[Math.max(0, Math.min(speeds.length - 1, (idx < 0 ? 2 : idx) + Math.sign(dir)))];
    this.setSpeed(next);
  }

  toggleVision() {
    if (!this.session || !this.view) return;
    const campaign = this.currentCampaign();
    const settings = campaign.state.settings || (campaign.state.settings = {});
    settings.showVision = !settings.showVision;
    this.view.showVision = settings.showVision;
    campaign.save();
    this.ui.toast(settings.showVision ? `视野锥：开启（${keyLabel(this.keybinds?.vision || 'f1')}）` : `视野锥：关闭（${keyLabel(this.keybinds?.vision || 'f1')}）`, 'info');
    this.hud?.refreshModes?.();
  }

  selectSquad(squadId) {
    if (this.view?.mode === 'direct') this.exitDirectControl(true);
    const units = this.world.queryTeam('player').filter(e => e.get('team')?.squadId === squadId);
    if (!units.length) return;
    this.selected = new Set(units);
    this.view?.setSelection(this.selected);
    this.ui.toast(`已选中小队 ${squadId} · ${units.length} 人`, 'info');
  }

  armCommand(cmd) {
    if (this.view?.mode === '3d') { this.ui.toast('3D 观察模式不能下达指挥', 'warn'); return; }
    if (this.view?.mode === 'direct') { this.ui.toast('先退出接管再下达支援指令', 'warn'); return; }
    const supportCmd = cmd === 'artillery' || cmd === 'reinforce' || cmd === 'pod';
    if (!supportCmd && !this.selectedUnits().length) { this.ui.toast('先选择单位', 'warn'); return; }
    if (cmd === 'artillery') {
      const support = this.session?.session?.mission?.support;
      if (!support?.artillery && !support?.orbital) { this.ui.toast('该任务未启用炮击支援', 'warn'); return; }
      const cd = this.world?.artillery?.cooldown || 0;
      if (cd > 0) { this.ui.toast(`火炮冷却中：${Math.ceil(cd)}s`, 'warn'); return; }
    }
    this.armedCommand = cmd;
    this.updateHint();
    this.hud?.refreshModes?.();
    this.ui.toast({
      move: '选择地面位置移动', attackMove: '选择地面位置攻击移动',
      attack: '选择敌方单位攻击', focus: '选择敌方单位集火',
      suppress: '选择敌方单位压制', artillery: '选择炮击坐标',
      reinforce: '选择增援空投落点', pod: '选择返回舱落点'
    }[cmd] || '选择目标', 'info');
  }

  executeArmed(ev) {
    if (this.view?.mode === '3d') { this.armedCommand = null; this.updateHint(); return; }
    const cmd = this.armedCommand;
    this.armedCommand = null;
    this.updateHint();
    this.hud?.refreshModes?.();
    const supportCmd = cmd === 'artillery' || cmd === 'reinforce' || cmd === 'pod';
    const units = this.selectedUnits();
    if (!supportCmd && !units.length) return;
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
    } else if (cmd === 'reinforce') {
      this.confirmReinforce(ground.x, ground.z);
    } else if (cmd === 'pod') {
      this.confirmReturnPod(ground.x, ground.z);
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
    const units = this.selectedUnits();
    if (units.length !== 1 && !this.directUnit) { this.ui.toast('请选择单个单位', 'warn'); return; }
    const e = this.directUnit || units[0];
    const ok = startReload(this.world, e);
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

  armReinforce() {
    const s = this.session?.session;
    if (!s || s.status !== 'active') return false;
    if (!s.reserve?.length) { this.ui.toast('没有可用的预备队', 'warn'); return false; }
    this.armCommand('reinforce');
    return true;
  }

  confirmReinforce(x, z) {
    const s = this.session?.session;
    if (!s || s.status !== 'active') return false;
    if (!s.reserve?.length) { this.ui.toast('没有可用的预备队', 'warn'); return false; }
    const campaign = this.missionCampaign || this.ui?.campaign || this.campaign;
    const size = this.data.economy.squadSize + (campaign.upgrades.squad || 0);
    const ids = s.reserve.slice(0, size);
    if (!ids.length || !ids.every(id => campaign.getClone(id))) {
      this.ui.toast('预备队数据异常，无法空投增援', 'bad');
      return false;
    }
    const econ = this.data.economy;
    const free = !!(campaign.sandbox || s.mission?.sandbox);
    const cost = free ? 0 : (econ.airdropBase || 0) + (econ.airdropPerPerson || 0) * ids.length;
    const names = ids.map(id => campaign.getClone(id)?.name || id);
    const canPay = free || campaign.state.money >= cost;
    this.ui.modal(`
      <div class="modal panel">
        <h2>增援空投</h2>
        <div class="small muted" style="line-height:1.8">落点 <b>${Math.round(x)}, ${Math.round(z)}</b>。空投会吸引附近敌军，建议先清理落点或选择掩体后方。</div>
        <div class="warehouse-box" style="margin-top:10px">
          <div class="wh-row"><span>人员</span><span>${ids.length} 人 · ${esc(names.join('、'))}</span></div>
          <div class="wh-row"><span>费用</span><span>${free ? '沙盒免费' : `₡${cost}（基础 ${econ.airdropBase || 0} + 每人 ${econ.airdropPerPerson || 0}）`}</span></div>
          <div class="wh-row"><span>余额</span><span class="${canPay ? '' : 'red'}">₡${campaign.state.money}${canPay ? '' : ' · 不足'}</span></div>
        </div>
        <div class="row" style="justify-content:flex-end;margin-top:16px">
          <button data-x="cancel">取消</button>
          <button class="primary" data-x="ok" ${canPay ? '' : 'disabled'}>确认空投</button>
        </div>
      </div>`, (root) => {
      root.querySelector('[data-x="cancel"]').onclick = () => this.ui.closeModal();
      root.querySelector('[data-x="ok"]').onclick = () => {
        this.ui.closeModal();
        this.reinforce(x, z);
      };
    });
    return true;
  }

  reinforce(x = null, z = null) {
    const s = this.session?.session;
    if (!s || s.status !== 'active') return false;
    if (!s.reserve?.length) { this.ui.toast('没有可用的预备队', 'warn'); return false; }
    const campaign = this.missionCampaign || this.ui?.campaign || this.campaign;
    const size = this.data.economy.squadSize + (campaign.upgrades.squad || 0);
    const ids = s.reserve.slice(0, size);
    if (!ids.length || !ids.every(id => campaign.getClone(id))) {
      this.ui.toast('预备队数据异常，无法空投增援', 'bad');
      return false;
    }
    const econ = this.data.economy;
    const free = !!(campaign.sandbox || s.mission?.sandbox);
    const cost = free ? 0 : (econ.airdropBase || 0) + (econ.airdropPerPerson || 0) * ids.length;
    if (!free && campaign.state.money < cost) { this.ui.toast(`增援空投费用不足：需要 ₡${cost}`, 'bad'); return false; }
    const center = (x == null || z == null) ? s.insertionPoint : { x, z };
    if (this.world.mapService.isBlocked(center.x, center.z) || this.world.mapService.isDeepWater(center.x, center.z)) {
      const open = this.world.pathService.findNearbyOpen(center.x, center.z, 18);
      center.x = open.x; center.z = open.z;
    }
    const txr = campaign.beginReinforcement(ids, cost);
    if (!txr.ok) {
      const detail = (txr.shortages || []).slice(0, 3).map(x => `${x.name} 缺 ${x.missing}`).join(' · ');
      this.ui.toast(`${txr.reason || '增援空投失败'}${detail ? `：${detail}` : ''}`, 'bad');
      return false;
    }
    const tx = txr.tx;
    const sid = 'R' + (s.nextReinforceSquad = (s.nextReinforceSquad || 0) + 1);
    const spawned = [];
    let first = null;
    try {
      ids.forEach((rid, i) => {
        const clone = campaign.getClone(rid);
        if (!clone) throw new Error(`预备队成员不存在：${rid}`);
        const ang = (i / Math.max(1, ids.length)) * Math.PI * 2;
        const r = 5 + Math.sqrt(i) * 2.2;
        let px = center.x + Math.cos(ang) * r;
        let pz = center.z + Math.sin(ang) * r;
        if (this.world.mapService.isBlocked(px, pz) || this.world.mapService.isDeepWater(px, pz)) {
          const open = this.world.pathService.findNearbyOpen(px, pz, 12);
          px = open.x; pz = open.z;
        }
        const e = spawnClone(this.world, {
          id: 'P-' + clone.id,
          rosterId: clone.id,
          type: clone.type,
          name: clone.name,
          squadId: sid,
          x: px, z: pz,
          loadout: clone.equipment,
          xp: clone.xp,
          rank: clone.rank,
          wounds: clone.wounds,
          upgrades: campaign.upgrades
        });
        e.get('ai').skill = Math.min(1, 0.45 + Math.min(0.45, clone.xp / 3000) + (clone.rank || 0) * 0.04);
        e.get('ai').weaponSkill = campaign.upgrades.marksmanship || 0;
        spawned.push(e);
        s.playerUnitIds.add(e.id);
        if (!first) first = e;
      });
      s.reserve = s.reserve.filter(id => !ids.includes(id));
      if (first) {
        this.world.squadCaptains.set(sid, first.id);
        this.selected = new Set([first]);
        this.view?.setSelection(this.selected);
      }
      const committed = campaign.commitDeployment?.(tx);
      if (committed && committed.ok === false) {
        this.ui.toast(`增援存档失败：${committed.reason || committed.error?.message || '未知错误'}`, 'warn');
      }
    } catch (e) {
      console.error(e);
      for (const ent of spawned) {
        try {
          s.playerUnitIds?.delete(ent.id);
          this.world.remove(ent.id);
        } catch {}
      }
      try { campaign.rollbackDeployment?.(tx); } catch {}
      this.ui.toast(`增援空投失败：${e?.message || e}`, 'bad');
      return false;
    }
    this.ui.toast(free ? `增援抵达：${ids.length} 人 · 沙盒免费` : `增援抵达：${ids.length} 人 · 费用 ₡${txr.cost ?? cost}`, 'good');
    this.world.notify(`增援小队 ${sid} 已空投`, 'good');
    this.hud?.refreshUnitPanel();
    return true;
  }

  armReturnPod() {
    const s = this.session?.session;
    if (!s || s.status !== 'active') return false;
    if (!s.extractionUnlocked) { this.ui.toast('撤离点尚未激活：先完成目标', 'warn'); return false; }
    this.armCommand('pod');
    return true;
  }

  confirmReturnPod(x, z) {
    const s = this.session?.session;
    if (!s || s.status !== 'active') return false;
    if (!s.extractionUnlocked) { this.ui.toast('撤离点尚未激活：先完成目标', 'warn'); return false; }
    let threat = 0;
    for (const e of this.world.entities.values()) {
      if (!e.alive || e.get('team')?.faction === 'player' || !e.get('unit')) continue;
      const t = e.get('transform');
      if (t && Math.hypot(t.x - x, t.z - z) <= 500) threat++;
    }
    const cap = this.data.economy.returnPodCapacity || 10;
    const base = this.data.economy.returnPodBase || 60;
    this.ui.modal(`
      <div class="modal panel">
        <h2>呼叫返回舱</h2>
        <div class="small muted" style="line-height:1.8">落点 <b>${Math.round(x)}, ${Math.round(z)}</b>。返回舱容量 ${cap} 人，登舱需要 ${s.extractionHold || 5} 秒；费用在结算时按实际使用舱体扣除。</div>
        <div class="warehouse-box" style="margin-top:10px">
          <div class="wh-row"><span>防空威胁</span><span class="${threat ? 'amber' : ''}">${threat ? `${threat} 个敌军在 500 米内 · 可能被拦截` : '未发现近距防空火力'}</span></div>
          <div class="wh-row"><span>舱体费用</span><span>₡${base} / 舱 · 容量 ${cap}</span></div>
        </div>
        <div class="row" style="justify-content:flex-end;margin-top:16px">
          <button data-x="cancel">取消</button>
          <button class="primary" data-x="ok">确认呼叫</button>
        </div>
      </div>`, (root) => {
      root.querySelector('[data-x="cancel"]').onclick = () => this.ui.closeModal();
      root.querySelector('[data-x="ok"]').onclick = () => {
        this.ui.closeModal();
        this.callReturnPod(x, z, threat);
      };
    });
    return true;
  }

  callReturnPod(x, z, threat = 0) {
    const s = this.session?.session;
    if (!s || s.status !== 'active') return false;
    if (!s.extractionUnlocked) { this.ui.toast('撤离点尚未激活', 'warn'); return false; }
    let px = x, pz = z;
    if (this.world.mapService.isBlocked(px, pz) || this.world.mapService.isDeepWater(px, pz)) {
      const open = this.world.pathService.findNearbyOpen(px, pz, 24);
      px = open.x; pz = open.z;
    }
    if (threat > 0 && Math.random() < Math.min(0.65, 0.18 + threat * 0.05)) {
      this.world.notify('返回舱被防空火力拦截，未能抵达', 'bad');
      this.ui.toast('返回舱被拦截：换一个远离敌军的落点再试', 'bad');
      return false;
    }
    const cap = this.data.economy.returnPodCapacity || 10;
    const zone = spawnZone(this.world, 'extraction', px, pz, 9, {
      label: '返回舱', active: true, hold: s.extractionHold || 5
    });
    const pod = {
      id: 'POD' + (s.podIndex = (s.podIndex || 0) + 1),
      zoneId: zone.id, x: px, z: pz, capacity: cap, boarded: 0, active: true
    };
    s.pods = s.pods || [];
    s.pods.push(pod);
    this.world.notify(`返回舱已抵达：容量 ${cap} 人 · 登舱 ${s.extractionHold || 5} 秒`, 'good');
    this.ui.toast('返回舱已抵达：带人进入绿圈登舱', 'good');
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
    const units = this.selectedUnits();
    if (units.length !== 1 && !this.directUnit) { this.ui.toast('请选择单个单位', 'warn'); return; }
    const e = this.directUnit || units[0];
    const med = e.get('medical');
    if (!med) { this.ui.toast('机械单位无法使用医疗物品', 'warn'); return; }
    const part = med.wounds.find(w => !w.bandaged)?.part || null;
    const r = startTreatment(this.world, e, item, part);
    this.ui.toast(r.ok ? `使用 ${item}` : (r.reason || '无法使用'), r.ok ? 'good' : 'warn');
    if (r.ok) this.hud?.refreshUnitPanel();
  }

  switchWeapon(slot) {
    const units = this.selectedUnits();
    if (units.length !== 1 && !this.directUnit) { this.ui.toast('请选择单个单位', 'warn'); return; }
    const e = this.directUnit || units[0];
    if (switchWeapon(this.world, e, slot)) { this.ui.toast('切换武器', 'info'); this.hud?.refreshUnitPanel(); }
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
    this.directFireLatchUntil = 0;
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
    this.ui.toast(`已接管 ${e.get('team').name} · 直接链路就绪 · ${keyLabel(this.keybinds?.directForward || 'w')}${keyLabel(this.keybinds?.directLeft || 'a')}${keyLabel(this.keybinds?.directBack || 's')}${keyLabel(this.keybinds?.directRight || 'd')}/方向键移动 · ${keyLabel(this.keybinds?.jump || 'space')} 跳跃 · 左键射击 · 右键瞄准 · ${keyLabel(this.keybinds?.stance || 'shift')} 姿态 · ${keyLabel(this.keybinds?.grenade || 'g')} 投掷 · ${keyLabel(this.keybinds?.direct || 'c')}/${keyLabel(this.keybinds?.cancel || 'escape')} 退出`, 'good');
  }

  exitDirectControl(silent = false) {
    if (this.directUnit) {
      const ai = this.directUnit.get('ai');
      if (ai) { ai.directControl = false; ai.input = { x: 0, z: 0, sprint: false }; ai.forceFire = false; ai.trigger = false; }
      this.directFiring = false;
      this.directFireLatchUntil = 0;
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
    const fwd = (this.keys.directForward ? 1 : 0) - (this.keys.directBack ? 1 : 0);
    // 第一人称相机朝 +Z 时，屏幕右侧是世界 -X；因此本地横移取反。
    const strafe = (this.keys.directLeft ? 1 : 0) - (this.keys.directRight ? 1 : 0);
    const wantsFire = this.directFiring || this.world.time < this.directFireLatchUntil;
    const current = ai.targetId ? this.world.get(ai.targetId) : null;
    const tgt = (wantsFire || !current?.alive) ? this.directTargetAtCrosshair() : current;
    const desired = {
      x: strafe, z: fwd, sprint: this.directStance === 'run',
      stance: this.directStance,
      targetId: tgt?.id || null,
      targetPos: tgt ? { x: tgt.get('transform').x, z: tgt.get('transform').z } : null,
      fire: !!tgt && wantsFire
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

  directJump() {
    if (!this.directUnit || !this.directUnit.alive) return;
    const ai = this.directUnit.get('ai');
    if (!ai || (ai.jumpY || 0) > 0.02) return;
    ai.jumpVel = 5.4;
    ai.jumpY = 0.001;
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
        case 'money': {
          const campaign = this.currentCampaign();
          campaign.state.money = Math.max(0, Number(args[0] || 0));
          campaign.save();
          this.devLog(`资金 = ₡${campaign.state.money}`, 'ok');
          break;
        }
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
        case 'objective': {
          if (!s) break;
          for (const o of s.objectives) o.done = true;
          s.extractionUnlocked = true;
          const ezone = w.get(s.extractionZoneId);
          if (ezone) ezone.get('zone').active = true;
          this.devLog('所有目标已标记完成，撤离已激活', 'ok');
          break;
        }
        case 'win': {
          if (!s) break;
          for (const o of s.objectives) o.done = true;
          s.extractionUnlocked = true;
          const ezone = w.get(s.extractionZoneId);
          if (ezone) ezone.get('zone').active = true;
          this.devLog('目标完成；前往撤离点即可结算', 'ok');
          break;
        }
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
    this.openPauseMenu();
  }

  openPauseMenu() {
    if (!this.session) return;
    this.paused = true;
    this.ui.clear();
    this.ui.modal(`
      <div class="modal panel pause-card">
        <h2>暂停</h2>
        <div class="small muted" style="line-height:1.8;margin-bottom:14px">仿真已暂停。单位不会移动、射击或流血。</div>
        <div class="stack">
          <button data-p="resume">继续</button>
          <button data-p="keys">按键设置</button>
          <button data-p="help">操作说明</button>
          <button data-p="abandon" class="danger">放弃任务</button>
        </div>
        <div class="sep"></div>
        <div class="tiny muted" style="line-height:1.7">
          ${this.pauseHint()}
        </div>
      </div>`, (root) => {
      root.querySelector('[data-p="resume"]').onclick = () => this.togglePause();
      root.querySelector('[data-p="keys"]').onclick = () => {
        this.ui.closeModal();
        this.ui.showSettings({ returnTo: 'pause' });
      };
      root.querySelector('[data-p="help"]').onclick = () => {
        root.querySelector('.pause-card').innerHTML = `
          <h2>操作说明</h2>
          <div class="small muted" style="line-height:1.9">
            左键永久点选 / 拖拽框选，Shift 追加；右键执行当前指令或攻击敌人。<br>
            右键指令：移动优先低成本路线，接敌后停下反击；急行军走最短路线并冲刺；强制令不计代价前进，只做必要还击。<br>
            底部状态栏显示当前右键指令；时间流速可减速、加速或恢复 ×1。<br>
            中键拖拽或镜头平移键移动视角，滚轮缩放，旋转键调整朝向；拉近 / 拉远键调整远近（3D 观察时调整相机高度）。<br>
            全选、拆分、合并、循环选择与观察鼠标方向都可以在「按键设置」中查看和修改。<br>
            视野锥、调试面板、开发者控制台与反馈表单为固定系统键；接管时用移动键、跳跃、姿态、装填与投掷操作单位。<br>
            装填、医疗、换武器、投掷、找掩体、躲避炮火与目标选择由 AI 自主完成。<br>
            没有 IRI-4 时指令仍会生效，但链路延迟约 5–10 秒；队长/接收者倒地会加重延迟或失联。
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

  pauseHint() {
    const b = this.keybinds || keybindsFor(this.currentCampaign()?.state?.settings);
    return `左键框选 · 右键 ${keyLabel(b.modeMove)}/${keyLabel(b.modeMarch)}/${keyLabel(b.modeForce)} 切换指令 · ${keyLabel(b.view)} 视角 · ${keyLabel(b.direct)} 接管 · ${keyLabel(b.pause)} 暂停<br>
      镜头 ${keyLabel(b.panForward)}${keyLabel(b.panLeft)}${keyLabel(b.panBack)}${keyLabel(b.panRight)} 平移 · ${keyLabel(b.rotateLeft)} ${keyLabel(b.rotateRight)} 旋转 · ${keyLabel(b.zoomIn)}/${keyLabel(b.zoomOut)} 拉近/拉远 · 滚轮缩放<br>
      ${keyLabel(b.selectAll)} 全选 · ${keyLabel(b.split)} 拆分 · ${keyLabel(b.merge)} 合并 · ${keyLabel(b.look)} 观察鼠标 · ${keyLabel(b.speedDown)} ${keyLabel(b.speedUp)} ${keyLabel(b.speedReset)} 调速 · ${keyLabel(b.cancel)} 取消/退出接管`;
  }

  updateHint() {
    const el = document.getElementById('hud-hint');
    if (!el) return;
    const binds = this.keybinds || keybindsFor(this.currentCampaign()?.state?.settings);
    if (this.view?.mode === 'direct') {
      const stance = { crouch: '下蹲', stand: '正常', run: '奔跑' }[this.directStance] || '正常';
      const move = `${keyLabel(binds.directForward)}${keyLabel(binds.directLeft)}${keyLabel(binds.directBack)}${keyLabel(binds.directRight)}`;
      el.textContent = `第一人称接管 · ${stance} · ${move}/方向键 移动 · ${keyLabel(binds.jump)} 跳跃 · 右键瞄准 · 左键射击 · ${keyLabel(binds.stance)} 姿态 · ${keyLabel(binds.reload)} 装填 · ${keyLabel(binds.grenade)} 投掷 · ${keyLabel(binds.direct)}/${keyLabel(binds.cancel)} 退出`;
      el.style.color = '';
      return;
    }
    if (this.armedCommand) {
      el.textContent = {
        move: '移动：点击地面', attackMove: '攻击移动：点击地面',
        attack: '攻击：点击敌人', focus: '集火：点击敌人',
        suppress: '压制：点击敌人', artillery: '炮击：右键点击坐标（8 秒后弹着）',
        reinforce: '增援：右键点击空投落点', pod: '返回舱：右键点击落点'
      }[this.armedCommand] || '选择目标';
      el.style.color = 'var(--amber)';
      return;
    }
    if (this.view?.mode === '3d') {
      el.textContent = `3D 观察模式：左键拖动旋转 · 滚轮缩放 · ${keyLabel(binds.zoomOut)} 升高 / ${keyLabel(binds.zoomIn)} 降低 · 中键平移 · ${keyLabel(binds.view)} 返回战术视角`;
      el.style.color = 'var(--amber)';
      return;
    }
    const modeName = { move: '移动', march: '急行军', force: '强制令' }[this.leftMode] || '移动';
    const modeHint = {
      move: '低成本路线，接敌后停下反击',
      march: '最短路线并冲刺，接敌后停下反击',
      force: '不计代价前进，只做必要还击'
    }[this.leftMode] || '';
    el.textContent = `左键框选 · 右键 ${modeName}（${modeHint}） · ${keyLabel(binds.modeMove)}/${keyLabel(binds.modeMarch)}/${keyLabel(binds.modeForce)} 切换 · ${keyLabel(binds.zoomOut)} 缩小 / ${keyLabel(binds.zoomIn)} 放大 · ${keyLabel(binds.look)} 观察鼠标 · ${keyLabel(binds.selectAll)} 全选 · ${keyLabel(binds.vision)} 视野 · ${keyLabel(binds.feedback)} 反馈 · ${keyLabel(binds.view)} 视角 · ${keyLabel(binds.direct)} 接管 · ${keyLabel(binds.speedDown)} ${keyLabel(binds.speedUp)} ${keyLabel(binds.speedReset)} 调速`;
    el.style.color = 'var(--cyan)';
  }

  openFeedback() {
    const formId = 'OQ0DEY';
    const hiddenFields = {
      version: this.data?.about?.version || '',
      mission: this.session?.mission?.id || '',
      mode: this.session ? 'mission' : 'menu',
      resolution: this.currentCampaign()?.state?.settings?.renderResolution || '1080p'
    };
    if (typeof window.Tally?.openPopup === 'function') {
      try {
        window.Tally.openPopup(formId, { layout: 'modal', width: 700, hiddenFields });
        return;
      } catch (e) {
        console.warn('Tally 弹窗打开失败，退化为新窗口', e);
      }
    }
    // Tally 脚本被网络策略拦截时退化为新窗口打开，保证反馈入口始终可用。
    const url = `https://tally.so/r/${formId}`;
    const win = window.open(url, '_blank');
    if (win) { try { win.opener = null; } catch {} }
    else this.ui?.toast?.('反馈表单未能打开：请允许弹出窗口或访问 tally.so', 'warn');
  }

  toggleDebug() {
    this.debug = !this.debug;
    const panel = this.ensureDebugPanel();
    if (panel) panel.classList.toggle('hidden', !this.debug);
    this.updateDebug();
  }

  ensureDebugPanel() {
    const panel = document.getElementById('debug-panel');
    if (!panel) return null;
    if (panel.dataset.ready) return panel;
    panel.dataset.ready = '1';
    panel.innerHTML = `
      <div class="debug-head" id="debug-drag">
        <span>调试 / 性能</span>
        <span class="debug-actions">
          <button type="button" data-debug="collapse" title="折叠 / 展开">−</button>
          <button type="button" data-debug="reset" title="重置位置与大小">↺</button>
        </span>
      </div>
      <div class="debug-body" id="debug-body"></div>
      <div class="debug-resize" id="debug-resize" title="拖动调整大小"></div>`;
    panel.querySelector('[data-debug="collapse"]').onclick = () => {
      panel.classList.toggle('collapsed');
      this.saveDebugLayout(panel);
    };
    panel.querySelector('[data-debug="reset"]').onclick = () => {
      panel.classList.remove('collapsed');
      panel.style.left = panel.style.top = panel.style.width = panel.style.height = panel.style.right = '';
      panel.style.removeProperty('right');
      this.saveDebugLayout(panel);
    };
    this.bindDebugDrag(panel);
    this.restoreDebugLayout(panel);
    return panel;
  }

  bindDebugDrag(panel) {
    const head = panel.querySelector('#debug-drag');
    let drag = null;
    head.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      drag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top };
      head.setPointerCapture?.(ev.pointerId);
      ev.preventDefault();
    });
    head.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      const w = panel.offsetWidth;
      const x = Math.max(0, Math.min(window.innerWidth - w, ev.clientX - drag.dx));
      const y = Math.max(0, Math.min(window.innerHeight - 28, ev.clientY - drag.dy));
      panel.style.left = `${x}px`;
      panel.style.top = `${y}px`;
      panel.style.right = 'auto';
    });
    const end = () => { if (drag) { drag = null; this.saveDebugLayout(panel); } };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);

    const handle = panel.querySelector('#debug-resize');
    let resize = null;
    handle.addEventListener('pointerdown', (ev) => {
      const r = panel.getBoundingClientRect();
      resize = { x: ev.clientX, y: ev.clientY, w: r.width, h: r.height };
      handle.setPointerCapture?.(ev.pointerId);
      ev.preventDefault();
      ev.stopPropagation();
    });
    handle.addEventListener('pointermove', (ev) => {
      if (!resize) return;
      panel.style.width = `${Math.max(260, Math.min(window.innerWidth - 10, resize.w + ev.clientX - resize.x))}px`;
      panel.style.height = `${Math.max(90, Math.min(window.innerHeight - 10, resize.h + ev.clientY - resize.y))}px`;
    });
    const endResize = () => { if (resize) { resize = null; this.saveDebugLayout(panel); } };
    handle.addEventListener('pointerup', endResize);
    handle.addEventListener('pointercancel', endResize);
  }

  debugLayoutKey() { return 'ha_debug_layout_v1'; }

  saveDebugLayout(panel) {
    if (!panel) return;
    try {
      const r = panel.getBoundingClientRect();
      localStorage.setItem(this.debugLayoutKey(), JSON.stringify({
        left: r.left, top: r.top, width: r.width, height: r.height,
        collapsed: panel.classList.contains('collapsed')
      }));
    } catch {}
  }

  restoreDebugLayout(panel) {
    try {
      const raw = localStorage.getItem(this.debugLayoutKey());
      if (!raw) return;
      const s = JSON.parse(raw);
      if (s.collapsed) panel.classList.add('collapsed');
      if (Number.isFinite(s.width)) panel.style.width = `${s.width}px`;
      if (Number.isFinite(s.height)) panel.style.height = `${s.height}px`;
      if (Number.isFinite(s.left) && Number.isFinite(s.top)) {
        panel.style.left = `${Math.max(0, s.left)}px`;
        panel.style.top = `${Math.max(0, s.top)}px`;
        panel.style.right = 'auto';
      }
    } catch {}
  }

  updateDebug() {
    const panel = document.getElementById('debug-panel');
    if (!panel || !this.debug) return;
    const body = panel.querySelector('#debug-body');
    if (!body) return;
    const fps = this.loop?.fps || (this._fps.length ? this._fps.reduce((a, b) => a + b, 0) / this._fps.length : 0);
    const lines = [];
    lines.push(`<b>FPS</b> ${fps.toFixed(1)} · <b>TPS</b> ${(this.loop?.tps || 0).toFixed(1)} · <b>丢弃 tick</b> ${this.loop?.droppedTicks || 0}`);
    lines.push(`<b>界面</b> ${this.session ? '任务' : (this.ui?.current ? '菜单/部署' : '启动中')} · <b>画质</b> ${this.view?.quality || '-'} · <b>速度</b> ×${this.loop?.timeScale || 1}`);
    if (!this.world) {
      const cc = this.currentCampaign();
      lines.push(`<b>资金</b> ₡${cc?.money ?? 0} · <b>兵营</b> ${cc?.roster?.length ?? 0} 人`);
      body.innerHTML = lines.join('<br>');
      return;
    }
    const players = this.world.queryTeam('player');
    const enemies = this.world.aliveEnemies();
    const sel = this.selectedUnits();
    lines.push(`<b>tick</b> ${this.world.tick} · t=${this.world.time.toFixed(2)} · <b>寻路节点</b> ${this.world.pathService?.nodesUsed || 0}`);
    lines.push(`<b>实体</b> ${this.world.entities.size} · P ${players.length} · E ${enemies.length} · <b>弹体</b> ${this.world.projectiles.length}`);
    lines.push(`<b>数据链</b> ${this.world.dataLine.length} · rays ${this.world.activeRays.length} · fx ${this.world.effects.length}`);
    lines.push(`<b>选中</b> ${sel.length} · <b>视角</b> ${this.view?.mode} · <b>暂停</b> ${this.paused}`);
    if (this.session) lines.push(`<b>状态</b> ${this.session.status} · 威胁 ${this.session.threat.toFixed(2)} · 撤离 ${this.session.extractionUnlocked}`);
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
    body.innerHTML = lines.join('<br>');
  }
}
