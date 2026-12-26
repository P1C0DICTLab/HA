import { MapGenerator } from '../map/MapGenerator.js';
import { prepareMissionPoints } from '../campaign/MissionBuilder.js';
import { Rng } from '../core/Rng.js';
import { clamp } from '../core/math.js';
import { KEYBIND_DEFS, KEYBIND_GROUPS, KEYBIND_ORDER, DEFAULT_KEYBINDS, MOUSE_BINDINGS, keybindsFor, keyLabel, normalizeKey, isModifiedKey, applyKeybind, resetKeybind, conflictText } from '../app/Keybinds.js';
import { exportSaveZip, importSaveZip } from '../campaign/SaveZip.js';
import { Campaign } from '../campaign/Campaign.js';
import { InventoryUI } from './InventoryUI.js';
import { iconFor } from './ItemIcons.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const OBJ_TEXT = { recon: '侦察', loot: '回收', eliminate: '清除', control: '控制', survive: '坚守' };
const fmtTime = (s) => {
  const m = Math.floor(s / 60), ss = Math.floor(s % 60);
  return `${m}:${String(ss).padStart(2, '0')}`;
};
const fmtBytes = (n) => {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
};
const fmtDateTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const CLOUD_HINT_KEY = 'ha_cloud_profile_hint';
const CLOUD_CODEC_LABELS = {
  'json': '原始 JSON',
  'ha-col+json': '紧凑结构',
  'deflate+base64': 'Deflate',
  'ha-col+deflate+base64': '紧凑结构 + Deflate'
};
function cloudCodecLabel(enc) {
  return CLOUD_CODEC_LABELS[enc] || enc || 'JSON';
}
function readCloudHint() {
  try {
    const raw = localStorage.getItem(CLOUD_HINT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return { email: String(parsed.email || ''), avatar_url: String(parsed.avatar_url || '') };
  } catch { return null; }
}
function safeAvatarUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : '';
  } catch { return ''; }
}
function avatarHtml(url, email, cls = '') {
  const safe = safeAvatarUrl(url);
  const letter = String(email || 'H').trim().charAt(0).toUpperCase() || 'H';
  return `<span class="account-avatar ${cls}"><span class="account-avatar-fallback">${esc(letter)}</span>${safe ? `<img data-avatar src="${esc(safe)}" alt="" referrerpolicy="no-referrer">` : ''}</span>`;
}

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
    this.previewMissionId = null;
    this.deployment = null;
    this.shopTab = 'weapons';
    this.current = null;
    this._cloudModalSeq = 0;
    this._cloudModalTab = 'login';
    this._cloudModalOpening = false;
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
  }
  /** 顶层页面默认返回目标：只按当前上下文推断，不保存任何粘滞指针。 */
  defaultReturn() {
    return () => (this.deployment ? this.renderDeployment() : this.showMissionSelect());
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
    const c = this.campaign;
    if (c?.sandbox) return '<span class="amber">沙盒 · 货币无限</span>';
    const list = c?.currencyList?.() || [];
    const parts = list.filter(x => x.count > 0).map(x => `${x.symbol ? x.symbol + ' ' : ''}${x.count}${x.symbol ? '' : ' ' + x.name}`);
    return `<span class="amber">${parts.length ? parts.join(' · ') : '₡ 0'}</span>`;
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
        <div class="mm-bg" aria-hidden="true">
          <div class="mm-grid"></div>
          <div class="mm-orb mm-orb-a"></div>
          <div class="mm-orb mm-orb-b"></div>
          <div class="mm-radar"></div>
          <div class="mm-scan"></div>
          <div class="mm-particles"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>
        </div>
        ${this.accountChipHtml(readCloudHint())}
        <div class="main-menu">
          <div class="main-hero">
            <div class="mm-hero-top">
              <div class="main-kicker">TACTICAL EXTRACTION SIMULATION</div>
              <div class="mm-live"><i></i>SYSTEM ONLINE</div>
            </div>
            <div class="mm-title-wrap">
              <div class="menu-title">伊利卡拉</div>
              <div class="mm-title-tag">H.A. // 战术撤离模拟终端</div>
            </div>
            <div class="menu-sub">IRIKURIA · HA</div>
            <div class="main-hero-line"></div>
            <p class="main-tagline">在失联的殖民地边缘，指挥一支克隆小队完成侦察、交战与撤离。<br>每一次呼吸、每一发子弹和每一个留下的人，都会写进行动记录。</p>
            <div class="main-stats">
              <span>通用货币 <b class="amber">${esc(this.campaign.formatCost(this.campaign.money))}</b></span>
              <span>克隆体 <b>${c.roster.length}</b></span>
              <span>完成任务 <b>${c.state.missionsDone}</b></span>
              <span>累计击杀 <b>${c.state.totalKills}</b></span>
            </div>
          </div>
          <div class="main-actions">
            <div class="main-actions-head"><span>作战终端</span><small><i class="mm-dot"></i>OPERATIONS</small></div>
            ${hasProgress ? '<button class="main-action primary" data-a="continue"><span>继续战役</span></button>' : ''}
            <button class="main-action ${hasProgress ? '' : 'primary'}" data-a="new"><span>新战役</span></button>
            <button class="main-action" data-a="tutorial"><span>教程</span></button>
            <button class="main-action" data-a="sandbox"><span>沙盒模式</span></button>
            <button class="main-action" data-a="settings"><span>设置</span></button>
            <button class="main-action" data-a="about"><span>关于</span></button>
            <div class="main-actions-foot"><span>F3 查看性能</span><span>本地存档</span></div>
          </div>
        </div>
        <div class="main-footer"><span class="mm-foot-line"></span>即时战术 × 搜打撤 · 2.5D / 3D · 克隆体不会回来<span class="mm-foot-line"></span></div>
      </div>`;
    this.show(html, (root) => {
      this.bindAvatars(root);
      root.querySelector('[data-a="account"]')?.addEventListener('click', () => this.openCloudModal());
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
    const st = this.tutorialState || (this.tutorialState = { cloneType: 'IRI-1', hp: 100, mood: 70, bark: '', barkCat: '', weapon: '', explosive: '', basicsIndex: 0 });
    if (!Number.isInteger(st.basicsIndex) || st.basicsIndex < 0) st.basicsIndex = 0;
    const unitTypes = Object.keys(this.data.units || {}).filter(t => /^IRI-\d+$/.test(t) && t !== 'partBases' && t !== 'partNames');
    if (!unitTypes.includes(st.cloneType)) st.cloneType = unitTypes[0] || 'IRI-1';
    const weaponNames = Object.keys(this.data.weapons || {}).filter(n => n && !n.startsWith('_') && this.data.weapons[n] && typeof this.data.weapons[n] === 'object' && this.data.weapons[n].damage !== undefined);
    if (!st.weapon || !weaponNames.includes(st.weapon)) st.weapon = weaponNames[0] || '';
    const explosiveNames = Object.keys(this.data.explosives || {}).filter(n => n && !n.startsWith('_'));
    if (!st.explosive || !explosiveNames.includes(st.explosive)) st.explosive = explosiveNames[0] || '';
    const tabs = [
      ['basics', '基础与指挥', '部署、视野、接管与自主战术'],
      ['roles', '角色与台词', '各型号属性、发言试听、血量/心情预览'],
      ['weapons', '武器与音效', '武器试射、数值与爆炸物音效'],
      ['medical', '医疗与撤离', '治疗物资与撤离流程'],
      ['sandbox', '沙盒与配装', '独立测试场与无限配置说明']
    ];
    const tab = tabs.some(t => t[0] === this.tutorialTab) ? this.tutorialTab : 'basics';
    this.tutorialTab = tab;

const basicsSections = [
      {
        title: '部署与套装',
        desc: '选任务、编小队、核对库存',
        text: '在行动选择中打开部署界面。先选任务，再把克隆体编入小队。每名克隆体会按型号获得推荐套装；部署前系统会核对仓库库存，不足时询问是否购买。',
        img: 'data/images/tutorial-deploy.svg', alt: '部署与套装示意图'
      },
      {
        title: '视野与接敌',
        desc: '视野距离、角度与墙后安全',
        text: '普通单位拥有近距离全向视野、140°中距视野和 60°远距视野。携带射程 300 米以上远程武器的单位还会获得 20°超远视野。敌人必须真正看见你才会锁定；墙后和视野外是安全的。',
        img: 'data/images/tutorial-vision.svg', alt: '调试模式（视野与寻路路线）示意图'
      },
      {
        title: '指挥与指令',
        desc: '点选、框选、移动/急行军/强制令',
        text: `左键永久用于点选/框选，右键按当前指令行动。${keyLabel(kb.modeMove)} 移动、${keyLabel(kb.modeMarch)} 急行军、${keyLabel(kb.modeForce)} 强制令只切换右键指令类型；底部会显示当前选中的是哪一个。${keyLabel(kb.selectAll)} 全选，${keyLabel(kb.split)}/${keyLabel(kb.merge)} 拆分或合并小队。全部按键都可以在「设置 → 按键绑定」中查看和修改。`,
        img: null, alt: '指挥与指令示意图',
        html: `<div class="tutorial-diagram">
          <div class="td-box"><div class="td-title">RTS 指挥</div>
            <div class="td-row"><b>左键</b> 点选 / 框选</div>
            <div class="td-row"><b>右键</b> 执行当前指令 / 攻击</div>
            <div class="td-row"><b>${keyLabel(kb.modeMove)}</b> 移动 · 低成本路线</div>
            <div class="td-row"><b>${keyLabel(kb.modeMarch)}</b> 急行军 · 最短路线</div>
            <div class="td-row"><b>${keyLabel(kb.modeForce)}</b> 强制令 · 不计代价</div>
            <div class="td-row"><b>${keyLabel(kb.selectAll)}</b> 全选</div>
            <div class="td-row"><b>${keyLabel(kb.split)}/${keyLabel(kb.merge)}</b> 拆分 / 合并小队</div>
            <div class="td-row"><b>${keyLabel(kb.speedDown)} ${keyLabel(kb.speedUp)} ${keyLabel(kb.speedReset)}</b> 减速 / 加速 / 复位</div>
          </div>
          <div class="td-box"><div class="td-title">指令优先级</div>
            <div class="td-row">玩家明确命令优先于士气/压制/医疗</div>
            <div class="td-row">强制令无视风险与路线代价</div>
            <div class="td-row">遇敌时自动寻找掩体并边打边走</div>
            <div class="td-row muted">底部状态栏显示当前右键指令类型</div>
          </div>
        </div>`
      },
      {
        title: '直接接管',
        desc: 'WASD 移动、鼠标瞄准射击、退出',
        text: `选中单个克隆体后按 ${keyLabel(kb.direct)} 进入直接接管。接管中鼠标控制观察/瞄准，左键射击、右键瞄准，${keyLabel(kb.stance)} 切换姿态，${keyLabel(kb.reload)} 装填，${keyLabel(kb.grenade)} 投掷手榴弹；${keyLabel(kb.direct)} 或 ${keyLabel(kb.cancel)} 退出接管。接管单位仍受通讯链路限制。`,
        img: null, alt: '直接接管示意图',
        html: `<div class="tutorial-diagram">
          <div class="td-box"><div class="td-title">直接接管</div>
            <div class="td-row"><b>${keyLabel(kb.directForward)}${keyLabel(kb.directLeft)}${keyLabel(kb.directBack)}${keyLabel(kb.directRight)}</b> 移动</div>
            <div class="td-row"><b>鼠标</b> 观察 / 左键射击</div>
            <div class="td-row"><b>右键</b> 瞄准</div>
            <div class="td-row"><b>${keyLabel(kb.stance)}</b> 切换姿态</div>
            <div class="td-row"><b>${keyLabel(kb.reload)}</b> 装填 · <b>${keyLabel(kb.grenade)}</b> 投掷</div>
            <div class="td-row"><b>${keyLabel(kb.direct)} / ${keyLabel(kb.cancel)}</b> 退出接管</div>
            <div class="td-row muted">接管单位仍受通讯链路限制</div>
          </div>
          <div class="td-box"><div class="td-title">相机与特殊动作</div>
            <div class="td-row">第三人称越肩视角，鼠标控制朝向</div>
            <div class="td-row">移动/跳跃与普通单位使用同一套碰撞</div>
            <div class="td-row">水浅时步行减速，水深超过身高时游泳</div>
            <div class="td-row muted">退出接管后 AI 恢复自主行动</div>
          </div>
        </div>`
      },
      {
        title: '医疗与撤离',
        desc: '失血、急救、倒地与撤离点',
        text: '伤员会失血、疼痛并可能倒地。医疗兵会优先使用绷带、血浆和缝合线；倒地单位需要被拖回或现场急救。完成目标后前往绿色撤离点，坚持到倒计时结束。',
        img: 'data/images/tutorial-medical.svg', alt: '医疗与撤离示意图'
      },
      {
        title: '自主战术',
        desc: '玩家决定路线，AI 处理细节',
        text: '你只负责决定路线与目标，细节交给克隆体。它们会自主选择掩体、分配火力、换武器、装填、投掷手雷、躲避炮火、救治伤员、回收附近补给，并在失联时向队长靠拢。',
        img: null, alt: '自主战术示意图',
        html: `<div class="tutorial-diagram">
          <div class="td-box"><div class="td-title">玩家决定</div>
            <div class="td-row">路线与集结点</div><div class="td-row">移动 / 急行军 / 强制令</div>
            <div class="td-row">攻击哪个敌人</div><div class="td-row muted">左键框选 · 右键下令</div>
          </div>
          <div class="td-box"><div class="td-title">AI 自主处理</div>
            <div class="td-row">掩体、火力分配、侧翼</div><div class="td-row">装填、换枪、手雷、躲避</div>
            <div class="td-row">医疗、救援、回收补给</div><div class="td-row muted">失联时自动向队长靠拢</div>
          </div>
        </div>`
      },
      {
        title: '视角与调试',
        desc: 'F1 调试视野/预规划路线、镜头、调速',
        text: `按 ${keyLabel(kb.view)} 切换战术俯视 / 第三人称 / 自由观察视角；按 ${keyLabel(kb.vision)} 打开调试模式：除视野锥外，还会显示每个角色实时巡路与预定路线、胶囊圆环等辅助信息，用于排查寻路和站位问题。${keyLabel(kb.pause)} 暂停，${keyLabel(kb.speedDown)} ${keyLabel(kb.speedUp)} ${keyLabel(kb.speedReset)} 调整时间倍速。`,
        img: null, alt: '调试模式示意图',
        html: `<div class="tutorial-diagram">
          <div class="td-box"><div class="td-title">调试与视角</div>
            <div class="td-row"><b>${keyLabel(kb.view)}</b> 切换视角（俯视 / 第三人称 / 观察）</div>
            <div class="td-row"><b>${keyLabel(kb.vision)}</b> 调试模式：视野锥 + 巡路/预定路线 + 胶囊圆环</div>
            <div class="td-row"><b>${keyLabel(kb.pause)}</b> 暂停 / 继续</div>
            <div class="td-row"><b>${keyLabel(kb.speedDown)} ${keyLabel(kb.speedUp)} ${keyLabel(kb.speedReset)}</b> 减速 / 加速 / 恢复 1×</div>
          </div>
          <div class="td-box"><div class="td-title">镜头与地图</div>
            <div class="td-row">俯视：${keyLabel(kb.zoomOut)} 缩小 / ${keyLabel(kb.zoomIn)} 放大</div>
            <div class="td-row">F1 辅助信息仅用于调试，不影响正常战斗规则</div>
            <div class="td-row">沙盒模式可快速验证地图、AI 与武器手感</div>
            <div class="td-row muted">所有按键可在「设置 → 按键绑定」修改</div>
          </div>
        </div>`
      }
    ];

    let tabHtml = '';
    if (tab === 'basics') {
      const bIdx = Math.min(Math.max(0, Number(st.basicsIndex) || 0), basicsSections.length - 1);
      st.basicsIndex = bIdx;
      tabHtml = `
        <div class="tutorial-quick" style="margin-bottom:14px">
          <span><b>左键</b> 框选</span><span><b>右键</b> 指令</span><span><b>${keyLabel(kb.modeMove)}/${keyLabel(kb.modeMarch)}/${keyLabel(kb.modeForce)}</b> 指令类型</span><span><b>${keyLabel(kb.selectAll)}</b> 全选</span><span><b>${keyLabel(kb.vision)}</b> 调试模式</span><span><b>${keyLabel(kb.direct)}</b> 接管</span><span><b>${keyLabel(kb.view)}</b> 视角</span><span><b>${keyLabel(kb.pause)}</b> 暂停</span><span><b>${keyLabel(kb.speedDown)} ${keyLabel(kb.speedUp)} ${keyLabel(kb.speedReset)}</b> 调速</span>
        </div>
        <div class="tutorial-basics-layout">
          <div class="panel tutorial-menu">
            <div class="panel-title">具体操作</div>
            <div class="tut-menu-list">
              ${basicsSections.map((sec, i) => `<button class="tut-menu-item${i === bIdx ? ' active' : ''}" data-basics="${i}">
                <span class="tut-menu-num">${String(i + 1).padStart(2, '0')}</span>
                <span class="tut-menu-text"><b>${esc(sec.title)}</b><small>${esc(sec.desc || '')}</small></span>
                <span class="tut-menu-arrow">›</span>
              </button>`).join('')}
            </div>
          </div>
          <div class="panel tutorial-detail">
            ${basicsSections.map((sec, i) => `<div class="tut-detail-pane${i === bIdx ? ' active' : ''}" data-pane="${i}">
              <div class="tut-detail-head"><h2>${esc(sec.title)}</h2><span class="tiny muted">${i + 1} / ${basicsSections.length}</span></div>
              ${sec.img ? `<img class="tut-detail-img" src="${sec.img}" alt="${esc(sec.alt)}" loading="lazy" data-pane-img="${i}">` : sec.html}
              <p class="tut-detail-text">${esc(sec.text)}</p>
              ${sec.img ? '<div class="tiny muted">点击图片可放大查看</div>' : ''}
            </div>`).join('')}
          </div>
        </div>`;
    } else if (tab === 'roles') {
      const type = st.cloneType;
      const def = this.data.units[type] || {};
      const barks = this.data.barks?.[type] || {};
      const cats = Object.entries(barks).filter(([k, v]) => !k.startsWith('_') && Array.isArray(v) && v.length);
      const allLines = cats.flatMap(([cat, arr]) => arr.map(line => ({ cat, line })));
      const sampleLine = st.bark || (allLines[0]?.line || '……');
      const moodStyle = this.moodVars(st.mood, st.hp / 100);
      const roleText = { line: '步兵', marksman: '射手', radio: '通讯', commander: '指挥官' }[def.role] || def.role || '单位';
      const typeOpts = unitTypes.map(t => `<option value="${esc(t)}" ${t === type ? 'selected' : ''}>${esc(t)} · ${esc(this.data.units[t]?.label || t)}</option>`).join('');
      const barkCats = cats.map(([cat, arr]) => `<button class="small-btn tut-bark-btn" data-cat="${esc(cat)}" data-line="${esc(arr[Math.floor(Math.random() * arr.length)])}">${esc(cat)} <span class="muted">×${arr.length}</span></button>`).join('');
      const sampleList = cats.map(([cat, arr]) => `<div class="tut-bark-line"><b>${esc(cat)}</b><span>${esc(arr.slice(0, 3).join(' / '))}${arr.length > 3 ? ' …' : ''}</span></div>`).join('');
      tabHtml = `
        <div class="tutorial-lab">
          <div class="panel">
            <div class="panel-title">角色与发言预览</div>
            <div class="tut-form">
              <label class="row between"><span>克隆体型号</span><select id="tut-clone-type">${typeOpts}</select></label>
              <label class="row between"><span>生命值 <b id="tut-hp-val">${Math.round(st.hp)}%</b></span><input type="range" id="tut-hp" min="5" max="100" step="1" value="${Math.round(st.hp)}"></label>
              <label class="row between"><span>心情 <b id="tut-mood-val">${Math.round(st.mood)}</b></span><input type="range" id="tut-mood" min="0" max="100" step="1" value="${Math.round(st.mood)}"></label>
              <div class="tiny muted" style="line-height:1.8">心情越低，文字抖动越强；生命值越低，字体颜色越暗。拖到 20 以下 / 30 以下可明显观察效果。</div>
            </div>
            <div class="tut-role-preview" id="tut-role-preview">
              <div class="tut-avatar" style="background:${esc(def.color || '#7fd4ff')}22;border-color:${esc(def.color || '#7fd4ff')}">${esc(def.label || type)}</div>
              <div class="tut-role-info">
                <div class="row between">
                  <b class="mood-text" id="tut-role-name" style="${moodStyle}">${esc(type)} · ${esc(def.label || '')}</b>
                  <span class="tiny muted">${esc(roleText)} · ${def.kind === 'robot' ? '机械' : '克隆体'}</span>
                </div>
                <div class="tut-bubble mood-text" id="tut-bark-text" style="${moodStyle}">${esc(sampleLine)}</div>
                <div class="tiny muted" id="tut-bark-cat">${st.barkCat ? '台词分类：' + esc(st.barkCat) : '点击下方类别随机播放一条发言'}</div>
              </div>
            </div>
            <div class="row" style="flex-wrap:wrap;gap:6px;margin:10px 0 4px">
              <button class="small-btn primary" id="tut-bark-rand">随机发言</button>
              ${barkCats || '<span class="tiny muted">该型号暂无台词数据</span>'}
            </div>
            <div class="tut-bark-list">${sampleList}</div>
          </div>
          <div class="panel">
            <div class="panel-title">属性与定位</div>
            <div class="tut-stat-grid">
              <div><span>型号</span><b>${esc(type)}</b></div>
              <div><span>定位</span><b>${esc(roleText)}</b></div>
              <div><span>基础命中</span><b>${def.accuracy != null ? Math.round(def.accuracy * 100) + '%' : '—'}</b></div>
              <div><span>速度</span><b>${def.speed != null ? def.speed + ' m/s' : '—'}</b></div>
              <div><span>负重上限</span><b>${def.capacity != null ? def.capacity + ' kg' : '—'}</b></div>
              <div><span>稳定性</span><b>${def.stability != null ? def.stability : '—'}</b></div>
              <div><span>默认主武器</span><b>${esc(def.defaultLoadout?.primary || '无')}</b></div>
              <div><span>默认护甲</span><b>${esc(def.defaultLoadout?.armor || '无')}</b></div>
            </div>
            <div class="small muted" style="line-height:1.8;margin-top:10px">${esc(def.description || '')}</div>
            <div class="panel-title" style="margin-top:14px">默认携带</div>
            <div class="tiny muted" style="line-height:1.8">主武器：${esc(def.defaultLoadout?.primary || '无')} · 副武器：${esc(def.defaultLoadout?.sidearm || '无')}<br>
            弹药：${Object.entries(def.defaultLoadout?.ammo || {}).map(([k, n]) => `${esc(k)}×${n}`).join('、') || '无'}<br>
            物品：${Object.entries(def.defaultLoadout?.items || {}).map(([k, n]) => `${esc(k)}×${n}`).join('、') || '无'}</div>
          </div>
        </div>`;
    } else if (tab === 'weapons') {
      const wName = st.weapon;
      const w = this.data.weapons[wName] || {};
      const eName = st.explosive;
      const ex = this.data.explosives[eName] || {};
      const weaponOpts = weaponNames.map(n => `<option value="${esc(n)}" ${n === wName ? 'selected' : ''}>${esc(n)} · ${esc(this.data.weapons[n]?.class || '')}</option>`).join('');
      const expOpts = explosiveNames.map(n => `<option value="${esc(n)}" ${n === eName ? 'selected' : ''}>${esc(n)} · ${esc(this.data.explosives[n]?.kind || '')}</option>`).join('');
      const pellets = Number(w.pellets) || 1;
      const burst = Number(w.burst) || 1;
      const cd = Number(w.cooldown) || 0.2;
      const dps = Math.round((Number(w.damage) || 0) * pellets * burst / Math.max(0.05, cd));
      const fireModeText = (w.fireModes || []).map(m => ({ single: '单发', auto: '全自动', burst: '点射' }[m] || m)).join(' / ') || '单发';
      tabHtml = `
        <div class="tutorial-lab">
          <div class="panel">
            <div class="panel-title">武器试射与音效</div>
            <div class="tut-form">
              <label class="row between"><span>武器</span><select id="tut-weapon">${weaponOpts}</select></label>
            </div>
            <div class="tut-weapon-stage" id="tut-weapon-stage">
              <div class="tut-muzzle" id="tut-muzzle">✦</div>
              <div class="tut-target"><i></i><i></i><i></i></div>
              <div class="tut-shot-tag" id="tut-shot-tag">待命</div>
            </div>
            <div class="row" style="gap:8px;margin:10px 0">
              <button class="primary" id="tut-fire-btn">试射（${burst > 1 ? burst + ' 连发' : '单发'}）</button>
              <button id="tut-reload-btn">装填音效</button>
              <span class="tiny muted" id="tut-fire-status">点击试射查看枪口焰、后坐力与音效</span>
            </div>
            <div class="tut-stat-grid">
              <div><span>伤害</span><b>${w.damage ?? '—'}${pellets > 1 ? ` ×${pellets} 弹丸` : ''}</b></div>
              <div><span>射击间隔</span><b>${w.cooldown ?? '—'} s</b></div>
              <div><span>理论 DPS</span><b>${dps}</b></div>
              <div><span>弹匣</span><b>${w.mag ?? '—'} 发</b></div>
              <div><span>装填时间</span><b>${w.reload ?? '—'} s</b></div>
              <div><span>射程</span><b>${w.range ?? '—'} m</b></div>
              <div><span>散布</span><b>${w.spread ?? '—'}</b></div>
              <div><span>射击模式</span><b>${esc(fireModeText)}</b></div>
              <div><span>弹药</span><b>${esc(w.ammo || '—')}</b></div>
              <div><span>耐久</span><b>${w.durability ?? '—'}</b></div>
            </div>
          </div>
          <div class="panel">
            <div class="panel-title">爆炸物与效果</div>
            <div class="tut-form">
              <label class="row between"><span>爆炸物</span><select id="tut-explosive">${expOpts}</select></label>
            </div>
            <div class="tut-explosion-stage" id="tut-explosion-stage">
              <div class="tut-blast" id="tut-blast" style="--blast-color:${esc(ex.color || '#ffcf6a')}"></div>
              <div class="tiny muted" id="tut-explosion-label">点击按钮播放爆炸音效与范围预览</div>
            </div>
            <div class="row" style="gap:8px;margin:10px 0">
              <button class="primary" id="tut-boom-btn">触发爆炸预览</button>
            </div>
            <div class="tut-stat-grid">
              <div><span>伤害</span><b>${ex.damage ?? '—'}</b></div>
              <div><span>类型</span><b>${esc(ex.damageType || '—')}</b></div>
              <div><span>半径</span><b>${ex.radius ?? '—'} m</b></div>
              <div><span>延迟</span><b>${ex.delay ?? '—'} s</b></div>
              <div><span>投掷距离</span><b>${ex.throwRange ?? '—'} m</b></div>
              <div><span>压制</span><b>${ex.suppression ?? '—'}</b></div>
              <div><span>质量</span><b>${ex.mass ?? '—'} kg</b></div>
              <div><span>价格</span><b>${ex.price ?? '—'}</b></div>
            </div>
            <div class="tiny muted" style="line-height:1.8;margin-top:10px">${ex.fire ? `燃烧：每 ${ex.fire.interval}s 造成 ${ex.fire.tickDamage} 伤害，持续 ${ex.fire.duration}s。` : '冲击波伤害随距离衰减；EMP 对机械/电子目标效果更强。'}</div>
          </div>
        </div>`;
    } else if (tab === 'medical') {
      const treatments = Object.entries(this.data.medical?.treatments || {}).filter(([k]) => !k.startsWith('_'));
      tabHtml = `
        <div class="grid cols-2">
          <div class="panel">
            <div class="panel-title">医疗物资</div>
            <div class="tut-table">
              ${treatments.map(([name, t]) => `<div class="tut-table-row"><b>${esc(name)}</b><span>${esc(t.desc || t.description || '')}</span><button class="small-btn" data-med-sfx="${esc(name)}">试听</button></div>`).join('')}
            </div>
          </div>
          <div class="panel">
            <div class="panel-title">医疗与撤离要点</div>
            <div class="small muted" style="line-height:2">
              · 失血、疼痛、血压与血氧会持续影响行动；医疗兵会自动使用绷带、血浆、缝合线等物资。<br>
              · 倒地单位仍可被拖拽或急救；失去通讯链路的小队会向队长或中继靠拢。<br>
              · 完成主要目标后撤离点才会激活；抵达绿色区域并停留倒计时结束即可带回战利品与克隆体。<br>
              · 任务中生命值低于 75% 的克隆体撤回后需要休整 1–2 次任务；阵亡者需在克隆机手动复原（保留 50% 经验并消耗资源）。
            </div>
            <img src="data/images/tutorial-medical.svg" alt="医疗与撤离示意图" style="width:100%;margin-top:12px;border:1px solid var(--line);border-radius:6px">
          </div>
        </div>`;
    } else {
      tabHtml = `
        <div class="grid cols-2">
          <div class="panel">
            <div class="panel-title">沙盒模式：独立测试场</div>
            <div class="small muted" style="line-height:2">
              · <b>完全独立：</b>沙盒不读取、不写入正式战役存档，也不继承正式进度、伤情与仓库。<br>
              · <b>无限物资：</b>沙盒仓库所有物品与货币显示为 ∞，配置阶段取用不消耗实际库存。<br>
              · <b>全型号可用：</b>每次进入沙盒都会生成 8 种 IRI 克隆体各 1 名就绪单位，并解锁设施与行动。<br>
              · <b>可调参数：</b>可设置地图生态、尺寸（600–4000m）、沙暴强度、敌军规模/等级、主要目标与火力支援。<br>
              · <b>无结算：</b>沙盒任务没有空投费用与战役奖励，退出后不会影响正式兵营。
            </div>
          </div>
          <div class="panel">
            <div class="panel-title">配装与物品栏规则</div>
            <div class="small muted" style="line-height:2">
              · 仓库与背包为散乱格位：物品可拿起自由摆放，<b>不会自动合并</b>；右上角「一键整理」按同名合并并紧凑排序。<br>
              · 堆叠上限：常规物品与弹药 <b>64</b> 个/格；武器、护甲、手榴弹、炸药等特殊物品保持 <b>1</b> 个/格；货币可在大容量格内堆叠。<br>
              · 货币可以在仓库内拿起摆放，但不能放进角色背包。<br>
              · 沙盒中从仓库拖出物品时，每次给出适合配装的数量（弹药 60、常规物品 1），避免一次拿走上亿导致超重。<br>
              · 正式战役中战利品、空投箱与任务奖励都会进入共享仓库。
            </div>
            <div class="row" style="margin-top:14px"><button class="primary" id="tut-open-sandbox">前往沙盒模式 →</button></div>
          </div>
        </div>`;
    }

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
            在分类实验页可以直接试听角色台词、调整生命/心情观察文字变化，以及试射武器和播放爆炸音效。
          </div>
          <div class="tutorial-tabs">
            ${tabs.map(([id, label, desc]) => `<button class="tut-tab${id === tab ? ' active' : ''}" data-tut-tab="${id}" title="${esc(desc)}"><b>${esc(label)}</b><small>${esc(desc)}</small></button>`).join('')}
          </div>
        </div>
        ${tabHtml}
        <div class="row" style="justify-content:center;margin-top:22px">
          <button class="primary" id="tutorial-back">返回主菜单 →</button>
        </div>
      </div></div>`;
    this.show(html, (root) => {
      this.bindBack(() => this.showMainMenu());
      root.querySelector('[data-a="settings"]').onclick = () => this.showSettings();
      root.querySelector('#tutorial-back').onclick = () => this.showMainMenu();
      root.querySelectorAll('[data-tut-tab]').forEach(btn => btn.onclick = () => {
        this.tutorialTab = btn.dataset.tutTab;
        this.showTutorial();
      });
      if (tab === 'basics') {
        const selectBasics = (idx) => {
          const next = Math.min(Math.max(0, Number(idx) || 0), basicsSections.length - 1);
          st.basicsIndex = next;
          root.querySelectorAll('.tut-menu-item').forEach(el => el.classList.toggle('active', Number(el.dataset.basics) === next));
          root.querySelectorAll('.tut-detail-pane').forEach(el => el.classList.toggle('active', Number(el.dataset.pane) === next));
          const detail = root.querySelector('.tutorial-detail');
          if (detail) detail.scrollTop = 0;
        };
        root.querySelectorAll('.tut-menu-item').forEach(btn => {
          btn.onclick = () => {
            selectBasics(btn.dataset.basics);
            this.app.audio?.playSfx('ui-click');
          };
        });
        root.querySelectorAll('[data-pane-img]').forEach(img => {
          img.onclick = () => {
            const sec = basicsSections[Number(img.dataset.paneImg)];
            if (!sec || !sec.img) return;
            this.modal(`
              <div class="modal panel tutorial-lightbox">
                <h2>${esc(sec.title)}</h2>
                <img src="${sec.img}" alt="${esc(sec.alt)}">
                <p class="muted small" style="line-height:1.9">${esc(sec.text)}</p>
                <div class="row" style="justify-content:flex-end"><button data-x="close">关闭</button></div>
              </div>`, (m) => { m.querySelector('[data-x="close"]').onclick = () => this.closeModal(); });
          };
        });
      } else if (tab === 'roles') {
        const preview = root.querySelector('#tut-role-preview');
        const applyPreview = () => {
          const style = this.moodVars(st.mood, st.hp / 100);
          root.querySelector('#tut-role-name')?.setAttribute('style', style);
          root.querySelector('#tut-bark-text')?.setAttribute('style', style);
          const hpVal = root.querySelector('#tut-hp-val'); if (hpVal) hpVal.textContent = Math.round(st.hp) + '%';
          const moodVal = root.querySelector('#tut-mood-val'); if (moodVal) moodVal.textContent = Math.round(st.mood);
        };
        root.querySelector('#tut-clone-type').onchange = (ev) => {
          st.cloneType = ev.target.value; st.bark = ''; st.barkCat = '';
          this.showTutorial();
        };
        root.querySelector('#tut-hp').oninput = (ev) => { st.hp = Number(ev.target.value) || 100; applyPreview(); };
        root.querySelector('#tut-mood').oninput = (ev) => { st.mood = Number(ev.target.value) || 0; applyPreview(); };
        const setBark = (line, cat) => {
          st.bark = line; st.barkCat = cat || '';
          const el = root.querySelector('#tut-bark-text'); if (el) el.textContent = line;
          const catEl = root.querySelector('#tut-bark-cat'); if (catEl) catEl.textContent = cat ? '台词分类：' + cat : '随机发言';
          const bubble = root.querySelector('#tut-bark-text');
          if (bubble) { bubble.classList.remove('pop'); void bubble.offsetWidth; bubble.classList.add('pop'); }
          this.app.audio?.playSfx('ui-click');
        };
        root.querySelectorAll('.tut-bark-btn').forEach(btn => btn.onclick = () => setBark(btn.dataset.line, btn.dataset.cat));
        root.querySelector('#tut-bark-rand').onclick = () => {
          const barks = this.data.barks?.[st.cloneType] || {};
          const cats = Object.entries(barks).filter(([k, v]) => !k.startsWith('_') && Array.isArray(v) && v.length);
          if (!cats.length) return;
          const [cat, arr] = cats[Math.floor(Math.random() * cats.length)];
          setBark(arr[Math.floor(Math.random() * arr.length)], cat);
        };
        void preview;
      } else if (tab === 'weapons') {
        root.querySelector('#tut-weapon').onchange = (ev) => { st.weapon = ev.target.value; this.showTutorial(); };
        root.querySelector('#tut-explosive').onchange = (ev) => { st.explosive = ev.target.value; this.showTutorial(); };
        const stage = root.querySelector('#tut-weapon-stage');
        const status = root.querySelector('#tut-fire-status');
        const shoot = () => {
          const w = this.data.weapons[st.weapon] || {};
          const burst = Math.max(1, Number(w.burst) || 1);
          const pellets = Math.max(1, Number(w.pellets) || 1);
          status.textContent = `开火：${st.weapon} · ${burst > 1 ? burst + ' 连发' : '单发'}${pellets > 1 ? ` · ${pellets} 弹丸` : ''}`;
          let i = 0;
          const one = () => {
            stage.classList.remove('firing'); void stage.offsetWidth; stage.classList.add('firing');
            this.app.audio?.playSfx(w.class === 'launcher' || w.class === 'rocket' ? 'explosion' : 'weapon-fire');
            const tag = root.querySelector('#tut-shot-tag'); if (tag) tag.textContent = `Bang! ${i + 1}/${burst}`;
            i++;
            if (i < burst) setTimeout(one, Math.max(60, (Number(w.cooldown) || 0.12) * 1000));
          };
          one();
        };
        root.querySelector('#tut-fire-btn').onclick = shoot;
        root.querySelector('#tut-reload-btn').onclick = () => {
          this.app.audio?.playSfx('ui-confirm');
          const tag = root.querySelector('#tut-shot-tag'); if (tag) tag.textContent = `装填 ${this.data.weapons[st.weapon]?.reload ?? '—'}s`;
          status.textContent = '装填音效（占位音效时使用合成提示音）';
          setTimeout(() => { if (tag) tag.textContent = '待命'; }, 900);
        };
        root.querySelector('#tut-boom-btn').onclick = () => {
          const ex = this.data.explosives[st.explosive] || {};
          const blast = root.querySelector('#tut-blast');
          const label = root.querySelector('#tut-explosion-label');
          if (blast) {
            blast.style.setProperty('--blast-size', Math.min(200, 60 + (Number(ex.radius) || 12) * 5) + 'px');
            blast.classList.remove('boom'); void blast.offsetWidth; blast.classList.add('boom');
          }
          if (label) label.textContent = `${st.explosive} 爆炸 · 半径 ${ex.radius ?? '—'}m · 伤害 ${ex.damage ?? '—'} · 延迟 ${ex.delay ?? '—'}s`;
          this.app.audio?.playSfx('explosion');
        };
      } else if (tab === 'medical') {
        root.querySelectorAll('[data-med-sfx]').forEach(btn => btn.onclick = () => this.app.audio?.playSfx('medical'));
      } else if (tab === 'sandbox') {
        root.querySelector('#tut-open-sandbox')?.addEventListener('click', () => this.showSandbox());
      }
    });
  }
  showSandbox() {
    this.restoreOfficialCampaign();
    const proc = this.data.missions.procedural;
    const biomes = Object.entries(this.data.mapgen.biomes).map(([k, v]) => `<option value="${k}">${esc(v.name || k)}</option>`).join('');
    const ready = this.campaign.readyRoster();
    const maxPlayers = Math.max(8, Math.min(12, ready.length));
    const playerOpts = Array.from({ length: maxPlayers }, (_, i) => `<option value="${i + 1}" ${i + 1 === Math.min(maxPlayers, 6) ? 'selected' : ''}>${i + 1} 人</option>`).join('');
    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head"><h1>沙盒模式<small>SANDBOX / TEST RANGE</small></h1><div class="head-actions">${this.money()}${this.backButton()}</div></div>
        <div class="panel" style="margin-bottom:16px">
          <div class="small muted" style="line-height:1.9">
            沙盒是与正式存档<b>完全独立</b>的测试场：不读取、不写入正式战役，也不继承正式兵营的伤情/仓库。配置阶段仓库所有物品与货币均为 ∞，可自由取用；每次进入都会生成 8 种克隆体各 1 名就绪单位并解锁全部行动与设施。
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
      extraction: { auto: true, radius: 40, hold: 4 },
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
        <p class="muted">当前通用货币、兵营与任务进度将被清除。确定重新开始？</p>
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
          <span class="small amber">${this.campaign.formatCost(m.reward?.money || 0)} + 战利品入仓</span>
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
          已完成行动 ${this.campaign.state.missionsDone} 次 · 累计击杀 ${this.campaign.state.totalKills} · 累计撤离 ${this.campaign.state.totalExtracted} 人次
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
      root.querySelector('[data-a="roster"]').onclick = () => this.showRoster({ returnTo: () => this.showMissionSelect() });
      root.querySelector('[data-a="shop"]').onclick = () => this.showShop(this.shopTab, { returnTo: () => this.showMissionSelect() });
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
      const moodVars = this.moodVars(this.campaign.cloneMood(c), c.lastHpRatio ?? 1);
      return `<div class="clone-row ${dep.selectedCloneId === c.id ? 'selected' : ''} ${disabled ? 'disabled' : ''}" data-clone="${c.id}">
        <input type="checkbox" ${inSquad ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
        <div class="clone-name"><b class="mood-text" style="${moodVars}">${esc(c.name)}</b><small>${esc(def.label)} · ${c.xp} 经验 · ${inSquad ? '小队 ' + inSquad.id : '待命'}</small></div>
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

    const deployedUnits = dep.squads.flatMap(sq => sq.units);
    const isSandbox = !!(mission.sandbox || this.campaign.sandbox);
    const kitShortages = isSandbox ? [] : this.campaign.kitShortages(deployedUnits);
    const warehouseHtml = isSandbox
      ? '<div class="warehouse-box"><div class="tiny green">沙盒模式：不检查、不消耗仓库物资。</div></div>'
      : this.warehouseBlockHtml(kitShortages);
    const backpacksHtml = this.cloneBackpacksHtml(roster);
    const lowOxygen = (mission.environment?.oxygen ?? 1) < 0.35;
    const unsealed = dep.squads.flatMap(s => s.units).map(u => this.campaign.getClone(u.rosterId)).filter(c => c && !this.data.economy.armor[c.equipment.armor]?.sealed);
    const oxygenWarning = lowOxygen && unsealed.length ? `<div class="danger-box">缺氧环境：${unsealed.length} 名克隆体未装备密封护甲，部署后会持续窒息。</div>` : '';

    const prepared = this.preparedPoints(mission, dep);
    this._previewPrepared = prepared;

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
              <div class="panel-title">投放与撤离</div>
              <div class="small muted" style="line-height:1.8">
                进入任务后由你在全图任意位置选定投放点，各小队的投放舱会从高空落下。<br>
                撤离点共有 3 处预定站点（地图预览中绿色标记）；完成任务后带着小队抵达任意一处，返回舱会降落接人。
              </div>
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
              <div class="panel-title">地图预览</div>
              <canvas class="preview-canvas" id="deploy-preview"></canvas>
            </div>
          </div>

          <div class="stack">
            <div class="panel">
              <div class="row between"><div class="panel-title">套装与仓库</div><button class="small-btn" data-a="inventory-panel">仓库与配装</button></div>
              ${oxygenWarning}
              ${warehouseHtml}
              ${backpacksHtml}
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
      const openInventory = (cloneId = dep.selectedCloneId) => this.showInventory({
        cloneId: cloneId || this.campaign.readyRoster()[0]?.id || null,
        returnTo: () => this.renderDeployment()
      });
      root.querySelector('[data-a="inventory-panel"]').onclick = () => openInventory();
      root.querySelectorAll('[data-outfit]').forEach(btn => btn.onclick = (ev) => {
        ev.stopPropagation();
        openInventory(btn.dataset.outfit);
      });
      root.querySelector('[data-a="roster"]').onclick = () => this.showRoster({ returnTo: () => this.renderDeployment() });
      root.querySelector('[data-a="shop"]').onclick = () => this.showShop(this.shopTab, { returnTo: () => this.renderDeployment() });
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
      root.querySelector('#start-mission').onclick = () => this.startFromDeployment();
      root.querySelectorAll('[data-buy-shortages]').forEach(btn => btn.onclick = (ev) => {
        ev.stopPropagation();
        const cur = this.deployment;
        if (!cur) return;
        const units = cur.squads.flatMap(sq => sq.units);
        const list = this.campaign.kitShortages(units);
        if (!list.length) { this.renderDeployment(); return; }
        const r = this.campaign.purchaseShortages(list);
        if (!r || !r.ok) { this.toast(r?.reason || '购买失败', 'bad'); return; }
        this.toast(`已购买补全缺货物资，花费 ₡${r.cost}（仍在部署页，确认无误后再开始任务）`, 'good');
        this.renderDeployment();
      });
      this.drawPreview(root.querySelector('#deploy-preview'));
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

  /** 部署页共享仓库：首字图标小格 + 数量（只读缩略）。 */
  warehouseBlockHtml(shortages = []) {
    const wh = this.campaign.warehouseSummary();
    const kinds = [['currency', '货币'], ['weapons', '武器'], ['armor', '护甲'], ['ammo', '弹药'], ['items', '物品']];
    const cell = (kind, x) => {
      const meta = this.campaign.itemMeta(kind, x.name) || { label: x.name };
      const label = meta.label || x.name;
      const icon = iconFor(kind, x.name, label);
      return `<div class="depot-cell" title="${esc(label)} ×${x.n}">${icon.svg}<span class="depot-count">${x.n}</span></div>`;
    };
    const groups = kinds.map(([kind, title]) => {
      const list = wh[kind];
      if (!list.length) return '';
      return `<div class="depot-group"><span class="depot-kind">${title}</span><div class="depot-grid">${list.map(x => cell(kind, x)).join('')}</div></div>`;
    }).join('');
    const hasAny = kinds.some(([k]) => wh[k].length);
    const shortHtml = shortages.length
      ? `<div class="danger-box" style="margin-top:8px">仓库不足：${shortages.slice(0, 6).map(s => `${esc(s.name)} 缺 ${s.missing}`).join(' · ')}${shortages.length > 6 ? ' …' : ''}<br>开始任务时会询问是否购买，预计 ₡${this.campaign.shortageCost(shortages)}。<div style="margin-top:6px"><button class="small-btn" data-buy-shortages>购买补全（₡${this.campaign.shortageCost(shortages)}，暂不进入游戏）</button></div></div>`
      : '<div class="tiny green" style="margin-top:6px">当前编组所需套装库存充足，部署时自动扣除。</div>';
    return `<div class="warehouse-box">
      <div class="tiny muted" style="margin-bottom:4px">共享仓库</div>
      ${hasAny ? `<div class="depot-groups">${groups}</div>` : '<div class="tiny muted">仓库为空。</div>'}
      ${shortHtml}
    </div>`;
  }

  /** 部署页：每个就绪克隆体的装备 / 背包摘要 + 配装入口。 */
  cloneBackpacksHtml(roster = []) {
    if (!roster.length) return '<div class="empty-note">没有可部署的克隆体。</div>';
    const rows = roster.map(c => {
      const def = this.data.units[c.type] || { label: c.type };
      const eq = c.equipment || {};
      const mass = this.campaign.loadoutMass(c);
      const cap = this.campaign.capacity(c);
      const over = mass > cap + 1e-9;
      const chip = (kind, name, count = 1, label = name) => {
        if (!name) return '';
        const icon = iconFor(kind, name, label);
        return `<span class="bp-chip" title="${esc(label)}${count > 1 ? ' ×' + count : ''}">${icon.svg}${count > 1 ? `<i>${count}</i>` : ''}</span>`;
      };
      const metaLabel = (kind, name) => this.campaign.itemMeta(kind, name)?.label || name;
      const slots = `
        <span class="bp-slot">主 ${eq.primary ? chip('weapons', eq.primary, 1, metaLabel('weapons', eq.primary)) : '<em>无</em>'}</span>
        <span class="bp-slot">副 ${eq.sidearm ? chip('weapons', eq.sidearm, 1, metaLabel('weapons', eq.sidearm)) : '<em>无</em>'}</span>
        <span class="bp-slot">甲 ${eq.armor ? chip('armor', eq.armor, 1, metaLabel('armor', eq.armor)) : '<em>无</em>'}</span>`;
      const ammo = Object.entries(eq.ammo || {}).filter(([, n]) => n > 0).map(([n, q]) => chip('ammo', n, q, metaLabel('ammo', n))).join('');
      const items = Object.entries(eq.items || {}).filter(([, n]) => n > 0).map(([n, q]) => chip('items', n, q, metaLabel('items', n))).join('');
      return `<div class="bp-row">
        <div class="bp-head"><b>${esc(c.name)}</b><span class="tiny muted">${esc(def.label || c.type)}${c.status === 'recovering' ? ' · 恢复中' : ''}</span>
          <span class="tiny ${over ? 'red' : 'muted'}">${mass.toFixed(1)}/${cap.toFixed(1)}kg</span>
          <button class="small-btn" data-outfit="${esc(c.id)}">配装</button></div>
        <div class="bp-line">${slots}</div>
        <div class="bp-line bp-bag">${ammo}${items}${(ammo || items) ? '' : '<span class="tiny muted">背包为空</span>'}</div>
      </div>`;
    }).join('');
    return `<div class="backpack-list"><div class="tiny muted" style="margin:8px 0 4px">角色背包（点击「配装」进入仓库与配装页）</div>${rows}</div>`;
  }

  warehouseHave(kind, name) {
    return this.campaign.state?.warehouse?.[kind]?.[name] || 0;
  }

  /** 先扣共享仓库库存，不足部分再用通用货币补购并返回花费；整单原子，失败时货币与背包都不变。 */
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
      if (!c.canAfford(cost)) return { ok: false, reason: `资源不足：补购 ${shortage} 需要 ${c.formatCost(cost)}` };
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
    if (!c.canAfford(price)) return { ok: false, reason: `资源不足：需要 ${c.formatCost(price)}` };
    const buy = kind === 'weapons' ? c.buyWeapon(name, clone.id, slot) : c.buyArmor(name, clone.id);
    return buy.ok ? { ...buy, cost: buy.cost ?? price } : buy;
  }

showDropSelect(map, onConfirm, onPick) {
    this.clear();
    this.current = 'drop-select';
    let chosen = null;
    const W = 560, H = 560;
    this.root.innerHTML = `
      <div class="drop-select">
        <div class="drop-card">
          <h2>选择投放点</h2>
          <p class="drop-hint">全图自由选点：点击地图选择位置（<b>青色十字</b>，可再次点击修改），选好后<b>长按 Y 键 1 秒</b>确认开始投放。正下方建筑会被砸毁，15m 内敌人受到冲击伤害、草树清场；深水区域不可投放。</p>
          <div class="drop-map-wrap">
            <canvas id="drop-canvas" width="${W}" height="${H}"></canvas>
          </div>
          <div class="drop-info" id="drop-info">尚未选择投放点</div>
          <div class="drop-actions">
            <button class="btn" data-drop="random">随机推荐点</button>
            <button class="btn primary" data-drop="confirm" disabled>长按 Y 1 秒确认投放</button>
          </div>
          <p class="drop-note">确认后仿真暂停并播放每小队投放舱降落动画（可暂停，不建议跳过）。</p>
        </div>
      </div>`;
    const canvas = document.getElementById('drop-canvas');
    const ctx = canvas.getContext('2d');
    const n = 140;
    const off = document.createElement('canvas'); off.width = n; off.height = n;
    const octx = off.getContext('2d');
    const img = octx.createImageData(n, n);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const wx = -map.half + (x + 0.5) / n * map.size;
      const wz = -map.half + (y + 0.5) / n * map.size;
      const c = map.colorAt(wx, wz);
      const rgb = parseInt(c.slice(1), 16);
      const i = (y * n + x) * 4;
      img.data[i] = (rgb >> 16) & 255; img.data[i + 1] = (rgb >> 8) & 255; img.data[i + 2] = rgb & 255; img.data[i + 3] = 255;
    }
    octx.putImageData(img, 0, 0);
    const toPx = (p) => ({ x: (p.x + map.half) / map.size * W, y: (p.z + map.half) / map.size * H });
    const draw = () => {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(off, 0, 0, W, H);
      ctx.strokeStyle = 'rgba(0,0,0,.45)'; ctx.strokeRect(0.5, 0.5, W - 1, H - 1);
      for (const op of (map.outposts || [])) {
        const p = toPx(op); ctx.fillStyle = '#ffc46a'; ctx.fillRect(p.x - 3, p.y - 3, 6, 6);
      }
      const exR = map.extractionZones?.[0] ? Math.max(36, map.mission?.extraction?.radius || 40) : 40;
      (map.extractionZones || []).slice(0, 3).forEach((z) => {
        const p = toPx(z);
        ctx.strokeStyle = 'rgba(125,255,176,.8)'; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(5, exR / map.size * W), 0, Math.PI * 2); ctx.stroke();
        ctx.fillStyle = '#7dffb0'; ctx.font = '11px sans-serif'; ctx.fillText('撤离站点', p.x - 22, p.y - Math.max(8, exR / map.size * W) - 3);
      });
      if (chosen) {
        const p = toPx(chosen);
        ctx.strokeStyle = '#7fe3ff'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(6, 15 / map.size * W), 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(p.x - 9, p.y); ctx.lineTo(p.x + 9, p.y); ctx.moveTo(p.x, p.y - 9); ctx.lineTo(p.x, p.y + 9); ctx.stroke();
      }
    };
    draw();
    const setChosen = (wx, wz) => {
      chosen = {
        x: Math.max(-map.half + 8, Math.min(map.half - 8, wx)),
        z: Math.max(-map.half + 8, Math.min(map.half - 8, wz))
      };
      const info = document.getElementById('drop-info');
      const water = map.isDeepWater?.(chosen.x, chosen.z);
      info.textContent = `投放点：X ${chosen.x.toFixed(0)}m / Z ${chosen.z.toFixed(0)}m${water ? '（深水，确认时会自动移到最近陆地）' : ''} —— 长按 Y 1 秒确认投放`;
      onPick?.({ ...chosen });
      draw();
    };
    canvas.addEventListener('click', (ev) => {
      const r = canvas.getBoundingClientRect();
      const px = (ev.clientX - r.left) / r.width * W;
      const py = (ev.clientY - r.top) / r.height * H;
      setChosen(-map.half + px / W * map.size, -map.half + py / H * map.size);
    });
    this.root.querySelector('[data-drop="random"]').onclick = () => {
      for (let i = 0; i < 120; i++) {
        const x = -map.half + 40 + Math.random() * (map.size - 80);
        const z = -map.half + 40 + Math.random() * (map.size - 80);
        if (map.isDeepWater?.(x, z)) continue;
        const nearOp = (map.outposts || []).some(op => Math.hypot(op.x - x, op.z - z) < op.radius + 30);
        if (nearOp && i < 90) continue;
        setChosen(x, z);
        break;
      }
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
    // 撤离站点（3 个预定站点，全部高亮；投放点进入任务后自由选择，不在此处画）
    map.extractionZones.slice(0, 3).forEach((z) => {
      const p = toPx(z);
      ctx.strokeStyle = '#7dffb0'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(p.x, p.y, 8, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(p.x - 3, p.y); ctx.lineTo(p.x + 3, p.y); ctx.moveTo(p.x, p.y - 3); ctx.lineTo(p.x, p.y + 3); ctx.stroke();
    });
  }

  async startFromDeployment(opts = {}) {
    if (this._startingMission) return;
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
    this._startingMission = true;
    let ok = false;
    try {
      ok = await this.app.startMission(mission, {
        insertionIndex: dep.insertionIndex,
        extractionIndex: dep.extractionIndex,
        squads,
        campaign,
        tx: r.tx,
        quote: r.quote,
        buyShortages: !!opts.buyShortages
      });
    } catch (e) {
      console.error(e);
      ok = false;
      this.toast(`任务启动失败：${e?.message || e}`, 'bad');
    } finally {
      this._startingMission = false;
    }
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
    const affordable = this.campaign.canAfford(need);
    const rows = shortages.map(s => `<div class="row between tiny"><span>${esc(s.name)}</span><span>缺 ${s.missing} · ₡${Math.ceil(s.missing * s.price)}</span></div>`).join('');
    this.modal(`
      <div class="modal panel">
        <h2>仓库库存不足</h2>
        <p class="muted small">以下套装物资不足。可以直接购买缺失部分并继续部署，或返回调整编组。</p>
        <div class="shortage-list">${rows}</div>
        <div class="row between" style="margin-top:14px"><span class="amber">补购 ₡${cost}${need !== cost ? ` · 含空投合计 ₡${need}` : ''}</span><span class="tiny muted">当前 ${esc(this.campaign.formatCost(this.campaign.money))}</span></div>
        <div class="row" style="justify-content:flex-end;margin-top:16px">
          <button data-x="cancel">返回调整</button>
          <button data-x="buy-only" ${this.campaign.canAfford(cost) ? '' : 'disabled'}>仅购买补全（暂不进入）</button>
          <button class="primary" data-x="buy" ${affordable ? '' : 'disabled'}>购买缺失并开始</button>
        </div>
      </div>`, (root) => {
      root.querySelector('[data-x="cancel"]').onclick = () => this.closeModal();
      root.querySelector('[data-x="buy-only"]').onclick = () => {
        if (!this.campaign.canAfford(cost)) return;
        const r = this.campaign.purchaseShortages(shortages);
        if (!r || !r.ok) { this.toast(r?.reason || '购买失败', 'bad'); return; }
        this.closeModal();
        this.toast(`已购买补全缺货物资，花费 ₡${r.cost}（仍在部署页）`, 'good');
        this.renderDeployment();
      };
      root.querySelector('[data-x="buy"]').onclick = () => {
        if (!affordable) return;
        this.closeModal();
        onReady?.();
      };
    });
  }

  // -------------------------------------------------------------------- shop
  showShop(tab = this.shopTab, opts = {}) {
    if (tab === 'clones') tab = 'weapons';
    this.shopTab = tab;
    const returnTo = typeof opts.returnTo === 'function' ? opts.returnTo : this.defaultReturn();
    const tabs = [
      ['weapons', '武器'], ['ammo', '弹药'], ['armor', '护甲'], ['medical', '医疗'],
      ['explosives', '爆炸物'], ['upgrades', '升级'], ['facilities', '设施']
    ];
    let body = '';
    const card = (title, stats, price, action, disabled = false, label = '购买') => `
      <div class="panel shop-card">
        <h4>${esc(title)}</h4>
        <div class="stats">${stats}</div>
        <div class="row between"><span class="price">₡ ${price}</span><button class="buy small-btn ${disabled ? '' : 'primary'}" ${disabled ? 'disabled' : ''} data-buy="${esc(action)}">${label}</button></div>
      </div>`;

    const c = this.campaign;
    const canBuy = (price) => c.canAfford(price);
    if (tab === 'weapons') {
      body = Object.entries(this.data.economy.weaponPrices).map(([name, price]) => {
        const w = this.data.weapons[name];
        return card(name, `伤害 ${w.damage}${w.pellets > 1 ? '×' + w.pellets : ''} · ${w.damageType}<br>弹匣 ${w.mag} · 冷却 ${w.cooldown}s · 换弹 ${w.reload}s<br>射程 ${w.range}m · 优势 ${w.preferredRange}m · 质量 ${w.mass}kg`, price, 'weapon:' + name, !canBuy(price));
      }).join('');
    } else if (tab === 'ammo') {
      body = Object.entries(this.data.ammo).filter(([name]) => !name.startsWith('_')).map(([name, a]) => card(name, `质量 ${a.mass}kg/发 · 价格 ₡${a.price}/发`, `30 发 · ₡${Math.ceil(a.price * 30)}`, 'ammo:' + name, !canBuy(a.price * 30))).join('');
    } else if (tab === 'armor') {
      body = Object.entries(this.data.economy.armor).map(([name, a]) => card(name, `${esc(a.desc)}<br>减伤 ${(a.reduction * 100).toFixed(0)}% · 质量 ${a.mass}kg · 速度 ×${a.speedMul}${a.sealed ? ' · 密封' : ''}`, a.price, 'armor:' + name, !canBuy(a.price))).join('');
    } else if (tab === 'medical') {
      body = Object.entries(this.data.medical.treatments).filter(([name]) => !name.startsWith('_')).map(([name, t]) => card(name, `${esc(t.desc)}<br>质量 ${t.mass}kg · 使用 ${t.useTime}s${t.cooldown ? ' · 冷却 ' + t.cooldown + 's' : ''}`, `${t.price} / 件`, 'item:' + name, !canBuy(t.price))).join('');
    } else if (tab === 'explosives') {
      body = Object.entries(this.data.explosives).filter(([name, e]) => !name.startsWith('_') && e.price > 0).map(([name, e]) => card(name, `伤害 ${e.damage} ${e.damageType} · R ${e.R}<br>半径 ${e.radius}m · 延迟 ${e.delay}s · 质量 ${e.mass}kg`, `${e.price} / 件`, 'item:' + name, !canBuy(e.price))).join('');
    } else if (tab === 'upgrades') {
      body = Object.entries(this.data.economy.upgrades).map(([key, u]) => {
        const lv = this.campaign.upgrades[key] || 0;
        const price = u.price + lv * u.step;
        return card(`${u.name} · 等级 ${lv}/${u.max}`, `${esc(u.desc)}`, lv >= u.max ? '已满级' : price, 'upgrade:' + key, lv >= u.max || !canBuy(price));
      }).join('');
    } else if (tab === 'facilities') {
      body = Object.entries(this.data.economy.facilities || {}).filter(([key]) => !key.startsWith('_')).map(([key, f]) => {
        const lv = this.campaign.facilities[key] || 0;
        const price = this.campaign.facilityPrice(key);
        return card(`${f.name} · 等级 ${lv}/${f.max}`, `${esc(f.desc)}`, lv >= f.max ? '已满级' : price, 'facility:' + key, lv >= f.max || !canBuy(price));
      }).join('');
    }

    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>装备商店<small>ARMORY</small></h1>
          <div class="head-actions">${this.money()}${this.backButton()}</div>
        </div>
        <div class="panel" style="margin-bottom:14px">
          <div class="small muted">购买后物资进入共享仓库，请在「仓库与配装」中分配。招募克隆体请前往「兵营」。</div>
        </div>
        <div class="tabs">${tabs.map(([k, v]) => `<button class="${this.shopTab === k ? 'active' : ''}" data-tab="${k}">${v}</button>`).join('')}</div>
        ${this.shopTab === 'upgrades' ? '<div class="panel" style="margin-bottom:12px"><div class="small muted">升级只提升器械使用、医疗、通讯、后勤与编制能力，不直接提高生命值、伤害、减伤或基础命中率。</div></div>' : ''}
        <div class="grid cols-4">${body}</div>
      </div></div>`;
    this.show(html, (root) => {
      this.bindBack(returnTo);
      root.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => this.showShop(b.dataset.tab, { returnTo }));
      root.querySelectorAll('[data-buy]').forEach(b => {
        b.onclick = () => {
          const [kind, name] = b.dataset.buy.split(':');
          let r;
          if (kind === 'weapon') r = this.campaign.buyWeapon(name);
          else if (kind === 'ammo') r = this.campaign.buyAmmo(name, 30);
          else if (kind === 'armor') r = this.campaign.buyArmor(name);
          else if (kind === 'item') r = this.campaign.buyItem(name, 1);
          else if (kind === 'upgrade') r = this.campaign.buyUpgrade(name);
          else if (kind === 'facility') r = this.campaign.buyFacility(name);
          if (r && !r.ok) this.toast(r.reason || '购买失败', 'bad');
          else this.toast(kind === 'facility' ? '设施已升级' : '已购买并放入共享仓库', 'good');
          this.showShop(this.shopTab, { returnTo });
        };
      });
    });
  }

  // ------------------------------------------------------------------- roster
  /** 心情越低文字抖动越强；生命比例越低字体颜色越暗。返回供内联 style 使用的 CSS 变量。 */
  moodVars(mood = 70, hpRatio = 1) {
    const m = Math.max(0, Math.min(100, Number(mood) || 0));
    const hp = Math.max(0.08, Math.min(1, Number.isFinite(Number(hpRatio)) ? Number(hpRatio) : 1));
    const amp = Math.max(0, (55 - m) / 55) * 2.8;
    const dur = (0.85 + (m / 100) * 0.95).toFixed(2);
    const f = 0.40 + 0.60 * hp;
    const rgb = `${Math.round(215 * f)},${Math.round(230 * f)},${Math.round(238 * f)}`;
    return `--shake:${amp.toFixed(2)}px;--shake-dur:${dur}s;--mood-color:rgb(${rgb})`;
  }

  xpBarHtml(c) {
    const info = this.campaign.cloneXpInfo(c);
    const pct = Math.round(info.progress * 100);
    const perks = this.campaign.clonePerks(c);
    const perkText = perks.length
      ? perks.map(p => `<span class="green">${esc(p.name)}</span>`).join(' · ')
      : '<span class="muted">无已解锁被动</span>';
    return `<div class="xp-cell">
      <div class="tiny muted xp-line">等级 ${info.rank} · ${info.xp} 经验${info.nextThreshold != null ? ` / ${info.nextThreshold}` : ' · 满级'}</div>
      <div class="xp-track"><div class="xp-fill" style="width:${pct}%"></div></div>
      <div class="tiny xp-line">${perkText}</div>
    </div>`;
  }

  showRoster(opts = {}) {
    const returnTo = typeof opts.returnTo === 'function' ? opts.returnTo : this.defaultReturn();
    const deadCount = this.campaign.roster.filter(c => c.status === 'dead').length;
    const rows = this.campaign.roster.map(c => {
      const def = this.data.units[c.type];
      const e = c.equipment;
      const mass = this.campaign.loadoutMass(c);
      const cap = this.campaign.capacity(c);
      const dead = c.status === 'dead';
      const status = dead
        ? `<span class="red">阵亡</span>`
        : c.status === 'recovering'
          ? `<span class="amber">恢复中 (${c.recoveryMissions})</span>`
          : '<span class="green">就绪</span>';
      const actions = dead
        ? `<button class="small-btn primary" data-revive="${esc(c.id)}">克隆机复原</button>`
        : `<button class="small-btn" data-equip="${esc(c.id)}">配装</button>`;
      const moodVars = this.moodVars(this.campaign.cloneMood(c), c.lastHpRatio ?? 1);
      return `<div class="roster-row${dead ? ' dead' : ''}" style="${dead ? 'opacity:.82' : ''}">
        <span><b class="mood-text" style="${moodVars}">${esc(c.name)}</b><br><span class="tiny muted">${c.id} · 心情 ${Math.round(this.campaign.cloneMood(c))}</span></span>
        <span>${esc(def?.label || c.type)}</span>
        <span>${this.xpBarHtml(c)}</span>
        <span class="tiny muted">${esc(e.primary || '无主武器')} / ${esc(e.sidearm || '无副武器')} / ${esc(e.armor)}<br>负重 ${mass.toFixed(1)}/${cap.toFixed(1)}kg</span>
        <span class="row">${status}${actions}</span>
      </div>`;
    }).join('') || '<div class="empty-note">兵营为空。</div>';
    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>兵营<small>CLONE ROSTER</small></h1>
          <div class="head-actions">${this.money()}<button data-a="clone-vat">克隆机${deadCount ? ` · ${deadCount} 待复原` : ''}</button><button data-a="recruit-toggle">招募新克隆体</button>${this.backButton()}</div>
        </div>
        <div class="panel">
          <div class="roster-row head"><span>代号</span><span>型号</span><span>经验</span><span>装备</span><span>状态</span></div>
          ${rows}
        </div>
      </div></div>`;
    this.show(html, (root) => {
      this.bindBack(returnTo);
      const toggle = root.querySelector('[data-a="recruit-toggle"]');
      if (toggle) toggle.onclick = () => this.openRecruitModal(returnTo);
      root.querySelectorAll('[data-equip]').forEach(b => b.onclick = () => {
        this.showInventory({ cloneId: b.dataset.equip, returnTo: () => this.showRoster({ returnTo }) });
      });
      root.querySelectorAll('[data-revive]').forEach(b => b.onclick = () => {
        this.showCloneVat({ cloneId: b.dataset.revive, returnTo: () => this.showRoster({ returnTo }) });
      });
      root.querySelector('[data-a="clone-vat"]')?.addEventListener('click', () => {
        this.showCloneVat({ returnTo: () => this.showRoster({ returnTo }) });
      });
    });
  }

  /** 招募新克隆体：模态弹窗选择型号；招募后留在弹窗内继续招募，关闭时刷新兵营列表（新成员追加在名单末尾）。 */
  openRecruitModal(returnTo, opts = {}) {
    const c = this.campaign;
    const close = () => {
      this.closeModal();
      this.showRoster({ returnTo });
    };
    const cards = Object.entries(this.data.units).filter(([, u]) => u.kind === 'clone' && u.cost).map(([type, u]) => {
      const afford = c.canAfford(u.cost);
      return `<div class="panel shop-card" style="margin:0">
          <h4>${esc(u.name)} · ${esc(u.label)}</h4>
          <div class="stats">${esc(u.description)}<br>部位倍率 ×${u.multiplier} · 射击稳定 ${(u.stability * 100).toFixed(0)}%<br>负重 ${u.mass}/${u.capacity}kg · 防护 ${u.protection.join('/')}</div>
          <div class="row between"><span class="price">${esc(c.formatCost(u.cost))}</span><button class="buy small-btn primary" data-recruit="${esc(type)}" ${afford ? '' : 'disabled'}>招募</button></div>
        </div>`;
    }).join('');
    const last = opts.lastName ? `<div class="tiny green" style="margin-bottom:10px">已招募 ${esc(opts.lastName)}，已加入兵营名单末尾；可继续招募或关闭窗口查看。</div>` : '';
    this.modal(`
      <div class="modal panel">
        <div class="row between" style="align-items:flex-start;margin-bottom:6px">
          <h2 style="margin-bottom:4px">招募新克隆体</h2>
          <button class="small-btn" data-x="close">关闭</button>
        </div>
        <div class="row between tiny muted" style="margin-bottom:10px">
          <span>选择克隆体型号，立即从共享仓库扣除费用并加入兵营。</span>
          <span class="amber">当前余额 ${esc(c.formatCost(c.money))}</span>
        </div>
        ${last}
        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">${cards}</div>
      </div>`, (root) => {
      root.querySelector('[data-x="close"]').onclick = close;
      const bg = root.querySelector('.modal-bg');
      if (bg) bg.onclick = (ev) => { if (ev.target === bg) close(); };
      root.querySelectorAll('[data-recruit]').forEach(b => b.onclick = () => {
        const r = c.recruit(b.dataset.recruit);
        if (!r || !r.ok) { this.toast(r?.reason || '招募失败', 'bad'); return; }
        const newClone = r.clone || c.roster[c.roster.length - 1];
        this.toast(`已招募 ${newClone?.name || '新克隆体'}`, 'good');
        this.openRecruitModal(returnTo, { lastName: newClone?.name || '' });
      });
    });
  }

  // --------------------------------------------------------------- clone vat
  showCloneVat(opts = {}) {
    const c = this.campaign;
    const returnTo = typeof opts.returnTo === 'function' ? opts.returnTo : () => this.showRoster({ returnTo: this.defaultReturn() });
    const cfg = this.data.economy?.cloneVat || {};
    const cost = cfg.cost ?? { currency: { [c.defaultCurrency]: 300 } };
    const keep = Math.round((cfg.xpKeep ?? 0.5) * 100);
    const holdMs = cfg.holdMs || 1500;
    const dead = c.roster.filter(x => x.status === 'dead');
    let selected = opts.cloneId && dead.some(x => x.id === opts.cloneId) ? opts.cloneId : (dead[0]?.id || null);
    const sel = selected ? c.roster.find(x => x.id === selected) : null;
    const affordable = sel ? c.canAfford(cost) : false;
    const listHtml = dead.length ? dead.map(cl => {
      const def = this.data.units[cl.type] || { label: cl.type };
      const info = c.cloneXpInfo(cl);
      const active = cl.id === selected;
      return `<button class="panel" data-vat-pick="${esc(cl.id)}" style="display:block;width:100%;text-align:left;margin-bottom:8px;cursor:pointer;border:1px solid ${active ? '#4fd6e8' : '#29414d'};background:${active ? 'rgba(79,214,232,.08)' : 'transparent'}">
        <div class="row between"><b>${esc(cl.name)}</b><span class="tiny muted">${esc(def.label || cl.type)}</span></div>
        <div class="tiny muted">等级 ${info.rank} · ${cl.xp} 经验 · 复原后约保留 ${Math.floor(cl.xp * (cfg.xpKeep ?? 0.5))} 经验</div>
        <div class="tiny muted">${cl.id}${cl.death?.missionId ? ` · 阵亡于 ${esc(cl.death.missionId)}` : ''}${cl.reviveCount ? ` · 已复原 ${cl.reviveCount} 次` : ''}</div>
      </button>`;
    }).join('') : '<div class="empty-note">没有阵亡的克隆体需要复原。</div>';
    const selName = sel ? esc(sel.name) : '未选择';
    const selType = sel ? esc(this.data.units[sel.type]?.label || sel.type) : '';
    const xpAfter = sel ? Math.floor((sel.xp || 0) * (cfg.xpKeep ?? 0.5)) : 0;
    const html = `
      <style>
        @keyframes vatFloat { 0%,100% { transform: translateY(0); opacity:.75 } 50% { transform: translateY(-6px); opacity:1 } }
        @keyframes vatPulse { 0%,100% { box-shadow: 0 0 18px rgba(79,214,232,.25) inset } 50% { box-shadow: 0 0 36px rgba(79,214,232,.55) inset } }
        .vat-tank { position:relative; height:300px; border:1px solid #29414d; border-radius:8px; overflow:hidden; background:radial-gradient(ellipse at 50% 30%, rgba(79,214,232,.18), rgba(8,18,26,.96) 68%); animation:vatPulse 2.6s ease-in-out infinite; }
        .vat-liquid { position:absolute; left:0; right:0; bottom:0; height:58%; background:linear-gradient(180deg, rgba(79,214,232,.05), rgba(40,150,175,.32)); border-top:1px solid rgba(120,230,245,.5); }
        .vat-figure { position:absolute; left:50%; bottom:18%; transform:translateX(-50%); width:66px; height:170px; border-radius:28px 28px 14px 14px; background:linear-gradient(180deg, rgba(170,240,250,.85), rgba(50,150,180,.35)); box-shadow:0 0 26px rgba(79,214,232,.55); animation:vatFloat 2.8s ease-in-out infinite; }
        .vat-figure:before { content:''; position:absolute; left:50%; top:-34px; transform:translateX(-50%); width:44px; height:44px; border-radius:50%; background:rgba(190,245,255,.9); box-shadow:0 0 18px rgba(79,214,232,.7); }
        .vat-bubble { position:absolute; bottom:12%; width:7px; height:7px; border-radius:50%; background:rgba(180,240,250,.7); animation:vatFloat 1.8s ease-in-out infinite; }
      </style>
      <div class="screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>克隆机<small>CLONE VAT / RESTORATION</small></h1>
          <div class="head-actions">${this.money()}${this.backButton()}</div>
        </div>
        <div style="display:grid;grid-template-columns:minmax(280px,1.05fr) minmax(300px,1fr);gap:14px">
          <div class="panel">
            <div class="panel-title">维生舱 · ${selName} <span class="tiny muted">${selType}</span></div>
            <div class="vat-tank">
              <div class="vat-liquid"></div>
              <div class="vat-bubble" style="left:24%;animation-delay:.2s"></div>
              <div class="vat-bubble" style="left:70%;animation-delay:.9s"></div>
              <div class="vat-bubble" style="left:38%;animation-delay:1.4s"></div>
              ${sel ? '<div class="vat-figure"></div>' : ''}
            </div>
            <div style="margin-top:12px">${sel ? `
              <div class="row between small"><span>当前经验</span><b>${sel.xp || 0}</b></div>
              <div class="row between small"><span>预计保留（${keep}%）</span><b class="amber">${xpAfter}</b></div>
              <div class="row between small"><span>复原消耗</span><b class="amber">${esc(c.formatCost(cost))}</b></div>
              <div class="row between small"><span>当前余额</span><b>${esc(c.formatCost(c.money))}</b></div>
              <div class="sep"></div>
              <button id="vat-hold" class="primary" style="width:100%;padding:12px;font-size:15px" ${sel ? '' : 'disabled'}>
                ${sel ? (affordable ? `按住按钮 / 长按 Y 启动复原（${(holdMs / 1000).toFixed(1)} 秒）` : '资源不足，无法启动复原') : '没有可复原的克隆体'}
              </button>
              <div style="height:10px;background:#0d1a22;border:1px solid #29414d;margin-top:8px"><div id="vat-fill" style="height:100%;width:0%;background:linear-gradient(90deg,#4fd6e8,#b6f5ff)"></div></div>
              <div id="vat-status" class="tiny muted" style="margin-top:6px;min-height:18px">长按满 ${(holdMs / 1000).toFixed(1)} 秒后才会开始复原；中途松开将取消。</div>
            ` : '<div class="tiny muted">从右侧选择一名阵亡克隆体进行复原。</div>'}</div>
          </div>
          <div class="panel">
            <div class="panel-title">待复原人员（${dead.length}）</div>
            <div style="max-height:390px;overflow:auto">${listHtml}</div>
            <div class="sep"></div>
            <div class="tiny muted" style="line-height:1.7">克隆机逐一手动复原：保留 ${keep}% 经验，清除阵亡与伤口状态，并占用相应资源。复原不会恢复已损失的装备。</div>
          </div>
        </div>
      </div></div>`;
    this.show(html, (root) => {
      this.bindBack(returnTo);
      root.querySelectorAll('[data-vat-pick]').forEach(b => {
        b.onclick = () => this.showCloneVat({ cloneId: b.dataset.vatPick, returnTo });
      });
      const btn = root.querySelector('#vat-hold');
      const fill = root.querySelector('#vat-fill');
      const status = root.querySelector('#vat-status');
      if (!btn || !sel) return;
      let holding = false, done = false, raf = 0, started = 0;
      const reset = (msg = `长按满 ${(holdMs / 1000).toFixed(1)} 秒后才会开始复原；中途松开将取消。`) => {
        holding = false;
        cancelAnimationFrame(raf);
        if (fill) fill.style.width = '0%';
        if (status) status.textContent = msg;
      };
      const stop = () => { if (!done) reset(); };
      const finish = () => {
        if (done) return;
        done = true;
        holding = false;
        cancelAnimationFrame(raf);
        if (fill) fill.style.width = '100%';
        if (status) status.textContent = '维生液排空，意识重建中…';
        const r = c.reviveClone(sel.id);
        if (!r || !r.ok) {
          done = false;
          reset(r?.reason || '复原失败');
          this.toast(r?.reason || '复原失败', 'bad');
          return;
        }
        this.showVatReveal(r, { returnTo });
      };
      const tick = (now) => {
        if (!holding || done) return;
        const p = Math.max(0, Math.min(1, (now - started) / holdMs));
        if (fill) fill.style.width = (p * 100).toFixed(1) + '%';
        if (status) status.textContent = p < 1 ? `正在灌注维生液… ${Math.round(p * 100)}%` : '';
        if (p >= 1) { finish(); return; }
        raf = requestAnimationFrame(tick);
      };
      const start = () => {
        if (holding || done) return;
        if (!c.canAfford(cost)) { this.toast(`资源不足：克隆机复原需要 ${c.formatCost(cost)}`, 'bad'); return; }
        holding = true;
        started = performance.now();
        if (status) status.textContent = '正在灌注维生液… 0%';
        raf = requestAnimationFrame(tick);
      };
      btn.addEventListener('pointerdown', (ev) => { ev.preventDefault(); start(); });
      btn.addEventListener('pointerup', stop);
      btn.addEventListener('pointerleave', stop);
      btn.addEventListener('pointercancel', stop);
      const onKeyDown = (ev) => {
        if (ev.repeat) return;
        if (ev.key && ev.key.toLowerCase() === 'y') { ev.preventDefault(); start(); }
      };
      const onKeyUp = (ev) => {
        if (ev.key && ev.key.toLowerCase() === 'y') stop();
      };
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('pointerup', stop);
      this._screenCleanup = () => {
        holding = false;
        cancelAnimationFrame(raf);
        window.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('keyup', onKeyUp);
        window.removeEventListener('pointerup', stop);
      };
    });
  }

  showVatReveal(r, opts = {}) {
    const c = this.campaign;
    const returnTo = typeof opts.returnTo === 'function' ? opts.returnTo : () => this.showRoster({ returnTo: this.defaultReturn() });
    const clone = r.clone || c.getClone(r.clone?.id) || {};
    const def = this.data.units[clone.type] || { label: clone.type };
    const html = `
      <div class="screen"><div class="screen-inner">
        <div class="screen-head">
          <h1>复原完成<small>RESTORATION COMPLETE</small></h1>
          <div class="head-actions">${this.money()}</div>
        </div>
        <div class="panel" style="max-width:640px;margin:0 auto;text-align:center;padding:28px">
          <div style="font-size:34px;color:#7fe6f5;text-shadow:0 0 22px rgba(79,214,232,.6);margin-bottom:6px">◉</div>
          <h2 style="margin:6px 0">${esc(clone.name || '克隆体')} · ${esc(def.label || clone.type || '')}</h2>
          <div class="small muted" style="margin-bottom:18px">维生舱开启，克隆体的意识与记忆碎片被重新缝合。</div>
          <div class="panel" style="text-align:left;max-width:420px;margin:0 auto 18px">
            <div class="row between small"><span>复原前经验</span><b>${r.beforeXp ?? 0}</b></div>
            <div class="row between small"><span>经验保留</span><b class="green">${Math.round((r.kept ?? 0.5) * 100)}%</b></div>
            <div class="row between small"><span>复原后经验</span><b class="amber">${r.afterXp ?? clone.xp ?? 0}</b></div>
            <div class="row between small"><span>等级</span><b>${r.beforeRank ?? 0} → ${r.afterRank ?? clone.rank ?? 0}</b></div>
            <div class="row between small"><span>消耗</span><b class="red">−${esc(c.formatCost(r.cost ?? 0))}</b></div>
            <div class="row between small"><span>累计复原次数</span><b>${clone.reviveCount || 1}</b></div>
          </div>
          <button id="vat-done" class="primary" style="padding:10px 26px">返回兵营</button>
        </div>
      </div></div>`;
    this.show(html, (root) => {
      root.querySelector('#vat-done').onclick = () => returnTo();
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
            <label class="row between" style="padding:8px 0"><span>显示调试模式（视野锥 + 实时寻路路线）</span><input type="checkbox" id="set-vision" ${s.showVision ? 'checked' : ''}></label>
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
          </div>
          <div class="panel">
            <div class="panel-title">音频</div>
            <label class="row between" style="padding:6px 0"><span>主音量</span><input type="range" min="0" max="1" step="0.05" id="set-vol-master" value="${s.audio?.master ?? 0.7}"></label>
            <label class="row between" style="padding:6px 0"><span>音效</span><input type="range" min="0" max="1" step="0.05" id="set-vol-sfx" value="${s.audio?.sfx ?? 0.8}"></label>
            <label class="row between" style="padding:6px 0"><span>音乐</span><input type="range" min="0" max="1" step="0.05" id="set-vol-music" value="${s.audio?.music ?? 0.5}"></label>
          </div>
          <div class="panel">
            <div class="panel-title">存档</div>
            <div class="row wrap" style="margin-top:10px">
              <button class="primary" id="export-save">导出 ZIP 存档</button>
              <label class="btn" style="display:inline-flex;align-items:center;cursor:pointer">导入 ZIP<input type="file" id="import-save" accept=".zip,application/zip,application/json" style="display:none"></label>
              <button id="cloud-save-btn">${readCloudHint() ? '云存档' : '登录 / 云存档'}</button>
            </div>
            <div class="tiny muted" id="save-status" style="margin-top:8px"></div>
          </div>
        </div>
        <div class="panel keybind-panel">
          <div class="keybind-head">
            <div class="keybind-head-title">
              <div class="panel-title">按键绑定</div>
            </div>
            <div class="keybind-tools">
              <input id="kb-search" class="kb-search" type="search" placeholder="搜索功能或按键" autocomplete="off" spellcheck="false">
              <button id="kb-reset-all" class="small-btn">恢复全部默认</button>
            </div>
          </div>
          <div class="keybind-groups" id="keybind-groups"></div>
        </div>
        <div class="panel settings-help-panel">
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
      root.querySelector('#cloud-save-btn').onclick = () => this.openCloudModal();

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
          const r = this.campaign.importState(payload);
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
    const activeTab = this.aboutTab || 'people';
    const authors = Array.isArray(a.authors) ? a.authors : [];
    const contributors = Array.isArray(a.contributors) ? a.contributors : [];
    const thanks = Array.isArray(a.specialThanks) ? a.specialThanks : [];
    // 旧版 about 的 credits 是一段纯文本；新版 credits 是分组数组，只有字符串才作为兜底文案渲染，避免出现 [object Object]。
    const legacyCredits = typeof a.credits === 'string' ? a.credits.trim() : '';
    // 按“头衔”分组，渲染为「头衔：名称、名称、…」的紧凑列表，人数很多时也不会撑爆页面。
    // 优先读取 about.json 的 credits:[{ role, names:[...], desc? }]；同时兼容旧的 authors/contributors 结构。
    const groups = new Map();
    const addPerson = (p, fallbackRole) => {
      if (!p) return;
      const rawName = typeof p === 'string' ? p : (p.name || p.title || '');
      const name = String(rawName).trim();
      if (!name) return;
      const rawRole = typeof p === 'string' ? fallbackRole : (p.role || p.title || fallbackRole);
      const role = String(rawRole || '参与者').trim().replace(/[:：]+$/, '') || '参与者';
      if (!groups.has(role)) groups.set(role, { names: [], desc: '' });
      const g = groups.get(role);
      if (!g.names.includes(name)) g.names.push(name);
      if (!g.desc && typeof p === 'object' && p.desc) g.desc = String(p.desc);
    };
    const creditGroups = Array.isArray(a.credits) ? a.credits : (Array.isArray(a.creditGroups) ? a.creditGroups : null);
    if (creditGroups) {
      for (const g of creditGroups) {
        if (!g) continue;
        const role = String(g.role || g.title || '参与者').trim().replace(/[:：]+$/, '') || '参与者';
        const names = Array.isArray(g.names) ? g.names : (typeof g.name === 'string' ? [g.name] : []);
        if (!groups.has(role)) groups.set(role, { names: [], desc: '' });
        const bucket = groups.get(role);
        for (const raw of names) {
          const name = String(raw || '').trim();
          if (name && !bucket.names.includes(name)) bucket.names.push(name);
        }
        if (!bucket.desc && g.desc) bucket.desc = String(g.desc);
      }
    } else {
      authors.forEach(p => addPerson(p, '作者'));
      contributors.forEach(p => addPerson(p, '参与者'));
    }
    const creditLine = (role, names, desc = '') => `<div class="about-credit-line"><span class="about-credit-role">${esc(role)}：</span><span class="about-credit-names"${desc ? ` title="${esc(desc)}"` : ''}>${names.map(esc).join('、')}</span></div>`;
    // specialThanks 每一项都是独立文案（不一定是人名），按条目分行显示，不加顿号/符号。
    const thanksTexts = thanks.map(x => {
      if (typeof x === 'string') return x.trim();
      if (!x) return '';
      return String(x.text || x.content || x.name || x.title || '').trim();
    }).filter(Boolean);
    const thanksBlock = thanksTexts.length
      ? `<div class="about-credit-line about-credit-thanks"><span class="about-credit-role">特别感谢：</span><span class="about-credit-names about-thanks-list">${thanksTexts.map(t => `<span class="about-thanks-item">${esc(t)}</span>`).join('')}</span></div>`
      : '';
    const creditLines = [
      ...[...groups.entries()].filter(([, g]) => g.names.length).map(([role, g]) => creditLine(role, g.names, g.desc)),
      thanksBlock
    ].join('');
    const peoplePanel = `
      <div class="panel">
        <div class="row between" style="margin-bottom:12px">
          <div class="panel-title" style="margin:0">作者与贡献者</div>
          <div class="row">
            <button class="small-btn ${activeTab === 'people' ? 'primary' : ''}" data-about-tab="people">人员</button>
            <button class="small-btn ${activeTab === 'meta' ? 'primary' : ''}" data-about-tab="meta">世界观 / 技术</button>
          </div>
        </div>
        ${activeTab === 'people' ? `
          ${creditLines ? `<div class="about-credits">${creditLines}</div>` : ''}
          ${(!creditLines && legacyCredits) ? `<div class="small muted">${esc(legacyCredits)}</div>` : ''}
        ` : `
          <div class="panel-title">世界观摘要</div>
          <div class="small muted" style="line-height:1.9">
            伊利卡拉克隆人由机械帝国培育，用于替代昂贵而脆弱的机器人执行高风险回收与清剿任务。你们被空投到被战争破坏的星球表面，侦察、清除、控制，然后把能带走的东西带回撤离点。<br><br>
            敌人包括失控的废铁机器人、帝国分裂者、半生物机兵、雇佣兵与叛军。机器人可以被 EMP 有效瘫痪；有机单位会因伤亡与压制而溃退。
          </div>
          <div class="sep"></div>
          <div class="panel-title">技术</div>
          <div class="small muted" style="line-height:1.9">原生 ES Modules + three.js r160 · 40Hz 固定步长仿真 · 程序化地图 · 本地 localStorage 存档（v2 仓库化资源）</div>
        `}
      </div>`;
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
            ${legacyCredits ? `<div class="small muted">${esc(legacyCredits)}</div>` : ''}
          </div>
          ${peoplePanel}
        </div>
      </div></div>`;
    this.show(html, (root) => {
      this.bindBack(() => this.showMainMenu());
      root.querySelectorAll('[data-about-tab]').forEach(b => {
        b.onclick = () => { this.aboutTab = b.dataset.aboutTab; this.showAbout(); };
      });
    });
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
          <div class="head-actions">${this.money()}${(result.deadRosterIds || []).length ? `<button data-a="clone-vat">克隆机复原（${result.deadRosterIds.length}）</button>` : ''}<button data-a="roster">兵营</button></div>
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
              <div>战场货币回收 <span class="loot">₡ ${result.lootMoney || 0}</span></div>
              <div>战利品（已入共享仓库） <span class="muted">${loot}</span></div>
              <div class="tiny muted">战利品估值 ${this.campaign.formatCost(result.lootValue || 0)}，不会自动折现。</div>
              <div>任务奖励 <span class="loot">₡ ${result.baseReward || 0}</span></div>
              <div>空投费用 <span class="red">−₡ ${result.deploymentCost || 0}</span></div>
              <div>返回舱费用 <span class="red">−₡ ${result.returnPodCost || 0}</span></div>
              <div style="margin-top:8px;font-size:14px">本次货币结算 <span class="amber">₡ ${result.money || 0}</span></div>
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
        this.showRoster({ returnTo: () => this.showAfterAction(result, sandbox) });
      };
      root.querySelector('[data-a="clone-vat"]')?.addEventListener('click', () => {
        this.showCloneVat({ returnTo: () => this.showAfterAction(result, sandbox) });
      });
    });
  }

