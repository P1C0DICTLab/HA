import { Rng } from '../core/Rng.js';
import { HeightField } from './HeightField.js';
import { OffsetStore } from './OffsetStore.js';
import { BlockStore } from './BlockStore.js';
import { MapService } from './MapService.js';
import { PathService } from './PathService.js';

class MinHeap {
  constructor() { this.a = []; }
  push(n) {
    const a = this.a; a.push(n); let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p].f <= a[i].f) break; [a[p], a[i]] = [a[i], a[p]]; i = p; }
  }
  pop() {
    const a = this.a; const top = a[0]; const last = a.pop();
    if (a.length && last) {
      a[0] = last; let i = 0;
      while (true) {
        const l = i * 2 + 1, r = l + 1; let m = i;
        if (l < a.length && a[l].f < a[m].f) m = l;
        if (r < a.length && a[r].f < a[m].f) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]]; i = m;
      }
    }
    return top;
  }
  get size() { return this.a.length; }
}

export class MapGenerator {
  constructor(data) { this.data = data; }

  generate(mission) {
    const cfg = this.data.mapgen;
    const mapCfg = mission.map || {};
    const size = Math.max(600, Math.min(4000, mapCfg.size || 1000));
    const half = size / 2;
    const seed = mapCfg.seed || 1337;
    const rng = new Rng(seed);
    const hf = new HeightField(seed);
    const offsets = new OffsetStore();
    const biome = mapCfg.biome || 'temperate';
    const biomeDef = cfg.biomes[biome] || cfg.biomes.temperate;
    const features = [];
    const roadCells = new Set();
    const fieldCells = new Set();
    const swampCells = new Set();
    const bridgeCells = new Map();
    let fid = 0;

    const base = (x, z) => hf.sample(x, z) + offsets.heightAt(x, z);
    // 0.5m 体素方块：材质来自 data/blocks.json；地面采样用于自动补地基。
    const blocks = new BlockStore({
      cell: this.data.blocks?.cell || 0.5,
      materials: this.data.blocks?.materials,
      featureMaterial: this.data.blocks?.featureMaterial,
      groundAt: (x, z) => base(x, z)
    });
    const key = (ix, iz) => ix + ',' + iz;
    const inMap = (x, z, margin = 10) => x > -half + margin && x < half - margin && z > -half + margin && z < half - margin;

    // ---- 水面高度：按面积占比取分位数 ----
    const samples = [];
    const nS = 48;
    for (let i = 0; i < nS; i++) for (let j = 0; j < nS; j++) {
      samples.push(hf.sample(-half + (i + 0.5) / nS * size, -half + (j + 0.5) / nS * size));
    }
    samples.sort((a, b) => a - b);
    const coverage = mapCfg.waterCoverage ?? cfg.water.coverage;
    const waterLevel = Math.max(-8, Math.min(8, samples[Math.floor(samples.length * coverage)] + 0.25));

    // ---- 河流：横穿地图的曲线 ----
    const river = [];
    const riverWidth = rng.range(cfg.water.riverWidth[0], cfg.water.riverWidth[1]);
    const vertical = rng.next() < 0.5;
    const phase = rng.range(0, Math.PI * 2);
    const amp = rng.range(size * 0.08, size * 0.22);
    const steps = 60;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      if (vertical) river.push({ x: Math.sin(t * Math.PI * 2 + phase) * amp, z: -half + t * size });
      else river.push({ x: -half + t * size, z: Math.sin(t * Math.PI * 2 + phase) * amp });
    }
    offsets.carveChannel(river, riverWidth, 3.2);

    const isWaterLocal = (x, z) => (hf.sample(x, z) + offsets.heightAt(x, z)) < waterLevel - 0.08;
    const nearestWaterLocal = (x, z, maxR = 120) => {
      if (isWaterLocal(x, z)) return 0;
      for (let r = 4; r <= maxR; r += 4) {
        for (let a = 0; a < 16; a++) {
          const ang = a / 16 * Math.PI * 2;
          if (isWaterLocal(x + Math.cos(ang) * r, z + Math.sin(ang) * r)) return r;
        }
      }
      return Infinity;
    };

