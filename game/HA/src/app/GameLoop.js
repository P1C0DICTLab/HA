// GameLoop.js — 40 tick 固定步长 + 渲染插值，宁可降渲染帧率也不丢仿真
export class GameLoop {
  constructor({ fixedStep = 1 / 40, maxFrame = 0.25 } = {}) {
    this.fixedStep = fixedStep;
    this.maxFrame = maxFrame;
    this.accumulator = 0;
    this.lastTime = 0;
    this.running = false;
    this.rafId = null;
    this.onTick = null;
    this.onRender = null;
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
      this.accumulator += dt;

      // 完整仿真：不因渲染慢而丢 tick
      while (this.accumulator >= this.fixedStep) {
        this.onTick && this.onTick(this.fixedStep);
        this.accumulator -= this.fixedStep;
      }

      const alpha = this.accumulator / this.fixedStep;
      this.onRender && this.onRender(alpha);
      this.rafId = requestAnimationFrame(frame);
    };
    this.rafId = requestAnimationFrame(frame);
  }

  stop() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
  }
}