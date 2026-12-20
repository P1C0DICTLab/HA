// HeightField.js — 11 组三角函数风格化地形
//
// 每个波矢都被量化成周期为 PERIOD 的整数谐波（f = 2π·k / PERIOD），
// 并且 x / z 方向（含相位扭曲用的谐波）最大公约数被强制为 1，
// 因此地形的真实周期恰好是 PERIOD（1048576 > 100000），不存在更短的重复。
import { Rng } from '../core/Rng.js';

const TAU = Math.PI * 2;
const PERIOD = 1048576;
const FREQ_STEP = TAU / PERIOD;

function gcd(a, b) {
  while (b !== 0) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

// 期望频率 → 最近的整数谐波序号，保留符号，且 |k| >= 1（避免退化成常数项）
function harmonicOf(freq) {
  const k = Math.round(freq / FREQ_STEP);
  if (k !== 0) return k;
  return freq < 0 ? -1 : 1;
}

// 把一组谐波序号的公约数压到 1，否则真实周期会缩小成 PERIOD / gcd。
// 每次只给绝对值最大的那个 +1（保持方向不变），频率相对误差最小。
function makePrimitive(specs, keys) {
  const harmonics = () => {
    const out = [];
    for (const s of specs) {
      for (const k of keys) {
        if (s[k] !== 0) out.push(Math.abs(s[k]));
      }
    }
    return out;
  };

  let g = harmonics().reduce(gcd, 0);
  for (let guard = 0; g > 1 && guard < 64; guard++) {
    let owner = specs[0];
    let key = keys[0];
    for (const s of specs) {
      for (const k of keys) {
        if (s[k] !== 0 && (owner[key] === 0 || Math.abs(s[k]) > Math.abs(owner[key]))) {
          owner = s;
          key = k;
        }
      }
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

    // 频谱：11 层，主波长 ≈ 785，最细一层 ≈ 40
    const f0 = 0.008;
    const lacunarity = 1.35; // 相邻层频率倍率
    const amp0 = 3.4;
    const persistence = 0.8; // 与 lacunarity 配合，各层坡度贡献接近，起伏更自然
    const warpRatio = 0.42; // 相位扭曲波长 ≈ 本层波长 / warpRatio

    const specs = [];
    // 方向在 [0, π) 上按低差异序列铺开：相邻两层方向差得远，避免叠成长条状山脊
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
        px: rng.range(0, TAU),
        pz: rng.range(0, TAU),
        amp: amp0 * Math.pow(persistence, i) * rng.range(0.85, 1.15),
        warp: type === 0 ? 1.25 * rng.range(0.7, 1.3) : 0
      });
    }

    makePrimitive(specs, ['kx', 'kx2']);
    makePrimitive(specs, ['kz', 'kz2']);

    this.terms = specs.map((s) => ({
      type: s.type,
      ax: s.kx * FREQ_STEP,
      az: s.kz * FREQ_STEP,
      ax2: s.kx2 * FREQ_STEP,
      az2: s.kz2 * FREQ_STEP,
      px: s.px,
      pz: s.pz,
      amp: s.amp,
      warp: s.warp
    }));
  }

  sample(x, z) {
    let h = 0;
    for (let i = 0; i < this.terms.length; i++) {
      const t = this.terms[i];
      const wx = x * t.ax;
      const wz = z * t.az;
      if (t.type === 0) {
        // 相位扭曲的正弦波：把规则的正交晶格揉成自然的山脊与谷地
        const w = t.warp * Math.sin(x * t.ax2 + z * t.az2 + t.pz);
        h += Math.sin(wx + wz + t.px + w) * t.amp;
      } else if (t.type === 1) {
        h += Math.sin(wx + wz + t.px) * t.amp;
      } else {
        h += Math.cos(wx - wz + t.pz) * t.amp;
      }
    }
    return this.baseLevel + h;
  }
}
