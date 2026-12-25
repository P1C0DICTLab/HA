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

export class PathService {
  constructor(map, cellSize = 4) {
    this.map = map;
    this.cellSize = cellSize;
    this.n = Math.ceil(map.size / cellSize);
    this.grid = null;
    this.costGrid = null;
    this.dirty = true;
    this.nodeBudget = Infinity;
    this.nodesUsed = 0;
  }

  beginTick(budget = 12000) {
    this.nodeBudget = budget;
    this.nodesUsed = 0;
  }

  build() {
    const n = this.n, cs = this.cellSize, half = this.map.half;
    const grid = new Uint8Array(n * n);
    const cost = new Float32Array(n * n);
    for (let gz = 0; gz < n; gz++) {
      for (let gx = 0; gx < n; gx++) {
        const x = -half + (gx + 0.5) * cs;
        const z = -half + (gz + 0.5) * cs;
        let blocked = this.map.isBlocked(x, z) ? 1 : 0;
        let slope = 0;
        if (!blocked) {
          slope = this.map.slopeAt(x, z);
          if (slope > 1.1) blocked = 1;
        }
        const i = gz * n + gx;
        grid[i] = blocked;
        cost[i] = blocked ? 1 : this.terrainCost(x, z, slope);
      }
    }
    this.grid = grid;
    this.costGrid = cost;
    this.dirty = false;
  }

  /** 与移动系统一致的地形代价：道路快、沼泽/浅水/陡坡慢。 */
  terrainCost(x, z, slope = this.map.slopeAt(x, z)) {
    let cost = 1;
    if (this.map.isRoad(x, z)) cost = 0.86;
    else if (this.map.isSwamp(x, z)) cost = 1.55;
    else if (this.map.isField(x, z)) cost = 1.12;
    const depth = this.map.waterDepth ? this.map.waterDepth(x, z) : 0;
    if (depth > 0.08) cost = Math.max(cost, 1.65 + Math.min(1.4, depth) * 0.9);
    return cost * (1 + Math.min(1.5, slope) * 1.15);
  }

  invalidate() { this.dirty = true; }