// --------------------------------------------------------------- cloud save
  accountChipHtml(hint) {
    const logged = !!hint;
    return `<button class="account-chip${logged ? ' is-logged' : ''}" type="button" data-a="account" title="账号与云存档">
      ${avatarHtml(hint?.avatar_url, hint?.email, 'account-avatar-sm')}
      <span class="account-chip-copy">
        <span class="account-chip-label">${logged ? 'CLOUD ACCOUNT' : 'PLAYER'}</span>
        <span class="account-chip-name">${logged ? esc(hint.email || '已登录') : '登录 / 云存档'}</span>
      </span>
      <span class="account-chip-dot" aria-hidden="true"></span>
    </button>`;
  }

  bindAvatars(root = this.root) {
    if (!root) return;
    root.querySelectorAll('img[data-avatar]').forEach((img) => {
      const wrap = img.closest('.account-avatar');
      if (!wrap) return;
      const fail = () => {
        wrap.classList.remove('is-loaded');
        wrap.classList.add('is-failed');
        img.style.display = 'none';
      };
      const ok = () => {
        wrap.classList.remove('is-failed');
        wrap.classList.add('is-loaded');
        img.style.display = '';
      };
      img.addEventListener('load', ok);
      img.addEventListener('error', fail);
      if (img.complete) {
        if (img.naturalWidth > 0) ok();
        else if (img.getAttribute('src')) fail();
      }
    });
  }

  updateAccountWidget() {
    const el = this.root?.querySelector?.('.account-chip');
    if (!el) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = this.accountChipHtml(readCloudHint());
    const fresh = tmp.firstElementChild;
    if (!fresh) return;
    fresh.addEventListener('click', () => this.openCloudModal());
    el.replaceWith(fresh);
    this.bindAvatars(fresh);
  }

  updateCloudEntry() {
    const hint = readCloudHint();
    const text = hint ? '云存档' : '登录 / 云存档';
    const sb = this.root?.querySelector('#cloud-save-btn');
    if (sb) sb.textContent = text;
    this.updateAccountWidget();
  }

  _mountCloudModal(html, onMount) {
    // 云存档/登录面板只能通过「关闭」按钮退出，点击遮罩空白处不会触发关闭，避免误触。
    this.modal(html, (root) => {
      root.querySelectorAll('[data-x="close"]').forEach(b => { b.onclick = () => this.closeModal(); });
      if (onMount) onMount(root);
    });
  }

  _closeAvatarHelp() {
    if (this._avatarHelpKeyHandler) {
      document.removeEventListener('keydown', this._avatarHelpKeyHandler);
      this._avatarHelpKeyHandler = null;
    }
    const overlay = document.getElementById('cloud-avatar-help-overlay');
    if (overlay) overlay.remove();
  }

  _openAvatarHelpModal() {
    this._closeAvatarHelp();
    const overlay = document.createElement('div');
    overlay.id = 'cloud-avatar-help-overlay';
    overlay.className = 'cloud-help-bg';
    overlay.innerHTML = `
      <div class="panel cloud-help-modal" role="dialog" aria-modal="true" aria-labelledby="cloud-help-title">
        <div class="cloud-head cloud-help-head">
          <div><div class="cloud-eyebrow">AVATAR HOSTING GUIDE</div><h2 id="cloud-help-title">如何使用第三方托管图像</h2></div>
          <button type="button" class="small-btn" data-help-close>关闭</button>
        </div>
        <div class="cloud-help-body">
          <p class="cloud-help-lead">游戏只保存头像图片链接，不会上传或托管图片文件。请先把图片上传到第三方图床，再把<strong>图片直链</strong>填入“头像链接”。</p>
          <div class="cloud-help-callout">
            <b>示例图床：Snipboard.io</b>
            <span>免费、免注册，适合快速托管头像截图。</span>
          </div>
          <ol class="cloud-help-steps">
            <li><b>打开网站</b>：访问 <a href="https://snipboard.io/" target="_blank" rel="noopener noreferrer">https://snipboard.io/</a>。</li>
            <li><b>上传图片</b>：截图到剪贴板后在网页中按 <kbd>Ctrl</kbd> + <kbd>V</kbd> 粘贴；或点击页面下方的 <code>pick a file</code> 选择本地图片。</li>
            <li><b>确认上传</b>：按页面提示裁剪/编辑并保存，等待生成图片结果页。</li>
            <li><b>复制图片直链</b>：在图片上右键选择“复制图片地址”；Snipboard 的图片直链通常形如 <code>https://i.snipboard.io/xxxxxx.jpg</code>。若地址栏是 <code>https://snipboard.io/xxxxxx</code>，可尝试改成 <code>https://i.snipboard.io/xxxxxx.jpg</code>。</li>
            <li><b>填回游戏</b>：把直链粘贴到“头像链接”输入框，点击“保存头像”。预览正常后，左上角账号卡片与云存档面板会同步显示新头像。</li>
          </ol>
          <div class="cloud-help-examples">
            <div class="cloud-help-example good"><span>可用直链</span><code>https://i.snipboard.io/abc123.jpg</code></div>
            <div class="cloud-help-example bad"><span>不可用</span><code>https://snipboard.io/abc123</code>（分享页）<br><code>file:///C:/avatar.png</code>（本地路径）</div>
          </div>
          <div class="cloud-help-notes">
            <b>注意事项</b>
            <ul>
              <li>链接必须以 <code>http://</code> 或 <code>https://</code> 开头，并指向图片文件本身（常见后缀 .jpg / .jpeg / .png / .webp / .gif）。</li>
              <li>第三方图床可能存在防盗链、访问限制、限流或自动清理；图片加载失败时，游戏会自动回退为邮箱首字母头像。</li>
              <li>头像目前仅自己可见，不会上传到游戏服务器，也不占用 100 KB 云存档配额。</li>
              <li>不要在公共图床放置包含隐私信息的图片。</li>
            </ul>
          </div>
          <div class="cloud-help-foot">
            <span>点击空白处、按 Esc 或点击关闭按钮退出本说明</span>
            <button type="button" class="primary" data-help-close>我知道了</button>
          </div>
        </div>
      </div>`;
    const close = () => this._closeAvatarHelp();
    this._avatarHelpKeyHandler = (ev) => { if (ev.key === 'Escape') close(); };
    document.addEventListener('keydown', this._avatarHelpKeyHandler);
    overlay.addEventListener('click', (ev) => { if (ev.target === overlay) close(); });
    overlay.querySelectorAll('[data-help-close]').forEach((b) => { b.onclick = close; });
    document.body.appendChild(overlay);
  }

  async openCloudModal(opts = {}) {
    if (this._cloudModalOpening) return;
    this._cloudModalOpening = true;
    const seq = ++this._cloudModalSeq;
    const hadCloud = !!this.app.cloud;
    if (!hadCloud) {
      this._mountCloudModal(`
        <div class="modal panel cloud-modal">
          <div class="cloud-head"><div><div class="cloud-eyebrow">HA CLOUD</div><h2>云存档</h2></div><button class="small-btn" data-x="close">关闭</button></div>
          <div class="cloud-loading"><span class="cloud-spinner"></span>正在连接云存档服务…</div>
        </div>`);
    }
    try {
      if (!this.app.cloud) {
        const mod = await import('../cloud/CloudService.js');
        this.app.cloud = new mod.CloudService();
      }
      await this.app.cloud.init();
    } catch (e) {
      this._cloudModalOpening = false;
      if (seq !== this._cloudModalSeq) return;
      this._mountCloudModal(`
        <div class="modal panel cloud-modal">
          <div class="cloud-head"><div><div class="cloud-eyebrow">HA CLOUD</div><h2>云存档</h2></div><button class="small-btn" data-x="close">关闭</button></div>
          <div class="cloud-msg bad">${esc(e?.message || '无法连接云服务')}</div>
        </div>`);
      return;
    }
    this._cloudModalOpening = false;
    this.updateCloudEntry();
    if (seq !== this._cloudModalSeq) return;
    this._cloudModalTab = opts.tab || this._cloudModalTab || 'login';
    await this.renderCloudModal(opts);
  }

  async renderCloudModal(opts = {}) {
    const cloud = this.app.cloud;
    if (!cloud) { await this.openCloudModal(opts); return; }
    const seq = ++this._cloudModalSeq;
    const closeBtn = '<button class="small-btn cloud-close-btn" data-x="close">关闭</button>';

    // 未登录：登录 / 注册页
    if (!cloud.loggedIn) {
      const tab = this._cloudModalTab === 'signup' ? 'signup' : 'login';
      const isSignup = tab === 'signup';
      this._mountCloudModal(`
        <div class="modal panel cloud-modal cloud-auth-modal">
          <div class="cloud-head">
            <div><div class="cloud-eyebrow">HA CLOUD</div><h2>账号与云存档</h2></div>
            ${closeBtn}
          </div>
          <div class="cloud-auth-layout">
            <div class="cloud-auth-hero">
              <div class="cloud-auth-badge"><span></span>SUPABASE CLOUD</div>
              <div class="cloud-auth-title">把行动记录带在身边</div>
              <div class="cloud-auth-points">
                <div><i></i>多槽位云存档 · 自动选最小压缩方案</div>
                <div><i></i>自定义头像外链 · 不占存档配额</div>
                <div><i></i>不登录也可继续本地游玩</div>
              </div>
              <div class="cloud-auth-quota"><b>100 KB</b><span>每账号云存档总空间</span></div>
            </div>
            <div class="cloud-auth-panel">
              <div class="cloud-tabs">
                <button type="button" data-cloud-tab="login" class="${isSignup ? '' : 'active'}">登录</button>
                <button type="button" data-cloud-tab="signup" class="${isSignup ? 'active' : ''}">注册</button>
              </div>
              <form id="cloud-auth-form" class="cloud-form" autocomplete="on">
                <label class="cloud-field"><span>邮箱</span><input id="cloud-email" type="email" autocomplete="email" placeholder="name@example.com" required></label>
                <label class="cloud-field"><span>密码</span><input id="cloud-password" type="password" autocomplete="${isSignup ? 'new-password' : 'current-password'}" placeholder="${isSignup ? '至少 6 位' : '输入密码'}" required></label>
                ${isSignup ? '<label class="cloud-field"><span>确认密码</span><input id="cloud-password2" type="password" autocomplete="new-password" required></label>' : ''}
                <div id="cloud-msg" class="cloud-msg muted">${isSignup ? '注册后需前往邮箱点击确认链接。' : '使用邮箱和密码登录；不登录也可使用本地存档。'}</div>
                <button class="primary cloud-submit" id="cloud-submit" type="submit">${isSignup ? '注册并发送验证邮件' : '登录'}</button>
              </form>
            </div>
          </div>
        </div>`, (root) => {
        root.querySelectorAll('[data-cloud-tab]').forEach((b) => {
          b.onclick = () => {
            this._cloudModalTab = b.dataset.cloudTab;
            this.renderCloudModal(opts);
          };
        });
        const form = root.querySelector('#cloud-auth-form');
        const msg = root.querySelector('#cloud-msg');
        const submit = root.querySelector('#cloud-submit');
        const showMsg = (text, kind = 'muted') => {
          if (!msg) return;
          msg.className = `cloud-msg ${kind}`;
          msg.textContent = text;
        };
        form.onsubmit = async (ev) => {
          ev.preventDefault();
          if (submit.disabled) return;
          const email = root.querySelector('#cloud-email').value.trim();
          const pass = root.querySelector('#cloud-password').value;
          const pass2 = root.querySelector('#cloud-password2')?.value;
          if (!email || !pass) { showMsg('请填写邮箱和密码', 'bad'); return; }
          if (isSignup) {
            if (pass.length < 6) { showMsg('密码至少需要 6 位', 'bad'); return; }
            if (pass !== pass2) { showMsg('两次输入的密码不一致', 'bad'); return; }
          }
          submit.disabled = true;
          showMsg(isSignup ? '正在注册…' : '正在登录…', 'muted');
          try {
            if (isSignup) {
              const r = await cloud.signUp(email, pass);
              if (seq !== this._cloudModalSeq) return;
              if (r.needConfirm) {
                showMsg('注册成功，请前往邮箱点击确认链接后再登录。', 'good');
                root.querySelector('#cloud-password').value = '';
                const p2 = root.querySelector('#cloud-password2');
                if (p2) p2.value = '';
                submit.disabled = false;
                return;
              }
              this.updateCloudEntry();
              this.toast('注册成功并已登录', 'good');
              await this.renderCloudModal({});
            } else {
              await cloud.signIn(email, pass);
              if (seq !== this._cloudModalSeq) return;
              this.updateCloudEntry();
              this.toast('已登录', 'good');
              await this.renderCloudModal({});
            }
          } catch (e) {
            if (seq !== this._cloudModalSeq) return;
            showMsg(e?.message || '操作失败', 'bad');
            submit.disabled = false;
          }
        };
      });
      return;
    }

    // 已登录：有缓存直接秒开；只有首次没有缓存时才请求云端。
    const cached = cloud.getCachedData();
    if (!cached) {
      this._mountCloudModal(`
        <div class="modal panel cloud-modal">
          <div class="cloud-head"><div><div class="cloud-eyebrow">HA CLOUD</div><h2>云存档</h2></div>${closeBtn}</div>
          <div class="cloud-loading"><span class="cloud-spinner"></span>首次同步云端数据…</div>
        </div>`);
      try {
        await cloud.refreshCloudData();
      } catch (e) {
        if (seq !== this._cloudModalSeq) return;
        this._mountCloudModal(`
          <div class="modal panel cloud-modal cloud-auth-modal">
            <div class="cloud-head"><div><div class="cloud-eyebrow">HA CLOUD</div><h2>云存档</h2></div>${closeBtn}</div>
            <div class="cloud-load-error">
              <div class="cloud-msg bad">${esc(e?.message || '读取云端数据失败')}</div>
              <div class="cloud-actions">
                <button type="button" class="primary" id="cloud-retry">重试</button>
                <button type="button" id="cloud-logout">退出登录</button>
              </div>
            </div>
          </div>`, (root) => {
          root.querySelector('#cloud-retry').onclick = () => this.renderCloudModal(opts);
          root.querySelector('#cloud-logout').onclick = async () => {
            try { await cloud.signOut(); } catch {}
            this.updateCloudEntry();
            await this.renderCloudModal(opts);
          };
        });
        return;
      }
      if (seq !== this._cloudModalSeq) return;
    }
    this._renderCloudDashboard(cloud, cloud.cache || { slots: [], profile: { avatar_url: '' }, fetchedAt: null }, opts, closeBtn, seq);
  }

  _renderCloudDashboard(cloud, data, opts = {}, closeBtn = '', seq = this._cloudModalSeq) {
    const user = cloud.user;
    const email = user?.email || '已登录';
    const profile = data.profile || {};
    const avatarUrl = String(profile.avatar_url || user?.user_metadata?.avatar_url || '');
    const slots = [...(data.slots || [])].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    const used = cloud.usedBytes(slots);
    const maxBytes = 100 * 1024;
    const remain = Math.max(0, maxBytes - used);
    const pct = Math.min(100, Math.round((used / maxBytes) * 1000) / 10);
    const inMission = !!(this.app.session || this.app.missionCampaign);
    const campaign = this.mainCampaign || this.app.campaign;
    let localBytes = 0;
    try {
      const localRaw = JSON.stringify(cloud.buildPayload(campaign));
      localBytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(localRaw).length : localRaw.length;
    } catch {}
    const syncedAt = data.fetchedAt || null;

    const codecResult = opts.codecResult || null;
    const codecHtml = codecResult ? (() => {
      const savedPct = codecResult.originalBytes > 0
        ? Math.max(0, Math.round((1 - codecResult.bytes / codecResult.originalBytes) * 100))
        : 0;
      const candidates = (codecResult.candidates || []).map((c) => {
        const best = c.encoding === codecResult.encoding;
        return `<span class="codec-pill${best ? ' best' : ''}">${esc(c.label || cloudCodecLabel(c.encoding))} · ${fmtBytes(c.bytes)}</span>`;
      }).join('');
      const actionText = codecResult.action === 'overwrite' ? '已覆盖' : '已保存';
      return `<div class="cloud-codec-result">
        <div class="cloud-codec-head"><span><i></i>压缩检测完成</span><b>已采用 ${esc(codecResult.label || cloudCodecLabel(codecResult.encoding))}</b></div>
        <div class="cloud-codec-list">${candidates}</div>
        <div class="cloud-codec-foot">${actionText}「${esc(codecResult.slotName || '存档')}」 · 原始 ${fmtBytes(codecResult.originalBytes)} → 采用 ${fmtBytes(codecResult.bytes)}（节省 ${savedPct}%）</div>
      </div>`;
    })() : '';

    const renderSlot = (s, index) => {
      const id = String(s.slot_id || '');
      const safeId = esc(id);
      const name = s.name || '未命名存档';
      return `<div class="cloud-slot" data-slot-card="${safeId}">
        <div class="cloud-slot-index">${String(index + 1).padStart(2, '0')}</div>
        <div class="cloud-slot-main">
          <div class="cloud-slot-name" title="${esc(name)}">${esc(name)}</div>
          <div class="cloud-slot-meta">
            <span class="cloud-slot-time">${esc(fmtDateTime(s.updated_at))}</span>
            <span class="cloud-slot-size">${fmtBytes(s.size_bytes)}</span>
            <span class="codec-tag">${esc(cloudCodecLabel(s.encoding))}</span>
          </div>
        </div>
        <div class="cloud-slot-actions">
          <button type="button" class="small-btn primary" data-slot-restore="${safeId}" ${inMission ? 'disabled' : ''}>恢复</button>
          <button type="button" class="small-btn" data-slot-overwrite="${safeId}" ${inMission ? 'disabled' : ''}>覆盖</button>
          <button type="button" class="small-btn" data-slot-rename="${safeId}">改名</button>
          <button type="button" class="small-btn ghost-danger" data-slot-delete="${safeId}">删除</button>
        </div>
      </div>`;
    };

    const html = `
      <div class="modal panel cloud-modal cloud-dashboard">
        <div class="cloud-head">
          <div><div class="cloud-eyebrow">HA CLOUD · MULTI SLOT</div><h2>云存档</h2></div>
          ${closeBtn}
        </div>
        <div class="cloud-dashboard-grid">
          <aside class="cloud-profile-pane">
            <div class="cloud-profile-top">
              ${avatarHtml(avatarUrl, email, 'account-avatar-lg')}
              <div class="cloud-profile-id">
                <div class="cloud-profile-email" title="${esc(email)}">${esc(email)}</div>
                <div class="cloud-profile-status"><i></i> 已连接云端</div>
              </div>
            </div>
            <div class="cloud-quota-card">
              <div class="cloud-quota-row"><span>空间占用</span><b>${fmtBytes(used)} <em>/ 100 KB</em></b></div>
              <div class="cloud-quota-track"><i style="width:${pct}%"></i></div>
              <div class="cloud-quota-meta"><span>剩余 ${fmtBytes(remain)}</span><span>${slots.length} 个槽位</span></div>
              <div class="cloud-quota-meta"><span>本地存档</span><span>${fmtBytes(localBytes)}</span></div>
            </div>
            <div class="cloud-avatar-form">
              <div class="cloud-pane-title-row">
                <div class="cloud-pane-title">头像链接</div>
                <button type="button" class="cloud-help-btn" id="cloud-avatar-help" title="点击此处查看如何使用第三方托管图像" aria-label="点击此处查看如何使用第三方托管图像">?</button>
              </div>
              <input id="cloud-avatar-url" class="cloud-input" type="url" maxlength="1024" placeholder="https://example.com/avatar.png" value="${esc(avatarUrl)}">
              <div class="cloud-avatar-row">
                <button type="button" class="small-btn primary" id="cloud-avatar-save">保存头像</button>
                <button type="button" class="small-btn" id="cloud-avatar-clear">恢复默认</button>
              </div>
              <div id="cloud-avatar-preview" class="cloud-avatar-preview">${avatarUrl ? '外链头像 · 不占用云存档空间' : '默认字母头像 · 不占用云存档空间'}</div>
            </div>
            <div class="cloud-profile-actions">
              <button type="button" class="small-btn" id="cloud-refresh" title="忽略缓存，重新从云端同步">刷新数据</button>
              <button type="button" class="small-btn ghost-danger" id="cloud-logout">退出登录</button>
            </div>
            <div class="cloud-sync-note">${syncedAt ? `上次同步 ${esc(fmtDateTime(syncedAt))}` : '尚未同步'} · 平时使用本地缓存</div>
          </aside>
          <section class="cloud-slots-pane">
            <div class="cloud-slots-head">
              <div>
                <div class="cloud-pane-title">云端存档槽位</div>
                <div class="tiny muted">${slots.length} 个存档 · 每账号总计 100 KB</div>
              </div>
              <button type="button" class="primary cloud-create-btn" id="cloud-create-slot" ${inMission ? 'disabled' : ''}>保存当前存档</button>
            </div>
            ${inMission ? '<div class="cloud-msg warn">任务进行中，暂时不能保存或恢复云存档。</div>' : ''}
            ${codecHtml}
            <div id="cloud-msg" class="cloud-msg muted"></div>
            <div class="cloud-slots-list">
              ${slots.length
                ? slots.map(renderSlot).join('')
                : `<div class="cloud-empty"><div class="cloud-empty-icon">＋</div><div><b>还没有云端存档</b><div class="tiny muted">点击右上角“保存当前存档”，自动选择最小压缩方案并创建槽位。</div></div></div>`}
            </div>
            <div id="cloud-confirm-box" class="cloud-confirm" style="display:none">
              <div id="cloud-confirm-text"></div>
              <div class="cloud-confirm-actions">
                <button type="button" class="danger" id="cloud-confirm-yes">确认</button>
                <button type="button" id="cloud-confirm-no">取消</button>
              </div>
            </div>
          </section>
        </div>
      </div>`;

    this._mountCloudModal(html, (root) => {
      this.bindAvatars(root);
      const msg = root.querySelector('#cloud-msg');
      const showMsg = (text, kind = 'muted') => {
        if (!msg) return;
        msg.className = `cloud-msg ${kind}`;
        msg.textContent = text || '';
      };
      const slotById = new Map(slots.map((s) => [String(s.slot_id), s]));
      const confirmBox = root.querySelector('#cloud-confirm-box');
      const confirmText = root.querySelector('#cloud-confirm-text');
      const confirmYes = root.querySelector('#cloud-confirm-yes');
      const confirmNo = root.querySelector('#cloud-confirm-no');
      let confirmRun = null;
      const hideConfirm = () => {
        confirmBox.style.display = 'none';
        confirmRun = null;
      };
      const askConfirm = (text, run) => {
        confirmText.textContent = text;
        confirmRun = run;
        confirmBox.style.display = 'flex';
        showMsg('', 'muted');
      };
      confirmNo.onclick = hideConfirm;
      confirmYes.onclick = async () => {
        if (!confirmRun || confirmYes.disabled) return;
        const run = confirmRun;
        hideConfirm();
        confirmYes.disabled = true;
        try {
          await run();
        } catch (e) {
          if (seq === this._cloudModalSeq) showMsg(e?.message || '操作失败', 'bad');
        } finally {
          confirmYes.disabled = false;
        }
      };

      const refreshBtn = root.querySelector('#cloud-refresh');
      refreshBtn.onclick = async () => {
        if (refreshBtn.disabled) return;
        refreshBtn.disabled = true;
        refreshBtn.textContent = '刷新中…';
        showMsg('正在同步云端数据…', 'muted');
        try {
          await cloud.refreshCloudData();
          if (seq !== this._cloudModalSeq) return;
          this.toast('云端数据已刷新', 'good');
          await this.renderCloudModal(opts);
        } catch (e) {
          if (seq !== this._cloudModalSeq) return;
          showMsg(e?.message || '刷新失败', 'bad');
          refreshBtn.disabled = false;
          refreshBtn.textContent = '刷新数据';
        }
      };

      root.querySelector('#cloud-logout').onclick = async () => {
        try {
          await cloud.signOut();
          if (seq !== this._cloudModalSeq) return;
          this.updateCloudEntry();
          this.toast('已退出登录', 'info');
          await this.renderCloudModal(opts);
        } catch (e) {
          showMsg(e?.message || '退出失败', 'bad');
        }
      };

      const createBtn = root.querySelector('#cloud-create-slot');
      createBtn.onclick = async () => {
        if (createBtn.disabled) return;
        createBtn.disabled = true;
        const original = createBtn.textContent;
        createBtn.textContent = '压缩并上传中…';
        showMsg('正在对比压缩方案并上传…', 'muted');
        try {
          const res = await cloud.uploadSlot({ payload: cloud.buildPayload(campaign), name: cloud.defaultSlotName() });
          if (seq !== this._cloudModalSeq) return;
          this.toast(`已保存到云端 · ${res.codec.label} · ${fmtBytes(res.codec.bytes)}`, 'good');
          await this.renderCloudModal({ ...opts, codecResult: { ...res.codec, slotName: res.slot.name, action: 'create' } });
        } catch (e) {
          if (seq !== this._cloudModalSeq) return;
          showMsg(e?.message || '上传失败', 'bad');
          createBtn.disabled = false;
          createBtn.textContent = original;
        }
      };

      root.querySelectorAll('[data-slot-restore]').forEach((btn) => {
        btn.onclick = () => {
          if (inMission || btn.disabled) return;
          const slot = slotById.get(String(btn.dataset.slotRestore));
          if (!slot) return;
          askConfirm(`从云端恢复「${slot.name || '未命名存档'}」将覆盖当前本地存档，确定继续？`, async () => {
            showMsg('正在解压并校验存档…', 'muted');
            const payload = await cloud.decodeSlot(slot);
            if (seq !== this._cloudModalSeq) return;
            const r = campaign.importState(payload);
            if (!r.ok) throw new Error(r.reason || '存档格式无效');
            this.app.refreshKeybinds();
            this.closeModal();
            this.toast('已从云端恢复存档', 'good');
            this.showMainMenu();
          });
        };
      });

      root.querySelectorAll('[data-slot-overwrite]').forEach((btn) => {
        btn.onclick = () => {
          if (inMission || btn.disabled) return;
          const slot = slotById.get(String(btn.dataset.slotOverwrite));
          if (!slot) return;
          askConfirm(`用当前本地存档覆盖云端「${slot.name || '未命名存档'}」？`, async () => {
            showMsg('正在压缩并覆盖…', 'muted');
            const res = await cloud.uploadSlot({ slotId: slot.slot_id, name: slot.name, payload: cloud.buildPayload(campaign) });
            if (seq !== this._cloudModalSeq) return;
            this.toast(`已覆盖云端槽位 · ${res.codec.label} · ${fmtBytes(res.codec.bytes)}`, 'good');
            await this.renderCloudModal({ ...opts, codecResult: { ...res.codec, slotName: res.slot.name, action: 'overwrite' } });
          });
        };
      });

      root.querySelectorAll('[data-slot-delete]').forEach((btn) => {
        btn.onclick = () => {
          const slot = slotById.get(String(btn.dataset.slotDelete));
          if (!slot) return;
          askConfirm(`删除云端槽位「${slot.name || '未命名存档'}」？删除后不可恢复。`, async () => {
            await cloud.deleteSlot(slot.slot_id);
            if (seq !== this._cloudModalSeq) return;
            this.toast('已删除云端槽位', 'info');
            await this.renderCloudModal(opts);
          });
        };
      });

      root.querySelectorAll('[data-slot-rename]').forEach((btn) => {
        btn.onclick = () => {
          const slot = slotById.get(String(btn.dataset.slotRename));
          if (!slot) return;
          const card = Array.from(root.querySelectorAll('[data-slot-card]')).find(el => el.dataset.slotCard === String(slot.slot_id));
          const nameEl = card?.querySelector('.cloud-slot-name');
          if (!nameEl) return;
          const oldName = slot.name || '未命名存档';
          nameEl.innerHTML = `<input class="cloud-slot-rename-input" maxlength="40" value="${esc(oldName)}"><button type="button" class="small-btn primary" data-rename-save>保存</button>`;
          const input = nameEl.querySelector('input');
          const saveBtn = nameEl.querySelector('[data-rename-save]');
          input.focus();
          input.select();
          const save = async () => {
            if (saveBtn.disabled) return;
            const val = input.value.trim();
            if (!val) { showMsg('槽位名称不能为空', 'bad'); return; }
            if (val === oldName) { await this.renderCloudModal(opts); return; }
            saveBtn.disabled = true;
            try {
              await cloud.renameSlot(slot.slot_id, val);
              if (seq !== this._cloudModalSeq) return;
              this.toast('槽位已重命名', 'good');
              await this.renderCloudModal(opts);
            } catch (e) {
              if (seq === this._cloudModalSeq) {
                showMsg(e?.message || '重命名失败', 'bad');
                saveBtn.disabled = false;
              }
            }
          };
          saveBtn.onclick = (ev) => { ev.stopPropagation(); save(); };
          input.onkeydown = (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); save(); }
            else if (ev.key === 'Escape') { this.renderCloudModal(opts); }
          };
        };
      });

      const avatarInput = root.querySelector('#cloud-avatar-url');
      const avatarPreview = root.querySelector('#cloud-avatar-preview');
      const avatarSave = root.querySelector('#cloud-avatar-save');
      const avatarClear = root.querySelector('#cloud-avatar-clear');
      const avatarHelp = root.querySelector('#cloud-avatar-help');
      if (avatarHelp) avatarHelp.onclick = () => this._openAvatarHelpModal();
      const updateAvatarPreview = () => {
        const val = avatarInput.value.trim();
        const safe = safeAvatarUrl(val);
        if (val && !safe) {
          avatarPreview.innerHTML = '<span class="bad">仅支持 http:// 或 https:// 图片链接</span>';
        } else {
          avatarPreview.innerHTML = `${avatarHtml(safe, email, 'account-avatar-sm')}<span>${safe ? '外链头像预览' : '默认字母头像'}</span>`;
          this.bindAvatars(avatarPreview);
        }
      };
      avatarInput.oninput = updateAvatarPreview;
      const doSaveAvatar = async (value) => {
        if (avatarSave.disabled) return;
        avatarSave.disabled = true;
        const original = avatarSave.textContent;
        avatarSave.textContent = '保存中…';
        showMsg('正在保存头像…', 'muted');
        try {
          const profileRes = await cloud.saveAvatar(value);
          if (seq !== this._cloudModalSeq) return;
          this.updateCloudEntry();
          this.toast(profileRes.avatar_url ? '头像已更新' : '已恢复默认头像', 'good');
          await this.renderCloudModal(opts);
        } catch (e) {
          if (seq !== this._cloudModalSeq) return;
          showMsg(e?.message || '头像保存失败', 'bad');
          avatarSave.disabled = false;
          avatarSave.textContent = original;
        }
      };
      avatarSave.onclick = () => doSaveAvatar(avatarInput.value);
      avatarClear.onclick = () => {
        avatarInput.value = '';
        updateAvatarPreview();
        doSaveAvatar('');
      };
    });
  }

  // -------------------------------------------------------------------- modal
  modal(html, mount) {
    this.modalRoot.innerHTML = `<div class="modal-bg">${html}</div>`;
    if (mount) mount(this.modalRoot);
  }
  closeModal() {
    this._closeAvatarHelp?.();
    this._cloudModalSeq = (this._cloudModalSeq || 0) + 1;
    this.modalRoot.innerHTML = '';
  }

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
