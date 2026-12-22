import * as THREE from 'three';
import { clamp } from '../core/math.js';

/** RTS 正交相机：俯角 35.26°，可绕 Y 轴旋转，支持缩放/平移/屏幕拾取。 */
export class RtsCamera {
  constructor(width, height) {
    this.aspect = width / height;
    this.zoom = 42;
    this.target = new THREE.Vector3(0, 0, 0);
    this.pitch = Math.asin(1 / Math.sqrt(3));
    this.yaw = 0;
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 9000);
    this.update();
  }
  setZoom(z) { this.zoom = clamp(z, 8, 600); this.update(); }
  setTarget(x, z) { this.target.set(x, 0, z); this.update(); }
  pan(dx, dz) { this.target.x += dx; this.target.z += dz; this.update(); }
  rotate(d) { this.yaw += d; this.update(); }
  resize(w, h) { this.aspect = w / h; this.update(); }

  update() {
    const d = 800;
    const h = d * Math.sin(this.pitch);
    const r = d * Math.cos(this.pitch);
    this.camera.position.set(
      this.target.x + Math.sin(this.yaw) * r,
      this.target.y + h,
      this.target.z + Math.cos(this.yaw) * r
    );
    this.camera.lookAt(this.target);
    this.camera.left = -this.zoom * this.aspect;
    this.camera.right = this.zoom * this.aspect;
    this.camera.top = this.zoom;
    this.camera.bottom = -this.zoom;
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
  }

  forward() {
    return { x: -Math.sin(this.yaw), z: -Math.cos(this.yaw) };
  }
  right() {
    return { x: Math.cos(this.yaw), z: -Math.sin(this.yaw) };
  }
}
