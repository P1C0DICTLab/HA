import { Campaign } from '../campaign/Campaign.js';
import { legacySave } from '../campaign/legacy/index.js';
import { GameSession } from '../campaign/GameSession.js';
import { WorldView } from '../render/WorldView.js';
import { UI } from '../ui/UI.js';
import { Hud } from '../ui/Hud.js';
import { GameLoop } from './GameLoop.js';
import {
  issueMove, issueAttack, cancelSquadQueue
} from '../sim/command/SquadCommand.js';
import { startReload, switchWeapon } from '../sim/systems/CombatSystem.js';
import { startTreatment } from '../sim/systems/MedicalSystem.js';
import { throwExplosive } from '../sim/systems/ProjectileSystem.js';
import { spawnClone, spawnEnemy, spawnZone } from '../sim/EntityFactory.js';
import { finishMission, callReturnPod, extractionPromptSite } from '../sim/systems/MissionSystem.js';
import { confirmDrop, finishDrop, dropConfig, resolveDropPoint } from '../sim/systems/DropSystem.js';
import { activeWeapon } from '../sim/components/index.js';
import { canSeeEntity } from '../sim/systems/PerceptionSystem.js';
import { clamp, normAngle, yawTo } from '../core/math.js';
import { KEYBIND_DEFS, keybindsFor, keyLabel, normalizeKey } from './Keybinds.js';
import { AudioManager, SfxRouter } from '../audio/AudioManager.js';

