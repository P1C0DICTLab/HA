import { BLOCK_CELL, STEP_HEIGHT, CROUCH_CLEARANCE, STAND_CLEARANCE } from './BlockStore.js';

class Heap {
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

const CELL = BLOCK_CELL;        // 0.5m 寻路格（与方块同网格）
const TILE_BITS = 5;            // 32 格 = 16m tile
const TILE_CELLS = 1 << TILE_BITS;
const TILE_METERS = TILE_CELLS * CELL;
const TILE_MASK = TILE_CELLS - 1;
const TILE_AREA = TILE_CELLS * TILE_CELLS;
const FLAG_BLOCKED = 1;
const FLAG_CROUCH = 2;
const DIRS = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, 1.41421356], [1, -1, 1.41421356], [-1, 1, 1.41421356], [-1, -1, 1.41421356]
];

/**
 * 按需 tile 寻路（Baritone 式）：
 * - 不再整图 build 寻路网格；每 16m 区块（32×32 个 0.5m 格）在首次需要时生成并缓存。
 * - 每次寻路只在起点周围 28m 窗口内做 A*；目标在窗外时把窗口边缘朝目标方向的点当临时目标，
 *   走一段后由移动系统重规划（partial=true）。
 * - 知识层：按队伍/阵营记忆视野扫过的 tile（noteVision 写入）；未知区域的建筑块按“乐观可走”假设，
 *   遇到阻挡/卡住（>0.8s）再重规划并写入经验。
 * - 0.5m 方块统一进入 tile：可站顶面（surf）、阻挡（flag）、头顶净空（站高 1.8m / 蹲高 0.9m → 只能蹲的格 flag=2）。
 */
export class PathService {
  constructor(map, cellSize = 4) {
    this.map = map;
    this.legacyCellSize = cellSize;
    this.cellSize = CELL;
    this.half = map.half;
    this.n = Math.ceil(map.size / CELL);
    this.tiles = new Map();          // "tx,tz" -> { flags: Uint8Array, surf: Float32Array }
    this.optimisticTiles = new Map();// 未知区域乐观假设 tile
    this.knowledge = new Map();      // "knowledgeKey:tx,tz" -> { flags, surf }
    this.version = 0;
    this.dirty = false;
    this.nodeBudget = Infinity;
    this.nodesUsed = 0;
    this.lastWindow = null;
  }

  beginTick(budget = 12000) {
    this.nodeBudget = budget;
    this.nodesUsed = 0;
  }

  /** 兼容旧接口：不再整图构建，清空缓存即可。 */
  build() { this.invalidate(); return this; }

  invalidate() {
    this.tiles.clear();
    this.optimisticTiles.clear();
    this.knowledge.clear();
    this.version++;
  }

  tileCoord(ix, iz) {
    return { tx: ix >> TILE_BITS, tz: iz >> TILE_BITS };
  }

  cellIndex(ix, iz) {
    const tx = ix >> TILE_BITS, tz = iz >> TILE_BITS;
    return { tx, tz, idx: ((iz - (tz << TILE_BITS)) << TILE_BITS) + (ix - (tx << TILE_BITS)) };
  }

  _tileFallbackBlocked(x, z) {
    if (typeof this.map.inBounds === 'function' && !this.map.inBounds(x, z)) return true;
    if (Math.abs(x) > this.half || Math.abs(z) > this.half) return true;
    return typeof this.map.isBlocked === 'function' ? this.map.isBlocked(x, z) : false;
  }