    const flatten = (cx, cz, radius, target, strength = 1) => {
      const r2 = radius * radius;
      for (let iz = Math.floor(cz - radius); iz <= Math.ceil(cz + radius); iz++) {
        for (let ix = Math.floor(cx - radius); ix <= Math.ceil(cx + radius); ix++) {
          const dx = ix + 0.5 - cx, dz = iz + 0.5 - cz;
          const d2 = dx * dx + dz * dz;
          if (d2 > r2) continue;
          const t = 1 - Math.sqrt(d2) / radius;
          offsets.addDelta(ix, iz, (target - base(ix + 0.5, iz + 0.5)) * t * strength);
        }
      }
    };

    const addFeature = (f) => {
      f.id = 'F' + (++fid);
      f.hp = f.hp || Math.max(80, f.w * f.d * f.h * 18);
      f.maxHp = f.hp;
      f.destroyed = false;
      features.push(f);
      return f;
    };

    const addBoxFeature = (kind, x, z, w, d, h, opts = {}) => {
      const f = addFeature({
        kind, x, z, w, d, h, rot: opts.rot || 0,
        color: opts.color || null, outpostId: opts.outpostId || null,
        hp: opts.hp || undefined, blocks: true, deck: opts.deck
      });
      if (opts.blocks !== false) blocks.addBox(x, z, w, d, base(x, z), h, f, { hidden: !!opts.hidden });
      return f;
    };
    const addWall = (x, z, w, d, h, opts = {}) => addBoxFeature('wall', x, z, w, d, h, {
      color: opts.color || '#8c8678', hp: 120 + w * d * h * 10, ...opts
    });

    // ---- 据点选址 ----
    const desiredOutposts = Math.max(1, mapCfg.outposts ?? Math.round((size / 500) * 1.6));
    const chosen = [];
    let tries = 0;
    while (chosen.length < desiredOutposts && tries < desiredOutposts * 80) {
      tries++;
      const x = rng.range(-half + 90, half - 90);
      const z = rng.range(-half + 90, half - 90);
      if (nearestWaterLocal(x, z, cfg.outposts.waterDistance + 20) > cfg.outposts.waterDistance) continue;
      const radius = rng.range(cfg.outposts.radius[0], cfg.outposts.radius[1]);
      if (chosen.some(p => Math.hypot(p.x - x, p.z - z) < radius + 110)) continue;
      chosen.push({ x, z, radius });
    }
    let fallback = 0;
    while (chosen.length < desiredOutposts && fallback++ < desiredOutposts * 20) {
      const p = river[Math.floor(rng.range(steps * 0.15, steps * 0.85))];
      const x = p.x + rng.range(-70, 70), z = p.z + rng.range(-70, 70);
      if (!inMap(x, z, 60)) continue;
      if (chosen.some(q => Math.hypot(q.x - x, q.z - z) < 110)) continue;
      chosen.push({ x, z, radius: rng.range(20, 36) });
    }
    const outposts = chosen.map((u, i) => ({
      id: 'OP' + (i + 1), x: u.x, z: u.z, radius: u.radius, name: '据点 ' + (i + 1)
    }));

