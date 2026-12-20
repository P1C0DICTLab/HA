export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;

export const clamp = (v, a, b) => v < a ? a : (v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const invLerp = (a, b, v) => b === a ? 0 : (v - a) / (b - a);
export const smoothstep = (a, b, v) => {
  const t = clamp(invLerp(a, b, v), 0, 1);
  return t * t * (3 - 2 * t);
};
export const dist2 = (x1, z1, x2, z2) => Math.hypot(x2 - x1, z2 - z1);
export const dist3 = (x1, y1, z1, x2, y2, z2) => Math.hypot(x2 - x1, y2 - y1, z2 - z1);

export function normAngle(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}
export const angleDiff = (a, b) => Math.abs(normAngle(a - b));
/** yaw=0 指向 +z（南），顺时针为正。 */
export const yawTo = (dx, dz) => Math.atan2(dx, dz);
export const forwardOf = (yaw) => ({ x: Math.sin(yaw), z: Math.cos(yaw) });

export function dirNameFromYaw(yaw) {
  const a = ((yaw % TAU) + TAU) % TAU;
  if (a < Math.PI / 4 || a >= Math.PI * 7 / 4) return '南';
  if (a < Math.PI * 3 / 4) return '东南';
  if (a < Math.PI * 5 / 4) return '东';
  if (a < Math.PI * 7 / 4) return '东北';
  return '北';
}

export function relativeDirName(observerYaw, tx, tz, ox, oz) {
  const ang = yawTo(tx - ox, tz - oz);
  const rel = normAngle(ang - observerYaw);
  const ad = Math.abs(rel) / DEG;
  if (ad < 35) return '正前';
  if (ad > 145) return '正后';
  return rel > 0 ? '右侧' : '左侧';
}

export function weightedPick(rng, entries) {
  let total = 0;
  for (const e of entries) total += e.w;
  if (total <= 0) return entries[0]?.v;
  let r = rng.next() * total;
  for (const e of entries) {
    r -= e.w;
    if (r <= 0) return e.v;
  }
  return entries[entries.length - 1].v;
}

export function shuffle(rng, arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function pick(rng, arr) { return arr[rng.int(0, arr.length - 1)]; }

export function fmt(n, digits = 0) {
  if (!isFinite(n)) return '0';
  return n.toFixed(digits);
}

export function pointInRect(x, z, x1, z1, x2, z2) {
  return x >= Math.min(x1, x2) && x < Math.max(x1, x2) &&
         z >= Math.min(z1, z2) && z < Math.max(z1, z2);
}

export function lineIntersectsRect(x1, z1, x2, z2, rx1, rz1, rx2, rz2) {
  const minX = Math.min(rx1, rx2), maxX = Math.max(rx1, rx2);
  const minZ = Math.min(rz1, rz2), maxZ = Math.max(rz1, rz2);
  let t0 = 0, t1 = 1;
  const dx = x2 - x1, dz = z2 - z1;
  const clip = (p, q) => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
    return true;
  };
  return clip(-dx, x1 - minX) && clip(dx, maxX - x1) &&
         clip(-dz, z1 - minZ) && clip(dz, maxZ - z1);
}