  _computeTile(tx, tz, optimistic) {
    const flags = new Uint8Array(TILE_AREA);
    const surf = new Float32Array(TILE_AREA);
    const cost = new Float32Array(TILE_AREA);
    const hasVoxelQuery = typeof this.map.surfaceInfo === 'function';
    // 预采样 (TILE+1)² 个基准高度，格内坡度用相邻差分（原实现每格调用 3 次 baseHeightAt）。
    const S = TILE_CELLS + 1;
    let hs = null;
    if (typeof this.map.baseHeightAt === 'function') {
      hs = new Float32Array(S * S);
      for (let lz = 0; lz <= TILE_CELLS; lz++) {
        for (let lx = 0; lx <= TILE_CELLS; lx++) {
          const x = ((tx << TILE_BITS) + lx + 0.5) * CELL, z = ((tz << TILE_BITS) + lz + 0.5) * CELL;
          hs[lz * S + lx] = this.map.baseHeightAt(x, z);
        }
      }
    }
    for (let lz = 0; lz < TILE_CELLS; lz++) {
      for (let lx = 0; lx < TILE_CELLS; lx++) {
        const ix = (tx << TILE_BITS) + lx, iz = (tz << TILE_BITS) + lz;
        const x = (ix + 0.5) * CELL, z = (iz + 0.5) * CELL;
        const idx = lz * TILE_CELLS + lx;
        let slopeVal;
        if (hs) {
          const h0 = hs[lz * S + lx];
          slopeVal = Math.max(Math.abs(hs[lz * S + lx + 1] - h0), Math.abs(hs[(lz + 1) * S + lx] - h0));
        } else {
          slopeVal = typeof this.map.slopeAt === 'function' ? this.map.slopeAt(x, z) : 0;
        }
        if (hasVoxelQuery) {
          const inB = this.map.inBounds(x, z);
          if (!inB) { flags[idx] = FLAG_BLOCKED; surf[idx] = 0; cost[idx] = 4; continue; }
          const bridge = this.map.isBridge ? this.map.isBridge(x, z) : false;
          const slopeBlocked = !bridge && slopeVal > 5.6; // >80° 才不可通行
          if (optimistic) {
            // 未知区域：忽略建筑方块，只按已知地形/水面/坡度做乐观假设
            surf[idx] = hs ? hs[lz * S + lx] : this.map.getHeightAt(x, z);
            flags[idx] = slopeBlocked ? FLAG_BLOCKED : 0; // 深水可游泳，只按坡度阻挡
          } else {
            const info = this.map.surfaceInfo(x, z);
            surf[idx] = info.surface;
            if (slopeBlocked) flags[idx] = FLAG_BLOCKED; // 深水可游泳通过
            else if (bridge) flags[idx] = 0;
            else {
              const clear = info.clear ?? Infinity;
              if (clear < CROUCH_CLEARANCE - 0.01) flags[idx] = FLAG_BLOCKED;
              else if (clear < STAND_CLEARANCE - 0.01) flags[idx] = FLAG_CROUCH;
              else flags[idx] = 0;
            }
          }
          cost[idx] = this.terrainCost(x, z, slopeVal);
        } else {
          const blocked = this._tileFallbackBlocked(x, z);
          const slopeBlocked = !blocked && slopeVal > 5.6;
          flags[idx] = (blocked || slopeBlocked) ? FLAG_BLOCKED : 0;
          surf[idx] = 0;
          cost[idx] = blocked ? 4 : this.terrainCost(x, z, slopeVal);
        }
      }
    }
    return { flags, surf, cost };
  }

  _getTile(tx, tz, optimistic = false) {
    const cache = optimistic ? this.optimisticTiles : this.tiles;
    const k = tx + ',' + tz;
    let tile = cache.get(k);
    if (!tile) {
      tile = this._computeTile(tx, tz, optimistic);
      cache.set(k, tile);
      if (cache.size > 4096) {
        // 简单容量控制：清掉最早的一批，后续按需重建
        let i = 0;
        for (const key of cache.keys()) { cache.delete(key); if (++i >= 1024) break; }
      }
    }
    return tile;
  }

  _getCell(ix, iz, mode = {}) {
    const tx = ix >> TILE_BITS, tz = iz >> TILE_BITS;
    const lx = ix - (tx << TILE_BITS), lz = iz - (tz << TILE_BITS);
    const idx = lz * TILE_CELLS + lx;
    let tile;
    if (mode.knowledgeKey) {
      const kk = mode.knowledgeKey + ':' + tx + ',' + tz;
      tile = this.knowledge.get(kk);
      if (!tile) tile = this._getTile(tx, tz, true); // 未知 → 乐观假设
    } else {
      tile = this._getTile(tx, tz, !!mode.optimistic);
    }
    return { flag: tile.flags[idx], surf: tile.surf[idx], cost: tile.cost ? tile.cost[idx] : 1 };
  }

