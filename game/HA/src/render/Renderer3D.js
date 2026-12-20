// Renderer3D.js — 3D 场景管理器（太阳方位光照）
import * as THREE from 'three';
import { DebugOverlay } from './DebugOverlay.js';
import { OrbitController } from './OrbitController.js';

export class Renderer3D {
  constructor(webgl, world, assets = {}) {
    this.webgl = webgl;
    this.world = world;
    this.assets = assets;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0a0e14);

    const canvas = webgl.domElement;
    this.camera = new THREE.PerspectiveCamera(
      60, canvas.clientWidth / canvas.clientHeight, 0.5, 3000
    );

    this.controls = new OrbitController(this.camera, canvas);
    this.controls.radius = 200;
    this.controls.theta = Math.PI / 4;
    this.controls.phi = Math.PI / 3;
    this.controls.setTarget(0, 0);

    // 太阳方位光照：东南方强光 + 西北方补光
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.4));
    const sun = new THREE.DirectionalLight(0xffffff, 1.2);
    sun.position.set(200, 300, 100);
    this.scene.add(sun);
    const fill = new THREE.DirectionalLight(0xffffff, 0.3);
    fill.position.set(-200, 100, -100);
    this.scene.add(fill);

    this.entityViews = new Map();
    this.rayMeshes = new Map();
    this.healthBars = new Map();
    this.overlay = new DebugOverlay(world);
    this.scene.add(this.overlay.group);

    this.buildTerrain();
  }

  getCamera() { return this.camera; }

  buildTerrain() {
    const size = 500, segs = 80;
    const geo = new THREE.PlaneGeometry(size, size, segs, segs);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      pos.setY(i, this.world.mapService.getHeightAt(pos.getX(i), pos.getZ(i)));
    }
    geo.computeVertexNormals();

    let map = null;
    if (this.assets.grass) {
      map = this._makeRepeatTexture(this.assets.grass, size / 16, size / 16);
    }
    const mat = new THREE.MeshStandardMaterial({
      map,
      color: map ? 0xffffff : 0x4a6a3a
    });
    this.scene.add(new THREE.Mesh(geo, mat));
  }

  _makeRepeatTexture(img, repeatX, repeatY) {
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 64;
    canvas.getContext('2d').drawImage(img, 0, 0, 64, 64);
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeatX, repeatY);
    return tex;
  }

  syncEntities() {
    const alive = new Set();
    for (const entity of this.world.entities.values()) {
      if (!entity.alive) continue;
      const transform = entity.get('transform');
      const unit = entity.get('unit');
      if (!transform || !unit) continue;
      alive.add(entity.id);

      let view = this.entityViews.get(entity.id);
      if (!view) {
        const color = unit.def.color || '#ffffff';
        const geo = new THREE.CapsuleGeometry(0.6, 1.0, 4, 8);
        const mat = new THREE.MeshStandardMaterial({ color });
        view = new THREE.Mesh(geo, mat);
        this.scene.add(view);
        this.entityViews.set(entity.id, view);
      }
      view.position.set(transform.x, transform.y + 1.0, transform.z);
      view.rotation.y = transform.yaw;

      let bar = this.healthBars.get(entity.id);
      if (!bar) {
        bar = this.createHealthBar();
        this.scene.add(bar);
        this.healthBars.set(entity.id, bar);
      }
      const health = entity.get('health');
      if (health) {
        this.updateHealthBar(bar, health.hp, health.maxHp);
        bar.position.set(transform.x, transform.y + 3.0, transform.z);
      }
    }
    for (const [id, view] of this.entityViews) {
      if (!alive.has(id)) {
        this.scene.remove(view);
        view.geometry.dispose();
        view.material.dispose();
        this.entityViews.delete(id);
      }
    }
    for (const [id, bar] of this.healthBars) {
      if (!alive.has(id)) {
        this.scene.remove(bar);
        if (bar.material.map) bar.material.map.dispose();
        bar.material.dispose();
        this.healthBars.delete(id);
      }
    }
  }

  createHealthBar() {
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 8;
    const ctx = canvas.getContext('2d');
    const tex = new THREE.CanvasTexture(canvas);
    const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(2.0, 0.3, 1);
    sprite.userData = { canvas, ctx, tex, lastHp: -1, lastMax: -1 };
    return sprite;
  }

  updateHealthBar(sprite, hp, maxHp) {
    const ud = sprite.userData;
    if (ud.lastHp === hp && ud.lastMax === maxHp) return;
    ud.lastHp = hp; ud.lastMax = maxHp;
    const ctx = ud.ctx;
    const w = ud.canvas.width, h = ud.canvas.height;
    ctx.fillStyle = '#222';
    ctx.fillRect(0, 0, w, h);
    const ratio = Math.max(0, Math.min(1, hp / maxHp));
    ctx.fillStyle = ratio > 0.5 ? '#0f0' : (ratio > 0.25 ? '#ff0' : '#f00');
    ctx.fillRect(0, 0, w * ratio, h);
    ud.tex.needsUpdate = true;
  }

  syncRays() {
    const now = performance.now();

    this.world.activeRays = this.world.activeRays.filter(ray => {
      const elapsed = now - ray.startMs;
      if (elapsed >= ray.durationMs) {
        const mesh = this.rayMeshes.get(ray.id);
        if (mesh) {
          this.scene.remove(mesh);
          mesh.geometry.dispose();
          mesh.material.dispose();
          this.rayMeshes.delete(ray.id);
        }
        return false;
      }
      return true;
    });

    for (const ray of this.world.activeRays) {
      const elapsed = now - ray.startMs;
      const t = elapsed / ray.durationMs;

      let mesh = this.rayMeshes.get(ray.id);
      if (!mesh) {
        mesh = this.createRayMesh(ray);
        this.scene.add(mesh);
        this.rayMeshes.set(ray.id, mesh);
      }

      const dx = ray.x2 - ray.x1;
      const dy = ray.y2 - ray.y1;
      const dz = ray.z2 - ray.z1;
      mesh.position.set(
        ray.x1 + dx * t,
        ray.y1 + dy * t,
        ray.z1 + dz * t
      );

      const dir = new THREE.Vector3(dx, dy, dz);
      if (dir.length() > 0.01) {
        dir.normalize();
        mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
      }

      const alpha = t > 0.5 ? 1 - (t - 0.5) * 2 : 1;
      mesh.material.opacity = alpha;
    }
  }

  createRayMesh(ray) {
    const geo = new THREE.CylinderGeometry(0.1, 0.1, 3, 8);
    geo.rotateX(Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: ray.color,
      transparent: true,
      opacity: 1,
      depthTest: false,
      depthWrite: false
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 999;
    return mesh;
  }

  resize(w, h) {
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  prepare() {
    this.syncEntities();
    this.syncRays();
    this.overlay.update();
  }
}