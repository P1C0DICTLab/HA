import { Rng } from '../core/Rng.js';

const KEY = 'ha_campaign_v1';
const NAMES = ['灰隼', '紫噪', '铁屑', '灰烬', '白绷带', '夯土', '冷光', '锈钉', '夜莺', '铅雨', '碎镜', '长风', '盐霜', '黑潮', '赤砂', '静默', '窄门', '残响'];

export class Campaign {
  constructor(data, storage = null) {
    this.data = data;
    this.storage = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    this.state = this.load() || this.newGame();
  }

  newGame() {
    const roster = [];
    let id = 1;
    for (const s of this.data.economy.startingRoster) {
      roster.push(this.makeClone(s.type, s.name, 'C' + (id++)));
    }
    const state = {
      version: 1,
      money: this.data.economy.startingMoney,
      roster,
      upgrades: { marksmanship: 0, plating: 0, medical: 0, radio: 0, artillery: 0, carry: 0, squad: 0 },
      completed: [],
      mainDone: [],
      started: false,
      ending: null,
      unlocked: ['tutorial'],
      contracts: [],
      missionsDone: 0,
      totalKills: 0,
      totalExtracted: 0,
      armory: { ammo: {}, items: {} },
      warehouse: { weapons: {}, armor: {}, ammo: {}, items: {} },
      settings: { showVision: false, showBarks: true, difficulty: 1, renderResolution: '1080p', keybinds: {}, audio: { master: 0.7, sfx: 0.8, music: 0.5 } },
      nextCloneId: id,
      nextContractId: 1
    };
    this.state = state;
    this.seedWarehouse();
    return state;
  }

  makeClone(type, name, id) {
    const def = this.data.units[type];
    const loadout = JSON.parse(JSON.stringify(def.defaultLoadout || {}));
    return {
      id, name: name || this.randomName(), type, xp: 0, rank: 0,
      status: 'ready', recoveryMissions: 0,
      kit: this.defaultKitForType(type),
      equipment: {
        primary: loadout.primary || null,
        sidearm: loadout.sidearm || null,
        armor: loadout.armor || '标准护甲',
        ammo: loadout.ammo || {},
        items: loadout.items || {}
      },
      wounds: {}
    };
  }

  randomName() {
    return NAMES[Math.floor(Math.random() * NAMES.length)] + '-' + Math.floor(Math.random() * 90 + 10);
  }