  /** 视野扫过：把该队伍/阵营看到的 tile 写入长期记忆（之后按真实方块寻路）。 */
  noteVision(knowledgeKey, x, z, radius = 26) {
    if (!knowledgeKey || typeof this.map.surfaceInfo !== 'function') return;
    const tx0 = Math.floor((x - radius) / TILE_METERS), tx1 = Math.floor((x + radius) / TILE_METERS);
    const tz0 = Math.floor((z - radius) / TILE_METERS), tz1 = Math.floor((z + radius) / TILE_METERS);
    for (let tz = tz0; tz <= tz1; tz++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const kk = knowledgeKey + ':' + tx + ',' + tz;
        if (this.knowledge.has(kk)) continue;
        const real = this._getTile(tx, tz, false);
        this.knowledge.set(kk, { flags: real.flags.slice(), surf: real.surf.slice(), cost: real.cost ? real.cost.slice() : null });
      }
    }
    if (this.knowledge.size > 12000) {
      let i = 0;
      for (const key of this.knowledge.keys()) { this.knowledge.delete(key); if (++i >= 2000) break; }
    }
  }

  /** 弹坑等地形变化后：只作废受影响的 tile（记忆层保留，下次视野再刷新）。 */
  refreshArea(x, z, radius = 12) {
    const r = radius + 1;
    const tx0 = Math.floor((x - r) / TILE_METERS), tx1 = Math.floor((x + r) / TILE_METERS);
    const tz0 = Math.floor((z - r) / TILE_METERS), tz1 = Math.floor((z + r) / TILE_METERS);
    for (let tz = tz0; tz <= tz1; tz++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const k = tx + ',' + tz;
        this.tiles.delete(k);
        this.optimisticTiles.delete(k);
      }
    }
    this.version++;
  }

  /** 建筑/方块被毁后局部作废 tile（兼容旧 removeFeature 调用）。 */
  removeFeature(feature) {
    if (!feature) return;
    const x = feature.x ?? 0, z = feature.z ?? 0;
    const r = Math.max(feature.w || 0, feature.d || 0) / 2 + 2;
    this.refreshArea(x, z, r);
  }

  terrainCost(x, z, slope = null) {
    let cost = 1;
    if (this.map.isRoad?.(x, z)) cost = 0.86;
    else if (this.map.isSwamp?.(x, z)) cost = 1.55;
    else if (this.map.isField?.(x, z)) cost = 1.12;
    const depth = this.map.waterDepth ? this.map.waterDepth(x, z) : 0;
    if (depth > 0.08) cost = Math.max(cost, 1.65 + Math.min(1.4, depth) * 0.9);
    const sl = slope == null ? (this.map.slopeAt ? this.map.slopeAt(x, z) : 0) : slope;
    return cost * (1 + Math.min(1.5, sl) * 1.15);
  }

  _cellInBounds(ix, iz) {
    const x = (ix + 0.5) * CELL, z = (iz + 0.5) * CELL;
    if (typeof this.map.inBounds === 'function') return this.map.inBounds(x, z);
    return Math.abs(x) <= this.half && Math.abs(z) <= this.half && Math.abs(z) < this.half + CELL;
  }

  cellOfPoint(x, z) {
    return { ix: Math.floor(x / CELL), iz: Math.floor(z / CELL) };
  }

  /** 兼容旧接口：返回“4m 格”坐标（旧调用方基本不再使用）。 */
  cellOf(x, z) {
    const cs = 4;
    const n = Math.max(1, Math.ceil(this.map.size / cs));
    return {
      gx: Math.max(0, Math.min(n - 1, Math.floor((x + this.half) / cs))),
      gz: Math.max(0, Math.min(n - 1, Math.floor((z + this.half) / cs)))
    };
  }
  worldOf(gx, gz) {
    const cs = 4;
    return { x: -this.half + (gx + 0.5) * cs, z: -this.half + (gz + 0.5) * cs };
  }
  blocked(gx, gz) {
    const p = this.worldOf(gx, gz);
    const c = this._getCell(Math.floor(p.x / CELL), Math.floor(p.z / CELL), {});
    return (c.flag & FLAG_BLOCKED) !== 0;
  }
  nearestFree(gx, gz, maxR = 6) {
    const p = this.worldOf(gx, gz);
    const c = this.cellOfPoint(p.x, p.z);
    const f = this.findFreeCell(c.ix, c.iz, {}, Math.max(2, maxR * 2));
    if (!f) return null;
    const w = this.cellWorld(f.ix, f.iz);
    return this.cellOf(w.x, w.z);
  }

  cellWorld(ix, iz) {
    return { x: (ix + 0.5) * CELL, z: (iz + 0.5) * CELL };
  }

  findFreeCell(ix, iz, mode, maxR = 6) {
    const ok = (x, z) => {
      if (!this._cellInBounds(x, z)) return false;
      return (this._getCell(x, z, mode).flag & FLAG_BLOCKED) === 0;
    };
    if (ok(ix, iz)) return { ix, iz };
    for (let r = 1; r <= maxR; r++) {
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
          if (ok(ix + dx, iz + dz)) return { ix: ix + dx, iz: iz + dz };
        }
      }
    }
    return null;
  }

  /** 相邻格转移是否可行：台阶 ≤ 0.5m（1 块）、目标不阻挡；返回 {ok, crouch, step}。 */
  _transitionMode(aIx, aIz, a, bIx, bIz, b, mode) {
    if (b.flag & FLAG_BLOCKED) return null;
    const diff = b.surf - a.surf;
    if (diff > STEP_HEIGHT + CELL * 5.6) return null; // 地形可陡爬（≤80°），方块台阶另由 blocked 标记约束
    // 斜向不允许穿墙角：两段直邻必须可站且台阶不超
    const crouch = (a.flag & FLAG_CROUCH) !== 0 || (b.flag & FLAG_CROUCH) !== 0;
    return { crouch, diff };
  }

  /**
   * 窗口 A*：
   *  - 默认只在起点周围 windowRadius=28m 内搜索；目标更远时把窗口边缘朝目标方向作为临时目标（partial=true）。
   *  - opts.knowledgeKey：使用该队伍的知识/乐观假设 tile；不传则用真实 tile。
   *  - 返回 { ok, status: found|blocked|budget, path, partial, goal }。
   */
  findPathDetailed(start, goal, opts = {}) {
    if (!start || !goal) return { ok: false, status: 'blocked', path: null };
    if (opts.flight) return { ok: true, status: 'found', path: [{ x: goal.x, z: goal.z }], partial: false };
    const mode = opts.knowledgeKey ? { knowledgeKey: opts.knowledgeKey } : { optimistic: !!opts.optimistic };
    const sCell = this.cellOfPoint(start.x, start.z);
    const s = this.findFreeCell(sCell.ix, sCell.iz, mode, 8);
    if (!s) return { ok: false, status: 'blocked', path: null };

    const windowR = Math.max(8, opts.windowRadius || 28);
    const distM = Math.hypot(goal.x - start.x, goal.z - start.z);
    let targetX = goal.x, targetZ = goal.z, partial = false;
    if (distM > windowR) {
      const k = windowR / distM;
      targetX = start.x + (goal.x - start.x) * k;
      targetZ = start.z + (goal.z - start.z) * k;
      partial = true;
    }
    const gCell = this.cellOfPoint(targetX, targetZ);
    const g = this.findFreeCell(gCell.ix, gCell.iz, mode, partial ? 8 : 4) || gCell;
    if (g.ix === s.ix && g.iz === s.iz) {
      return { ok: true, status: 'found', path: partial ? [{ x: targetX, z: targetZ }] : [{ x: goal.x, z: goal.z }], partial, goal: { x: goal.x, z: goal.z } };
    }

    const pad = 3;
    const minIx = Math.min(s.ix, g.ix) - pad, maxIx = Math.max(s.ix, g.ix) + pad;
    const minIz = Math.min(s.iz, g.iz) - pad, maxIz = Math.max(s.iz, g.iz) + pad;
    const W = maxIx - minIx + 1;
    const key = (ix, iz) => (iz - minIz) * W + (ix - minIx);
    const cellAt = (ix, iz) => this._getCell(ix, iz, mode);
    const startCell = cellAt(s.ix, s.iz);
    const gScore = new Map();
    const came = new Map();
    const closed = new Set();
    const open = new Heap();
    const sk = key(s.ix, s.iz), gk = key(g.ix, g.iz);
    gScore.set(sk, 0);
    const hw = opts.heuristicWeight || 1.0;
    open.push({ k: sk, ix: s.ix, iz: s.iz, f: Math.hypot(g.ix - s.ix, g.iz - s.iz) * hw });
    const maxNodes = opts.maxNodes || 8000;
    let nodes = 0;
    let budgetExhausted = false;
    const inWin = (ix, iz) => ix >= minIx && ix <= maxIx && iz >= minIz && iz <= maxIz;

    while (open.size) {
      if (nodes >= maxNodes || this.nodesUsed >= this.nodeBudget) { budgetExhausted = true; break; }
      nodes++; this.nodesUsed++;
      const cur = open.pop();
      if (closed.has(cur.k)) continue;
      closed.add(cur.k);
      if (cur.k === gk) {
        const out = [];
        let k = gk;
        while (k !== undefined) {
          const idx = k;
          const ix = minIx + (idx % W), iz = minIz + Math.floor(idx / W);
          out.push(this.cellWorld(ix, iz));
          k = came.get(k);
        }
        out.reverse();
        const endPt = partial ? { x: targetX, z: targetZ } : { x: goal.x, z: goal.z };
        out.push(endPt);
        return { ok: true, status: 'found', path: this.smooth(out, { avoidWater: opts.costMode === 'safe' }), partial, goal: { x: goal.x, z: goal.z } };
      }
      const a = cellAt(cur.ix, cur.iz);
      for (const [dx, dz, baseCost] of DIRS) {
        const nix = cur.ix + dx, niz = cur.iz + dz;
        if (!inWin(nix, niz)) continue;
        const nk = key(nix, niz);
        if (closed.has(nk)) continue;
        const b = cellAt(nix, niz);
        const tr = this._transitionMode(cur.ix, cur.iz, a, nix, niz, b, mode);
        if (!tr) continue;
        if (dx && dz) {
          const s1 = cellAt(cur.ix + dx, cur.iz), s2 = cellAt(cur.ix, cur.iz + dz);
          if ((s1.flag & FLAG_BLOCKED) || (s2.flag & FLAG_BLOCKED)) continue;
          if (s1.surf - a.surf > STEP_HEIGHT + CELL * 5.6 || s2.surf - a.surf > STEP_HEIGHT + CELL * 5.6) continue;
        }
        const wx = (nix + 0.5) * CELL, wz = (niz + 0.5) * CELL;
        // 地形代价建 tile 时已预计算并缓存，A* 内不再逐邻居调用 terrainCost（含 waterDepth/slopeAt 采样）。
        let terrain = opts.costMode === 'shortest' ? 1 : (b.cost ?? this.terrainCost(wx, wz, 0));
        if (tr.crouch) terrain *= 1.22;
        if (tr.diff > 0.05) terrain *= 1.08; // 上台阶略慢
        const cost = baseCost * terrain;
        const ng = (gScore.get(cur.k) || 0) + cost;
        if (ng < (gScore.get(nk) ?? Infinity)) {
          gScore.set(nk, ng);
          came.set(nk, cur.k);
          const h = Math.hypot(nix - g.ix, niz - g.iz) * hw;
          open.push({ k: nk, ix: nix, iz: niz, f: ng + h });
        }
      }
    }
    if (budgetExhausted) return { ok: false, status: 'budget', path: null, partial, goal: { x: goal.x, z: goal.z } };
    return { ok: false, status: 'blocked', path: null, partial, goal: { x: goal.x, z: goal.z } };
  }

  findPath(start, goal, opts = {}) {
    const r = this.findPathDetailed(start, goal, opts);
    return r.ok ? r.path : null;
  }

  lineWalkable(x1, z1, x2, z2, opts = {}) {
    const d = Math.hypot(x2 - x1, z2 - z1);
    const steps = Math.max(1, Math.ceil(d / 0.35));
    const mode = opts.knowledgeKey ? { knowledgeKey: opts.knowledgeKey } : (opts.optimistic ? { optimistic: true } : {});
    let prevSurf = null;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = x1 + (x2 - x1) * t, z = z1 + (z2 - z1) * t;
      if (this.map.inBounds && !this.map.inBounds(x, z)) return false;
      const ix = Math.floor(x / CELL), iz = Math.floor(z / CELL);
      const c = this._getCell(ix, iz, mode);
      if (c.flag & FLAG_BLOCKED) return false;
      if (prevSurf !== null && c.surf - prevSurf > STEP_HEIGHT + CELL * 5.6) return false;
      prevSurf = c.surf;
      if (typeof this.map.slopeAt === 'function' && !(this.map.isBridge && this.map.isBridge(x, z))) {
        if (this.map.slopeAt(x, z) > (opts.slopeLimit ?? 5.6)) return false;
      }
      if (opts.avoidWater && this.map.isWater && this.map.isWater(x, z)) return false;
    }
    return true;
  }

  smooth(path, opts = {}) {
    if (!path || path.length <= 2) return path;
    const out = [path[0]];
    let i = 0;
    while (i < path.length - 1) {
      let j = Math.min(path.length - 1, i + 14);
      for (; j > i + 1; j--) {
        if (this.lineWalkable(path[i].x, path[i].z, path[j].x, path[j].z, opts)) break;
      }
      out.push(path[j]);
      i = j;
    }
    return out;
  }

  findNearbyOpen(x, z, radius = 8) {
    for (let r = 0; r <= radius; r += 1) {
      for (let a = 0; a < 12; a++) {
        const ang = a / 12 * Math.PI * 2;
        const nx = x + Math.cos(ang) * r, nz = z + Math.sin(ang) * r;
        if (!this.map.isBlocked(nx, nz) && !this.map.isWater(nx, nz)) return { x: nx, z: nz };
      }
    }
    return { x, z };
  }
}