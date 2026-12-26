import { MapGenerator } from '../map/MapGenerator.js';
import { prepareMissionPoints } from '../campaign/MissionBuilder.js';
import { Rng } from '../core/Rng.js';
import { clamp } from '../core/math.js';
import { KEYBIND_DEFS, KEYBIND_GROUPS, KEYBIND_ORDER, DEFAULT_KEYBINDS, MOUSE_BINDINGS, keybindsFor, keyLabel, normalizeKey, isModifiedKey, applyKeybind, resetKeybind, conflictText } from '../app/Keybinds.js';
import { exportSaveZip, importSaveZip } from '../campaign/SaveZip.js';
import { Campaign } from '../campaign/Campaign.js';
import { InventoryUI } from './InventoryUI.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const OBJ_TEXT = { recon: '侦察', loot: '回收', eliminate: '清除', control: '控制', survive: '坚守' };
const fmtTime = (s) => {
  const m = Math.floor(s / 60), ss = Math.floor(s % 60);
  return `${m}:${String(ss).padStart(2, '0')}`;
};

function keybindGroupsHtml(binds, settings) {
  const cards = KEYBIND_GROUPS.map(group => {
    const ids = KEYBIND_ORDER.filter(id => KEYBIND_DEFS[id].group === group.id);
    if (!ids.length) return '';
    const rows = ids.map(id => {
      const def = KEYBIND_DEFS[id];
      const fixed = !!def.fixed;
      const modified = isModifiedKey(id, settings);
      const alt = (def.altKeys || []).map(keyLabel).join(' / ');
      const search = [def.label, keyLabel(binds[id]), alt, group.title].join(' ').toLowerCase();
      return `<div class="kb-row${modified ? ' modified' : ''}${fixed ? ' fixed' : ''}" data-search="${esc(search)}">
        <span class="kb-name">${modified ? '<i class="kb-dot" title="已修改"></i>' : ''}${esc(def.label)}${alt ? ` <span class="kb-alt">${esc(alt)}</span>` : ''}</span>
        <span class="kb-actions">
          <button class="small-btn kb-key${fixed ? ' fixed' : ''}" data-bind="${id}"${fixed ? ' disabled' : ''}>${esc(keyLabel(binds[id]))}</button>
          ${fixed ? '<span class="kb-fixed">固定</span>' : `<button class="kb-reset" data-reset="${id}" title="恢复默认"${modified ? '' : ' disabled'}>↺</button>`}
        </span>
      </div>`;
    }).join('');
    return `<div class="kb-card" data-group="${group.id}">
      <div class="kb-card-head"><span>${esc(group.title)}</span><span class="kb-count">${ids.length}</span></div>
      <div class="kb-card-desc tiny muted">${esc(group.desc)}</div>
      <div class="kb-rows">${rows}</div>
    </div>`;
  }).join('');

  const mouseRows = MOUSE_BINDINGS.map(m => {
    const search = [m.label, m.binding, '鼠标'].join(' ').toLowerCase();
    return `<div class="kb-row kb-mouse-row" data-search="${esc(search)}">
      <span class="kb-name">${esc(m.label)}</span>
      <span class="kb-actions"><span class="kb-badge">${esc(m.binding)}</span><span class="kb-fixed">固定</span></span>
    </div>`;
  }).join('');
  const mouseCard = `<div class="kb-card kb-mouse-card" data-group="mouse">
    <div class="kb-card-head"><span>鼠标</span><span class="kb-count">${MOUSE_BINDINGS.length}</span></div>
    <div class="kb-card-desc tiny muted">鼠标操作固定绑定，不可修改</div>
    <div class="kb-mouse-grid">${mouseRows}</div>
  </div>`;

  return cards + mouseCard;
}

export class UI {
  constructor(app) {
    this.app = app;
    this.data = app.data;
    this.mainCampaign = app.campaign;
    this.campaign = app.campaign;
    this.sandboxCampaign = null;
    this.sandboxMission = null;
    this.root = document.getElementById('screen-root');
    this.modalRoot = document.getElementById('modal-root');
    this.previewMap = null;
    this.shopReturn = null;
    this.rosterReturn = null;
    this.previewMissionId = null;
    this.deployment = null;
    this.shopTab = 'weapons';
    this.shopCloneId = null;
    this.current = null;
  }

  campaignForSandbox() {
    return this.sandboxCampaign || this.campaign;
  }

  isSandbox() {
    return !!(this.campaign?.sandbox || this.sandboxCampaign);
  }

  /** 离开沙盒或从沙盒返回时必须恢复正式战役，确保正式存档不被读写。 */
  restoreOfficialCampaign() {
    this.campaign = this.mainCampaign;
    this.sandboxCampaign = null;
    this.sandboxMission = null;
    this.deployment = null;
    this.shopReturn = null;
    this.rosterReturn = null;
  }

  showInventory(opts = {}) {
    const returnTo = opts.returnTo || (this.deployment ? () => this.renderDeployment() : () => this.showMissionSelect());
    const inv = new InventoryUI(this, { campaign: this.campaign, returnTo, cloneId: opts.cloneId });
    inv.render();
  }

  clear() {
    if (this._screenCleanup) { this._screenCleanup(); this._screenCleanup = null; }
    this.root.innerHTML = '';
    this.current = null;
    this.closeModal();
  }

  show(html, mount) {
    this.clear();
    this.root.innerHTML = html;
    this.current = mount || null;
    if (mount) mount(this.root);
  }

  backButton() {
    return `<button data-back="1">← 返回</button>`;
  }

  bindBack(fn) {
    this.root.querySelectorAll('[data-back]').forEach(b => { b.onclick = fn; });
  }

  money() {
    if (this.campaign?.sandbox) return '<span class="amber">沙盒 · 资金无限</span>';
    return `<span class="amber">₡ ${this.campaign.money}</span>`;
  }

  // ---------------------------------------------------------------- main menu
  showMainMenu() {
    this.restoreOfficialCampaign();
    this.app.audio?.playMusic('menu');
    const c = this.campaign;
    const hasProgress = !!(c.state.started || c.state.missionsDone > 0 || c.state.totalKills > 0
      || c.state.totalExtracted > 0 || c.state.completed?.length || c.state.mainDone?.length);
    const html = `
      <div class="screen main-menu-screen">
        <div class="main-menu">
          <div class="main-hero">
            <div class="main-kicker">TACTICAL EXTRACTION SIMULATION</div>
            <div class="menu-title">伊利卡拉</div>
            <div class="menu-sub">IRIKURIA · HA</div>
            <div class="main-hero-line"></div>
            <p class="main-tagline">在失联的殖民地边缘，指挥一支克隆小队完成侦察、交战与撤离。<br>每一次呼吸、每一发子弹和每一个留下的人，都会写进行动记录。</p>
            <div class="main-stats">
              <span>资金 <b class="amber">₡ ${c.money}</b></span>
              <span>克隆体 <b>${c.roster.length}</b></span>
              <span>完成任务 <b>${c.state.missionsDone}</b></span>
              <span>累计击杀 <b>${c.state.totalKills}</b></span>
            </div>
          </div>
          <div class="main-actions">
            <div class="main-actions-head"><span>作战终端</span><small>OPERATIONS</small></div>
            ${hasProgress ? '<button class="main-action primary" data-a="continue"><span>继续战役</span><small>返回行动选择 · 兵营 / 装备商店</small></button>' : ''}
            <button class="main-action ${hasProgress ? '' : 'primary'}" data-a="new"><span>新战役</span><small>${hasProgress ? '清除当前进度并重新开始' : '建立新的兵营与资金'}</small></button>
            <button class="main-action" data-a="tutorial"><span>教程</span><small>基础操作、视野与撤离流程</small></button>
            <button class="main-action" data-a="sandbox"><span>沙盒模式</span><small>自定义地图、敌军与目标进行测试</small></button>
            <button class="main-action" data-a="settings"><span>设置</span><small>按键、显示与音频</small></button>
            <button class="main-action" data-a="about"><span>关于</span><small>设计文档与版本信息</small></button>
            <div class="main-actions-foot"><span>F3 查看性能</span><span>本地存档</span></div>
          </div>
        </div>
        <div class="main-footer">即时战术 × 搜打撤 · 2.5D / 3D · 克隆体不会回来</div>
      </div>`;
    this.show(html, (root) => {
      const continueBtn = root.querySelector('[data-a="continue"]');
      if (continueBtn) continueBtn.onclick = () => this.showMissionSelect();
      root.querySelector('[data-a="new"]').onclick = () => this.confirmNewCampaign();
      root.querySelector('[data-a="tutorial"]').onclick = () => this.showTutorial();
      root.querySelector('[data-a="sandbox"]').onclick = () => this.showSandbox();
      const endingBtn = root.querySelector('[data-a="ending"]');
      if (endingBtn) endingBtn.onclick = () => this.showEndingChoice();
      root.querySelector('[data-a="settings"]').onclick = () => this.showSettings();
      root.querySelector('[data-a="about"]').onclick = () => this.showAbout();
    });
  }