    // ---- 据点建筑（v2 网格对齐）：全部按 0.5m 体素整数格规划，同据点共用统一底面层，互不重叠 ----
    const BCS = blocks.cell;
    const buildHouse = (rect, baseIy, hCells, feature, doorSide) => {
      const { ix0, iz0, ix1, iz1 } = rect;
      const topIy = baseIy + hCells - 1;
      const DOOR_W = 2, DOOR_H = 4; // 1.0m 宽 × 2.0m 高门洞
      const doors = new Set();
      const mx = Math.floor((ix0 + ix1) / 2), mz = Math.floor((iz0 + iz1) / 2);
      if (doorSide === 0) for (let k = 0; k < DOOR_W; k++) doors.add(`${mx + k},${iz0}`);
      else if (doorSide === 1) for (let k = 0; k < DOOR_W; k++) doors.add(`${mx + k},${iz1}`);
      else if (doorSide === 2) for (let k = 0; k < DOOR_W; k++) doors.add(`${ix0},${mz + k}`);
      else for (let k = 0; k < DOOR_W; k++) doors.add(`${ix1},${mz + k}`);
      for (let iz = iz0; iz <= iz1; iz++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const onX = ix === ix0 || ix === ix1, onZ = iz === iz0 || iz === iz1;
          blocks.ensureFoundation(ix, iz, baseIy, feature);
          if (!onX && !onZ) {
            // 屋顶（整片 1 格厚），给室内形成封顶
            blocks.addColumnCells(ix, iz, topIy, topIy, feature, { foundation: false });
          } else if (doors.has(`${ix},${iz}`)) {
            // 门洞：2 格宽、4 格高留空，上方补过梁
            if (topIy >= baseIy + DOOR_H) blocks.addColumnCells(ix, iz, baseIy + DOOR_H, topIy, feature, { foundation: false });
          } else {
            blocks.addColumnCells(ix, iz, baseIy, topIy, feature, { foundation: false });
          }
        }
      }
    };
    const alignedBoxFeature = (kind, rect, baseIy, hCells, opts = {}) => {
      const wCells = rect.ix1 - rect.ix0 + 1, dCells = rect.iz1 - rect.iz0 + 1;
      const w = wCells * BCS, d = dCells * BCS, h = hCells * BCS;
      const x = (rect.ix0 + rect.ix1 + 1) * 0.5 * BCS, z = (rect.iz0 + rect.iz1 + 1) * 0.5 * BCS;
      const f = addFeature({
        kind, x, z, w, d, h, rot: 0,
        color: opts.color || null, outpostId: opts.outpostId || null,
        hp: opts.hp || undefined, blocks: true
      });
      blocks.addBoxCells(rect.ix0, rect.iz0, rect.ix1, rect.iz1, baseIy, hCells, f, { foundation: true });
      return f;
    };
    for (const op of outposts) {
      const targetH = base(op.x, op.z);
      flatten(op.x, op.z, op.radius, targetH, 0.95);
      const baseIy = Math.floor(targetH / BCS + 1e-6);
      const rects = [];
      const overlaps = (r, pad = 2) => rects.some(q =>
        !(r.ix1 + pad < q.ix0 || r.ix0 - pad > q.ix1 || r.iz1 + pad < q.iz0 || r.iz0 - pad > q.iz1));
      const tryPlace = (wCells, dCells) => {
        const halfDiag = Math.hypot(wCells * BCS, dCells * BCS) * 0.5;
        const maxDist = Math.max(2, op.radius * 0.78 - halfDiag);
        for (let t = 0; t < 36; t++) {
          const ang = rng.range(0, Math.PI * 2);
          const dist = rng.range(Math.min(3, maxDist), maxDist);
          const cx = op.x + Math.cos(ang) * dist, cz = op.z + Math.sin(ang) * dist;
          const ix0 = Math.round((cx - (wCells * BCS) / 2) / BCS);
          const iz0 = Math.round((cz - (dCells * BCS) / 2) / BCS);
          const rect = { ix0, iz0, ix1: ix0 + wCells - 1, iz1: iz0 + dCells - 1 };
          if (overlaps(rect)) continue;
          rects.push(rect);
          return rect;
        }
        return null;
      };
      const bCount = rng.int(cfg.outposts.buildings[0], cfg.outposts.buildings[1]);
      for (let i = 0; i < bCount; i++) {
        const roll = rng.next();
        if (roll < 0.34) {
          const wCells = rng.int(16, 34), dCells = rng.int(14, 28), hCells = rng.int(8, 13);
          const rect = tryPlace(wCells, dCells);
          if (!rect) continue;
          const w = wCells * BCS, d = dCells * BCS, h = hCells * BCS;
          const x = (rect.ix0 + rect.ix1 + 1) * 0.5 * BCS, z = (rect.iz0 + rect.iz1 + 1) * 0.5 * BCS;
          const f = addFeature({ kind: 'wall', x, z, w, d, h, rot: 0, color: '#8c8678', outpostId: op.id, hp: 120 + w * d * h * 10, blocks: true });
          buildHouse(rect, baseIy, hCells, f, rng.int(0, 3));
        } else if (roll < 0.5) {
          const rect = tryPlace(rng.int(8, 14), rng.int(8, 14));
          if (!rect) continue;
          alignedBoxFeature('tower', rect, baseIy, rng.int(14, 24), { color: '#77716a', outpostId: op.id, hp: 1600 });
        } else if (roll < 0.72) {
          const rect = tryPlace(rng.int(10, 16), rng.int(4, 6));
          if (!rect) continue;
          alignedBoxFeature('container', rect, baseIy, 5, { color: rng.next() < 0.5 ? '#7a5c42' : '#4f5f6a', outpostId: op.id, hp: 420 });
        } else if (roll < 0.88) {
          const rect = tryPlace(rng.int(8, 18), 2);
          if (!rect) continue;
          alignedBoxFeature('sandbag', rect, baseIy, 2, { color: '#8d7d5c', outpostId: op.id, hp: 260 });
        } else {
          const rect = tryPlace(rng.int(4, 10), rng.int(4, 10));
          if (!rect) continue;
          alignedBoxFeature('rubble', rect, baseIy, rng.int(1, 3), { color: '#6b665e', outpostId: op.id, hp: 160 });
        }
      }
      for (let i = 0; i < rng.int(3, 6); i++) {
        const ang = rng.range(0, Math.PI * 2);
        const dist = rng.range(op.radius * 0.7, op.radius * 0.94);
        const wCells = rng.int(6, 12), dCells = 2;
        const cx = op.x + Math.cos(ang) * dist, cz = op.z + Math.sin(ang) * dist;
        const ix0 = Math.round((cx - (wCells * BCS) / 2) / BCS);
        const iz0 = Math.round((cz - (dCells * BCS) / 2) / BCS);
        const rect = { ix0, iz0, ix1: ix0 + wCells - 1, iz1: iz0 + dCells - 1 };
        if (overlaps(rect, 1)) continue;
        rects.push(rect);
        alignedBoxFeature('sandbag', rect, baseIy, 2, { color: '#8d7d5c', outpostId: op.id, hp: 220 });
      }
    }

    // ---- 道路 ----
    const roadAStar = (a, b) => {
      const cell = 10;
      const n = Math.ceil(size / cell);
      const toGrid = (p) => ({ gx: Math.floor((p.x + half) / cell), gz: Math.floor((p.z + half) / cell) });
      const s = toGrid(a), g = toGrid(b);
      const open = new MinHeap();
      const startKey = s.gz * n + s.gx;
      const goalKey = g.gz * n + g.gx;
      const gScore = new Map([[startKey, 0]]);
      const came = new Map();
      const closed = new Set();
      open.push({ k: startKey, gx: s.gx, gz: s.gz, f: 0 });
      let nodes = 0;
      while (open.size && nodes++ < 20000) {
        const cur = open.pop();
        if (closed.has(cur.k)) continue;
        closed.add(cur.k);
        if (cur.k === goalKey) {
          const out = [];
          let k = goalKey;
          while (k !== undefined) {
            const gx = k % n, gz = Math.floor(k / n);
            out.push({ x: -half + (gx + 0.5) * cell, z: -half + (gz + 0.5) * cell });
            k = came.get(k);
          }
          out.reverse();
          return out;
        }
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dz) continue;
          const gx = cur.gx + dx, gz = cur.gz + dz;
          if (gx < 0 || gz < 0 || gx >= n || gz >= n) continue;
          const k = gz * n + gx;
          if (closed.has(k)) continue;
          const x = -half + (gx + 0.5) * cell, z = -half + (gz + 0.5) * cell;
          const cx = -half + (cur.gx + 0.5) * cell, cz = -half + (cur.gz + 0.5) * cell;
          const slope = Math.abs(base(x, z) - base(cx, cz));
          const water = isWaterLocal(x, z) ? cfg.roads.costWater : 0;
          const blocked = blocks.topAt(x, z) !== null ? 400 : 0;
          const cost = Math.hypot(dx, dz) + slope * cfg.roads.costSlope + water + blocked;
          const ng = (gScore.get(cur.k) || 0) + cost;
          if (ng < (gScore.get(k) ?? Infinity)) {
            gScore.set(k, ng);
            came.set(k, cur.k);
            open.push({ k, gx, gz, f: ng + Math.hypot(gx - g.gx, gz - g.gz) });
          }
        }
      }
      return null;
    };

    const roadPointSets = [];
    for (let i = 0; i < outposts.length; i++) {
      const op = outposts[i];
      const nearest = outposts
        .filter((o, j) => j !== i)
        .sort((p, q) => Math.hypot(p.x - op.x, p.z - op.z) - Math.hypot(q.x - op.x, q.z - op.z))
        .slice(0, outposts.length > 3 ? 2 : 1);
      for (const nb of nearest) {
        const path = roadAStar(op, nb);
        if (path) roadPointSets.push(path);
      }
    }

    for (const path of roadPointSets) {
      for (let i = 0; i < path.length; i++) {
        const p = path[i];
        const prev = path[Math.max(0, i - 1)];
        const next = path[Math.min(path.length - 1, i + 1)];
        const w = cfg.roads.width;
        const targetH = (base(p.x, p.z) + base(prev.x, prev.z) + base(next.x, next.z)) / 3;
        for (let iz = Math.floor(p.z - w / 2); iz <= Math.ceil(p.z + w / 2); iz++) {
          for (let ix = Math.floor(p.x - w / 2); ix <= Math.ceil(p.x + w / 2); ix++) {
            if (!inMap(ix + 0.5, iz + 0.5, 2)) continue;
            if (Math.hypot(ix + 0.5 - p.x, iz + 0.5 - p.z) > w / 2) continue;
            roadCells.add(key(ix, iz));
            const cur = base(ix + 0.5, iz + 0.5);
            if (cur < waterLevel - 0.05) {
              // 桥面高度对齐 0.5m 体素网格，桥体由 blocks 组成（可被炸毁）。
              const deckTop = Math.ceil((waterLevel + 0.75) / 0.5) * 0.5;
              bridgeCells.set(key(ix, iz), deckTop);
            }
            else offsets.addDelta(ix, iz, (targetH - cur) * 0.85);
          }
        }
      }
      let bridgeStart = null;
      for (let i = 0; i < path.length; i++) {
        const p = path[i];
        const wet = isWaterLocal(p.x, p.z);
        if (wet && !bridgeStart) bridgeStart = p;
        if ((!wet || i === path.length - 1) && bridgeStart) {
          const end = p;
          const mx = (bridgeStart.x + end.x) / 2, mz = (bridgeStart.z + end.z) / 2;
          const len = Math.max(6, Math.hypot(end.x - bridgeStart.x, end.z - bridgeStart.z) + 6);
          addFeature({
            kind: 'bridge', x: mx, z: mz, w: len, d: cfg.roads.width + 1,
            h: 0.5, rot: Math.atan2(end.z - bridgeStart.z, end.x - bridgeStart.x),
            color: '#8a8377', hp: 3000, blocks: false, deck: waterLevel + 0.75
          });
          bridgeStart = null;
        }
      }
    }

    // ---- 桥体方块：每个桥面 1m 格拆成 4 个 0.5m 体素，作为可破坏的 blocks ----
    {
      const bridgeFeatures = features.filter(f => f.kind === 'bridge');
      const deckTop = Math.ceil((waterLevel + 0.75) / 0.5) * 0.5;
      for (const ck of bridgeCells.keys()) {
        const [mx, mz] = ck.split(',').map(Number);
        let owner = null, best = 12;
        for (const f of bridgeFeatures) {
          const d = Math.hypot(f.x - (mx + 0.5), f.z - (mz + 0.5));
          if (d < best) { best = d; owner = f; }
        }
        for (let dx = 0; dx < 2; dx++) for (let dz = 0; dz < 2; dz++) {
          const bx = mx * 2 + dx, bz = mz * 2 + dz;
          blocks.addBlock(bx, Math.round(deckTop / 0.5) - 1, bz, {
            mat: 'bridge', feature: owner, bridge: true, hp: owner ? Math.max(300, owner.hp / 8) : 1200
          });
        }
      }
    }

    // ---- 农田 / 沼泽 ----
    for (const op of outposts) {
      if (rng.next() > cfg.fields.chance) continue;
      const fx = op.x + rng.range(-cfg.fields.nearOutpost, cfg.fields.nearOutpost);
      const fz = op.z + rng.range(-cfg.fields.nearOutpost, cfg.fields.nearOutpost);
      if (!inMap(fx, fz, 50)) continue;
      const w = rng.range(cfg.fields.size[0], cfg.fields.size[1]);
      const d = rng.range(cfg.fields.size[0], cfg.fields.size[1]);
      flatten(fx, fz, Math.max(w, d) / 2, base(fx, fz), 0.5);
      for (let iz = Math.floor(fz - d / 2); iz < Math.ceil(fz + d / 2); iz++)
        for (let ix = Math.floor(fx - w / 2); ix < Math.ceil(fx + w / 2); ix++)
          if (inMap(ix, iz, 2)) fieldCells.add(key(ix, iz));
    }
    for (let i = 0; i < 18; i++) {
      const x = rng.range(-half + 40, half - 40), z = rng.range(-half + 40, half - 40);
      const nw = nearestWaterLocal(x, z, 70);
      if (nw > cfg.swamp.nearWater || nw === Infinity) continue;
      if (rng.next() > cfg.swamp.chance) continue;
      const r = rng.range(12, 34);
      for (let iz = Math.floor(z - r); iz <= Math.ceil(z + r); iz++)
        for (let ix = Math.floor(x - r); ix <= Math.ceil(x + r); ix++) {
          if (Math.hypot(ix + 0.5 - x, iz + 0.5 - z) > r || !inMap(ix, iz, 2)) continue;
          if (rng.next() < 0.7) swampCells.add(key(ix, iz));
        }
    }

    // ---- 废墟 / 散落掩体 ----
    const ruinCount = Math.floor((size / 100) * (mapCfg.ruins ?? cfg.ruins.density) * 2.4);
    for (let i = 0; i < ruinCount; i++) {
      const x = rng.range(-half + 30, half - 30), z = rng.range(-half + 30, half - 30);
      if (isWaterLocal(x, z) || outposts.some(op => Math.hypot(op.x - x, op.z - z) < op.radius + 8)) continue;
      const roll = rng.next();
      if (roll < 0.55) {
        addBoxFeature('rubble', x, z, rng.range(2, 7), rng.range(2, 7), rng.range(0.5, 2.2), { color: '#6f6a62', hp: 120 });
      } else if (roll < 0.82) {
        addWall(x, z, rng.range(4, 11), 1, rng.range(1.8, 3.8), { color: '#7e786d', hp: 240 });
      } else {
        addBoxFeature('rock', x, z, rng.range(2, 6), rng.range(2, 6), rng.range(1.2, 4.5), { color: biomeDef.rock, hp: 900 });
      }
    }

    // ---- 插入 / 撤离区 ----
    const insertionZones = [];
    const extractionZones = [];
    const pickZone = (margin, avoid, minDist) => {
      for (let i = 0; i < 400; i++) {
        const x = rng.range(-half + margin, half - margin);
        const z = rng.range(-half + margin, half - margin);
        if (isWaterLocal(x, z) || blocks.topAt(x, z) !== null) continue;
        if (avoid.some(p => Math.hypot(p.x - x, p.z - z) < minDist)) continue;
        return { x, z };
      }
      return { x: rng.range(-half + margin, half - margin), z: rng.range(-half + margin, half - margin) };
    };
    for (let i = 0; i < 3; i++) {
      const z = pickZone(70, insertionZones, 180);
      insertionZones.push({ ...z, id: 'INS' + (i + 1), label: ['西南', '东南', '北侧'][i] });
    }
    for (let i = 0; i < 3; i++) {
      const z = pickZone(70, [...extractionZones, ...insertionZones], 160);
      extractionZones.push({ ...z, id: 'EXT' + (i + 1), label: ['东侧', '西侧', '南侧'][i] });
    }

    // ---- 纯视觉装饰（草 / 低模树）：无碰撞箱；位置由种子确定；避开水/道路/建筑方块外扩 1m/撤离站点/据点 ----
    const decor = [];
    const extRadius = (mission.extraction?.radius || 40) + 2;
    const nearBlock = (x, z, pad = 1) => {
      for (const [ox, oz] of [[0, 0], [pad, 0], [-pad, 0], [0, pad], [0, -pad]]) {
        if (blocks.hasColumn(x + ox, z + oz) || blocks.hasColumn(x + ox - 0.5, z + oz) || blocks.hasColumn(x + ox + 0.5, z + oz)) return true;
      }
      return false;
    };
    const decorAllowed = (x, z) => {
      if (!inMap(x, z, 8)) return false;
      if (isWaterLocal(x, z)) return false;
      if (roadCells.has(key(Math.floor(x), Math.floor(z))) || bridgeCells.has(key(Math.floor(x), Math.floor(z)))) return false;
      if (nearBlock(x, z, 1)) return false;
      if (extractionZones.some(ez => Math.hypot(ez.x - x, ez.z - z) < extRadius)) return false;
      if (outposts.some(op => Math.hypot(op.x - x, op.z - z) < op.radius + 2)) return false;
      return true;
    };
    const treeTarget = Math.max(120, Math.min(260, Math.round(size / 5)));
    let treePlaced = 0;
    for (let i = 0; i < treeTarget * 10 && treePlaced < treeTarget; i++) {
      const x = rng.range(-half + 12, half - 12), z = rng.range(-half + 12, half - 12);
      if (!decorAllowed(x, z)) continue;
      decor.push({ type: 'tree', x, y: base(x, z), z, rot: rng.range(0, Math.PI * 2), scale: rng.range(0.85, 1.45), alive: true, tint: rng.next() < 0.5 ? '#3f6b3a' : '#47703d' });
      treePlaced++;
    }
    const grassTarget = Math.max(3000, Math.min(7000, Math.round(size * size / 115)));
    let grassPlaced = 0;
    for (let i = 0; i < grassTarget * 5 && grassPlaced < grassTarget; i++) {
      const x = rng.range(-half + 6, half - 6), z = rng.range(-half + 6, half - 6);
      if (!decorAllowed(x, z)) continue;
      if (rng.next() > 0.82) continue; // 稀疏分布，避免均匀铺满
      decor.push({ type: 'grass', x, y: base(x, z), z, rot: rng.range(0, Math.PI * 2), scale: rng.range(0.85, 1.5), alive: true, tint: rng.next() < 0.5 ? '#6f8f4a' : '#7f9a53' });
      grassPlaced++;
    }

    // ---- 补给 / 敌人生成点 ----
    const lootSpots = [];
    for (const op of outposts) {
      for (let i = 0; i < rng.int(1, 3); i++) {
        const ang = rng.range(0, Math.PI * 2), d = rng.range(2, op.radius * 0.8);
        lootSpots.push({ x: op.x + Math.cos(ang) * d, z: op.z + Math.sin(ang) * d, outpostId: op.id });
      }
    }
    for (let i = 0; i < 5; i++) {
      const p = pickZone(50, lootSpots, 80);
      lootSpots.push({ x: p.x, z: p.z, outpostId: null });
    }
    const enemySpots = [];
    for (const op of outposts) {
      for (let i = 0; i < rng.int(3, 6); i++) {
        const ang = rng.range(0, Math.PI * 2), d = rng.range(4, op.radius * 1.1);
        enemySpots.push({ x: op.x + Math.cos(ang) * d, z: op.z + Math.sin(ang) * d, outpostId: op.id });
      }
    }
    for (const path of roadPointSets) {
      for (let i = 0; i < path.length; i += 8) enemySpots.push({ x: path[i].x, z: path[i].z, outpostId: null });
    }

    const mapService = new MapService({
      size, half, biome, biomeDef, heightField: hf, offsets, blocks, features,
      waterLevel, roadCells, fieldCells, swampCells, bridgeCells,
      outposts, insertionZones, extractionZones, lootSpots, enemySpots, decor,
      river, mission, mapgen: cfg
    });
    // 超大沙盒地图用更粗的寻路网格，避免 1M 格 A* 与建图开销拖垮帧率。
    mapService.pathService = new PathService(mapService, size > 2200 ? 8 : 4);
    return mapService;
  }
}
