// MapService.js — 地图查询接口
// 对外提供 GetHeightAt / CanConnectPoints，与文档 API 对齐
export class MapService {
  constructor(heightField) {
    this.hf = heightField;
  }

  /** GetHeightAt(x,z) → y */
  getHeightAt(x, z) {
    return this.hf.sample(x, z);
  }

  /** GetHeightInRect(x1,z1,x2,z2) → 高度列表（左到右，上到下） */
  getHeightInRect(x1, z1, x2, z2, step = 5) {
    const out = [];
    const x0 = Math.min(x1, x2), x3 = Math.max(x1, x2);
    const z0 = Math.min(z1, z2), z3 = Math.max(z1, z2);
    for (let z = z0; z < z3; z += step) {
      for (let x = x0; x < x3; x += step) {
        out.push(this.hf.sample(x, z));
      }
    }
    return out;
  }

  /**
   * CanConnectPoints(x1,y1,z1,x2,y2,z2) → bool
   * 沿射线步进 1m 检查是否穿地
   */
  canConnectPoints(x1, y1, z1, x2, y2, z2) {
    const dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.001) return true;
    const steps = Math.ceil(dist);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = x1 + dx * t;
      const y = y1 + dy * t;
      const z = z1 + dz * t;
      if (y < this.hf.sample(x, z)) return false;
    }
    return true;
  }
}