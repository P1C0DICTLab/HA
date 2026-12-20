// DebugPanel.js — F3 调试面板
export class DebugPanel {
  constructor(app) {
    this.app = app;
    this.el = document.getElementById('debug-panel');
    this.visible = false;
    this._fpsSamples = [];
    this._lastTime = performance.now();
  }

  toggle() {
    this.visible = !this.visible;
    this.el.classList.toggle('hidden', !this.visible);
  }

  update() {
    if (!this.visible) return;
    const now = performance.now();
    const dt = now - this._lastTime;
    this._lastTime = now;
    if (dt > 0) {
      this._fpsSamples.push(1000 / dt);
      if (this._fpsSamples.length > 30) this._fpsSamples.shift();
    }
    const fps = this._fpsSamples.length > 0
      ? this._fpsSamples.reduce((a, b) => a + b, 0) / this._fpsSamples.length
      : 0;

    const w = this.app.world;
    const alive = [...w.entities.values()].filter(e => e.alive);
    const players = alive.filter(e => e.get('team')?.faction === 'player');
    const enemies = alive.filter(e => e.get('team')?.faction === 'enemy');

    const lines = [];
    lines.push(`<b>FPS:</b> ${fps.toFixed(1)}`);
    lines.push(`<b>Mode:</b> ${this.app.renderer.mode}`);
    lines.push(`<b>Tick:</b> ${w.tick} (t=${w.time.toFixed(2)}s)`);
    lines.push(`<b>Entities:</b> ${alive.length} (P:${players.length}, E:${enemies.length})`);
    lines.push(`<b>DataLine:</b> ${w.dataLine.length}`);
    lines.push(`<b>Rays:</b> ${w.activeRays.length}`);
    lines.push(`<b>Selected:</b> ${this.app.selected.size}`);

    if (this.app.renderer.mode === '2.5D') {
      const cam = this.app.renderer.rts.camera;
      lines.push(`<b>Cam:</b> zoom=${cam.zoom.toFixed(1)} target=(${cam.target.x.toFixed(1)},${cam.target.z.toFixed(1)})`);
    } else {
      const c = this.app.renderer.d3.controls;
      lines.push(`<b>Cam:</b> r=${c.radius.toFixed(1)} θ=${(c.theta*180/Math.PI).toFixed(0)}° φ=${(c.phi*180/Math.PI).toFixed(0)}°`);
    }

    lines.push('<hr>');
    for (const u of alive) {
      const t = u.get('transform');
      const h = u.get('health');
      const w2 = u.get('weapon');
      const ai = u.get('ai');
      if (!t || !h || !w2 || !ai) continue;
      const sel = this.app.selected.has(u) ? '★' : ' ';
      const burst = w2.burstLeft > 0 ? `(${w2.burstLeft})` : '';
      const tgt = ai.targetId ? `→${ai.targetId}` : '';
      lines.push(`${sel}${u.id}: hp=${h.hp.toFixed(0)}/${h.maxHp} pos=(${t.x.toFixed(0)},${t.z.toFixed(0)}) ${w2.state}${burst} mag=${w2.mag}${tgt}`);
    }

    this.el.innerHTML = lines.join('<br>');
  }
}