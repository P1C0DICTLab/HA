// GameLoop.js — 固定步长仿真 + 每帧限量追赶；仿真落后时宁可降 TPS 也保住渲染
export class GameLoop {
  constructor({ fixedStep = 1 / 40, maxFrame = 0.25, maxTicksPerFrame = 2 } = {}) {
    this.fixedStep = fixedStep;
    this.maxFrame = maxFrame;
    this.maxTicksPerFrame = maxTicksPerFrame;
    this.accumulator = 0;
    this.lastTime = 0;
    this.running = false;
    this.rafId = null;
    this.onTick = null;
    this.onRender = null;
    this.timeScale = 1;
    this.fps = 0;
    this.tps = 0;
    this.droppedTicks = 0;
    this._frames = 0;
    this._ticks = 0;
    this._statAt = 0;
  }

  start() {
    this.running = true;
    this.lastTime = performance.now() / 1000;
    const frame = () => {
      if (!this.running) return;
      const now = performance.now() / 1000;
      let dt = now - this.lastTime;
      this.lastTime = now;
      if (dt > this.maxFrame) dt = this.maxFrame;
      this.accumulator += dt * Math.max(0.05, this.timeScale || 1);

      // 每帧最多追赶固定数量的 tick；高倍速只是尝试提高 TPS，仿真本身过重时会自然受限。
      const tickLimit = Math.max(1, Math.ceil(this.maxTicksPerFrame * Math.max(1, this.timeScale || 1)));
      let ticks = 0;
      while (this.accumulator >= this.fixedStep && ticks < tickLimit) {
        this.onTick && this.onTick(this.fixedStep);
        this.accumulator -= this.fixedStep;
        ticks++;
        this._ticks++;
      }
      if (this.accumulator >= this.fixedStep) {
        this.droppedTicks += Math.floor(this.accumulator / this.fixedStep);
        this.accumulator = 0;
      }

      const alpha = this.accumulator / this.fixedStep;
      this.onRender && this.onRender(alpha);
      this._frames++;
      const statNow = performance.now();
      if (!this._statAt) this._statAt = statNow;
      if (statNow - this._statAt >= 1000) {
        const span = (statNow - this._statAt) / 1000;
        this.fps = this._frames / span;
        this.tps = this._ticks / span;
        this._frames = 0; this._ticks = 0; this._statAt = statNow;
      }
      this.rafId = requestAnimationFrame(frame);
    };
    this.rafId = requestAnimationFrame(frame);
  }

  stop() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
  }
}