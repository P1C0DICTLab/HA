import { nextObjectiveTarget } from '../sim/systems/MissionSystem.js';

export class Minimap {
  constructor(canvas, world, view) {
    this.canvas = canvas;
    this.world = world;
    this.view = view;
    this.map = world.mapService;
    this.base = null;
    this.last = 0;
    this.size = 180;
    canvas.width = this.size;
    canvas.height = this.size;
    this.ctx = canvas.getContext('2d');
    this.buildBase();
  }

  buildBase() {
    const n = 160;
    const off = document.createElement('canvas');
    off.width = n; off.height = n;
    const octx = off.getContext('2d');
    const img = octx.createImageData(n, n);
    const map = this.map;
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
    this.base = off;
  }

  toPx(x, z) {
    const map = this.map;
    return {
      x: (x + map.half) / map.size * this.size,
      y: (z + map.half) / map.size * this.size
    };
  }

  worldFromPx(px, py) {
    const map = this.map;
    return {
      x: px / this.size * map.size - map.half,
      z: py / this.size * map.size - map.half
    };
  }

  render(force = false) {
    const now = performance.now();
    if (!force && now - this.last < 160) return;
    this.last = now;
    const ctx = this.ctx;
    const S = this.size;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.base, 0, 0, S, S);
    ctx.strokeStyle = 'rgba(120,190,220,.25)';
    ctx.strokeRect(0.5, 0.5, S - 1, S - 1);

    // zones
    for (const e of this.world.entities.values()) {
      if (!e.alive) continue;
      const z = e.get('zone');
      const t = e.get('transform');
      if (!z || !t) continue;
      const p = this.toPx(t.x, t.z);
      const r = z.radius / this.map.size * S;
      let color = '#7fe3ff';
      if (z.kind === 'extraction') color = z.active ? '#7dffb0' : '#667788';
      if (z.kind === 'control') color = z.owner === 'player' ? '#7dffb0' : z.owner === 'enemy' ? '#ff6a6a' : '#ffc46a';
      ctx.strokeStyle = color;
      ctx.globalAlpha = z.active ? 0.9 : 0.45;
      ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(2, r), 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 1;
    }
    // crates
    for (const e of this.world.entities.values()) {
      const loot = e.get('loot');
      if (!e.alive || !loot) continue;
      const t = e.get('transform');
      if (!t) continue;
      const p = this.toPx(t.x, t.z);
      const airdrop = loot.kind === 'airdrop';
      ctx.fillStyle = airdrop ? '#ff7a5c' : '#ffcf6a';
      const s = airdrop ? 4 : 3;
      ctx.fillRect(p.x - s / 2, p.y - s / 2, s, s);
    }
    // units
    for (const e of this.world.entities.values()) {
      if (!e.alive || !e.get('unit')) continue;
      if (e.get('unit')?.dormant) continue; // 投放前休眠单位不在小地图显示
      const t = e.get('transform');
      if (!t) continue;
      const team = e.get('team');
      const isPlayer = team?.faction === 'player';
      // 玩家作为规划者始终能看到敌人；单位感知仍由 AI 自己判定。
      const p = this.toPx(t.x, t.z);
      const h = e.get('health');
      ctx.beginPath();
      ctx.arc(p.x, p.y, isPlayer ? 3.2 : 2.7, 0, Math.PI * 2);
      ctx.fillStyle = isPlayer ? '#7dffb0' : '#ff6a6a';
      ctx.globalAlpha = h?.downed ? 0.4 : 1;
      ctx.fill();
      ctx.globalAlpha = 1;
      if (isPlayer && this.view?.selection?.has(e)) {
        ctx.strokeStyle = '#ffffff';
        ctx.beginPath(); ctx.arc(p.x, p.y, 5.4, 0, Math.PI * 2); ctx.stroke();
      }
    }
    // 当前最该处理的目标：金色脉冲环 + 指示三角，避免玩家在战术地图上迷失下一步。
    const target = nextObjectiveTarget(this.world, this.world.session);
    if (target) {
      const p = this.toPx(target.x, target.z);
      const pulse = 4 + Math.sin(now / 240) * 1.3;
      ctx.strokeStyle = '#ffc46a';
      ctx.lineWidth = 1.4;
      ctx.globalAlpha = 0.95;
      ctx.beginPath(); ctx.arc(p.x, p.y, pulse, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = '#ffc46a';
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - 8);
      ctx.lineTo(p.x + 3.4, p.y - 2.5);
      ctx.lineTo(p.x - 3.4, p.y - 2.5);
      ctx.closePath(); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1;
    }
    // viewport
    if (this.view?.mode === 'rts') {
      const cam = this.view.rts;
      const p = this.toPx(cam.target.x, cam.target.z);
      const w = cam.zoom * cam.aspect / this.map.size * S * 2;
      const h = cam.zoom / Math.sin(cam.pitch) / this.map.size * S * 2;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(-cam.yaw);
      ctx.strokeStyle = 'rgba(255,255,255,.35)';
      ctx.strokeRect(-w / 2, -h / 2, w, h);
      ctx.restore();
    }
  }
}
