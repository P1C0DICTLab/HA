// Rng.js — 确定性随机
export class Rng {
  constructor(seed = 1337) { this.s = seed >>> 0; }
  next() {
    this.s = (this.s * 1664525 + 1013904223) >>> 0;
    return this.s / 0xFFFFFFFF;
  }
  range(a, b) { return a + (b - a) * this.next(); }
  int(a, b) { return Math.floor(this.range(a, b + 1)); }
}