// RtsCamera.js — RTS 视角：从南方斜俯视北方，俯角 35.26°
// 世界横向 √3 : 纵向 1；上北下南左西右东
import * as THREE from 'three';

export class RtsCamera {
  constructor(width, height) {
    this.aspect = width / height;
    this.zoom = 50;
    this.target = new THREE.Vector3(0, 0, 0);
    this.pitch = Math.asin(1 / Math.sqrt(3));  // ≈ 35.26° → sin = 1/√3
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 2000);
    this.update();
  }

  setZoom(z) { this.zoom = Math.max(5, Math.min(500, z)); this.update(); }
  setTarget(x, z) { this.target.set(x, 0, z); this.update(); }
  pan(dx, dz) { this.target.x += dx; this.target.z += dz; this.update(); }
  resize(w, h) { this.aspect = w / h; this.update(); }

  update() {
    const d = 300;
    const h = d * Math.sin(this.pitch);
    const r = d * Math.cos(this.pitch);
    // 相机在 target 正南方斜上方，朝北俯视
    this.camera.position.set(
      this.target.x,
      this.target.y + h,
      this.target.z + r
    );
    this.camera.lookAt(this.target);
    this.camera.left   = -this.zoom * this.aspect;
    this.camera.right  =  this.zoom * this.aspect;
    this.camera.top    =  this.zoom;
    this.camera.bottom = -this.zoom;
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
  }
}