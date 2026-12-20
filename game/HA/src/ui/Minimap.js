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
      if (!e.alive || !e.get('loot')) continue;
      const t = e.get('transform');
      if (!t) continue;
      const p = this.toPx(t.x, t.z);
      ctx.fillStyle = '#ffcf6a';
      ctx.fillRect(p.x - 1.5, p.y - 1.5, 3, 3);
    }
    // units
    for (const e of this.world.entities.values()) {
      if (!e.alive || !e.get('unit')) continue;
      const t = e.get('transform');
      if (!t) continue;
      const team = e.get('team');
      const isPlayer = team?.faction === 'player';
      let mx = t.x, mz = t.z;
      if (!isPlayer) {
        const k = this.world.playerKnowledge.get(e.id);
        if (!k || this.world.time - k.time > 4) continue;
        mx = k.x; mz = k.z;
      }
      const p = this.toPx(mx, mz);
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
