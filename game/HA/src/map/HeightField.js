// HeightField.js — 11 组三角函数风格化地形（保留原型算法）
import { Rng } from '../core/Rng.js';

const TAU = Math.PI * 2;
const PERIOD = 1048576;
const FREQ_STEP = TAU / PERIOD;

function gcd(a, b) { while (b !== 0) { const t = a % b; a = b; b = t; } return a; }
function harmonicOf(freq) {
  const k = Math.round(freq / FREQ_STEP);
  if (k !== 0) return k;
  return freq < 0 ? -1 : 1;
}
function makePrimitive(specs, keys) {
  const harmonics = () => {
    const out = [];
    for (const s of specs) for (const k of keys) if (s[k] !== 0) out.push(Math.abs(s[k]));
    return out;
  };
  let g = harmonics().reduce(gcd, 0);
  for (let guard = 0; g > 1 && guard < 64; guard++) {
    let owner = specs[0], key = keys[0];
    for (const s of specs) for (const k of keys) {
      if (s[k] !== 0 && (owner[key] === 0 || Math.abs(s[k]) > Math.abs(owner[key]))) { owner = s; key = k; }
    }
    owner[key] += Math.sign(owner[key]);
    g = harmonics().reduce(gcd, 0);
  }
}

export class HeightField {
  constructor(seed = 1337) {
    const rng = new Rng(seed);
    this.period = PERIOD;
    this.baseLevel = 0;
    const f0 = 0.008, lacunarity = 1.35, amp0 = 3.4, persistence = 0.8, warpRatio = 0.42;
    const specs = [];
    const rotation = rng.range(0, TAU);
    for (let i = 0; i < 11; i++) {
      const type = i % 3;
      const slot = (i * 6) % 11;
      const angle = rotation + (slot + rng.range(0.15, 0.85)) * Math.PI / 11;
      const freq = f0 * Math.pow(lacunarity, i) * rng.range(0.93, 1.07);
      const warpFreq = freq * warpRatio * rng.range(0.85, 1.15);
      const warpAngle = angle + rng.range(-0.7, 0.7);
      specs.push({
        type,
        kx: harmonicOf(freq * Math.cos(angle)),
        kz: harmonicOf(freq * Math.sin(angle)),
        kx2: type === 0 ? harmonicOf(warpFreq * Math.cos(warpAngle)) : 0,
        kz2: type === 0 ? harmonicOf(warpFreq * Math.sin(warpAngle)) : 0,
        px: rng.range(0, TAU), pz: rng.range(0, TAU),
        amp: amp0 * Math.pow(persistence, i) * rng.range(0.85, 1.15),
        warp: type === 0 ? 1.25 * rng.range(0.7, 1.3) : 0
      });
    }
    makePrimitive(specs, ['kx', 'kx2']);
    makePrimitive(specs, ['kz', 'kz2']);
    this.terms = specs.map(s => ({
      type: s.type,
      ax: s.kx * FREQ_STEP, az: s.kz * FREQ_STEP,
      ax2: s.kx2 * FREQ_STEP, az2: s.kz2 * FREQ_STEP,
      px: s.px, pz: s.pz, amp: s.amp, warp: s.warp
    }));
  }
  sample(x, z) {
    let h = 0;
    for (let i = 0; i < this.terms.length; i++) {
      const t = this.terms[i];
      const wx = x * t.ax, wz = z * t.az;
      if (t.type === 0) {
        const w = t.warp * Math.sin(x * t.ax2 + z * t.az2 + t.pz);
        h += Math.sin(wx + wz + t.px + w) * t.amp;
      } else if (t.type === 1) h += Math.sin(wx + wz + t.px) * t.amp;
      else h += Math.cos(wx - wz + t.pz) * t.amp;
    }
    return this.baseLevel + h;
  }
}