  load() {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(KEY);
      if (!raw) return null;
      const s = JSON.parse(raw);
      if (!s || s.version !== 1) return null;
      s.settings = s.settings || { showVision: false, showBarks: true, difficulty: 1 };
      s.settings.renderResolution = s.settings.renderResolution || '1080p';
      s.settings.keybinds = s.settings.keybinds || {};
      s.armory = s.armory || { ammo: {}, items: {} };
      s.warehouse = s.warehouse || { weapons: {}, armor: {}, ammo: {}, items: {} };
      s.settings.audio = s.settings.audio || { master: 0.7, sfx: 0.8, music: 0.5 };
      s.contracts = s.contracts || [];
      s.unlocked = s.unlocked || ['tutorial'];
      if ((s.unlocked.includes('ruins') || s.unlocked.includes('sandstorm')) && !s.unlocked.includes('iceRelay')) s.unlocked.push('iceRelay');
      s.completed = s.completed || [];
      s.mainDone = s.mainDone || [];
      s.started = !!s.started;
      s.ending = s.ending || null;
      s.upgrades = s.upgrades || {};
      s.roster = s.roster || [];
      for (const c of s.roster) {
        c.equipment = c.equipment || {};
        const defaults = this.data.units[c.type]?.defaultLoadout || {};
        c.equipment.primary = c.equipment.primary !== undefined ? c.equipment.primary : (defaults.primary || null);
        c.equipment.sidearm = c.equipment.sidearm !== undefined ? c.equipment.sidearm : (defaults.sidearm || null);
        c.equipment.armor = c.equipment.armor || defaults.armor || '标准护甲';
        c.equipment.ammo = c.equipment.ammo || {};
        c.equipment.items = c.equipment.items || {};
        c.kit = c.kit || this.defaultKitForType(c.type);
        c.wounds = c.wounds || {};
        c.status = c.status || 'ready';
        c.recoveryMissions = c.recoveryMissions || 0;
        c.xp = c.xp || 0;
        c.rank = c.rank || 0;
      }
      s.nextCloneId = s.nextCloneId || (s.roster.length + 1);
      s.nextContractId = s.nextContractId || 1;
      this.state = s;
      if (!s.warehouse || !Object.keys(s.warehouse.weapons || {}).length && !Object.keys(s.warehouse.ammo || {}).length) this.seedWarehouse();
      return s;
    } catch { return null; }
  }

  hasSave() {
    if (!this.storage) return false;
    try { return !!this.storage.getItem(KEY); } catch { return false; }
  }

  save() {
    if (!this.storage) return;
    try { this.storage.setItem(KEY, JSON.stringify(this.state)); } catch {}
  }

  reset() { this.state = this.newGame(); this.save(); }

  get money() { return this.state.money; }
  get roster() { return this.state.roster; }
  get upgrades() { return this.state.upgrades; }
  get completed() { return this.state.completed; }

  readyRoster() { return this.state.roster.filter(c => c.status === 'ready'); }
  getClone(id) { return this.state.roster.find(c => c.id === id); }

  recruit(type) {
    const def = this.data.units[type];
    if (!def) return { ok: false, reason: '未知单位' };
    if (this.state.roster.length >= this.data.economy.rosterLimit) return { ok: false, reason: '兵营已满' };
    if (this.state.money < def.cost) return { ok: false, reason: '资金不足' };
    this.state.money -= def.cost;
    const c = this.makeClone(type, null, 'C' + (this.state.nextCloneId++));
    this.state.roster.push(c);
    this.save();
    return { ok: true, clone: c };
  }

  buyUpgrade(key) {
    const def = this.data.economy.upgrades[key];
    if (!def) return { ok: false, reason: '未知升级' };
    const lv = this.state.upgrades[key] || 0;
    if (lv >= def.max) return { ok: false, reason: '已满级' };
    const price = def.price + lv * def.step;
    if (this.state.money < price) return { ok: false, reason: '资金不足' };
    this.state.money -= price;
    this.state.upgrades[key] = lv + 1;
    this.save();
    return { ok: true, level: lv + 1 };
  }

  buyWeapon(name, cloneId = null, slot = 'primary') {
    const price = this.data.economy.weaponPrices[name];
    if (price === undefined) return { ok: false, reason: '不可购买' };
    const clone = cloneId ? this.getClone(cloneId) : null;
    if (!clone) return { ok: false, reason: '请先选择克隆体' };
    if (this.data.units[clone.type]?.canUseGuns === false) return { ok: false, reason: '该型号无法使用常规枪械' };
    if (this.state.money < price) return { ok: false, reason: '资金不足' };
    this.state.money -= price;
    if (clone) {
      clone.equipment[slot] = name;
      const ammo = this.data.weapons[name]?.ammo;
      if (ammo && !(clone.equipment.ammo[ammo] > 0)) clone.equipment.ammo[ammo] = (this.data.weapons[name].mag || 10) * (slot === 'primary' ? 3 : 2);
    } else if (slot === 'primary') {
      if (!this.state.armory.weapons) this.state.armory.weapons = {};
      this.state.armory.weapons[name] = (this.state.armory.weapons[name] || 0) + 1;
    }
    this.save();
    return { ok: true };
  }

  buyArmor(name, cloneId) {
    const def = this.data.economy.armor[name];
    if (!def) return { ok: false, reason: '不可购买' };
    if (this.state.money < def.price) return { ok: false, reason: '资金不足' };
    const clone = this.getClone(cloneId);
    if (!clone) return { ok: false, reason: '没有该克隆体' };
    this.state.money -= def.price;
    clone.equipment.armor = name;
    this.save();
    return { ok: true };
  }

  buyAmmo(ammoName, count, cloneId = null) {
    const def = this.data.ammo[ammoName];
    if (!def) return { ok: false, reason: '未知弹药' };
    const cost = Math.ceil(def.price * count);
    if (this.state.money < cost) return { ok: false, reason: '资金不足' };
    const clone = cloneId ? this.getClone(cloneId) : null;
    if (!clone) return { ok: false, reason: '请先选择克隆体' };
    clone.equipment.ammo[ammoName] = (clone.equipment.ammo[ammoName] || 0) + count;
    this.state.money -= cost;
    this.save();
    return { ok: true };
  }

  buyItem(itemName, count, cloneId = null) {
    const def = this.data.medical.treatments[itemName] || this.data.explosives[itemName] || this.data.economy.lootItems[itemName];
    if (!def || !def.price) return { ok: false, reason: '不可购买' };
    const cost = Math.ceil(def.price * count);
    if (this.state.money < cost) return { ok: false, reason: '资金不足' };
    const clone = cloneId ? this.getClone(cloneId) : null;
    if (!clone) return { ok: false, reason: '请先选择克隆体' };
    clone.equipment.items[itemName] = (clone.equipment.items[itemName] || 0) + count;
    this.state.money -= cost;
    this.save();
    return { ok: true };
  }

  defaultKitForType(type) {
    return this.data.kits?.defaults?.[type] || 'standard';
  }

  kitDef(kitId) {
    return this.data.kits?.kits?.[kitId] || this.data.kits?.kits?.standard || null;
  }

  kitOptionsFor(clone) {
    const role = this.data.units[clone.type]?.role;
    return Object.entries(this.data.kits?.kits || {})
      .filter(([, kit]) => !kit.roles || kit.roles.includes(role))
      .map(([id, kit]) => ({ id, ...kit }));
  }

  applyKit(clone, kitId) {
    const kit = this.kitDef(kitId);
    if (!kit) return false;
    clone.kit = kitId;
    clone.equipment = JSON.parse(JSON.stringify(kit.loadout || {}));
    clone.equipment.ammo = clone.equipment.ammo || {};
    clone.equipment.items = clone.equipment.items || {};
    return true;
  }

  _warehouseAdd(wh, loadout, mul = 1) {
    if (!loadout) return;
    for (const slot of ['primary', 'sidearm']) {
      const name = loadout[slot];
      if (name) wh.weapons[name] = (wh.weapons[name] || 0) + mul;
    }
    if (loadout.armor) wh.armor[loadout.armor] = (wh.armor[loadout.armor] || 0) + mul;
    for (const [name, n] of Object.entries(loadout.ammo || {})) wh.ammo[name] = (wh.ammo[name] || 0) + n * mul;
    for (const [name, n] of Object.entries(loadout.items || {})) wh.items[name] = (wh.items[name] || 0) + n * mul;
  }

  seedWarehouse() {
    const wh = { weapons: {}, armor: {}, ammo: {}, items: {} };
    // 初始仓库按兵营默认套装的两倍配置，保证第一次部署不会立刻缺货。
    for (const clone of this.state?.roster || []) {
      const kit = this.kitDef(clone.kit || this.defaultKitForType(clone.type));
      if (kit) this._warehouseAdd(wh, kit.loadout, 2);
    }
    if (this.state) this.state.warehouse = wh;
    return wh;
  }

  kitRequirements(units) {
    const req = { weapons: {}, armor: {}, ammo: {}, items: {} };
    for (const u of units || []) {
      const clone = this.getClone(u.rosterId || u.id);
      if (!clone) continue;
      // 以克隆体当前配装为准，确保自动购买与结算回收的是同一批物资。
      const loadout = clone.equipment || u.loadout || this.kitDef(clone.kit || this.defaultKitForType(clone.type))?.loadout;
      if (!loadout) continue;
      this._warehouseAdd(req, loadout, 1);
    }
    return req;
  }

  _priceOf(kind, name) {
    if (kind === 'weapons') return this.data.economy.weaponPrices[name] || 0;
    if (kind === 'armor') return this.data.economy.armor[name]?.price || 0;
    if (kind === 'ammo') return this.data.ammo[name]?.price || 0;
    return this.data.medical?.treatments?.[name]?.price
      || this.data.explosives?.[name]?.price
      || this.data.economy.items?.[name]?.price
      || this.data.economy.lootItems?.[name]?.price
      || 0;
  }

  kitShortages(units) {
    const req = this.kitRequirements(units);
    const wh = this.state.warehouse || (this.state.warehouse = { weapons: {}, armor: {}, ammo: {}, items: {} });
    const out = [];
    for (const kind of ['weapons', 'armor', 'ammo', 'items']) {
      for (const [name, need] of Object.entries(req[kind])) {
        const have = wh[kind]?.[name] || 0;
        if (need > have) out.push({ kind, name, need, have, missing: need - have, price: this._priceOf(kind, name) });
      }
    }
    return out;
  }

  shortageCost(shortages) {
    return Math.ceil(shortages.reduce((sum, s) => sum + s.missing * s.price, 0));
  }

  purchaseShortages(shortages) {
    const cost = this.shortageCost(shortages);
    if (this.state.money < cost) return { ok: false, reason: `资金不足：需要 ₡${cost}` };
    this.state.money -= cost;
    const wh = this.state.warehouse;
    for (const s of shortages) wh[s.kind][s.name] = (wh[s.kind][s.name] || 0) + s.missing;
    this.save();
    return { ok: true, cost };
  }

  reserveDeploymentKits(squads) {
    const units = (squads || []).flatMap(sq => sq.units || []);
    const shortages = this.kitShortages(units);
    if (shortages.length) return { ok: false, shortages, cost: this.shortageCost(shortages) };
    const req = this.kitRequirements(units);
    const wh = this.state.warehouse;
    for (const kind of ['weapons', 'armor', 'ammo', 'items']) {
      for (const [name, need] of Object.entries(req[kind])) {
        wh[kind][name] -= need;
        if (wh[kind][name] <= 0) delete wh[kind][name];
      }
    }
    // 不覆盖克隆体的实际配装：高级配置与套装微调必须在部署后保持生效。
    for (const sq of squads || []) {
      for (const u of sq.units || []) {
        const clone = this.getClone(u.rosterId);
        if (clone) u.loadout = clone.equipment;
      }
    }
    this.save();
    return { ok: true };
  }

  returnMissionKits(result) {
    if (!result?.extracted?.length) return;
    const wh = this.state.warehouse || (this.state.warehouse = { weapons: {}, armor: {}, ammo: {}, items: {} });
    for (const kind of ['weapons', 'armor', 'ammo', 'items']) wh[kind] = wh[kind] || {};
    for (const u of result.extracted) {
      const clone = this.getClone(u.rosterId);
      if (!clone) continue;
      const e = clone.equipment || {};
      for (const slot of ['primary', 'sidearm']) if (e[slot]) wh.weapons[e[slot]] = (wh.weapons[e[slot]] || 0) + 1;
      if (e.armor) wh.armor[e.armor] = (wh.armor[e.armor] || 0) + 1;
      // 撤离时未消耗的弹药与物品必须回到共享仓库，否则自动补给只在对局内生效。
      for (const [name, n] of Object.entries(u.ammo || {})) {
        if (n > 0) wh.ammo[name] = (wh.ammo[name] || 0) + n;
      }
      for (const [name, n] of Object.entries(u.items || {})) {
        if (n > 0) wh.items[name] = (wh.items[name] || 0) + n;
      }
    }
    this.save();
  }

  warehouseSummary() {
    const wh = this.state.warehouse || {};
    const out = { weapons: [], armor: [], ammo: [], items: [] };
    for (const kind of Object.keys(out)) {
      out[kind] = Object.entries(wh[kind] || {}).filter(([, n]) => n > 0).map(([name, n]) => ({ name, n }));
    }
    return out;
  }

  loadoutMass(clone) {
    const e = clone.equipment;
    let m = 0;
    if (e.primary) m += this.data.weapons[e.primary]?.mass || 0;
    if (e.sidearm) m += this.data.weapons[e.sidearm]?.mass || 0;
    m += this.data.economy.armor[e.armor]?.mass || 0;
    for (const [k, n] of Object.entries(e.ammo)) m += (this.data.ammo[k]?.mass || 0.02) * n;
    for (const [k, n] of Object.entries(e.items)) {
      const def = this.data.medical.treatments[k] || this.data.explosives[k] || this.data.economy.lootItems[k];
      m += (def?.mass || 0.1) * n;
    }
    return m;
  }

  capacity(clone) {
    const def = this.data.units[clone.type];
    return (def?.capacity || 40) + (this.state.upgrades.carry || 0) * 5;
  }

  missionAvailable(id, missionDefs) {
    if (id.startsWith('proc-')) {
      return this.state.missionsDone >= 2;
    }
    return this.state.unlocked.includes(id) || id === 'tutorial';
  }

  availableMissions(missionDefs) {
    const list = [];
    for (const [id, m] of Object.entries(missionDefs)) {
      if (id === 'procedural' || id.startsWith('_')) continue;
      if (this.state.unlocked.includes(id) || id === 'tutorial') list.push({ ...m, id });
    }
    return list;
  }

  generateContract(missionDefs) {
    const proc = missionDefs.procedural;
    const diff = Math.min(5, 2 + Math.floor(this.state.missionsDone / 2));
    const rng = new Rng(Date.now() + this.state.nextContractId * 7919);
    const biome = proc.biomes[rng.int(0, proc.biomes.length - 1)];
    const size = proc.sizeByDifficulty[diff - 1];
    const pool = proc.enemyPools[String(diff)] || proc.enemyPools['3'];
    const objTypes = [];
    const objectivePool = [...proc.objectivePool];
    const nObj = 2 + (diff >= 4 ? 1 : 0);
    for (let i = 0; i < nObj; i++) {
      const idx = rng.int(0, objectivePool.length - 1);
      objTypes.push(objectivePool.splice(idx, 1)[0]);
    }
    if (!objTypes.includes('loot')) objTypes.push('loot');
    const objectives = objTypes.map((type, i) => {
      if (type === 'recon') return { type, id: 'recon' + i, label: '侦察目标区域', radius: 40 + rng.int(0, 15), count: 1, marker: i };
      if (type === 'control') return { type, id: 'ctrl' + i, label: `控制目标区域 ${90 + diff * 20} 秒`, radius: 42 + rng.int(0, 15), seconds: 90 + diff * 20, marker: i };
      if (type === 'eliminate') return { type, id: 'hvt' + i, label: '消灭高价值目标', target: 'HVT', count: 1 };
      if (type === 'survive') return { type, id: 'surv' + i, label: `坚守 ${120 + diff * 20} 秒`, seconds: 120 + diff * 20 };
      return { type: 'loot', id: 'loot' + i, label: `回收 ${3 + diff} 个补给箱`, count: 3 + diff };
    });
    const mission = {
      id: 'proc-' + (this.state.nextContractId++),
      name: `合同 #${this.state.nextContractId - 1} · ${['灰区', '断墙', '盐风', '静默带', '深井'][rng.int(0, 4)]}`,
      difficulty: diff,
      procedural: true,
      briefing: '一份新的合同。地图情报不完整，敌军构成未知。完成任务并把人和东西带回来。',
      map: { size, biome, seed: rng.int(1, 999999), waterCoverage: biome === 'desert' ? 0.08 : 0.16, outposts: Math.max(2, Math.round(size / 500 * 1.4)), ruins: 0.6 },
      environment: { oxygen: biome === 'vacuum' ? 0.03 : 1.0, sandstorm: biome === 'desert' ? 0.6 : 0, temperature: biome === 'vacuum' ? -60 : 20, wind: 8 },
      support: { artillery: diff >= 3, orbital: diff >= 5 },
      objectives,
      extraction: { auto: true, radius: 30, hold: 5 },
      enemies: {
        initial: [ { type: pool[0], count: 3 + diff } ],
        garrison: pool.map(t => ({ type: t, count: 1 + Math.floor(diff / 2) })),
        waves: [ { time: 220, types: pool, count: 4 + diff, growth: 0.18 } ]
      },
      reward: { money: proc.rewardByDifficulty[diff - 1], unlock: [] },
      limits: { squads: 2, roster: 10 + diff * 2 }
    };
    this.state.contracts.push(mission);
    this.save();
    return mission;
  }

  getContract(id) { return this.state.contracts.find(c => c.id === id); }

  applyResult(result) {
    this.state.money += result.money || 0;
    this.state.totalKills += result.kills || 0;
    this.state.totalExtracted += (result.extracted?.length || 0);
    this.state.missionsDone += result.success ? 1 : 0;
    // 先结算上一批伤员的休整任务数，再标记本次撤离的伤员
    for (const c of this.state.roster) {
      if (c.status === 'recovering') {
        c.recoveryMissions = Math.max(0, c.recoveryMissions - (result.success ? 1 : 0));
        if (c.recoveryMissions <= 0) c.status = 'ready';
      }
    }
    for (const u of result.extracted || []) {
      const c = this.getClone(u.rosterId);
      if (!c) continue;
      c.xp = Math.max(c.xp || 0, u.xp || 0);
      c.rank = Math.max(c.rank || 0, u.rank || 0);
      const hpRatio = u.hpRatio ?? 1;
      if (hpRatio < 0.75) {
        c.status = 'recovering';
        c.recoveryMissions = hpRatio < 0.35 ? 2 : 1;
      } else {
        c.status = 'ready';
        c.recoveryMissions = 0;
      }
      // 剩余弹药/物品由 returnMissionKits 回收到共享仓库，克隆体保留部署模板。
    }
    result.deadNames = (result.deadRosterIds || []).map(id => this.getClone(id)?.name || id);
    for (const id of result.deadRosterIds || []) {
      const idx = this.state.roster.findIndex(c => c.id === id);
      if (idx >= 0) this.state.roster.splice(idx, 1);
    }
    if (result.success && result.missionId) {
      if (result.missionId.startsWith('proc-')) {
        if (!this.state.completed.includes(result.missionId)) this.state.completed.push(result.missionId);
      } else if (!this.state.mainDone.includes(result.missionId)) {
        this.state.mainDone.push(result.missionId);
      }
    }
    for (const id of result.unlock || []) {
      if (!this.state.unlocked.includes(id)) this.state.unlocked.push(id);
    }
    if (result.success) {
      const proc = this.data.missions.procedural;
      if (this.state.missionsDone >= 2 && this.state.contracts.length < 6) {
        this.generateContract(this.data.missions);
      }
    }
    this.save();
  }

  sellLoot(items) {
    let total = 0;
    for (const [k, n] of Object.entries(items || {})) {
      const def = this.data.economy.lootItems[k];
      total += (def?.price || 0) * n;
    }
    this.state.money += total;
    this.save();
    return total;
  }
}