const DATA_MODULE_LABELS = {
  'core.json': '核心规则', 'combat.json': '战斗与装备', 'units.json': '单位与台词',
  'campaign.json': '战役与经济', 'world.json': '世界方块'
};
const BOOT_EXTRA_STEPS = 4;
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtBytes = (n) => {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
};
const fmtSec = (sec) => {
  const s = Math.max(0, Number(sec) || 0);
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.floor(s % 60)).padStart(2, '0')}s`;
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
    this._loadStart = performance.now();
    this._loadStats = {
      loadedBytes: 0, knownTotalBytes: 0, avgModuleBytes: 0,
      modulesDone: 0, modulesTotal: 0, moduleState: {},
      speed: 0, lastLoaded: 0, lastAt: this._loadStart, log: [], startedAt: this._loadStart
    };
    this._loadTotalSteps = 6;
    this.setLoading(0, this._loadTotalSteps, '正在启动战术终端', '正在读取数据清单 data/manifest.json…');
    if (this._loadTimer) clearInterval(this._loadTimer);
    this._loadTimer = setInterval(() => this._renderLoadingStats(), 120);
    try {
      this.data = await this.loadData();
    } catch (e) {
      this.fatal(e);
      return;
    }
    const totalSteps = this._loadTotalSteps;
    this.setLoading(totalSteps - 3, totalSteps, '正在建立战役档案', '读取兵营、仓库与行动记录…');
    this.campaign = new Campaign(this.data, typeof localStorage !== 'undefined' ? localStorage : null, { legacy: legacySave });
    this.keybinds = keybindsFor(this.campaign.state.settings);
    this.setLoading(totalSteps - 2, totalSteps, '正在准备音频', '读取音频清单与占位媒体…');
    this.audio = await new AudioManager(this.campaign.state.settings?.audio || {}).boot();
    this.setLoading(totalSteps - 1, totalSteps, '正在构建战术界面', '生成主菜单与操作终端…');
    this.ui = new UI(this);
    this.campaign.onSaveError = (e) => this.ui?.toast?.(`存档写入失败：${e?.message || e}`, 'bad');
    this.ui.showMainMenu();
    if (this.campaign.loadWarning) setTimeout(() => this.ui?.toast?.(this.campaign.loadWarning, 'warn'), 500);
    this.bindGlobal();
    this.finishLoading();
    setInterval(() => this.updateDebug(), 500);
  }

  _pushLoadLog(text, cls = '') {
    const st = this._loadStats;
    if (!st) return;
    st.log.push({ text, cls });
    if (st.log.length > 8) st.log.shift();
    this._renderLoadingStats();
  }

  _renderLoadingStats() {
    const st = this._loadStats;
    if (!st) return;
    const now = performance.now();
    const elapsed = Math.max(0.001, (now - st.startedAt) / 1000);
    const speed = st.loadedBytes / elapsed;
    st.speed = speed;
    const known = st.knownTotalBytes;
    const remainingModules = Math.max(0, st.modulesTotal - st.modulesDone);
    const estTotal = known + (remainingModules * (st.avgModuleBytes || 0));
    const eta = speed > 16 ? Math.max(0, (Math.max(estTotal, st.loadedBytes) - st.loadedBytes) / speed) : null;
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('loading-bytes', `${fmtBytes(st.loadedBytes)}${known ? ' / ' + fmtBytes(estTotal) : ''}`);
    set('loading-speed', speed > 16 ? `${fmtBytes(speed)}/s` : '计算中…');
    set('loading-elapsed', fmtSec(elapsed));
    set('loading-eta', eta == null ? '估算中…' : fmtSec(eta));
    const logEl = document.getElementById('loading-log');
    if (logEl) logEl.innerHTML = st.log.map(item => `<div class="load-log-line ${esc(item.cls)}">${esc(item.text)}</div>`).join('');
  }

  setLoading(step, total, label, hint) {
    const fill = document.getElementById('loading-fill');
    const stepEl = document.getElementById('loading-step');
    const countEl = document.getElementById('loading-count');
    const hintEl = document.getElementById('loading-hint');
    const pct = total > 0 ? Math.max(0, Math.min(100, step / total * 100)) : 0;
    this._loadPct = pct;
    if (fill) fill.style.width = `${pct}%`;
    if (stepEl) stepEl.textContent = label || '正在加载';
    if (countEl) countEl.textContent = `${Math.round(pct)}% · ${Math.min(step, total).toFixed(1)} / ${total}`;
    if (hintEl) hintEl.textContent = hint || '';
    this._renderLoadingStats();
  }

  finishLoading() {
    const totalSteps = this._loadTotalSteps || 6;
    this.setLoading(totalSteps, totalSteps, '加载完成', `全部数据已就绪 · 用时 ${fmtSec((performance.now() - this._loadStart) / 1000)}`);
    if (this._loadTimer) { clearInterval(this._loadTimer); this._loadTimer = null; }
    const el = document.getElementById('loading-screen');
    if (!el) return;
    setTimeout(() => el.classList.add('done'), 180);
    setTimeout(() => el.remove(), 760);
  }

  async _fetchWithRetry(url, label, onRetry) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res;
      } catch (e) {
        lastErr = e;
        if (attempt < 2) {
          this._pushLoadLog(`⟳ ${label} 加载失败（${e?.message || e}），正在重试 ${attempt + 1}/2`, 'warn');
          onRetry?.(attempt + 1);
          await sleep(350 * (attempt + 1));
        }
      }
    }
    throw new Error(`加载 ${url} 失败：${lastErr?.message || lastErr}`);
  }

  async loadData() {
    const st = this._loadStats;
    // 1) 清单
    const mRes = await this._fetchWithRetry('data/manifest.json', '数据清单');
    const manifestText = await mRes.text();
    st.loadedBytes += manifestText.length;
    st.knownTotalBytes += manifestText.length;
    let manifest;
    try { manifest = JSON.parse(manifestText); } catch (e) { throw new Error('data/manifest.json 不是有效的 JSON：' + e.message); }
    const modules = Array.isArray(manifest.modules) ? manifest.modules.filter(m => m && m.file && Array.isArray(m.keys)) : [];
    if (!modules.length) throw new Error('data/manifest.json 未声明任何数据模块');
    const totalSteps = modules.length + BOOT_EXTRA_STEPS;
    this._loadTotalSteps = totalSteps;
    st.modulesTotal = modules.length;
    for (const m of modules) st.moduleState[m.file] = { loaded: 0, total: 0, done: false };
    this._pushLoadLog(`✓ data/manifest.json · 已声明 ${modules.length} 个主题模块`);

    const data = {};
    let completed = 0;
    const updateProgress = (activeFile, activeLabel) => {
      const parts = modules.map(m => {
        const s = st.moduleState[m.file];
        if (s.done) return 1;
        if (s.total > 0) return Math.min(0.98, s.loaded / s.total);
        return s.loaded > 0 ? 0.45 : 0;
      });
      const frac = parts.reduce((a, b) => a + b, 0) / modules.length;
      const step = 1 + frac * modules.length;
      const label = activeFile ? `正在加载 ${activeLabel || DATA_MODULE_LABELS[activeFile] || activeFile}` : '正在校验数据模块';
      const hint = `模块 ${completed}/${modules.length} · ${activeFile ? `当前 data/${activeFile}` : '汇总数据'} · 已接收 ${fmtBytes(st.loadedBytes)}`;
      this.setLoading(step, totalSteps, label, hint);
    };

    await Promise.all(modules.map(async (mod) => {
      const label = mod.label || DATA_MODULE_LABELS[mod.file] || mod.file;
      const url = `data/${mod.file}`;
      const res = await this._fetchWithRetry(url, `data/${mod.file}`, (n) => updateProgress(mod.file, `${label}（重试 ${n}/2）`));
      const total = Number(res.headers.get('content-length')) || 0;
      const ms = st.moduleState[mod.file];
      ms.total = total;
      if (total > 0) st.knownTotalBytes += total;
      let text = '';
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const dec = new TextDecoder('utf-8');
        const chunks = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const prev = ms.loaded;
          ms.loaded += value.byteLength || 0;
          st.loadedBytes += (value.byteLength || 0) - (prev > 0 ? 0 : 0);
          // 若没有 content-length，用已读字节估算当前模块进度
          if (!ms.total) ms.total = Math.max(ms.loaded * 1.15, ms.loaded + 1);
          chunks.push(value);
          updateProgress(mod.file, label);
          await Promise.resolve();
        }
        const merged = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let off = 0;
        for (const c of chunks) { merged.set(c, off); off += c.length; }
        text = dec.decode(merged);
        // 文本解码字节数与流式统计可能略有偏差，这里用实际文本字节校正
        const actual = new TextEncoder().encode(text).length;
        const delta = actual - ms.loaded;
        ms.loaded = actual;
        st.loadedBytes += delta;
      } else {
        text = await res.text();
        const bytes = new TextEncoder().encode(text).length;
        ms.loaded = bytes;
        st.loadedBytes += bytes;
        if (!ms.total) { ms.total = bytes; st.knownTotalBytes += bytes; }
      }
      let parsed;
      try { parsed = JSON.parse(text); } catch (e) { throw new Error(`data/${mod.file} 解析失败：${e.message}`); }
      for (const key of mod.keys) {
        if (parsed[key] === undefined) throw new Error(`data/${mod.file} 缺少字段 "${key}"`);
        data[key] = parsed[key];
      }
      ms.done = true;
      completed++;
      st.modulesDone = completed;
      st.avgModuleBytes = st.knownTotalBytes / Math.max(1, modules.filter(m => st.moduleState[m.file].done).length);
      this._pushLoadLog(`✓ data/${mod.file} · ${label} · ${fmtBytes(ms.loaded)} · ${mod.keys.length} 个数据域`);
      updateProgress(mod.file, label);
    }));
    // 按 manifest 顺序记录，加载完成后收束进度
    this.setLoading(totalSteps - BOOT_EXTRA_STEPS, totalSteps, '数据模块加载完成', `${modules.length} 个主题模块已校验 · 共 ${fmtBytes(st.loadedBytes)}`);
    return data;
  }

  fatal(err) {
    console.error(err);
    if (this._loadTimer) { clearInterval(this._loadTimer); this._loadTimer = null; }
    const msg = String(err?.stack || err);
    const screen = document.getElementById('loading-screen');
    if (screen) {
      screen.classList.remove('done');
      const inner = screen.querySelector('.loading-inner');
      if (inner) {
        inner.innerHTML = `
          <div class="loading-kicker">LOAD FAILED</div>
          <div class="loading-title red">启动失败</div>
          <div class="loading-hint" style="color:var(--red);white-space:pre-wrap;line-height:1.7;margin:16px 0">${esc(msg)}</div>
          <div class="row" style="justify-content:center;gap:10px;margin-top:18px">
            <button class="primary" id="loading-retry">重试加载</button>
            <button id="loading-reload">重新载入页面</button>
          </div>`;
        inner.querySelector('#loading-retry').onclick = () => location.reload();
        inner.querySelector('#loading-reload').onclick = () => location.reload();
        return;
      }
    }
    document.body.innerHTML = `<div class="screen"><div class="screen-inner"><div class="panel"><h1 class="red">启动失败</h1><pre class="small" style="white-space:pre-wrap;line-height:1.6">${esc(msg)}</pre><div class="row" style="margin-top:16px"><button class="primary" onclick="location.reload()">重试加载</button></div></div></div></div>`;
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
        play: (sfx) => { try { Promise.resolve(this.audio?.playSfx?.(sfx)).catch(() => {}); } catch {} },
        listener: () => {
          const t = this.directUnit?.get?.('transform') || this.view?.rts?.target || null;
          return t && Number.isFinite(t.x) && Number.isFinite(t.z) ? { x: t.x, z: t.z } : null;
        }
      }).attach(this.world.eventBus);
    }
    this.selected = new Set(this.world.queryTeam('player'));
    if (!this.session.awaitingDrop) {
      // 非投放流程（例如直接开局）：确保单位不是休眠状态。
      for (const e of this.world.queryTeam('player')) { const u = e.get('unit'); if (u) u.dormant = false; }
    }
    this.view = new WorldView(document.getElementById('game-canvas'), this.world, this.data);
    this.view.setRenderResolution(campaign.state.settings?.renderResolution || '1080p');
    this.applyQualityPreference();
    this.view.showVision = campaign.state.settings?.showVision === true;
    this.view.setSelection(this.selected);
    this.hud = new Hud(this);
    this.paused = false;
    this.ending = false;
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
    this.paused = false;
    this.dropAnim = null;
    this.world.onExplosionTerrain = () => { this.world.decorDirty = true; };
    if (this.session.awaitingDrop) {
      this.beginDropSelection();
    } else {
      this.ui.toast(sandbox ? `沙盒开始：${mission.name}` : `任务开始：${mission.name}`, 'good');
    }
    this.updateHint();
    this.hud?.refreshModes?.();
    this.hud?.refreshSpeed?.();
    return true;
  }

  /** 进入任务后：暂停仿真，全图选择投放点；确认后播放 3s 左右降落动画（可暂停，不建议跳过）。 */
  beginDropSelection() {
    this.paused = true;
    this.dropAnim = null;
    this.dropSelecting = true;
    this.dropPick = null;
    this._yDownStart = null;
    this._holdFired = false;
    // 直接在 3D 场景中选点：切回战术俯视视角，把镜头放到地图上方并适当拉远。
    if (this.view && this.view.mode !== 'rts') this.view.setMode('rts');
    this.focusWorld(0, 0);
    try {
      const mapSize = this.world.mapService.size || 1000;
      this.view?.rts?.setZoom(Math.min(300, Math.max(90, mapSize * 0.3)));
    } catch {}
    const canvas = document.getElementById('game-canvas');
    canvas?.classList.add('cursor-crosshair');
    canvas?.classList.remove('cursor-pointer');
  }

  /** 3D 场景点击地面 → 选投放点（预览 15m 冲击圈）；长按 Y 1 秒才确认。 */
  pickDropFromScene(clientX, clientY) {
    const hit = this.view?.pickGround?.(clientX, clientY);
    if (!hit) return;
    const pt = resolveDropPoint(this.world, hit.x, hit.z);
    this.dropPick = { x: pt.x, z: pt.z };
    this.view?.setDropPreview?.(this.dropPick, dropConfig(this.world).impactRadius || 15);
    if (pt.adjusted) {
      this.ui.toast('该位置不适合投放（越界/深水），已自动移到最近陆地区域', 'warn');
    }
  }

  /** 长按 Y 1 秒确认投放后的结算与降落动画。 */
  confirmDropAt(pick) {
    if (!pick) return;
    const r = confirmDrop(this.world, pick.x, pick.z);
    if (!r || !r.ok) {
      this.ui.toast(r?.reason || '无法在此投放', 'bad');
      return;
    }
    this.dropSelecting = false;
    this.dropPick = null;
    this.view?.clearDropPreview?.();
    document.getElementById('game-canvas')?.classList.remove('cursor-crosshair');
    const cfg = dropConfig(this.world);
    const podCount = Math.max(1, this.session.drop?.pods?.length || 1);
    const ms = (cfg.fallTime + Math.max(0, podCount - 1) * cfg.squadStagger + 0.45) * 1000;
    this.dropAnim = { until: performance.now() + ms, point: r.point };
    this.focusWorld(r.point.x, r.point.z);
    this.ui.toast(r.adjusted ? '该位置不适合投放，已移至最近陆地区域；投放舱正在降落…' : '已确认投放点，投放舱正在降落…', 'info');
  }

  ensureDropTip() {
    let el = document.getElementById('drop-scene-tip');
    if (!el) {
      el = document.createElement('div');
      el.id = 'drop-scene-tip';
      el.className = 'drop-scene-tip hidden';
      document.body.appendChild(el);
    }
    return el;
  }

  /** 3D 选点阶段的顶部操作提示。 */
  updateDropTip() {
    const el = this.ensureDropTip();
    if (!this.session?.awaitingDrop) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    if (this.dropPick) {
      el.innerHTML = `投放点：<b>X ${this.dropPick.x.toFixed(0)}m / Z ${this.dropPick.z.toFixed(0)}m</b> · 可再次点击地面修改 · <b>长按 Y 1 秒确认投放</b>`;
    } else {
      el.innerHTML = `在 3D 场景中<b>点击地面选择投放点</b>（青色光圈 = 15m 冲击范围）· WASD / 中键拖动 / 滚轮调整视角 · 选好后<b>长按 Y 1 秒确认</b>`;
    }
  }

  ensureHoldUi() {
    let el = document.getElementById('hold-confirm');
    if (!el) {
      el = document.createElement('div');
      el.id = 'hold-confirm';
      el.className = 'hold-confirm hidden';
      el.innerHTML = '<div class="hold-label"></div><div class="hold-bar"><div class="hold-fill"></div></div><div class="hold-tip">长按 Y 1 秒确认 · 松开取消</div>';
      document.body.appendChild(el);
    }
    return el;
  }

  /** 当前是否有需要长按 Y 确认的重要行为（投放点确认 / 呼叫返回舱）。 */
  currentHoldTarget() {
    if (this.session?.awaitingDrop) return this.dropPick ? { kind: 'drop', label: '确认投放点' } : null;
    if (this.world && this.session?.status === 'active' && this.session.extractionUnlocked) {
      const site = extractionPromptSite(this.world, this.world.session);
      if (site) return { kind: 'extract', siteId: site.id, label: `呼叫返回舱 · ${site.label}` };
    }
    return null;
  }

  /** 每帧刷新长按 Y 确认进度；满 1 秒才真正执行。 */
  updateHoldConfirm(now) {
    const el = this.ensureHoldUi();
    const target = this.currentHoldTarget();
    if (!target) {
      el.classList.add('hidden');
      this._yDownStart = null;
      this._holdFired = false;
      return;
    }
    el.classList.remove('hidden');
    el.querySelector('.hold-label').textContent = target.label;
    const holding = this._yDownStart != null && !this._holdFired;
    const t = holding ? Math.max(0, Math.min(1, (now - this._yDownStart) / 1000)) : 0;
    el.querySelector('.hold-fill').style.width = (t * 100).toFixed(0) + '%';
    el.classList.toggle('holding', holding);
    if (holding && now - this._yDownStart >= 1000) {
      this._holdFired = true;
      this._yDownStart = null;
      if (target.kind === 'drop' && this.dropPick) {
        this.confirmDropAt(this.dropPick);
      } else if (target.kind === 'extract') {
        const site = (this.world.session.extractionSites || []).find(s => s.id === target.siteId);
        if (site && callReturnPod(this.world, this.world.session, site)) {
          this.ui.toast(`${site.label}：已确认呼叫返回舱`, 'good');
        }
      }
    }
  }

  tick(dt) {
    if (!this.session) return;
    // 投放选点阶段：仿真保持暂停，但允许用镜头键/滚轮/中键平移观察全图。
    if (this.session.awaitingDrop) { this.applyCameraKeys(dt); return; }
    if (this.paused || this.dropAnim) return;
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
    this.updateDropTip();
    this.updateHoldConfirm(now);
    if (this.dropAnim && now >= this.dropAnim.until) {
      this.dropAnim = null;
      finishDrop(this.world);
      this.paused = false;
      this.ui?.toast?.('投放舱已着陆：冲击波清除落点附近草树、砸毁下方建筑并杀伤附近敌人，仿真继续', 'good');
    }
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
    if (ev.key === 'y' || ev.key === 'Y') { this._yDownStart = null; this._holdFired = false; }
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
      // 长按 Y 确认（投放点 / 呼叫返回舱）：仅在提示可用时吞掉按键，避免误触。
      if ((ev.key === 'y' || ev.key === 'Y') && !ev.repeat && !ev.target?.closest?.('input, textarea, select')) {
        if (this.currentHoldTarget()) {
          this._yDownStart = performance.now();
          this._holdFired = false;
          ev.preventDefault();
          ev.stopImmediatePropagation();
          return;
        }
      }
      // F1 调试模式（视野锥 + 实时寻路路线）在任何界面都可切换；任务内即时生效。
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
    window.addEventListener('blur', () => { this.keys = {}; this._panStart = null; this._yDownStart = null; this._holdFired = false; });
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
    // 投放选点：左键点击 3D 场景地面选点，中键平移视角。
    if (this.dropSelecting) {
      if (ev.button === 1) { ev.preventDefault(); this._panStart = { x: ev.clientX, y: ev.clientY }; return; }
      if (ev.button === 0) { this.pickDropFromScene(ev.clientX, ev.clientY); }
      return;
    }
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
    if (this.dropSelecting) {
      if (this._panStart) {
        const dx = ev.clientX - this._panStart.x;
        const dy = ev.clientY - this._panStart.y;
        this._panStart = { x: ev.clientX, y: ev.clientY };
        this.middlePan(dx, dy);
      }
      return;
    }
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
    if (this.dropSelecting) { if (ev.button === 1) this._panStart = null; return; }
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
    if (this.dropSelecting) return;
    if (!this.session || this.view?.mode === 'direct' || this.view?.mode === '3d') return;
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

    // 投放选点阶段：只响应镜头键（WASD/旋转/升降），屏蔽其它战场快捷键。
    if (this.dropSelecting && !uiFocused && !(ev.ctrlKey || ev.metaKey)) {
      const cameraHeld = ['panForward', 'panLeft', 'panBack', 'panRight', 'rotateLeft', 'rotateRight', 'zoomIn', 'zoomOut'];
      const hit = cameraHeld.find(a => normalizeKey(binds[a]) === nk);
      if (hit) {
        this.keys[hit] = true;
        if (hit === 'zoomIn' || hit === 'zoomOut') ev.preventDefault();
        return;
      }
      if (!ev.repeat) return;
    }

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

    if (observe3d) {
      // 3D 观察只允许视角切换、暂停 / 返回、镜头操作与选小队；其余按键一律拦截。
      const cameraHeld = ['panForward', 'panLeft', 'panBack', 'panRight', 'rotateLeft', 'rotateRight', 'zoomIn', 'zoomOut'];
      const camHit = (!uiFocused && !(ev.ctrlKey || ev.metaKey))
        ? cameraHeld.find(a => normalizeKey(binds[a]) === nk)
        : null;
      if (camHit) {
        this.keys[camHit] = true;
        if (camHit === 'zoomIn' || camHit === 'zoomOut') ev.preventDefault();
        return;
      }
      const allowed = [binds.view, binds.pause, binds.cancel, binds.cycle];
      for (let i = 1; i <= 9; i++) allowed.push(binds[`squad${i}`]);
      if (!allowed.some(a => normalizeKey(a) === nk)) {
        if (!this._3dHintAt || performance.now() - this._3dHintAt > 1600) {
          this._3dHintAt = performance.now();
          this.ui.toast(`3D 观察模式：只能观察，按 ${keyLabel(binds.view)} 返回战术视角`, 'warn');
        }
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
    this.ui.toast(settings.showVision ? `调试模式：开启（视野锥 + 实时寻路路线，${keyLabel(this.keybinds?.vision || 'f1')}）` : `调试模式：关闭（${keyLabel(this.keybinds?.vision || 'f1')}）`, 'info');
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

  stopSelected() {
    const squads = new Set();
    for (const e of this.selectedUnits()) {
      const ai = e.get('ai');
      const t = e.get('team');
      if (t) squads.add(t.squadId);
      if (ai) {
        ai.order = null; ai.orderType = null; ai.orderPos = null;
        ai.moveTarget = null; ai.path = null; ai.pathIndex = 0; ai.pathGoal = null;
        ai.trigger = false; ai.coverPoint = null;
        // 停止后就地驻守，不沿用旧的 holdPos（例如投放前的初始出生点）。
        const tr = e.get('transform');
        if (tr) ai.holdPos = { x: tr.x, z: tr.z };
      }
    }
    for (const sid of squads) { this.world.squadOrders.delete(sid); cancelSquadQueue(this.world, sid); }
    this.ui.toast('停止', 'info');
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
      ai.orderPos = null;
      ai.coverPoint = null;
      ai.autonomous = false;
      const tr = entity.get('transform');
      if (tr) ai.holdPos = { x: tr.x, z: tr.z };
    }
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
    if (!ai || (ai.jumpY || 0) > 0.02 || ai.swimming) return;
    // 统一胶囊物理：起跳初速度对应跳跃高度 1.2m（g=18 → v0≈6.57），蹲姿在物理层自动降为约 0.6m。
    ai.jumpVel = 6.57;
    ai.jumpY = 0.02;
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
          const n = Math.max(0, Math.floor(Number(args[0] || 0)));
          const wh = campaign.state.warehouse && typeof campaign.state.warehouse === 'object' ? campaign.state.warehouse : (campaign.state.warehouse = {});
          if (!wh.currency || typeof wh.currency !== 'object') wh.currency = {};
          wh.currency[campaign.defaultCurrency] = n;
          campaign.save();
          this.devLog(`通用货币 = ${campaign.formatCost(n)}`, 'ok');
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
    if (this.session.awaitingDrop || this.dropAnim) return; // 选点/降落动画期间不可跳过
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
            F1 调试模式（视野锥 + 实时寻路路线）、F3 性能面板、开发者控制台与反馈表单为固定系统键；接管时用移动键、跳跃、姿态、装填与投掷操作单位。<br>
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
    if (this.session?.awaitingDrop) {
      el.textContent = '投放选点（3D 场景）：左键点击地面选择投放点 · WASD/中键拖动/滚轮调整视角 · 选好后长按 Y 1 秒确认';
      el.style.color = '';
      return;
    }
    if (this.view?.mode === 'direct') {
      const stance = { crouch: '下蹲', stand: '正常', run: '奔跑' }[this.directStance] || '正常';
      const move = `${keyLabel(binds.directForward)}${keyLabel(binds.directLeft)}${keyLabel(binds.directBack)}${keyLabel(binds.directRight)}`;
      el.textContent = `第一人称接管 · ${stance} · ${move}/方向键 移动 · ${keyLabel(binds.jump)} 跳跃 · 右键瞄准 · 左键射击 · ${keyLabel(binds.stance)} 姿态 · ${keyLabel(binds.reload)} 装填 · ${keyLabel(binds.grenade)} 投掷 · ${keyLabel(binds.direct)}/${keyLabel(binds.cancel)} 退出`;
      el.style.color = '';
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
      lines.push(`<b>通用货币</b> ${cc?.formatCost?.(cc.money) ?? 0} · <b>兵营</b> ${cc?.roster?.length ?? 0} 人`);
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