  showTutorial() {
    const kb = keybindsFor(this.campaign.state.settings);
    const sections = [
      {
        title: '01 · 部署与套装',
        text: '在行动选择中打开部署界面。先选任务，再把克隆体编入小队。每名克隆体会按型号获得推荐套装；部署前系统会核对仓库库存，不足时询问是否购买。',
        img: 'data/images/tutorial-deploy.svg',
        alt: '部署与套装示意图'
      },
      {
        title: '02 · 视野与接敌',
        text: '普通单位拥有近距离全向视野、140°中距视野和 60°远距视野。携带射程 300 米以上远程武器的单位还会获得 20°超远视野。敌人必须真正看见你才会锁定；墙后和视野外是安全的。',
        img: 'data/images/tutorial-vision.svg',
        alt: '视野锥示意图'
      },
      {
        title: '03 · 指挥与接管',
        text: `左键永久用于点选/框选，右键按当前指令行动。${keyLabel(kb.modeMove)} 移动、${keyLabel(kb.modeMarch)} 急行军、${keyLabel(kb.modeForce)} 强制令只切换右键指令类型；底部会显示当前选中的是哪一个。${keyLabel(kb.selectAll)} 全选，${keyLabel(kb.direct)} 接管单个单位，${keyLabel(kb.split)}/${keyLabel(kb.merge)} 拆分或合并小队。全部按键都可以在「设置 → 按键绑定」中查看和修改。`,
        img: null,
        alt: '指挥与接管示意图',
        html: `<div class="tutorial-diagram">
          <div class="td-box"><div class="td-title">RTS 指挥</div>
            <div class="td-row"><b>左键</b> 点选 / 框选</div>
            <div class="td-row"><b>${keyLabel(kb.modeMove)}</b> 移动 · 低成本路线</div>
            <div class="td-row"><b>${keyLabel(kb.modeMarch)}</b> 急行军 · 最短路线</div>
            <div class="td-row"><b>${keyLabel(kb.modeForce)}</b> 强制令 · 不计代价</div>
            <div class="td-row"><b>右键</b> 执行当前指令 / 攻击</div>
            <div class="td-row"><b>${keyLabel(kb.selectAll)}</b> 全选 · <b>${keyLabel(kb.direct)}</b> 接管</div>
            <div class="td-row"><b>${keyLabel(kb.split)}/${keyLabel(kb.merge)}</b> 拆分 / 合并小队</div>
            <div class="td-row"><b>${keyLabel(kb.speedDown)} ${keyLabel(kb.speedUp)} ${keyLabel(kb.speedReset)}</b> 减速 / 加速 / 复位</div>
            <div class="td-row"><b>${keyLabel(kb.vision)}</b> 视野锥 · <b>${keyLabel(kb.view)}</b> 视角</div>
          </div>
          <div class="td-box"><div class="td-title">直接接管</div>
            <div class="td-row"><b>${keyLabel(kb.directForward)}${keyLabel(kb.directLeft)}${keyLabel(kb.directBack)}${keyLabel(kb.directRight)}</b> 移动</div>
            <div class="td-row"><b>鼠标</b> 观察 / 左键射击</div>
            <div class="td-row"><b>右键</b> 瞄准</div>
            <div class="td-row"><b>${keyLabel(kb.stance)}</b> 切换姿态</div>
            <div class="td-row"><b>${keyLabel(kb.reload)}</b> 装填 · <b>${keyLabel(kb.grenade)}</b> 投掷</div>
            <div class="td-row"><b>${keyLabel(kb.direct)} / ${keyLabel(kb.cancel)}</b> 退出接管</div>
            <div class="td-row muted">接管单位仍受通讯链路限制</div>
          </div>
        </div>`
      },
      {
        title: '04 · 医疗与撤离',
        text: '伤员会失血、疼痛并可能倒地。医疗兵会优先使用绷带、血浆和缝合线；倒地单位需要被拖回或现场急救。完成目标后前往绿色撤离点，坚持到倒计时结束。',
        img: 'data/images/tutorial-medical.svg',
        alt: '医疗与撤离示意图'
      },
      {
        title: '05 · 自主战术',
        text: '你只负责决定路线与目标，细节交给克隆体。它们会自主选择掩体、分配火力、换武器、装填、投掷手雷、躲避炮火、救治伤员、回收附近补给，并在失联时向队长靠拢。',
        img: null,
        alt: '自主战术示意图',
        html: `<div class="tutorial-diagram">
          <div class="td-box"><div class="td-title">玩家决定</div>
            <div class="td-row">路线与集结点</div>
            <div class="td-row">移动 / 急行军 / 强制令</div>
            <div class="td-row">攻击哪个敌人</div>
            <div class="td-row muted">左键框选 · 右键下令</div>
          </div>
          <div class="td-box"><div class="td-title">AI 自主处理</div>
            <div class="td-row">掩体、火力分配、侧翼</div>
            <div class="td-row">装填、换枪、手雷、躲避</div>
            <div class="td-row">医疗、救援、回收补给</div>
            <div class="td-row muted">失联时自动向队长靠拢</div>
          </div>
        </div>`
      }
    ];
    const html = `
      <div class="screen"><div class="screen-inner tutorial-screen">
        <div class="screen-head">
          <h1>教程<small>TRAINING / FIELD MANUAL</small></h1>
          <div class="head-actions"><button data-a="settings">设置</button>${this.backButton()}</div>
        </div>
        <div class="panel tutorial-intro">
          <div class="panel-title">欢迎来到伊利卡拉</div>
          <div class="small muted" style="line-height:1.9">
            你指挥的不是无敌的英雄，而是一批会被子弹、失血和恐惧击倒的克隆体。先学会观察，再学会开火；先学会撤离，再学会胜利。
            点击任意教学图片可放大查看。
          </div>
          <div class="tutorial-quick">
            <span><b>左键</b> 框选</span><span><b>右键</b> 指令</span><span><b>${keyLabel(kb.modeMove)}/${keyLabel(kb.modeMarch)}/${keyLabel(kb.modeForce)}</b> 指令类型</span><span><b>${keyLabel(kb.selectAll)}</b> 全选</span><span><b>${keyLabel(kb.vision)}</b> 视野锥</span><span><b>${keyLabel(kb.direct)}</b> 接管</span><span><b>${keyLabel(kb.view)}</b> 视角</span><span><b>${keyLabel(kb.pause)}</b> 暂停</span><span><b>${keyLabel(kb.speedDown)} ${keyLabel(kb.speedUp)} ${keyLabel(kb.speedReset)}</b> 调速</span>
          </div>
        </div>
        <div class="tutorial-grid">
          ${sections.map(sec => `<div class="panel tutorial-card">
            ${sec.img ? `<img src="${sec.img}" alt="${esc(sec.alt)}" loading="lazy">` : sec.html}
            <h3>${esc(sec.title)}</h3>
            <p>${esc(sec.text)}</p>
          </div>`).join('')}
        </div>
        <div class="row" style="justify-content:center;margin-top:22px">
          <button class="primary" id="tutorial-back">返回主菜单 →</button>
        </div>
      </div></div>`;
    this.show(html, (root) => {
      this.bindBack(() => this.showMainMenu());
      root.querySelector('[data-a="settings"]').onclick = () => this.showSettings();
      root.querySelector('#tutorial-back').onclick = () => this.showMainMenu();
      root.querySelectorAll('.tutorial-card').forEach((card, i) => {
        const sec = sections[i];
        card.onclick = () => this.modal(`
          <div class="modal panel tutorial-lightbox">
            <h2>${esc(sec.title)}</h2>
            ${sec.img ? `<img src="${sec.img}" alt="${esc(sec.alt)}">` : sec.html}
            <p class="muted small" style="line-height:1.9">${esc(sec.text)}</p>
            <div class="row" style="justify-content:flex-end"><button data-x="close">关闭</button></div>
          </div>`, (m) => {
          m.querySelector('[data-x="close"]').onclick = () => this.closeModal();
        });
      });
    });
  }

