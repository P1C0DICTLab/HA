// App.js — 应用装配
import { World } from '../core/World.js';
import { Entity } from '../core/Entity.js';
import { HeightField } from '../map/HeightField.js';
import { MapService } from '../map/MapService.js';
import { Simulation } from '../sim/Simulation.js';
import { perceptionUpdate } from '../sim/systems/PerceptionSystem.js';
import { commandUpdate } from '../sim/systems/CommandSystem.js';
import { combatUpdate } from '../sim/systems/CombatSystem.js';
import { movementUpdate } from '../sim/systems/MovementSystem.js';
import { RenderAdapter } from '../render/RenderAdapter.js';
import { GameLoop } from './GameLoop.js';
import { DebugPanel } from '../debug/DebugPanel.js';

export class App {
  async init(canvas) {
    this.canvas = canvas;
    this.data = await this.loadAllData();
    this.assets = await this.loadAssets();

    this.world = new World();

    const hf = new HeightField(this.data.mission.seed);
    this.world.mapService = new MapService(hf);
    this.world._simConfig = this.data.sim;

    this.spawnEntities(this.data.mission);

    this.sim = new Simulation(this.world);
    this.sim.addSystem(perceptionUpdate);
    this.sim.addSystem(commandUpdate);
    this.sim.addSystem(combatUpdate);
    this.sim.addSystem(movementUpdate);

    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

    this.renderer = new RenderAdapter(canvas, this.world, this.assets);
    this.renderer.resize(canvas.clientWidth, canvas.clientHeight);
    this.renderer.rts.camera.setTarget(0, 0);

    this.selected = new Set();
    this.keys = { w: false, a: false, s: false, d: false };
    this.selectionBox = null;
    this._panStart = null;

    this.setupInput();

    this.hudTop = document.getElementById('hud-top');
    this.hudBottom = document.getElementById('hud-bottom');
    this.debugPanel = new DebugPanel(this);

    this.loop = new GameLoop({ fixedStep: 1 / this.data.sim.tickRate });
    this.loop.onTick = (dt) => {
      this.applyPan(dt);
      this.sim.tick(dt);
    };
    this.loop.onRender = () => this.render();
    this.loop.start();

    window.addEventListener('resize', () => this.onResize());
  }

  async loadAllData() {
    const files = ['sim.json', 'units.json', 'weapons.json', 'mission-mvp.json'];
    const results = await Promise.all(
      files.map(f => fetch('data/' + f).then(r => r.json()))
    );
    const [sim, units, weapons, mission] = results;
    return { sim, units, weapons, mission };
  }

  async loadAssets() {
    const assets = {};
    try {
      assets.grass = await this._loadImage('data/images/grass.svg');
    } catch (e) {
      console.warn('grass.svg not loaded:', e);
      assets.grass = null;
    }
    return assets;
  }