  /** 弹坑等地形变化后只刷新受影响格子，避免整张网格重建。 */
  refreshArea(x, z, radius = 12) {
    if (!this.grid) return;
    const n = this.n, cs = this.cellSize, half = this.map.half;
    const gx0 = Math.max(0, Math.floor((x - radius + half) / cs));
    const gx1 = Math.min(n - 1, Math.floor((x + radius + half) / cs));
    const gz0 = Math.max(0, Math.floor((z - radius + half) / cs));
    const gz1 = Math.min(n - 1, Math.floor((z + radius + half) / cs));
    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const p = this.worldOf(gx, gz);
        let blocked = this.map.isBlocked(p.x, p.z) ? 1 : 0;
        const slope = blocked ? 0 : this.map.slopeAt(p.x, p.z);
        if (!blocked && slope > 1.1) blocked = 1;
        const i = gz * n + gx;
        this.grid[i] = blocked;
        if (this.costGrid) this.costGrid[i] = blocked ? 1 : this.terrainCost(p.x, p.z, slope);
      }
    }
  }

  /** 建筑被毁后只清理对应格子，避免整张网格重建。 */
  removeFeature(feature) {
    if (!this.grid) return;
    const set = this.map.blocks.featureColumns.get(feature.id);
    if (!set) return;
    const n = this.n, cs = this.cellSize, half = this.map.half;
    for (const key of set) {
      const [sx, sz] = key.split(',');
      const ix = parseInt(sx, 10), iz = parseInt(sz, 10);
      const gx = Math.floor((ix + 0.5 + half) / cs);
      const gz = Math.floor((iz + 0.5 + half) / cs);
      if (gx >= 0 && gz >= 0 && gx < n && gz < n) this.grid[gz * n + gx] = 0;
    }
  }

  cellOf(x, z) {
    return {
      gx: Math.max(0, Math.min(this.n - 1, Math.floor((x + this.map.half) / this.cellSize))),
      gz: Math.max(0, Math.min(this.n - 1, Math.floor((z + this.map.half) / this.cellSize)))
    };
  }
  worldOf(gx, gz) {
    return {
      x: -this.map.half + (gx + 0.5) * this.cellSize,
      z: -this.map.half + (gz + 0.5) * this.cellSize
    };
  }
  blocked(gx, gz) {
    if (!this.grid) this.build();
    if (gx < 0 || gz < 0 || gx >= this.n || gz >= this.n) return true;
    return this.grid[gz * this.n + gx] === 1;
  }
  nearestFree(gx, gz, maxR = 6) {
    if (!this.blocked(gx, gz)) return { gx, gz };
    for (let r = 1; r <= maxR; r++) {
      for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
        const nx = gx + dx, nz = gz + dz;
        if (!this.blocked(nx, nz)) return { gx: nx, gz: nz };
      }
    }
    return null;
  }

  /**
   * 结构化寻路：区分到达 found、确认无路 blocked、以及搜索上限/预算耗尽 budget。
   * 旧 findPath 保持兼容（仅在 found 时返回路径数组）。
   */
  findPathDetailed(start, goal, opts = {}) {
    if (!start || !goal) return { ok: false, status: 'blocked', path: null };
    if (opts.flight) {
      return { ok: true, status: 'found', path: [{ x: goal.x, z: goal.z }] };
    }
    if (!this.grid || this.dirty) this.build();
    let s = this.cellOf(start.x, start.z);
    let g = this.cellOf(goal.x, goal.z);
    s = this.nearestFree(s.gx, s.gz, 4) || s;
    g = this.nearestFree(g.gx, g.gz, 6) || g;
    const n = this.n;
    const startKey = s.gz * n + s.gx;
    const goalKey = g.gz * n + g.gx;
    if (startKey === goalKey) return { ok: true, status: 'found', path: [{ x: goal.x, z: goal.z }] };

    const open = new Heap();
    const gScore = new Map([[startKey, 0]]);
    const came = new Map();
    const closed = new Set();
    open.push({ k: startKey, gx: s.gx, gz: s.gz, f: 0 });
    // 大地图长距离路径需要更多展开节点；仍保留上限避免单次寻路阻塞。
    const maxNodes = opts.maxNodes || Math.min(30000, 4000 + n * 4);
    let nodes = 0;
    const dirs = [
      [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
      [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414]
    ];
    let budgetExhausted = false;
    while (open.size) {
      if (nodes >= maxNodes || this.nodesUsed >= this.nodeBudget) { budgetExhausted = true; break; }
      nodes++;
      this.nodesUsed++;
      const cur = open.pop();
      if (closed.has(cur.k)) continue;
      closed.add(cur.k);
      if (cur.k === goalKey) {
        const out = [];
        let k = goalKey;
        while (k !== undefined) {
          const gx = k % n, gz = Math.floor(k / n);
          out.push(this.worldOf(gx, gz));
          k = came.get(k);
        }
        out.reverse();
        out.push({ x: goal.x, z: goal.z });
        return { ok: true, status: 'found', path: this.smooth(out, { avoidWater: opts.costMode === 'safe' }) };
      }
      for (const [dx, dz, baseCost] of dirs) {
        const gx = cur.gx + dx, gz = cur.gz + dz;
        if (this.blocked(gx, gz)) continue;
        if (dx && dz && (this.blocked(cur.gx + dx, cur.gz) || this.blocked(cur.gx, cur.gz + dz))) continue;
        const k = gz * n + gx;
        if (closed.has(k)) continue;
        const terrain = this.costGrid ? this.costGrid[k] : 1;
        const cost = opts.costMode === 'shortest' ? baseCost : baseCost * terrain;
        const ng = (gScore.get(cur.k) || 0) + cost;
        if (ng < (gScore.get(k) ?? Infinity)) {
          gScore.set(k, ng);
          came.set(k, cur.k);
          const h = Math.hypot(gx - g.gx, gz - g.gz) * 0.8;
          open.push({ k, gx, gz, f: ng + h });
        }
      }
    }
    if (budgetExhausted) return { ok: false, status: 'budget', path: null };
    // 无路可走时返回 null，避免把不可达目标误判为可达
    return { ok: false, status: 'blocked', path: null };
  }

  findPath(start, goal, opts = {}) {
    const r = this.findPathDetailed(start, goal, opts);
    return r.ok ? r.path : null;
  }

  lineWalkable(x1, z1, x2, z2, opts = {}) {
    if (!this.grid || this.dirty) this.build();
    const d = Math.hypot(x2 - x1, z2 - z1);
    const steps = Math.max(1, Math.ceil(d / (this.cellSize * 0.6)));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = x1 + (x2 - x1) * t, z = z1 + (z2 - z1) * t;
      const c = this.cellOf(x, z);
      if (this.blocked(c.gx, c.gz)) return false;
      if (this.map.slopeAt(x, z) > (opts.slopeLimit ?? 1.2)) return false;
      if (opts.avoidWater && this.map.isWater(x, z)) return false;
    }
    return true;
  }

  smooth(path, opts = {}) {
    if (!path || path.length <= 2) return path;
    const out = [path[0]];
    let i = 0;
    while (i < path.length - 1) {
      // 只向前看有限节点：整条 1km 路径做 O(n²) 视线平滑会造成寻路尖峰。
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
    for (let r = 0; r <= radius; r += 2) {
      for (let a = 0; a < 12; a++) {
        const ang = a / 12 * Math.PI * 2;
        const nx = x + Math.cos(ang) * r, nz = z + Math.sin(ang) * r;
        if (!this.map.isBlocked(nx, nz) && !this.map.isWater(nx, nz)) return { x: nx, z: nz };
      }
    }
    return { x, z };
  }
}