  showSandbox() {
    this.restoreOfficialCampaign();
    const proc = this.data.missions.procedural;
    const biomes = Object.entries(this.data.mapgen.biomes).map(([k, v]) => `<option value="${k}">${esc(v.name || k)}</option>`).join('');
    const ready = this.campaign.readyRoster();
    const playerOpts = Array.from({ length: Math.max(1, Math.min(ready.length, 12)) }, (_, i) => `<option value="${i + 1}" ${i + 1 === Math.min(ready.length, 6) ? 'selected' : ''}>${i + 1} 人</option>`).join('');
    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head"><h1>沙盒模式<small>SANDBOX / TEST RANGE</small></h1><div class="head-actions">${this.money()}${this.backButton()}</div></div>
        <div class="panel" style="margin-bottom:16px">
          <div class="small muted" style="line-height:1.9">
            沙盒不会扣除空投费用、不会消耗仓库物资，也不会写入战役战果。用于测试地图、敌军规模、AI 与武器手感。
            开始后仍需在部署界面选择参战克隆体。
          </div>
        </div>
        <div class="grid cols-2">
          <div class="panel">
            <div class="panel-title">战场参数</div>
            <div class="sandbox-form">
              <label class="row between"><span>地图生态</span><select id="sb-biome">${biomes}</select></label>
              <label class="row between"><span>地图尺寸</span>
                <span class="row" style="gap:8px;align-items:center">
                  <input type="range" id="sb-size" min="600" max="4000" step="200" value="1000" style="width:150px">
                  <input type="number" id="sb-size-num" min="600" max="4000" step="200" value="1000" style="width:88px">
                  <span class="tiny muted">m</span>
                </span>
              </label>
              <label class="row between"><span>沙暴强度</span>
                <select id="sb-storm">${[['0','无'],['0.3','轻度'],['0.6','中度'],['0.9','重度']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
              </label>
              <label class="row between"><span>参战人数</span><select id="sb-players">${playerOpts}</select></label>
              <label class="row between"><span>火力支援</span><input type="checkbox" id="sb-support"></label>
            </div>
          </div>
          <div class="panel">
            <div class="panel-title">敌军与目标</div>
            <div class="sandbox-form">
              <label class="row between"><span>敌军规模</span>
                <select id="sb-enemies">${[[0,'无'], [4,'4'], [8,'8'], [12,'12'], [20,'20'], [30,'30']].map(([v, l]) => `<option value="${v}" ${v === 8 ? 'selected' : ''}>${l}</option>`).join('')}</select>
              </label>
              <label class="row between"><span>敌军等级</span>
                <select id="sb-diff">${[1,2,3,4,5].map(n => `<option value="${n}" ${n === 2 ? 'selected' : ''}>${n} 级</option>`).join('')}</select>
              </label>
              <label class="row between"><span>主要目标</span>
                <select id="sb-objective">
                  <option value="recon">侦察区域</option>
                  <option value="eliminate">清除 HVT</option>
                  <option value="loot">回收补给</option>
                  <option value="survive">坚守阵地</option>
                </select>
              </label>
              <div class="tiny muted" style="line-height:1.8;margin-top:8px">地图尺寸 600–4000 m，按 200 m 精细度调整；超大地图会自动使用更粗的寻路网格。<br>沙盒会使用当前兵营中“就绪”的克隆体；伤员不会参战。</div>
            </div>
          </div>
        </div>
        <div class="row" style="justify-content:center;margin-top:22px">
          <button class="primary" id="sb-start" style="min-width:220px">进入沙盒部署 →</button>
        </div>
      </div></div>`;
    this.show(html, (root) => {
      this.bindBack(() => this.showMainMenu());
      const range = root.querySelector('#sb-size');
      const num = root.querySelector('#sb-size-num');
      const syncSize = (value) => {
        const n = clamp(Math.round((parseInt(value, 10) || 1000) / 200) * 200, 600, 4000);
        range.value = String(n);
        num.value = String(n);
      };
      range.oninput = () => { num.value = range.value; };
      num.onchange = () => syncSize(num.value);
      root.querySelector('#sb-start').onclick = () => this.startSandbox(root);
    });
  }

  startSandbox(root) {
    const value = (id) => root.querySelector(id)?.value;
    const checked = (id) => !!root.querySelector(id)?.checked;
    const size = clamp(Math.round((parseInt(value('#sb-size-num'), 10) || parseInt(value('#sb-size'), 10) || 1000) / 200) * 200, 600, 4000);
    const biome = value('#sb-biome') || 'temperate';
    const storm = parseFloat(value('#sb-storm')) || 0;
    const diff = clamp(parseInt(value('#sb-diff'), 10) || 2, 1, 5);
    const enemyCount = Math.max(0, parseInt(value('#sb-enemies'), 10) || 0);
    const players = Math.max(1, parseInt(value('#sb-players'), 10) || 6);
    const objective = value('#sb-objective') || 'recon';
    const proc = this.data.missions.procedural;
    const pool = proc.enemyPools[String(diff)] || proc.enemyPools['2'] || ['ScrapBot'];
    const initialCount = Math.ceil(enemyCount * 0.45);
    const garrisonCount = Math.max(0, enemyCount - initialCount);
    const objectiveDef = objective === 'recon'
      ? { type: 'recon', id: 'sb-recon', label: '侦察沙盒区域', radius: 46, count: 1, marker: 0 }
      : objective === 'eliminate'
        ? { type: 'eliminate', id: 'sb-hvt', label: '清除沙盒 HVT', target: 'HVT', count: 1 }
        : objective === 'loot'
          ? { type: 'loot', id: 'sb-loot', label: '回收 3 个补给箱', count: 3 }
          : { type: 'survive', id: 'sb-survive', label: '坚守 120 秒', seconds: 120 };
    const mission = {
      id: 'sandbox-' + Date.now(),
      name: '沙盒演练 · ' + (this.data.mapgen.biomes[biome]?.name || biome),
      difficulty: diff,
      procedural: true,
      sandbox: true,
      briefing: '沙盒测试场。没有战役结算，没有空投费用。调整参数，观察 AI、寻路、视野与战斗表现。',
      map: {
        size, biome, seed: (Date.now() % 999999) + 1,
        waterCoverage: biome === 'desert' ? 0.06 : 0.14,
        outposts: Math.max(2, Math.round(size / 500 * 1.4)), ruins: 0.65
      },
      environment: {
        oxygen: biome === 'vacuum' ? 0.03 : 1.0,
        sandstorm: storm,
        temperature: biome === 'vacuum' ? -60 : biome === 'night' ? 4 : 20,
        wind: 3 + Math.round(storm * 10)
      },
      support: { artillery: checked('#sb-support'), orbital: false },
      objectives: [objectiveDef],
      extraction: { auto: true, radius: 30, hold: 4 },
      enemies: {
        initial: initialCount > 0 ? [{ type: pool[0], count: initialCount }] : [],
        garrison: garrisonCount > 0 ? pool.map(t => ({ type: t, count: Math.max(1, Math.floor(garrisonCount / pool.length)) })) : [],
        waves: []
      },
      reward: { money: 0, unlock: [] },
      limits: { squads: 1, roster: players }
    };
    this.sandboxCampaign = Campaign.createSandbox(this.data, this.mainCampaign || this.app.campaign);
    this.campaign = this.sandboxCampaign;
    this.sandboxMission = mission;
    this.deployment = null;
    this.showDeployment(mission);
    this.deployment.returnTo = 'sandbox';
    this.autoFill();
    this.deployment.returnTo = 'sandbox';
  }

  confirmNewCampaign() {
    // 没有存档时不存在需要清除的进度，直接进入新战役。
    if (!this.campaign.hasSave?.()) {
      this.campaign.reset();
      this.showMissionSelect();
      return;
    }
    this.modal(`
      <div class="modal panel">
        <h2>新战役</h2>
        <p class="muted">当前资金、兵营与任务进度将被清除。确定重新开始？</p>
        <div class="row" style="justify-content:flex-end;margin-top:18px">
          <button data-x="cancel">取消</button>
          <button class="danger" data-x="ok">清除并开始</button>
        </div>
      </div>`, (root) => {
      root.querySelector('[data-x="cancel"]').onclick = () => this.closeModal();
      root.querySelector('[data-x="ok"]').onclick = () => {
        this.campaign.reset();
        this.closeModal();
        this.showMissionSelect();
      };
    });
  }

  // ------------------------------------------------------------ mission select
  mainStoryComplete() {
    const ids = ['tutorial', 'ruins', 'sandstorm', 'vacuum', 'rebel', 'iceRelay'];
    return ids.every(id => (this.campaign.state.mainDone || []).includes(id));
  }

  showEndingChoice() {
    const ending = this.campaign.state.ending;
    if (ending) { this.showEpilogue(ending); return; }
    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head"><h1>终局抉择<small>母舰 · 伊年</small></h1><div class="head-actions">${this.money()}</div></div>
        <div class="panel">
          <div class="small muted" style="line-height:1.9;margin-bottom:18px">
            六次行动已经结束。母舰要求你返回汇报，但你可以选择自己的结局。历史行动会改变尾声，但不会替你做出选择。
          </div>
          <div class="grid cols-3">
            <div class="panel"><div class="panel-title">继续效命</div><div class="small muted">回到机械帝国的编制，继续执行下一轮回收与清剿。你会活下去，但仍是资产。</div><button class="primary" style="width:100%;margin-top:14px" data-ending="loyal">选择忠诚</button></div>
            <div class="panel"><div class="panel-title">主动反抗</div><div class="small muted">把枪口转向培育你的帝国。胜算很低，但这是你自己的决定。</div><button class="danger" style="width:100%;margin-top:14px" data-ending="betray">选择背叛</button></div>
            <div class="panel"><div class="panel-title">脱离监管</div><div class="small muted">带着战利品和还能信任的同伴离开航线，消失在星图边缘。</div><button style="width:100%;margin-top:14px" data-ending="flee">选择逃离</button></div>
          </div>
        </div>
      </div></div>`;
    this.show(html, (root) => {
      root.querySelectorAll('[data-ending]').forEach(b => {
        b.onclick = () => {
          this.campaign.state.ending = b.dataset.ending;
          this.campaign.save();
          this.showEpilogue(b.dataset.ending);
        };
      });
    });
  }

  showEpilogue(ending) {
    const text = {
      loyal: '你回到母舰，交出记录芯片。帝国为你更换了新的编号，也为你保留了旧的伤。下一批克隆人会在清晨被唤醒。',
      betray: '你关闭了敌我识别，把第一发子弹送进母舰的指挥舱。星图上多了一条无法回头的航线，也多了几个愿意跟随你的名字。',
      flee: '返回舱没有按预定航线降落。你们切断通讯，带着战利品和伤员消失在冰层之下。帝国会记住你们，但暂时找不到你们。'
    }[ending] || '行动结束。';
    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head"><h1>尾声<small>HA / 伊利卡拉</small></h1><div class="head-actions">${this.money()}</div></div>
        <div class="panel"><div class="panel-title">你的选择</div><div class="small" style="line-height:2;font-size:16px">${esc(text)}</div>
        <div class="sep"></div><div class="tiny muted">累计完成行动 ${this.campaign.state.missionsDone} 次 · 累计击杀 ${this.campaign.state.totalKills} · 累计撤离 ${this.campaign.state.totalExtracted} 人次</div>
        <button class="primary" style="margin-top:18px" id="epilogue-back">返回行动选择 →</button></div>
      </div></div>`;
    this.show(html, (root) => { root.querySelector('#epilogue-back').onclick = () => this.showMissionSelect(); });
  }

  showMissionSelect() {
    this.restoreOfficialCampaign();
    if (this.campaign.state.missionsDone >= 2) {
      this.campaign.ensureContracts(3);
    }
    const missions = this.campaign.availableMissions(this.data.missions);
    const contracts = this.campaign.state.contracts.filter(c => !this.campaign.state.completed?.includes(c.id));
    const card = (m) => {
      const biome = this.data.mapgen.biomes[m.map.biome] || this.data.mapgen.biomes.temperate;
      const diff = m.difficulty || 1;
      const stars = Array.from({ length: 5 }, (_, i) => `<span class="${i < diff ? '' : 'off'}">★</span>`).join('');
      const objs = (m.objectives || []).map(o => `<div>${esc(o.label)}</div>`).join('');
      const enemyCount = (m.enemies?.initial || []).reduce((s, g) => s + g.count, 0) + (m.enemies?.garrison || []).reduce((s, g) => s + g.count, 0);
      return `<div class="panel mission-card">
        <div class="row between"><span class="kicker">${m.procedural ? '合同' : '行动'}</span><span class="tag">${esc(biome.name)}</span></div>
        <h3>${esc(m.name)}</h3>
        <div class="row between small"><span class="diff">${stars}</span><span class="muted">${m.map.size}m · 敌军约 ${enemyCount}</span></div>
        <div class="brief">${esc(m.briefing || '')}</div>
        <div class="obj-list">${objs}</div>
        <div class="card-foot">
          <span class="small amber">₡ ${m.reward?.money || 0} + 战利品</span>
          <button class="primary" data-mission="${esc(m.id)}">部署 →</button>
        </div>
      </div>`;
    };
    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>行动选择<small>战役 / 合同</small></h1>
          <div class="head-actions">
            ${this.money()}
            <button data-a="inventory">仓库与配装</button>
            <button data-a="roster">兵营</button>
            <button data-a="shop">装备商店</button>
            ${this.mainStoryComplete() ? `<button class="primary" data-a="ending">${this.campaign.state.ending ? '查看终局' : '终局抉择'}</button>` : ''}
            ${this.backButton()}
          </div>
        </div>
        <div class="grid cols-3">${missions.map(card).join('')}</div>
        ${contracts.length ? `<div class="panel-title" style="margin:26px 0 12px">可接合同</div><div class="grid cols-3">${contracts.map(card).join('')}</div>` : ''}
        <div class="panel-title" style="margin:26px 0 12px">行动记录</div>
        <div class="panel small muted" style="line-height:1.9">
          已完成行动 ${this.campaign.state.missionsDone} 次 · 累计击杀 ${this.campaign.state.totalKills} · 累计撤离 ${this.campaign.state.totalExtracted} 人次<br>
          提示：任何克隆人都可任队长并携带通讯设备；幻星（IRI-7）只能经腐化（IRI-4）接令。失去精英后小队不再进行目标分配。任务完成后前往撤离点带走战利品。
        </div>
      </div></div>`;
    this.show(html, (root) => {
      root.querySelectorAll('[data-mission]').forEach(b => {
        b.onclick = () => {
          const id = b.dataset.mission;
          const mission = this.data.missions[id] || this.campaign.getContract(id);
          if (mission) this.showDeployment(mission);
        };
      });
      this.bindBack(() => this.showMainMenu());
      root.querySelector('[data-a="inventory"]').onclick = () => this.showInventory({ returnTo: () => this.showMissionSelect() });
      root.querySelector('[data-a="roster"]').onclick = () => {
        this.rosterReturn = () => this.showMissionSelect();
        this.showRoster();
      };
      root.querySelector('[data-a="shop"]').onclick = () => {
        this.shopReturn = () => this.showMissionSelect();
        this.showShop();
      };
      const endingBtn = root.querySelector('[data-a="ending"]');
      if (endingBtn) endingBtn.onclick = () => this.showEndingChoice();
    });
  }

  // --------------------------------------------------------------- deployment
  showDeployment(mission) {
    if (mission?.sandbox) {
      if (!this.sandboxCampaign) {
        this.sandboxCampaign = Campaign.createSandbox(this.data, this.mainCampaign || this.app.campaign);
      }
      this.campaign = this.sandboxCampaign;
      this.sandboxMission = mission;
    } else if (this.campaign?.sandbox) {
      this.campaign = this.mainCampaign;
      this.sandboxCampaign = null;
      this.sandboxMission = null;
    }
    const limits = mission.limits || {};
    const maxSquads = Math.min(this.data.economy.maxSquads, limits.squads || 2);
    let fresh = false;
    if (!this.deployment || this.deployment.missionId !== mission.id) {
      fresh = true;
      this.deployment = {
        missionId: mission.id,
        insertionIndex: 0,
        extractionIndex: 0,
        selectedSquad: 'A',
        selectedCloneId: null,
        squads: Array.from({ length: maxSquads }, (_, i) => ({ id: String.fromCharCode(65 + i), units: [], captainId: null }))
      };
    }
    this.deployment.mission = mission;
    this.deployment.maxSquads = maxSquads;
    const readyIds = new Set(this.campaign.readyRoster().map(c => c.id));
    for (const sq of this.deployment.squads) {
      sq.units = sq.units.filter(u => readyIds.has(u.rosterId));
      if (!sq.units.some(u => u.rosterId === sq.captainId)) sq.captainId = sq.units[0]?.rosterId || null;
    }
    this.ensurePreview(mission);
    if (fresh && !this.deployment.squads.some(sq => sq.units.length) && this.campaign.readyRoster().length) {
      this.autoFill();
    } else {
      this.renderDeployment();
    }
  }

  ensurePreview(mission) {
    if (this.previewMissionId === mission.id && this.previewMap) return;
    try {
      this.previewMap = new MapGenerator(this.data).generate(mission);
      this.previewMissionId = mission.id;
    } catch (e) {
      console.error(e);
      this.previewMap = null;
    }
  }

  /** 与 MissionBuilder 共用同一随机序列，预览最终插入/撤离点，避免部署页与实际任务偏差。 */
  preparedPoints(mission, dep) {
    const map = this.previewMap;
    if (!map) return null;
    const insRaw = map.insertionZones[dep.insertionIndex] || map.insertionZones[0];
    const extRaw = map.extractionZones[dep.extractionIndex] || map.extractionZones[0];
    if (!insRaw || !extRaw) return null;
    try {
      const rng = new Rng((mission.map?.seed || 1337) ^ 0x9e3779b9);
      return prepareMissionPoints(map, rng, insRaw, extRaw);
    } catch (e) {
      console.error(e);
      return null;
    }
  }

  deployMission() {
    return this.deployment?.mission;
  }

  allDeployedIds() {
    return new Set(this.deployment.squads.flatMap(s => s.units.map(u => u.rosterId)));
  }

  renderDeployment() {
    const mission = this.deployMission();
    const dep = this.deployment;
    const squadSize = this.data.economy.squadSize + (this.campaign.upgrades.squad || 0);
    const deployed = this.allDeployedIds();
    const roster = this.campaign.readyRoster();
    const selectedClone = dep.selectedCloneId ? this.campaign.getClone(dep.selectedCloneId) : null;
    const selectedSquad = dep.squads.find(s => s.id === dep.selectedSquad) || dep.squads[0];
    const selectedSquadFull = selectedSquad && selectedSquad.units.length >= squadSize;
    const totalSelected = dep.squads.reduce((s, q) => s + q.units.length, 0);
    const maxRoster = mission.limits?.roster || 20;

    const rosterRows = roster.map(c => {
      const def = this.data.units[c.type];
      const inSquad = dep.squads.find(s => s.units.some(u => u.rosterId === c.id));
      const disabled = !inSquad && (selectedSquadFull || totalSelected >= maxRoster);
      return `<div class="clone-row ${dep.selectedCloneId === c.id ? 'selected' : ''} ${disabled ? 'disabled' : ''}" data-clone="${c.id}">
        <input type="checkbox" ${inSquad ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
        <div class="clone-name"><b>${esc(c.name)}</b><small>${esc(def.label)} · ${c.xp} 经验 · ${inSquad ? '小队 ' + inSquad.id : '待命'}</small></div>
        <span class="tiny muted">${c.status === 'recovering' ? '恢复中' : ''}</span>
      </div>`;
    }).join('') || '<div class="empty-note">没有可部署的克隆体。去兵营招募。</div>';

    const squadHtml = dep.squads.map(sq => {
      const hasMarksman = sq.units.some(u => this.data.units[this.campaign.getClone(u.rosterId)?.type]?.role === 'marksman');
      const hasRadio = sq.units.some(u => this.data.units[this.campaign.getClone(u.rosterId)?.type]?.role === 'radio');
      const hasCmd = sq.units.some(u => this.data.units[this.campaign.getClone(u.rosterId)?.type]?.role === 'commander');
      const units = sq.units.map(u => {
        const c = this.campaign.getClone(u.rosterId);
        if (!c) return '';
        return `<div class="row between small" style="padding:2px 0"><span>${esc(c.name)} <span class="muted">${esc(this.data.units[c.type].label)}</span></span><button class="small-btn ghost" data-remove="${c.id}">×</button></div>`;
      }).join('') || '<div class="tiny muted">空</div>';
      const captainOptions = sq.units.map(u => {
        const c = this.campaign.getClone(u.rosterId);
        return c ? `<option value="${c.id}" ${sq.captainId === c.id ? 'selected' : ''}>${esc(c.name)} · ${esc(this.data.units[c.type].label)}</option>` : '';
      }).join('');
      return `<div class="squad-box">
        <h4>小队 ${sq.id} · ${sq.units.length}/${squadSize}</h4>
        ${sq.units.length ? `<div class="row between tiny" style="margin-bottom:4px"><span>队长</span><select data-captain="${sq.id}" style="max-width:140px">${captainOptions}</select></div>` : ''}
        ${units}
        ${sq.units.length && hasMarksman && !hasRadio ? '<div class="warn">幻星只能经腐化（IRI-4）接令：该小队将失联</div>' : ''}
        ${sq.units.length && !hasCmd ? '<div class="warn">缺少精英：无目标分配</div>' : ''}
      </div>`;
    }).join('');

    let loadoutHtml = '<div class="empty-note">从左侧选择一名克隆体来配置套装。</div>';
    if (selectedClone) loadoutHtml = this.loadoutEditor(selectedClone);
    const deployedUnits = dep.squads.flatMap(sq => sq.units);
    const isSandbox = !!(mission.sandbox || this.campaign.sandbox);
    const kitShortages = isSandbox ? [] : this.campaign.kitShortages(deployedUnits);
    const warehouseHtml = isSandbox
      ? '<div class="warehouse-box"><div class="tiny green">沙盒模式：不检查、不消耗仓库物资。</div></div>'
      : this.warehouseHtml(kitShortages);
    const lowOxygen = (mission.environment?.oxygen ?? 1) < 0.35;
    const unsealed = dep.squads.flatMap(s => s.units).map(u => this.campaign.getClone(u.rosterId)).filter(c => c && !this.data.economy.armor[c.equipment.armor]?.sealed);
    const oxygenWarning = lowOxygen && unsealed.length ? `<div class="danger-box">缺氧环境：${unsealed.length} 名克隆体未装备密封护甲，部署后会持续窒息。</div>` : '';

    const ins = this.previewMap?.insertionZones || [];
    const ext = this.previewMap?.extractionZones || [];
    const prepared = this.preparedPoints(mission, dep);
    this._previewPrepared = prepared;
    const zoneOptions = (list, kind, actual) => list.map((z, i) => {
      const p = i === dep[kind + 'Index'] && actual ? actual : z;
      return `
      <div class="zone-option ${dep[kind + 'Index'] === i ? 'active' : ''}" data-${kind}="${i}">
        <span>${esc(z.label || ('点位 ' + (i + 1)))}</span><small>${Math.round(p.x)}, ${Math.round(p.z)}</small>
      </div>`;
    }).join('') || '<div class="tiny muted">地图生成中…</div>';
    const pointWarning = prepared?.warnings?.length
      ? `<div class="tiny amber" style="margin-top:6px">${esc(prepared.warnings.join(' · '))}</div>`
      : '';

    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>部署<small>${esc(mission.name)}</small></h1>
          <div class="head-actions">${this.money()}<button data-a="roster">兵营</button><button data-a="shop">商店</button>${this.backButton()}</div>
        </div>
        <div class="deploy-layout">
          <div class="stack">
            <div class="panel">
              <div class="panel-title">任务简报</div>
              <div class="small muted" style="line-height:1.7">${esc(mission.briefing)}</div>
              <div class="sep"></div>
              <div class="objective-list">${(mission.objectives || []).map(o => `<div class="obj"><div class="label">${esc(o.label)}</div></div>`).join('')}</div>
              <div class="sep"></div>
              <div class="env-grid">
                <span>生态 <b>${esc(this.data.mapgen.biomes[mission.map.biome]?.name || mission.map.biome)}</b></span>
                <span>地图 <b>${mission.map.size}m</b></span>
                <span>氧气 <b>${Math.round((mission.environment?.oxygen ?? 1) * 100)}%</b></span>
                <span>沙暴 <b>${Math.round((mission.environment?.sandstorm || 0) * 100)}%</b></span>
                <span>火力支援 <b>${mission.support?.artillery ? '可用' : '不可用'}</b></span>
                <span>轨道支援 <b>${mission.support?.orbital ? '可用' : '不可用'}</b></span>
                <span>撤离风险 <b class="${mission.extraction?.antiAir ? 'red' : 'green'}">${mission.extraction?.antiAir ? '防空覆盖' : '低'}</b></span>
              </div>
            </div>
            <div class="panel">
              <div class="panel-title">插入点</div>
              ${zoneOptions(ins, 'insertion', prepared?.insertion)}
              <div class="panel-title" style="margin-top:14px">撤离点</div>
              ${zoneOptions(ext, 'extraction', prepared?.extraction)}
              ${pointWarning}
            </div>
          </div>

          <div class="stack">
            <div class="panel">
              <div class="panel-title">兵员编组</div>
              <div class="row between small" style="margin-bottom:6px">
                <span>已选 ${totalSelected}/${maxRoster}</span>
                <span class="muted">每队上限 ${squadSize}</span>
              </div>
              <div class="row" style="margin-bottom:8px">
                <span class="tiny muted">分配到</span>
                <select id="squad-pick">${dep.squads.map(s => `<option value="${s.id}" ${s.id === dep.selectedSquad ? 'selected' : ''}>小队 ${s.id}</option>`).join('')}</select>
                <button class="small-btn" id="auto-fill">自动编组</button>
              </div>
              <div style="max-height:300px;overflow:auto">${rosterRows}</div>
            </div>
            <div class="panel">
              <div class="panel-title">小队状态</div>
              <div class="grid cols-2">${squadHtml}</div>
            </div>
            <div class="panel">
              <div class="panel-title">插入区域预览</div>
              <canvas class="preview-canvas" id="deploy-preview"></canvas>
              <div class="tiny muted" style="margin-top:6px">青色=插入点 · 绿色=撤离点 · 橙色=据点</div>
            </div>
          </div>

          <div class="stack">
            <div class="panel">
              <div class="row between"><div class="panel-title">套装与仓库</div><button class="small-btn" data-a="inventory-panel">仓库与配装</button></div>
              ${oxygenWarning}
              ${warehouseHtml}
              ${loadoutHtml}
            </div>
            <div class="panel">
              <div class="row between">
                <span class="small muted">${totalSelected === 0 ? '至少选择 1 名克隆体' : isSandbox ? `沙盒演练 · ${totalSelected} 人 · 无空投费用` : `空投 ₡${(this.data.economy.airdropBase || 0) + (this.data.economy.airdropPerPerson || 0) * totalSelected} · 返回舱（${this.data.economy.returnPodCapacity || 10} 人/具）₡${Math.ceil(totalSelected / (this.data.economy.returnPodCapacity || 10)) * (this.data.economy.returnPodBase || 0)}`}</span>
                <button class="primary" id="start-mission" ${totalSelected === 0 ? 'disabled' : ''}>开始任务 →</button>
              </div>
            </div>
          </div>
        </div>
      </div></div>`;
    this.show(html, (root) => {
      this.bindBack(() => this.deployment?.returnTo === 'sandbox' ? this.showSandbox() : this.showMissionSelect());
      const openInventory = () => this.showInventory({ returnTo: () => this.renderDeployment() });
      root.querySelector('[data-a="inventory-panel"]').onclick = openInventory;
      root.querySelector('[data-a="roster"]').onclick = () => {
        this.rosterReturn = () => this.renderDeployment();
        this.showRoster();
      };
      root.querySelector('[data-a="shop"]').onclick = () => {
        this.shopReturn = () => this.renderDeployment();
        this.showShop();
      };
      const endingBtn = root.querySelector('[data-a="ending"]');
      if (endingBtn) endingBtn.onclick = () => this.showEndingChoice();
      const pick = root.querySelector('#squad-pick');
      pick.onchange = () => { dep.selectedSquad = pick.value; this.renderDeployment(); };
      root.querySelector('#auto-fill').onclick = () => this.autoFill();
      root.querySelectorAll('[data-clone]').forEach(row => {
        const id = row.dataset.clone;
        const cb = row.querySelector('input');
        row.onclick = (ev) => {
          if (ev.target === cb) return;
          dep.selectedCloneId = id;
          this.renderDeployment();
        };
        cb.onchange = () => {
          if (cb.checked) this.addToSquad(id);
          else this.removeFromSquad(id);
          dep.selectedCloneId = id;
          this.renderDeployment();
        };
      });
      root.querySelectorAll('[data-remove]').forEach(b => {
        b.onclick = (ev) => { ev.stopPropagation(); this.removeFromSquad(b.dataset.remove); this.renderDeployment(); };
      });
      root.querySelectorAll('[data-captain]').forEach(sel => {
        sel.onchange = () => {
          const sq = dep.squads.find(q => q.id === sel.dataset.captain);
          if (sq) { sq.captainId = sel.value; this.renderDeployment(); }
        };
      });
      root.querySelectorAll('[data-insertion]').forEach(el => {
        el.onclick = () => { dep.insertionIndex = parseInt(el.dataset.insertion, 10); this.renderDeployment(); };
      });
      root.querySelectorAll('[data-extraction]').forEach(el => {
        el.onclick = () => { dep.extractionIndex = parseInt(el.dataset.extraction, 10); this.renderDeployment(); };
      });
      root.querySelector('#start-mission').onclick = () => this.startFromDeployment();
      this.drawPreview(root.querySelector('#deploy-preview'));
      this.bindLoadout(root);
    });
  }

  autoFill() {
    const dep = this.deployment;
    const mission = dep.mission;
    const max = mission.limits?.roster || 20;
    const size = this.data.economy.squadSize + (this.campaign.upgrades.squad || 0);
    const ready = this.campaign.readyRoster();
    for (const sq of dep.squads) { sq.units = []; sq.captainId = null; }
    let i = 0;
    for (const c of ready) {
      if (i >= max) break;
      const sq = dep.squads[Math.min(dep.squads.length - 1, Math.floor(i / size))];
      if (sq.units.length >= size) { i++; continue; }
      sq.units.push({ rosterId: c.id, loadout: c.equipment });
      i++;
    }
    for (const sq of dep.squads) {
      if (!sq.units.length) continue;
      const receiver = sq.units.find(u => this.data.units[this.campaign.getClone(u.rosterId)?.type]?.comms?.receiver);
      sq.captainId = (receiver || sq.units[0]).rosterId;
    }
    dep.selectedCloneId = ready[0]?.id || null;
    this.renderDeployment();
  }

  addToSquad(cloneId) {
    const dep = this.deployment;
    if (this.allDeployedIds().has(cloneId)) return;
    const sq = dep.squads.find(s => s.id === dep.selectedSquad) || dep.squads[0];
    const size = this.data.economy.squadSize + (this.campaign.upgrades.squad || 0);
    const max = dep.mission.limits?.roster || 20;
    if (sq.units.length >= size) return;
    if (this.allDeployedIds().size >= max) return;
    sq.units.push({ rosterId: cloneId, loadout: this.campaign.getClone(cloneId).equipment });
    if (!sq.captainId) sq.captainId = cloneId;
  }

  removeFromSquad(cloneId) {
    for (const sq of this.deployment.squads) {
      sq.units = sq.units.filter(u => u.rosterId !== cloneId);
      if (sq.captainId === cloneId) sq.captainId = sq.units[0]?.rosterId || null;
    }
  }

  warehouseHtml(shortages = []) {
    const wh = this.campaign.warehouseSummary();
    const hasAny = ['weapons', 'armor', 'ammo', 'items'].some(k => wh[k].length);
    if (!hasAny) return '<div class="tiny muted" style="margin-bottom:8px">仓库为空。部署时系统会提示购买缺失物资。</div>';
    const group = (label, list, limit = 6) => list.length
      ? `<div class="wh-row"><span>${label}</span><span>${list.slice(0, limit).map(x => `${esc(x.name)} ×${x.n}`).join(' · ')}${list.length > limit ? ' …' : ''}</span></div>`
      : '';
    const shortHtml = shortages.length
      ? `<div class="danger-box" style="margin-top:8px">仓库不足：${shortages.slice(0, 6).map(s => `${esc(s.name)} 缺 ${s.missing}`).join(' · ')}${shortages.length > 6 ? ' …' : ''}<br>开始任务时会询问是否购买，预计 ₡${this.campaign.shortageCost(shortages)}。</div>`
      : '<div class="tiny green" style="margin-top:6px">当前编组所需套装库存充足，部署时自动扣除。</div>';
    return `<div class="warehouse-box">
      <div class="tiny muted" style="margin-bottom:4px">共享仓库</div>
      ${group('武器', wh.weapons)}
      ${group('护甲', wh.armor)}
      ${group('弹药', wh.ammo)}
      ${group('物品', wh.items)}
      ${shortHtml}
    </div>`;
  }

  loadoutEditor(clone) {
    const def = this.data.units[clone.type];
    const e = clone.equipment;
    const weapons = Object.keys(this.data.economy.weaponPrices);
    const canGuns = def.canUseGuns !== false;
    const primaryOptions = canGuns ? weapons : [def.builtinWeapon || '溶解射线'];
    const sidearmOptions = canGuns ? ['', ...weapons.filter(w => this.data.weapons[w]?.class === 'pistol')] : [''];
    const armorOptions = Object.keys(this.data.economy.armor).filter(k => !k.startsWith('_'));
    const ammoTypes = new Set();
    if (e.primary && this.data.weapons[e.primary]?.ammo) ammoTypes.add(this.data.weapons[e.primary].ammo);
    if (e.sidearm && this.data.weapons[e.sidearm]?.ammo) ammoTypes.add(this.data.weapons[e.sidearm].ammo);
    for (const k of Object.keys(e.ammo)) ammoTypes.add(k);
    const treatmentKeys = Object.keys(this.data.medical.treatments).filter(k => !k.startsWith('_'));
    const explosiveKeys = Object.keys(this.data.explosives).filter(k => !k.startsWith('_'));
    const itemKeys = [...treatmentKeys, ...explosiveKeys];
    const mass = this.campaign.loadoutMass(clone);
    const cap = this.campaign.capacity(clone);
    const over = mass > cap;
    const pdef = e.primary ? this.data.weapons[e.primary] : null;
    const kits = this.campaign.kitOptionsFor(clone);
    const kitId = clone.kit || this.campaign.defaultKitForType(clone.type);
    const kit = this.campaign.kitDef(kitId);

    return `
      <div class="row between"><div><div style="font-size:16px">${esc(clone.name)}</div><div class="tiny muted">${esc(def.label)} · ${clone.xp} 经验 · 等级 ${clone.rank}</div></div><span class="tag">${esc(def.label)}</span></div>
      <div class="sep"></div>
      <div class="loadout-row"><label>套装</label><select data-kit>${kits.map(k => `<option value="${esc(k.id)}" ${kitId === k.id ? 'selected' : ''}>${esc(k.name)}</option>`).join('')}</select></div>
      <div class="kit-desc">${esc(kit?.desc || '')}</div>
      ${pdef ? `<div class="tiny muted" style="line-height:1.6;margin-top:4px">${esc(pdef.name)} · 伤害 ${pdef.damage}${pdef.pellets > 1 ? '×' + pdef.pellets : ''} · 弹匣 ${pdef.mag} · 射程 ${pdef.range}m（优势 ${pdef.preferredRange}m）</div>` : ''}
      <div class="sep"></div>
      <div class="row between tiny"><span>负重</span><span class="${over ? 'red' : 'muted'}">${mass.toFixed(1)} / ${cap.toFixed(1)} kg</span></div>
      <div class="mass-bar ${over ? 'over' : ''}"><i style="width:${Math.min(100, mass / Math.max(1, cap) * 100)}%"></i></div>
      ${over ? '<div class="danger-box">超重：移动速度与命中率下降。</div>' : ''}
      <details class="advanced-loadout">
        <summary>高级配置（微调武器 / 弹药 / 物品）</summary>
        <div class="loadout-row"><label>主武器</label><select data-eq="primary">${primaryOptions.map(w => `<option value="${esc(w)}" ${e.primary === w ? 'selected' : ''}>${esc(w)}${this.data.economy.weaponPrices[w] ? ' · ₡' + this.data.economy.weaponPrices[w] : ''}</option>`).join('')}</select></div>
        <div class="loadout-row"><label>副武器</label><select data-eq="sidearm">${sidearmOptions.map(w => `<option value="${esc(w)}" ${e.sidearm === w ? 'selected' : ''}>${w ? esc(w) : '无'}</option>`).join('')}</select></div>
        <div class="loadout-row"><label>护甲</label><select data-eq="armor">${armorOptions.map(a => `<option value="${esc(a)}" ${e.armor === a ? 'selected' : ''}>${esc(a)} · ₡${this.data.economy.armor[a].price}</option>`).join('')}</select></div>
        <div class="tiny muted" style="margin:8px 0 4px">弹药（发）</div>
        ${[...ammoTypes].map(k => `<div class="loadout-row"><label>${esc(k)}</label><div class="row"><input type="number" min="0" step="1" value="${e.ammo[k] || 0}" data-ammo="${esc(k)}"><span class="tiny muted">× ${this.data.ammo[k]?.mass || 0.02}kg</span></div></div>`).join('') || '<div class="tiny muted">无</div>'}
        <div class="tiny muted" style="margin:8px 0 4px">物品（件）</div>
        ${itemKeys.map(k => `<div class="loadout-row"><label>${esc(k)}</label><div class="row"><input type="number" min="0" step="1" value="${e.items[k] || 0}" data-item="${esc(k)}"><span class="tiny muted">× ${(this.data.medical.treatments[k] || this.data.explosives[k])?.mass || 0.1}kg</span></div></div>`).join('')}
        <div class="row" style="margin-top:8px"><button class="small-btn" data-autoammo="1">补满弹药</button><button class="small-btn" data-clear="1">清空</button></div>
      </details>`;
  }

  warehouseHave(kind, name) {
    return this.campaign.state?.warehouse?.[kind]?.[name] || 0;
  }

  /** 先扣共享仓库库存，不足部分再用资金补购并返回花费；整单原子，失败时资金与背包都不变。 */
  acquireToClone(kind, name, count, clone) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    if (!n) return { ok: true, cost: 0 };
    const c = this.campaign;
    if (!clone) return { ok: false, reason: '请先选择克隆体' };
    const meta = c.itemMeta(kind, name);
    if (!meta) return { ok: false, reason: '未知物品' };
    if (c.sandbox) {
      const r = c.transferToClone(clone.id, kind, name, n);
      return r.ok ? { ...r, cost: 0 } : r;
    }
    const fromWarehouse = Math.min(n, this.warehouseHave(kind, name));
    const shortage = n - fromWarehouse;
    let cost = 0;
    if (shortage > 0) {
      const price = kind === 'ammo' ? (this.data.ammo?.[name]?.price || 0) : (meta.price || 0);
      cost = Math.ceil(price * shortage);
      if (c.money < cost) return { ok: false, reason: `资金不足：补购 ${shortage} 需要 ₡${cost}` };
    }
    const nextMass = c.loadoutMass(clone) + (meta.mass || 0) * n;
    const cap = c.capacity(clone);
    if (nextMass > cap + 1e-9) {
      return { ok: false, reason: `超出负重上限（${nextMass.toFixed(1)}/${cap.toFixed(1)} kg）` };
    }
    const snapshot = c._snapshot();
    if (shortage > 0) {
      const buy = kind === 'ammo' ? c.buyAmmo(name, shortage, clone.id) : c.buyItem(name, shortage, clone.id);
      if (!buy.ok) { c._restore(snapshot); c.save(); return buy; }
    }
    if (fromWarehouse > 0) {
      const r = c.transferToClone(clone.id, kind, name, fromWarehouse);
      if (!r.ok) { c._restore(snapshot); c.save(); return r; }
    }
    return { ok: true, cost };
  }

  /** 装备槽统一规则：仓库有货直接装，缺货才购买；返回 cost 便于提示花费。 */
  equipViaWarehouseOrBuy(clone, slot, name) {
    const c = this.campaign;
    const kind = slot === 'armor' ? 'armor' : 'weapons';
    const direct = c.equipFromWarehouse(clone.id, slot, name);
    if (direct.ok || c.sandbox || direct.reason !== '仓库库存不足') return { ...direct, cost: 0 };
    const price = kind === 'weapons'
      ? (this.data.economy?.weaponPrices?.[name] || 0)
      : (this.data.economy?.armor?.[name]?.price || 0);
    if (c.money < price) return { ok: false, reason: `资金不足：需 ₡${price}` };
    const buy = kind === 'weapons' ? c.buyWeapon(name, clone.id, slot) : c.buyArmor(name, clone.id);
    return buy.ok ? { ...buy, cost: buy.cost ?? price } : buy;
  }

  bindLoadout(root) {
    const clone = this.deployment.selectedCloneId ? this.campaign.getClone(this.deployment.selectedCloneId) : null;
    if (!clone) return;
    const e = clone.equipment;
    root.querySelectorAll('[data-kit]').forEach(sel => {
      sel.onchange = () => {
        const r = this.campaign.applyKitDetailed(clone, sel.value);
        if (!r.ok) {
          this.toast(r.reason || '无法切换套装', 'bad');
          sel.value = clone.kit || this.campaign.defaultKitForType(clone.type);
          return;
        }
        this.renderDeployment();
      };
    });
    root.querySelectorAll('[data-eq]').forEach(sel => {
      sel.onchange = () => {
        const key = sel.dataset.eq;
        if (key === 'primary' || key === 'sidearm') {
          const next = sel.value || null;
          if (!next) {
            if (!e[key]) return;
            const r = this.campaign.unequipToWarehouse(clone.id, key);
            if (!r.ok) { this.toast(r.reason || '无法卸下', 'bad'); sel.value = e[key] || ''; return; }
            this.renderDeployment();
            return;
          }
          if (next === e[key]) return;
          const r = this.equipViaWarehouseOrBuy(clone, key, next);
          if (!r.ok) { this.toast(r.reason || '无法装备', 'bad'); sel.value = e[key] || ''; return; }
          this.toast(r.cost ? `已购买并装备 ${next} · 花费 ₡${r.cost}` : `已从仓库装备 ${next}`, 'info');
        } else if (key === 'armor') {
          if (sel.value === e.armor) return;
          const r = this.equipViaWarehouseOrBuy(clone, 'armor', sel.value);
          if (!r.ok) { this.toast(r.reason || '无法装备', 'bad'); sel.value = e.armor; return; }
          this.toast(r.cost ? `已购买并装备 ${sel.value} · 花费 ₡${r.cost}` : `已从仓库装备 ${sel.value}`, 'info');
        }
        this.renderDeployment();
      };
    });
    root.querySelectorAll('[data-ammo]').forEach(inp => {
      inp.onchange = () => {
        const name = inp.dataset.ammo;
        const old = e.ammo[name] || 0;
        const n = Math.max(0, Math.floor(Number(inp.value) || 0));
        if (n > old) {
          const r = this.acquireToClone('ammo', name, n - old, clone);
          if (!r.ok) { this.toast(r.reason || '无法补充弹药', 'bad'); inp.value = old; return; }
          this.toast(r.cost ? `已补充 ${name} ${n - old} 发 · 花费 ₡${r.cost}` : `已从仓库补充 ${name} ${n - old} 发`, 'info');
        } else if (n < old) {
          const r = this.campaign.transferToWarehouse(clone.id, 'ammo', name, old - n);
          if (!r.ok) { this.toast(r.reason || '无法退回弹药', 'bad'); inp.value = old; return; }
        }
        this.renderDeployment();
      };
    });
    root.querySelectorAll('[data-item]').forEach(inp => {
      inp.onchange = () => {
        const name = inp.dataset.item;
        const old = e.items[name] || 0;
        const n = Math.max(0, Math.floor(Number(inp.value) || 0));
        if (n > old) {
          const r = this.acquireToClone('items', name, n - old, clone);
          if (!r.ok) { this.toast(r.reason || '无法补充物品', 'bad'); inp.value = old; return; }
          this.toast(r.cost ? `已补充 ${name} ${n - old} 件 · 花费 ₡${r.cost}` : `已从仓库补充 ${name} ${n - old} 件`, 'info');
        } else if (n < old) {
          const r = this.campaign.transferToWarehouse(clone.id, 'items', name, old - n);
          if (!r.ok) { this.toast(r.reason || '无法退回物品', 'bad'); inp.value = old; return; }
        }
        this.renderDeployment();
      };
    });
    const auto = root.querySelector('[data-autoammo]');
    if (auto) auto.onclick = () => {
      let failed = null;
      let cost = 0;
      for (const slot of ['primary', 'sidearm']) {
        const name = e[slot];
        const def = name ? this.data.weapons[name] : null;
        if (!def?.ammo) continue;
        const target = def.mag * (slot === 'primary' ? 6 : 3);
        const need = Math.max(0, target - (e.ammo[def.ammo] || 0));
        if (need > 0) {
          const r = this.acquireToClone('ammo', def.ammo, need, clone);
          if (!r.ok) failed = r.reason || '资金不足';
          else cost += r.cost || 0;
        }
      }
      if ((e.items['绷带'] || 0) < 2) {
        const r = this.acquireToClone('items', '绷带', 2 - (e.items['绷带'] || 0), clone);
        if (!r.ok) failed = r.reason || '资金不足';
        else cost += r.cost || 0;
      }
      if (failed) this.toast(`补满未完成：${failed}`, 'bad');
      else this.toast(cost ? `弹药与绷带已补满 · 花费 ₡${cost}` : '弹药与绷带已从仓库补满', 'good');
      this.renderDeployment();
    };
    const clear = root.querySelector('[data-clear]');
    if (clear) clear.onclick = () => {
      const failures = [];
      for (const [kind, label] of [['ammo', '弹药'], ['items', '物品']]) {
        for (const [name, count] of Object.entries({ ...(e[kind] || {}) })) {
          if (!(count > 0)) continue;
          const r = this.campaign.transferToWarehouse(clone.id, kind, name, count);
          if (!r.ok) failures.push(`${label} ${name}: ${r.reason || '退回失败'}`);
        }
      }
      if (failures.length) this.toast(`退回仓库未完成：${failures[0]}`, 'bad');
      else this.toast('弹药与物品已退回仓库', 'good');
      this.renderDeployment();
    };
  }

  drawPreview(canvas) {
    if (!canvas || !this.previewMap) return;
    const map = this.previewMap;
    const ctx = canvas.getContext('2d');
    const W = canvas.width = 360, H = canvas.height = 360;
    const n = 120;
    const off = document.createElement('canvas');
    off.width = n; off.height = n;
    const octx = off.getContext('2d');
    const img = octx.createImageData(n, n);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const wx = -map.half + (x + 0.5) / n * map.size;
      const wz = -map.half + (y + 0.5) / n * map.size;
      const c = map.colorAt(wx, wz);
      const rgb = parseInt(c.slice(1), 16);
      const i = (y * n + x) * 4;
      img.data[i] = (rgb >> 16) & 255;
      img.data[i + 1] = (rgb >> 8) & 255;
      img.data[i + 2] = rgb & 255;
      img.data[i + 3] = 255;
    }
    octx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, 0, 0, W, H);
    const toPx = (p) => ({ x: (p.x + map.half) / map.size * W, y: (p.z + map.half) / map.size * H });
    ctx.strokeStyle = 'rgba(0,0,0,.4)';
    ctx.strokeRect(0.5, 0.5, W - 1, H - 1);
    for (const op of map.outposts) {
      const p = toPx(op);
      ctx.fillStyle = '#ffc46a';
      ctx.fillRect(p.x - 3, p.y - 3, 6, 6);
    }
    map.insertionZones.forEach((z, i) => {
      const p = toPx(z);
      ctx.strokeStyle = i === this.deployment.insertionIndex ? '#7fe3ff' : 'rgba(127,227,255,.35)';
      ctx.lineWidth = i === this.deployment.insertionIndex ? 2 : 1;
      ctx.beginPath(); ctx.arc(p.x, p.y, 7, 0, Math.PI * 2); ctx.stroke();
    });
    map.extractionZones.forEach((z, i) => {
      const p = toPx(z);
      ctx.strokeStyle = i === this.deployment.extractionIndex ? '#7dffb0' : 'rgba(125,255,176,.35)';
      ctx.lineWidth = i === this.deployment.extractionIndex ? 2 : 1;
      ctx.beginPath(); ctx.arc(p.x, p.y, 7, 0, Math.PI * 2); ctx.stroke();
    });
    const prepared = this._previewPrepared;
    if (prepared?.insertion) {
      const p = toPx(prepared.insertion);
      ctx.strokeStyle = '#7fe3ff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(p.x, p.y, 11, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(p.x - 3, p.y); ctx.lineTo(p.x + 3, p.y); ctx.moveTo(p.x, p.y - 3); ctx.lineTo(p.x, p.y + 3); ctx.stroke();
    }
    if (prepared?.extraction) {
      const p = toPx(prepared.extraction);
      ctx.strokeStyle = '#7dffb0'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(p.x, p.y, 11, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(p.x - 3, p.y); ctx.lineTo(p.x + 3, p.y); ctx.moveTo(p.x, p.y - 3); ctx.lineTo(p.x, p.y + 3); ctx.stroke();
    }
  }

  startFromDeployment(opts = {}) {
    const dep = this.deployment;
    if (!dep) return;
    const total = dep.squads.reduce((s, q) => s + q.units.length, 0);
    if (!total) return;
    const mission = dep.mission;
    const campaign = mission.sandbox
      ? (this.sandboxCampaign || (this.sandboxCampaign = Campaign.createSandbox(this.data, this.mainCampaign || this.app.campaign)))
      : this.campaign;
    this.campaign = campaign;
    const squads = dep.squads.filter(s => s.units.length).map(s => ({
      id: s.id,
      captainId: s.captainId,
      units: s.units.filter(u => campaign.getClone(u.rosterId))
        .map(u => ({ rosterId: u.rosterId, loadout: campaign.getClone(u.rosterId).equipment }))
    })).filter(s => s.units.length);
    if (!squads.length) { this.toast('没有可部署的克隆体', 'warn'); return; }
    const r = campaign.beginDeployment(squads, mission, { buyShortages: !!opts.buyShortages });
    if (!r.ok) {
      if (r.code === 'warehouse_shortage') {
        this.showShortageModal(r.quote || { shortages: r.shortages, cost: r.cost, totalCost: r.totalCost }, () => this.startFromDeployment({ buyShortages: true }));
      } else {
        this.toast(r.reason || '部署失败', 'bad');
      }
      return;
    }
    this.clear();
    const ok = this.app.startMission(mission, {
      insertionIndex: dep.insertionIndex,
      extractionIndex: dep.extractionIndex,
      squads,
      campaign,
      tx: r.tx,
      quote: r.quote,
      buyShortages: !!opts.buyShortages
    });
    if (ok === false) {
      campaign.rollbackDeployment?.(r.tx);
      this.showDeployment(mission);
      if (dep.returnTo) this.deployment.returnTo = dep.returnTo;
    }
  }

  showShortageModal(quoteOrReserve, onReady) {
    const q = quoteOrReserve || {};
    const shortages = q.shortages || [];
    const cost = q.shortageCost ?? q.cost ?? 0;
    const need = q.totalCost ?? cost;
    const affordable = this.campaign.money >= need;
    const rows = shortages.map(s => `<div class="row between tiny"><span>${esc(s.name)}</span><span>缺 ${s.missing} · ₡${Math.ceil(s.missing * s.price)}</span></div>`).join('');
    this.modal(`
      <div class="modal panel">
        <h2>仓库库存不足</h2>
        <p class="muted small">以下套装物资不足。可以直接购买缺失部分并继续部署，或返回调整编组。</p>
        <div class="shortage-list">${rows}</div>
        <div class="row between" style="margin-top:14px"><span class="amber">补购 ₡${cost}${need !== cost ? ` · 含空投合计 ₡${need}` : ''}</span><span class="tiny muted">当前 ₡${this.campaign.money}</span></div>
        <div class="row" style="justify-content:flex-end;margin-top:16px">
          <button data-x="cancel">返回调整</button>
          <button class="primary" data-x="buy" ${affordable ? '' : 'disabled'}>购买缺失并开始</button>
        </div>
      </div>`, (root) => {
      root.querySelector('[data-x="cancel"]').onclick = () => this.closeModal();
      root.querySelector('[data-x="buy"]').onclick = () => {
        if (!affordable) return;
        this.closeModal();
        onReady?.();
      };
    });
  }

  // -------------------------------------------------------------------- shop
  showShop(tab = this.shopTab) {
    this.shopTab = tab;
    const tabs = [
      ['weapons', '武器'], ['ammo', '弹药'], ['armor', '护甲'], ['medical', '医疗'],
      ['explosives', '爆炸物'], ['clones', '招募'], ['upgrades', '升级']
    ];
    const ready = this.campaign.readyRoster();
    if (!this.shopCloneId || !this.campaign.getClone(this.shopCloneId)) this.shopCloneId = ready[0]?.id || this.campaign.roster[0]?.id || '';
    const targetOptions = this.campaign.roster.map(c => `<option value="${c.id}" ${this.shopCloneId === c.id ? 'selected' : ''}>${esc(c.name)} · ${esc(this.data.units[c.type].label)}</option>`).join('') ||
      '<option value="">兵营为空，请先招募克隆体</option>';
    let body = '';
    const card = (title, stats, price, action, disabled = false, label = '购买') => `
      <div class="panel shop-card">
        <h4>${esc(title)}</h4>
        <div class="stats">${stats}</div>
        <div class="row between"><span class="price">₡ ${price}</span><button class="buy small-btn ${disabled ? '' : 'primary'}" ${disabled ? 'disabled' : ''} data-buy="${esc(action)}">${label}</button></div>
      </div>`;

    if (tab === 'weapons') {
      body = Object.entries(this.data.economy.weaponPrices).map(([name, price]) => {
        const w = this.data.weapons[name];
        return card(name, `伤害 ${w.damage}${w.pellets > 1 ? '×' + w.pellets : ''} · ${w.damageType}<br>弹匣 ${w.mag} · 冷却 ${w.cooldown}s · 换弹 ${w.reload}s<br>射程 ${w.range}m · 优势 ${w.preferredRange}m · 质量 ${w.mass}kg`, price, 'weapon:' + name, this.campaign.money < price);
      }).join('');
    } else if (tab === 'ammo') {
      body = Object.entries(this.data.ammo).filter(([name]) => !name.startsWith('_')).map(([name, a]) => card(name, `质量 ${a.mass}kg/发 · 价格 ₡${a.price}/发`, `30 发 · ₡${Math.ceil(a.price * 30)}`, 'ammo:' + name, this.campaign.money < a.price * 30)).join('');
    } else if (tab === 'armor') {
      body = Object.entries(this.data.economy.armor).map(([name, a]) => card(name, `${esc(a.desc)}<br>减伤 ${(a.reduction * 100).toFixed(0)}% · 质量 ${a.mass}kg · 速度 ×${a.speedMul}${a.sealed ? ' · 密封' : ''}`, a.price, 'armor:' + name, this.campaign.money < a.price)).join('');
    } else if (tab === 'medical') {
      body = Object.entries(this.data.medical.treatments).filter(([name]) => !name.startsWith('_')).map(([name, t]) => card(name, `${esc(t.desc)}<br>质量 ${t.mass}kg · 使用 ${t.useTime}s${t.cooldown ? ' · 冷却 ' + t.cooldown + 's' : ''}`, `${t.price} / 件`, 'item:' + name, this.campaign.money < t.price)).join('');
    } else if (tab === 'explosives') {
      body = Object.entries(this.data.explosives).filter(([name, e]) => !name.startsWith('_') && e.price > 0).map(([name, e]) => card(name, `伤害 ${e.damage} ${e.damageType} · R ${e.R}<br>半径 ${e.radius}m · 延迟 ${e.delay}s · 质量 ${e.mass}kg`, `${e.price} / 件`, 'item:' + name, this.campaign.money < e.price)).join('');
    } else if (tab === 'clones') {
      body = Object.entries(this.data.units).filter(([, u]) => u.kind === 'clone' && u.cost).map(([type, u]) => card(`${u.name} · ${u.label}`, `${esc(u.description)}<br>部位倍率 ×${u.multiplier} · 射击稳定 ${(u.stability * 100).toFixed(0)}%<br>负重 ${u.mass}/${u.capacity}kg · 防护 ${u.protection.join('/')}`, u.cost, 'clone:' + type, this.campaign.money < u.cost, '招募')).join('');
    } else if (tab === 'upgrades') {
      body = Object.entries(this.data.economy.upgrades).map(([key, u]) => {
        const lv = this.campaign.upgrades[key] || 0;
        const price = u.price + lv * u.step;
        return card(`${u.name} · 等级 ${lv}/${u.max}`, `${esc(u.desc)}`, lv >= u.max ? '已满级' : price, 'upgrade:' + key, lv >= u.max || this.campaign.money < price);
      }).join('');
    }

    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>装备商店<small>ARMORY / RECRUITMENT</small></h1>
          <div class="head-actions">${this.money()}<button data-a="roster">兵营</button>${this.backButton()}</div>
        </div>
        <div class="panel" style="margin-bottom:14px">
          <div class="row wrap">
            <span class="tiny muted">配装目标（用于打开仓库时预选克隆体）</span>
            <select id="shop-target" style="max-width:360px">${targetOptions}</select>
            <span class="tiny muted">购买后物资进入共享仓库，请在「仓库与配装」中分配；招募与升级不消耗目标。</span>
          </div>
        </div>
        <div class="tabs">${tabs.map(([k, v]) => `<button class="${this.shopTab === k ? 'active' : ''}" data-tab="${k}">${v}</button>`).join('')}</div>
        ${this.shopTab === 'upgrades' ? '<div class="panel" style="margin-bottom:12px"><div class="small muted">升级只提升器械使用、医疗、通讯、后勤与编制能力，不直接提高生命值、伤害、减伤或基础命中率。</div></div>' : ''}
        <div class="grid cols-4">${body}</div>
      </div></div>`;
    this.show(html, (root) => {
      this.bindBack(() => this.shopReturn ? this.shopReturn() : (this.deployment ? this.renderDeployment() : this.showMainMenu()));
      root.querySelector('[data-a="roster"]').onclick = () => {
        this.rosterReturn = () => this.showShop(this.shopTab);
        this.showRoster();
      };
      const target = root.querySelector('#shop-target');
      target.onchange = () => { this.shopCloneId = target.value || ''; };
      root.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => this.showShop(b.dataset.tab));
      root.querySelectorAll('[data-buy]').forEach(b => {
        b.onclick = () => {
          const [kind, name] = b.dataset.buy.split(':');
          let r;
          if (kind === 'weapon') r = this.campaign.buyWeapon(name);
          else if (kind === 'ammo') r = this.campaign.buyAmmo(name, 30);
          else if (kind === 'armor') r = this.campaign.buyArmor(name);
          else if (kind === 'item') r = this.campaign.buyItem(name, 1);
          else if (kind === 'clone') r = this.campaign.recruit(name);
          else if (kind === 'upgrade') r = this.campaign.buyUpgrade(name);
          if (r && !r.ok) this.toast(r.reason || (kind === 'clone' ? '招募失败' : '购买失败'), 'bad');
          else this.toast(kind === 'clone' ? '已招募新克隆体' : '已购买并放入共享仓库', 'good');
          this.showShop(this.shopTab);
        };
      });
    });
  }

  // ------------------------------------------------------------------- roster
  showRoster() {
    const rows = this.campaign.roster.map(c => {
      const def = this.data.units[c.type];
      const e = c.equipment;
      const mass = this.campaign.loadoutMass(c);
      const cap = this.campaign.capacity(c);
      const status = c.status === 'recovering' ? `<span class="amber">恢复中 (${c.recoveryMissions})</span>` : '<span class="green">就绪</span>';
      return `<div class="roster-row">
        <span><b>${esc(c.name)}</b><br><span class="tiny muted">${c.id}</span></span>
        <span>${esc(def.label)}</span>
        <span>等级 ${c.rank} · ${c.xp} 经验</span>
        <span class="tiny muted">${esc(e.primary || '无主武器')} / ${esc(e.sidearm || '无副武器')} / ${esc(e.armor)}<br>负重 ${mass.toFixed(1)}/${cap.toFixed(1)}kg</span>
        <span class="row">${status}<button class="small-btn" data-equip="${c.id}">装备</button></span>
      </div>`;
    }).join('') || '<div class="empty-note">兵营为空。</div>';
    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>兵营<small>CLONE ROSTER</small></h1>
          <div class="head-actions">${this.money()}<button data-a="shop">装备商店</button><button data-a="recruit">招募</button>${this.backButton()}</div>
        </div>
        <div class="panel">
          <div class="roster-row head"><span>代号</span><span>型号</span><span>经验</span><span>装备</span><span>状态</span></div>
          ${rows}
        </div>
        <div class="panel" style="margin-top:14px">
          <div class="panel-title">编制说明</div>
          <div class="small muted" style="line-height:1.8">
            每支小队建议包含 1 名精英（IRI-3）或腐化（IRI-4）作为接收者。接收者阵亡后，小队只能依靠附近友军中继；无中继则失联。<br>
            克隆体阵亡后永久损失；撤离时生命值低于 75% 的克隆体需要休整 1–2 次任务。
          </div>
        </div>
      </div></div>`;
    this.show(html, (root) => {
      this.bindBack(() => this.rosterReturn ? this.rosterReturn() : (this.deployment ? this.renderDeployment() : this.showMainMenu()));
      root.querySelector('[data-a="shop"]').onclick = () => {
        this.shopReturn = () => this.showRoster();
        this.showShop();
      };
      root.querySelector('[data-a="recruit"]').onclick = () => {
        this.shopReturn = () => this.showRoster();
        this.showShop('clones');
      };
      root.querySelectorAll('[data-equip]').forEach(b => b.onclick = () => {
        this.shopCloneId = b.dataset.equip;
        this.showInventory({ cloneId: b.dataset.equip, returnTo: () => this.showRoster() });
      });
    });
  }

  // ----------------------------------------------------------------- settings
  showSettings(opts = {}) {
    const s = this.campaign.state.settings || (this.campaign.state.settings = {});
    s.keybinds = s.keybinds || {};
    const returnTo = opts.returnTo || null;
    const back = () => {
      if (returnTo === 'pause' && this.app.session) this.app.openPauseMenu();
      else this.showMainMenu();
    };
    const b = keybindsFor(s);
    const kbCount = KEYBIND_ORDER.length;
    const mouseCount = MOUSE_BINDINGS.length;
    const html = `
      <div class="screen"><div class="screen-inner settings-screen">
        <div class="screen-head"><h1>设置<small>SETTINGS</small></h1><div class="head-actions">${this.backButton()}</div></div>
        <div class="settings-top">
          <div class="panel">
            <div class="panel-title">显示</div>
            <label class="row between" style="padding:8px 0"><span>显示语音气泡</span><input type="checkbox" id="set-barks" ${s.showBarks !== false ? 'checked' : ''}></label>
            <label class="row between" style="padding:8px 0"><span>显示视野锥（调试）</span><input type="checkbox" id="set-vision" ${s.showVision ? 'checked' : ''}></label>
            <label class="row between" style="padding:8px 0"><span>画质</span>
              <select id="set-quality">
                <option value="auto" ${!s.quality || s.quality === 'auto' ? 'selected' : ''}>自动</option>
                <option value="high" ${s.quality === 'high' ? 'selected' : ''}>高</option>
                <option value="medium" ${s.quality === 'medium' ? 'selected' : ''}>中</option>
                <option value="low" ${s.quality === 'low' ? 'selected' : ''}>低</option>
              </select>
            </label>
            <label class="row between" style="padding:8px 0"><span>渲染分辨率</span>
              <select id="set-resolution">
                <option value="1080p" ${!s.renderResolution || s.renderResolution === '1080p' ? 'selected' : ''}>1080p（默认）</option>
                <option value="720p" ${s.renderResolution === '720p' ? 'selected' : ''}>720p</option>
              </select>
            </label>
            <div class="sep"></div>
            <div class="small muted" style="line-height:1.8">画面使用离屏固定分辨率渲染，再按窗口等比缩放；不同屏幕尺寸下可视范围与构图一致。<br>视野：360°/5m · 140°/150m · 60°/400m · 20°/1300m（仅狙击武器）<br>沙暴会降低能见度与命中率。</div>
          </div>
          <div class="panel">
            <div class="panel-title">音频</div>
            <label class="row between" style="padding:6px 0"><span>主音量</span><input type="range" min="0" max="1" step="0.05" id="set-vol-master" value="${s.audio?.master ?? 0.7}"></label>
            <label class="row between" style="padding:6px 0"><span>音效</span><input type="range" min="0" max="1" step="0.05" id="set-vol-sfx" value="${s.audio?.sfx ?? 0.8}"></label>
            <label class="row between" style="padding:6px 0"><span>音乐</span><input type="range" min="0" max="1" step="0.05" id="set-vol-music" value="${s.audio?.music ?? 0.5}"></label>
            <div class="tiny muted" style="margin-top:4px">缺失音频会自动使用程序化音效与序列；替换 data/audio/ 下的空文件后优先播放真实音频。</div>
          </div>
          <div class="panel">
            <div class="panel-title">存档</div>
            <div class="small muted" style="line-height:1.8">导出包含战役进度、兵营、装备与按键设置的 ZIP。导入会覆盖当前战役。</div>
            <div class="row wrap" style="margin-top:10px">
              <button class="primary" id="export-save">导出 ZIP 存档</button>
              <label class="btn" style="display:inline-flex;align-items:center;cursor:pointer">导入 ZIP<input type="file" id="import-save" accept=".zip,application/zip,application/json" style="display:none"></label>
            </div>
            <div class="tiny muted" id="save-status" style="margin-top:8px"></div>
          </div>
        </div>
        <div class="panel keybind-panel">
          <div class="keybind-head">
            <div class="keybind-head-title">
              <div class="panel-title">按键绑定</div>
              <div class="tiny muted">${kbCount} 个键盘动作 + ${mouseCount} 个鼠标操作 · 点击按键后按下新键，Esc 取消 · 修改后立即生效</div>
            </div>
            <div class="keybind-tools">
              <input id="kb-search" class="kb-search" type="search" placeholder="搜索功能或按键" autocomplete="off" spellcheck="false">
              <button id="kb-reset-all" class="small-btn">恢复全部默认</button>
            </div>
          </div>
          <div class="keybind-groups" id="keybind-groups"></div>
          <div class="sep"></div>
          <div class="tiny muted">镜头键与接管键可共用 ${keyLabel(DEFAULT_KEYBINDS.panForward)}/${keyLabel(DEFAULT_KEYBINDS.panLeft)}/${keyLabel(DEFAULT_KEYBINDS.panBack)}/${keyLabel(DEFAULT_KEYBINDS.panRight)}/${keyLabel(DEFAULT_KEYBINDS.zoomOut)}/${keyLabel(DEFAULT_KEYBINDS.zoomIn)}；同一作用域或会同时生效的动作（含接管/战术/支援）不能共用按键，恢复默认若冲突会被拒绝。开发者 / 系统键为固定键，不可修改。</div>
        </div>
        <div class="panel settings-help-panel">
          <div class="panel-title">操作提示</div>
          <div class="small muted" style="line-height:1.9">
            左键永久点选 / 框选 · Shift 追加 · 右键执行当前指令或攻击<br>
            ${keyLabel(b.modeMove)} 移动 · ${keyLabel(b.modeMarch)} 急行军 · ${keyLabel(b.modeForce)} 强制令 · ${keyLabel(b.selectAll)} 全选 · ${keyLabel(b.cycle)} 循环选择<br>
            镜头 ${keyLabel(b.panForward)}${keyLabel(b.panLeft)}${keyLabel(b.panBack)}${keyLabel(b.panRight)} 平移 · ${keyLabel(b.rotateLeft)} ${keyLabel(b.rotateRight)} 旋转 · ${keyLabel(b.zoomIn)} / ${keyLabel(b.zoomOut)} 拉近 / 拉远 · 滚轮缩放 · 中键拖拽平移<br>
            ${keyLabel(b.split)} 拆分 · ${keyLabel(b.merge)} 合并 · ${keyLabel(b.look)} 观察鼠标 · ${keyLabel(b.direct)} 接管 · ${keyLabel(b.stop)} 停止<br>
            ${keyLabel(b.speedDown)} 减速 · ${keyLabel(b.speedUp)} 加速 · ${keyLabel(b.speedReset)} 恢复 ×1 · ${keyLabel(b.vision)} 视野锥 · ${keyLabel(b.debug)} 调试 · ${keyLabel(b.feedback)} 反馈<br>
            接管后：${keyLabel(b.directForward)}${keyLabel(b.directLeft)}${keyLabel(b.directBack)}${keyLabel(b.directRight)} 移动 · ${keyLabel(b.jump)} 跳跃 · ${keyLabel(b.stance)} 姿态 · ${keyLabel(b.reload)} 装填 · ${keyLabel(b.grenade)} 投掷<br>
            投掷、装填、医疗、换武器、找掩体、躲避炮火与目标选择由 AI 自主决策。
          </div>
          <div class="sep"></div>
          <button class="danger" id="reset-campaign">清除战役存档</button>
        </div>
        <div class="screen-footer"><button class="primary" data-back="1">保存并返回</button></div>
      </div></div>`;
    this.show(html, (root) => {
      const save = (applyQuality = false) => {
        s.showBarks = root.querySelector('#set-barks').checked;
        s.showVision = root.querySelector('#set-vision').checked;
        s.quality = root.querySelector('#set-quality')?.value || 'auto';
        s.renderResolution = root.querySelector('#set-resolution')?.value || '1080p';
        s.audio = {
          master: Number(root.querySelector('#set-vol-master')?.value ?? 0.7),
          sfx: Number(root.querySelector('#set-vol-sfx')?.value ?? 0.8),
          music: Number(root.querySelector('#set-vol-music')?.value ?? 0.5)
        };
        this.campaign.state.settings = s;
        this.campaign.save();
        this.app.audio?.setVolumes(s.audio);
        this.app.refreshKeybinds();
        if (this.app.view) this.app.view.showVision = s.showVision;
        if (this.app.view) this.app.view.setRenderResolution(s.renderResolution);
        if (applyQuality) this.app.applyQualityPreference();
      };
      root.querySelector('#set-barks').onchange = () => save();
      root.querySelector('#set-vision').onchange = () => save();
      root.querySelector('#set-quality').onchange = () => save(true);
      root.querySelector('#set-resolution').onchange = () => save();
      for (const id of ['set-vol-master', 'set-vol-sfx', 'set-vol-music']) {
        const el = root.querySelector('#' + id);
        if (el) el.oninput = () => save();
      }
      root.querySelector('#reset-campaign').onclick = () => this.confirmNewCampaign();

      // ---------------------------------------------------------- keybinds
      const groupsEl = root.querySelector('#keybind-groups');
      const searchEl = root.querySelector('#kb-search');
      let capturing = null;

      const persist = () => {
        this.campaign.state.settings = s;
        this.campaign.save();
        this.app.refreshKeybinds();
      };

      const applyFilter = () => {
        const q = (searchEl.value || '').trim().toLowerCase();
        groupsEl.querySelectorAll('.kb-card').forEach(card => {
          let visible = 0;
          card.querySelectorAll('.kb-row').forEach(row => {
            const show = !q || (row.dataset.search || '').includes(q);
            row.style.display = show ? '' : 'none';
            if (show) visible++;
          });
          card.style.display = visible ? '' : 'none';
        });
      };

      const bindRowActions = () => {
        groupsEl.querySelectorAll('[data-bind]').forEach(btn => {
          if (btn.disabled) return;
          btn.onclick = (ev) => { ev.stopPropagation(); startCapture(btn, btn.dataset.bind); };
        });
        groupsEl.querySelectorAll('[data-reset]').forEach(btn => {
          btn.onclick = (ev) => {
            ev.stopPropagation();
            const action = btn.dataset.reset;
            const result = resetKeybind(s, action);
            if (!result.ok) { this.toast(result.reason || '无法恢复默认', 'warn'); return; }
            s.keybinds = result.settings.keybinds;
            persist();
            renderGroups();
            this.toast(result.unchanged ? '已是默认按键' : `已恢复「${KEYBIND_DEFS[action].label}」默认按键`, 'info');
          };
        });
      };

      const renderGroups = () => {
        groupsEl.innerHTML = keybindGroupsHtml(keybindsFor(s), s);
        bindRowActions();
        applyFilter();
      };

      const leave = () => {
        this.app.endKeyCapture();
        document.removeEventListener('pointerdown', onOutside, true);
        capturing = null;
      };
      this._screenCleanup = leave;

      const stopCapture = () => {
        if (!capturing) return;
        const btn = capturing.btn;
        leave();
        btn.classList.remove('capturing');
        renderGroups();
      };

      function onOutside(ev) {
        if (capturing && !capturing.btn.contains(ev.target)) stopCapture();
      }

      const startCapture = (btn, action) => {
        if (capturing) stopCapture();
        capturing = { btn, action };
        btn.classList.add('capturing');
        btn.textContent = '按下按键…';
        document.addEventListener('pointerdown', onOutside, true);
        this.app.beginKeyCapture((ev) => {
          const raw = ev.key;
          if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'OS', 'Dead'].includes(raw)) return;
          const key = normalizeKey(raw);
          if (key === 'escape') { stopCapture(); return; }
          const result = applyKeybind(s, action, key);
          if (!result.ok) {
            this.toast(result.reason || conflictText(result.conflict, key), 'warn');
            stopCapture();
            return;
          }
          s.keybinds = result.settings.keybinds;
          persist();
          stopCapture();
          this.toast(`「${KEYBIND_DEFS[action].label}」已绑定为 ${keyLabel(key)}`, 'good');
        });
      };

      searchEl.oninput = applyFilter;
      root.querySelector('#kb-reset-all').onclick = () => {
        s.keybinds = {};
        persist();
        renderGroups();
        this.toast('已恢复全部默认按键', 'info');
      };
      renderGroups();

      root.querySelectorAll('[data-back]').forEach(el => {
        el.onclick = () => { leave(); back(); };
      });
      root.querySelector('#export-save').onclick = async () => {
        try {
          const blob = await exportSaveZip(this.campaign.state, s.keybinds);
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          const stamp = new Date().toISOString().slice(0, 10);
          a.href = url; a.download = `HA-伊利卡拉-${stamp}.zip`; a.click();
          setTimeout(() => URL.revokeObjectURL(url), 2000);
          root.querySelector('#save-status').textContent = '已导出 ZIP 存档。';
        } catch (e) {
          root.querySelector('#save-status').textContent = `导出失败：${e.message}`;
        }
      };
      root.querySelector('#import-save').onchange = async (ev) => {
        const file = ev.target.files?.[0];
        if (!file) return;
        try {
          const payload = await importSaveZip(file);
          const r = this.campaign.importState(payload.state);
          if (!r.ok) {
            this.toast(`导入失败：${r.reason || '存档无效'}`, 'bad');
            return;
          }
          this.app.refreshKeybinds();
          leave();
          this.toast('存档已导入', 'good');
          this.showMainMenu();
        } catch (e) {
          this.toast(`导入失败：${e.message}`, 'bad');
        }
      };
    });
  }

  // -------------------------------------------------------------------- about
  showAbout() {
    const a = this.data.about || {};
    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head"><h1>关于<small>ABOUT</small></h1><div class="head-actions">${this.backButton()}</div></div>
        <div class="grid cols-2">
          <div class="panel">
            <h2 style="font-family:var(--sans);font-weight:200;letter-spacing:8px;color:var(--cyan);font-size:40px">${esc(a.title || '伊利卡拉')}</h2>
            <div class="kicker" style="margin:8px 0 18px">${esc(a.subtitle || '')}</div>
            <div class="small muted" style="line-height:1.9">${esc(a.description || '')}</div>
            <div class="sep"></div>
            <div class="small">版本 <span class="cyan">${esc(a.version || '')}</span></div>
            <div class="small muted">${esc(a.credits || '')}</div>
          </div>
          <div class="panel">
            <div class="panel-title">世界观摘要</div>
            <div class="small muted" style="line-height:1.9">
              伊利卡拉克隆人由机械帝国培育，用于替代昂贵而脆弱的机器人执行高风险回收与清剿任务。你们被空投到被战争破坏的星球表面，侦察、清除、控制，然后把能带走的东西带回撤离点。<br><br>
              敌人包括失控的废铁机器人、帝国分裂者、半生物机兵、雇佣兵与叛军。机器人可以被 EMP 有效瘫痪；有机单位会因伤亡与压制而溃退。
            </div>
            <div class="sep"></div>
            <div class="panel-title">技术</div>
            <div class="small muted">原生 ES Modules + three.js r160 · 40Hz 固定步长仿真 · 程序化地图 · 本地 localStorage 存档</div>
          </div>
        </div>
      </div></div>`;
    this.show(html, () => this.bindBack(() => this.showMainMenu()));
  }

  // ------------------------------------------------------------- after action
  showAfterAction(result, sandbox = false) {
    if (sandbox) this.restoreOfficialCampaign();
    const ok = result.success;
    const extracted = result.extracted || [];
    const objectives = result.objectives || [];
    const loot = Object.entries(result.lootItems || {}).map(([k, n]) => `<span class="loot">${esc(k)} ×${n}</span>`).join(' · ') || '无';
    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>行动报告<small>作战记录</small></h1>
          <div class="head-actions">${this.money()}<button data-a="roster">兵营</button></div>
        </div>
        <div class="aa-grid">
          <div class="panel">
            <div class="aa-big ${ok ? 'green' : 'red'}">${ok ? '任务成功' : '任务失败'}</div>
            <div class="muted" style="margin:6px 0 18px">${esc(result.reason || '')}</div>
            <div class="grid cols-3" style="margin-bottom:16px">
              <div><div class="tiny muted">用时</div><div class="cyan">${fmtTime(result.time || 0)}</div></div>
              <div><div class="tiny muted">击杀</div><div class="cyan">${result.kills || 0}</div></div>
              <div><div class="tiny muted">撤离</div><div class="cyan">${extracted.length} 人</div></div>
            </div>
            <div class="panel-title">目标</div>
            <div class="objective-list">${objectives.map(o => `<div class="obj ${o.done ? 'done' : ''}"><div class="label">${esc(o.label)}</div><div class="meta">${OBJ_TEXT[o.type] || o.type}${o.seconds ? ' · ' + Math.min(o.seconds, Math.floor(o.progress)) + '/' + o.seconds + 's' : ''}</div></div>`).join('')}</div>
            <div class="sep"></div>
            <div class="panel-title">战利品</div>
            <div class="aa-list">
              <div>资金回收 <span class="loot">₡ ${result.lootMoney || 0}</span></div>
              <div>物品价值 <span class="loot">₡ ${result.lootValue || 0}</span></div>
              <div>物品 ${loot}</div>
              <div>任务奖励 <span class="loot">₡ ${result.baseReward || 0}</span></div>
              <div>空投费用 <span class="red">−₡ ${result.deploymentCost || 0}</span></div>
              <div>返回舱费用 <span class="red">−₡ ${result.returnPodCost || 0}</span></div>
              <div style="margin-top:8px;font-size:14px">本次结算 <span class="amber">₡ ${result.money || 0}</span></div>
            </div>
          </div>
          <div class="stack">
            <div class="panel">
              <div class="panel-title">撤离人员</div>
              <div class="aa-list">${extracted.map(u => `<div>${esc(u.name)} <span class="muted">${esc(this.data.units[u.type]?.label || u.type)}</span> · 等级 ${u.rank} · ${u.xp} 经验 · 生命 ${Math.round((u.hpRatio || 1) * 100)}%</div>`).join('') || '<div class="muted">无人撤离</div>'}</div>
              <div class="sep"></div>
              <div class="panel-title">损失</div>
              <div class="aa-list red">${(result.deadNames || result.deadRosterIds || []).map(n => `<div>${esc(n)} 阵亡</div>`).join('') || '<div class="muted">无</div>'}</div>
            </div>
            <div class="panel">
              <div class="panel-title">解锁</div>
              <div class="aa-list">${(result.unlock || []).map(u => `<div class="green">新行动：${esc(this.data.missions[u]?.name || u)}</div>`).join('') || '<div class="muted">无</div>'}</div>
              <div class="sep"></div>
              ${this.mainStoryComplete() && !this.campaign.state.ending ? '<button class="primary" style="width:100%;margin-bottom:8px" id="aa-ending">主线完成：终局抉择 →</button>' : ''}
              <button class="primary" style="width:100%" id="aa-continue">${sandbox ? '返回沙盒设置 →' : '返回行动选择 →'}</button>
            </div>
          </div>
        </div>
      </div></div>`;
    this.show(html, (root) => {
      root.querySelector('#aa-continue').onclick = () => sandbox ? this.showSandbox() : this.showMissionSelect();
      const aaEnding = root.querySelector('#aa-ending');
      if (aaEnding) aaEnding.onclick = () => this.showEndingChoice();
      root.querySelector('[data-a="roster"]').onclick = () => {
        this.rosterReturn = () => this.showAfterAction(result, sandbox);
        this.showRoster();
      };
    });
  }

  // -------------------------------------------------------------------- modal
  modal(html, mount) {
    this.modalRoot.innerHTML = `<div class="modal-bg">${html}</div>`;
    if (mount) mount(this.modalRoot);
  }
  closeModal() { this.modalRoot.innerHTML = ''; }

  toast(text, kind = 'info') {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = text;
    const root = document.getElementById('toasts');
    while (root.children.length >= 4) root.firstElementChild.remove();
    root.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 250); }, 3600);
  }
}