  async _loadImage(url) {
    const img = new Image();
    img.src = url;
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('load fail: ' + url));
    });
    return img;
  }

  spawnEntities(mission) {
    const { units, weapons } = this.data;
    for (const spawn of mission.entities) {
      const def = units[spawn.unit];
      const wdef = weapons[def.defaultWeapon];
      const e = new Entity(spawn.id);
      e.add('transform', { x: spawn.x, y: 0, z: spawn.z, yaw: 0 });
      e.add('team', {
        faction: spawn.team,
        squadId: spawn.squadId,
        role: spawn.unit
      });
      e.add('unit', { def });
      e.add('health', { hp: def.hp, maxHp: def.hp });
      e.add('vision', { ranges: this.data.sim.visionRanges });
      e.add('weapon', {
        def: wdef,
        mag: wdef.mag,
        state: 'idle',
        burstLeft: 0,
        burstTimer: 0,
        interTimer: 0,
        reloadTimer: 0
      });
      e.add('ai', { targetId: null, targetPos: null, moveTarget: null });
      e.get('transform').y = this.world.mapService.getHeightAt(spawn.x, spawn.z);
      this.world.spawn(e);
    }
  }

  setupInput() {
    const canvas = this.canvas;

    canvas.addEventListener('mousedown', (ev) => {
      if (ev.button === 1) {
        ev.preventDefault();
        this._panStart = { x: ev.clientX, y: ev.clientY };
        return;
      }
      if (ev.button === 0 && this.renderer.mode === '2.5D') {
        this._startSelection(ev);
      }
    });

    canvas.addEventListener('mousemove', (ev) => {
      if (this._panStart) {
        const dx = ev.clientX - this._panStart.x;
        const dy = ev.clientY - this._panStart.y;
        this._panStart = { x: ev.clientX, y: ev.clientY };
        this._applyMiddlePan(dx, dy);
        return;
      }
      if (this.renderer.mode === '2.5D' && this.selectionBox?.active) {
        this._updateSelection(ev);
      }
    });

    canvas.addEventListener('mouseup', (ev) => {
      if (ev.button === 1) { this._panStart = null; return; }
      if (ev.button === 0 && this.renderer.mode === '2.5D' && this.selectionBox?.active) {
        this._finishSelection(ev);
      }
    });

    canvas.addEventListener('mouseleave', () => { this._panStart = null; });

    canvas.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      if (this.renderer.mode !== '2.5D') return;
      if (this.selected.size === 0) return;
      const p = this.renderer.screenToGround(ev.clientX, ev.clientY);
      if (!p) return;
      this._orderRangeMove(p);
    });

    window.addEventListener('keydown', (ev) => {
      const k = ev.key.toLowerCase();
      if (k === 'w' || k === 'a' || k === 's' || k === 'd') this.keys[k] = true;
      if (k === 'h') {
        this.renderer.setMode(this.renderer.mode === '2.5D' ? '3D' : '2.5D');
      }
      if (k === 'r') {
        if (this.renderer.mode === '2.5D') {
          this.renderer.rts.camera.setTarget(0, 0);
          this.renderer.rts.camera.setZoom(50);
        } else {
          const c = this.renderer.d3.controls;
          c.setTarget(0, 0);
          c.radius = 200;
          c.theta = Math.PI / 4;
          c.phi = Math.PI / 3;
          c.update();
        }
      }
      if (ev.key === 'F3') {
        ev.preventDefault();
        this.debugPanel.toggle();
      }
    });

    window.addEventListener('keyup', (ev) => {
      const k = ev.key.toLowerCase();
      if (k === 'w' || k === 'a' || k === 's' || k === 'd') this.keys[k] = false;
    });

    canvas.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      if (this.renderer.mode === '2.5D') {
        const cam = this.renderer.rts.camera;
        cam.setZoom(cam.zoom * (ev.deltaY > 0 ? 1.1 : 0.9));
      } else {
        this.renderer.d3.controls.zoom(ev.deltaY > 0 ? 1.1 : 0.9);
      }
    }, { passive: false });
  }

  _startSelection(ev) {
    const rect = this.canvas.getBoundingClientRect();
    const x0 = ev.clientX - rect.left;
    const y0 = ev.clientY - rect.top;
    this.selectionBox = { x0, y0, x1: x0, y1: y0, active: true };

    let box = document.getElementById('selection-box');
    if (!box) {
      box = document.createElement('div');
      box.id = 'selection-box';
      box.style.position = 'fixed';
      box.style.border = '1px dashed #6cf';
      box.style.background = 'rgba(102, 204, 255, 0.1)';
      box.style.pointerEvents = 'none';
      box.style.zIndex = '50';
      document.body.appendChild(box);
    }
    box.style.left = ev.clientX + 'px';
    box.style.top = ev.clientY + 'px';
    box.style.width = '0px';
    box.style.height = '0px';
    box.style.display = 'block';
  }

  _updateSelection(ev) {
    const sb = this.selectionBox;
    sb.x1 = ev.clientX;
    sb.y1 = ev.clientY;
    const box = document.getElementById('selection-box');
    const x = Math.min(sb.x0, sb.x1);
    const y = Math.min(sb.y0, sb.y1);
    box.style.left = x + 'px';
    box.style.top = y + 'px';
    box.style.width = Math.abs(sb.x1 - sb.x0) + 'px';
    box.style.height = Math.abs(sb.y1 - sb.y0) + 'px';
  }

  _finishSelection(ev) {
    const sb = this.selectionBox;
    sb.active = false;
    const box = document.getElementById('selection-box');
    if (box) box.style.display = 'none';

    const rect = this.canvas.getBoundingClientRect();
    const minX = Math.min(sb.x0, sb.x1) - rect.left;
    const maxX = Math.max(sb.x0, sb.x1) - rect.left;
    const minY = Math.min(sb.y0, sb.y1) - rect.top;
    const maxY = Math.max(sb.y0, sb.y1) - rect.top;
    const isClick = (maxX - minX) < 5 && (maxY - minY) < 5;

    this.selected.clear();
    if (isClick) {
      const unit = this._findUnitAtScreen((minX + maxX) / 2, (minY + maxY) / 2);
      if (unit) this.selected.add(unit);
    } else {
      for (const e of this.world.entities.values()) {
        if (!e.alive) continue;
        const team = e.get('team');
        const t = e.get('transform');
        if (!team || !t || team.faction !== 'player') continue;
        const screen = this.renderer.worldToScreen(t.x, t.y + 0.9, t.z);
        if (!screen) continue;
        if (screen.x >= minX && screen.x <= maxX &&
            screen.y >= minY && screen.y <= maxY) {
          this.selected.add(e);
        }
      }
    }
    this.selectionBox = null;
  }

  _findUnitAtScreen(screenX, screenY) {
    let best = null;
    let bestDist = 50;
    for (const e of this.world.entities.values()) {
      if (!e.alive) continue;
      const team = e.get('team');
      const t = e.get('transform');
      if (!team || !t || team.faction !== 'player') continue;
      const screen = this.renderer.worldToScreen(t.x, t.y + 0.9, t.z);
      if (!screen) continue;
      const d = Math.hypot(screen.x - screenX, screen.y - screenY);
      if (d < bestDist) { bestDist = d; best = e; }
    }
    return best;
  }

  _orderRangeMove(point) {
    const units = [...this.selected];
    const n = units.length;
    if (n === 0) return;

    const R = 4 + Math.sqrt(n) * 2.5;

    // 收集所有存活单位位置
    const allPositions = [];
    for (const e of this.world.entities.values()) {
      if (!e.alive) continue;
      const t = e.get('transform');
      if (t) allPositions.push({ x: t.x, z: t.z, entity: e });
    }

    // 按方位角排序
    const sorted = units.map(u => {
      const t = u.get('transform');
      const ang = Math.atan2(t.z - point.z, t.x - point.x);
      return { unit: u, ang };
    }).sort((a, b) => a.ang - b.ang);

    // 初次分配 + 冲突检测
    const targets = sorted.map(({ unit, ang }) => {
      let tx = point.x + Math.cos(ang) * R;
      let tz = point.z + Math.sin(ang) * R;

      for (let attempt = 0; attempt < 5; attempt++) {
        let conflict = false;
        for (const p of allPositions) {
          if (p.entity === unit) continue;
          if (Math.hypot(p.x - tx, p.z - tz) < 4) {
            conflict = true;
            break;
          }
        }
        if (!conflict) break;
        tx += Math.cos(ang) * 3;
        tz += Math.sin(ang) * 3;
      }
      return { unit, tx, tz };
    });

    for (const { unit, tx, tz } of targets) {
      const ai = unit.get('ai');
      if (ai) ai.moveTarget = { x: tx, z: tz };
    }
  }

  applyPan(dt) {
    const speed = 80;
    const ix = (this.keys.d ? 1 : 0) - (this.keys.a ? 1 : 0);
    const iz = (this.keys.w ? 1 : 0) - (this.keys.s ? 1 : 0);
    if (ix === 0 && iz === 0) return;
    const len = Math.hypot(ix, iz);
    const nx = ix / len;
    const nz = iz / len;

    if (this.renderer.mode === '2.5D') {
      this.renderer.rts.camera.pan(nx * speed * dt, -nz * speed * dt);
    } else {
      const c = this.renderer.d3.controls;
      const f = c.getForward();
      const r = c.getRight();
      const dx = nx * r.x + nz * f.x;
      const dz = nx * r.z + nz * f.z;
      c.pan(dx * speed * dt, dz * speed * dt);
    }
  }

  _applyMiddlePan(dx, dy) {
    if (this.renderer.mode === '2.5D') {
      const cam = this.renderer.rts.camera;
      const worldPerPixel = (2 * cam.zoom) / this.canvas.clientHeight;
      const sinP = 1 / Math.sqrt(3);
      cam.pan(-dx * worldPerPixel, -dy * worldPerPixel / sinP);
    } else {
      const c = this.renderer.d3.controls;
      const f = c.getForward();
      const r = c.getRight();
      const factor = c.radius * 0.002;
      const moveX = -r.x * dx * factor + f.x * dy * factor;
      const moveZ = -r.z * dx * factor + f.z * dy * factor;
      c.pan(moveX, moveZ);
    }
  }

  onResize() {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    this.renderer.resize(w, h);
  }

  render() {
    this.renderer.render();
    this.updateHud();
    this.debugPanel.update();
  }

  updateHud() {
    if (!this.hudTop) return;
    const mode = this.renderer.mode;
    const alive = [...this.world.entities.values()].filter(e => e.alive).length;
    const obs = this.world.dataLine.length;
    const sel = this.selected.size > 0 ? `${this.selected.size}个` : '-';
    this.hudTop.textContent =
      `mode=${mode} tick=${this.world.tick} t=${this.world.time.toFixed(2)} alive=${alive} obs=${obs}`;
    this.hudBottom.textContent =
      `selected=${sel}  [左键框选 | 右键移动 | 中键/WASD 平移 | H 切模式 | R 重置 | F3 调试]`;
  }
}