// OrbitController.js — 3D 简易轨道控制
import * as THREE from 'three';

export class OrbitController {
  constructor(camera, domElement) {
    this.camera = camera;
    this.domElement = domElement;
    this.target = new THREE.Vector3(0, 0, 0);
    this.radius = 200;
    this.theta = Math.PI / 4;
    this.phi = Math.PI / 3;
    this.mouseDown = false;
    this.lastX = 0;
    this.lastY = 0;
    this.enabled = false;

    domElement.addEventListener('mousedown', (e) => {
      if (!this.enabled) return;
      if (e.button === 0) {
        this.mouseDown = true;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
      }
    });
    window.addEventListener('mousemove', (e) => {
      if (!this.mouseDown || !this.enabled) return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.theta -= dx * 0.01;
      this.phi -= dy * 0.01;
      this.phi = Math.max(0.1, Math.min(Math.PI / 2 - 0.05, this.phi));
      this.update();
    });
    window.addEventListener('mouseup', () => { this.mouseDown = false; });

    this.update();
  }

  update() {
    const r = this.radius;
    this.camera.position.set(
      this.target.x + r * Math.sin(this.phi) * Math.sin(this.theta),
      this.target.y + r * Math.cos(this.phi),
      this.target.z + r * Math.sin(this.phi) * Math.cos(this.theta)
    );
    this.camera.lookAt(this.target);
  }

  /** 相机水平前方向（世界 x,z） */
  getForward() {
    return { x: -Math.sin(this.theta), z: -Math.cos(this.theta) };
  }

  /** 相机水平右方向（世界 x,z） */
  getRight() {
    return { x: Math.cos(this.theta), z: -Math.sin(this.theta) };
  }

  setTarget(x, z, y = this.target.y) { this.target.set(x, y, z); this.update(); }
  pan(dx, dz) { this.target.x += dx; this.target.z += dz; this.update(); }
  zoom(delta) { this.radius = Math.max(20, Math.min(800, this.radius * delta)); this.update(); }
  /** 正值抬高相机（更俯视），负值降低相机（更接近地平线）。 */
  elevate(delta) {
    this.phi = Math.max(0.1, Math.min(Math.PI / 2 - 0.05, this.phi - delta));
    this.update();
  }
  setEnabled(v) { this.enabled = v; }
}