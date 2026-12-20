// RtsRenderer.js — 2.5D 场景管理器
import * as THREE from 'three';
import { RtsCamera } from './RtsCamera.js';

export class RtsRenderer {
  constructor(webgl, world, assets = {}) {
    this.webgl = webgl;
    this.world = world;
    this.assets = assets;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1a1f2a);

    const canvas = webgl.domElement;
    const w = canvas.clientWidth || 800;
    const h = canvas.clientHeight || 600;
    this.camera = new RtsCamera(w, h);
    this.entityViews = new Map();
    this.rayMeshes = new Map();
    this.healthBars = new Map();

    this.setupLights();
    this.buildTerrain();
  }

  getCamera() { return this.camera.camera; }

  setupLights() {
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.6));
    const dir = new THREE.DirectionalLight(0xffffff, 1.0);
    dir.position.set(200, 300, 100);
    this.scene.add(dir);
  }

  buildTerrain() {
    const size = 500, segs = 80;
    const geo = new THREE.PlaneGeometry(size, size, segs, segs);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      pos.setY(i, this.world.mapService.getHeightAt(pos.getX(i), pos.getZ(i)));
    }
    geo.computeVertexNormals();

    this.detailTex = this._buildDetailTexture(size, segs);
    const mat = new THREE.MeshStandardMaterial({ map: this.detailTex });
    this.terrain = new THREE.Mesh(geo, mat);
    this.scene.add(this.terrain);
  }

  /** 铺 grass + 每格 fake shading（无边缘暗线） */
  _buildDetailTexture(size, segs) {
    const cellPx = 4;
    const canvas = document.createElement('canvas');
    canvas.width = segs * cellPx;
    canvas.height = segs * cellPx;
    const ctx = canvas.getContext('2d');
    const cellSize = size / segs;

    if (this.assets.grass) {
      const g = document.createElement('canvas');
      g.width = 16; g.height = 16;
      g.getContext('2d').drawImage(this.assets.grass, 0, 0, 16, 16);
      ctx.fillStyle = ctx.createPattern(g, 'repeat');
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    } else {
      ctx.fillStyle = '#4a6a3a';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    // 光照方向（东南上方）
    const lx = 0.5, ly = 0.7, lz = 0.3;
    const ll = Math.hypot(lx, ly, lz);
    const lightX = lx / ll, lightY = ly / ll, lightZ = lz / ll;

    for (let iy = 0; iy < segs; iy++) {
      for (let ix = 0; ix < segs; ix++) {
        const wx = -size / 2 + (ix + 0.5) * cellSize;
        const wz = -size / 2 + (iy + 0.5) * cellSize;
        const h = this.world.mapService.getHeightAt(wx, wz);
        const hR = this.world.mapService.getHeightAt(wx + cellSize, wz);
        const hD = this.world.mapService.getHeightAt(wx, wz + cellSize);

        const nx = -(hR - h);
        const ny = cellSize;
        const nz = -(hD - h);
        const nlen = Math.hypot(nx, ny, nz);
        const dot = (nx * lightX + ny * lightY + nz * lightZ) / nlen;

        // 明暗 [0.35, 1.0]
        const shade = Math.max(0.35, Math.min(1.0, 0.65 + dot * 0.35));
        const alpha = 1 - shade;

        if (alpha > 0.01) {
          ctx.fillStyle = `rgba(0,0,0,${alpha})`;
          ctx.fillRect(ix * cellPx, iy * cellPx, cellPx, cellPx);
        }
      }
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    return tex;
  }

  syncEntities() {
    const alive = new Set();
    for (const entity of this.world.entities.values()) {
      if (!entity.alive) continue;
      const transform = entity.get('transform');
      const team = entity.get('team');
      const unit = entity.get('unit');
      if (!transform || !team || !unit) continue;
      alive.add(entity.id);

      let view = this.entityViews.get(entity.id);
      if (!view) {
        view = this.createEntityView(team, unit);
        this.scene.add(view);
        this.entityViews.set(entity.id, view);
      }
      view.position.set(transform.x, transform.y + 0.9, transform.z);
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
        bar.position.set(transform.x, transform.y + 2.8, transform.z);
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

  createEntityView(team, unit) {
    const color = unit.def.color || (team.faction === 'player' ? '#66ccff' : '#ff6666');
    const geo = new THREE.BoxGeometry(1.2, 1.8, 1.2);
    const mat = new THREE.MeshStandardMaterial({ color });
    return new THREE.Mesh(geo, mat);
  }

  createHealthBar() {
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 8;
    const ctx = canvas.getContext('2d');
    const tex = new THREE.CanvasTexture(canvas);
    const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(1.8, 0.25, 1);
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

  /** 子弹飞行：短圆柱从 p1 到 p2，前半不透明后半淡出 */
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
    geo.rotateX(Math.PI / 2); // Y 轴 → Z 轴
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

  resize(w, h) { this.camera.resize(w, h); }

  prepare() {
    this.syncEntities();
    this.syncRays();
    this.camera.update();
  }

  screenToGround(clientX, clientY) {
    const canvas = this.webgl.domElement;
    const rect = canvas.getBoundingClientRect();
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ny = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.camera.camera.updateMatrixWorld();
    const ray = new THREE.Raycaster();
    ray.setFromCamera({ x: nx, y: ny }, this.camera.camera);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const p = new THREE.Vector3();
    ray.ray.intersectPlane(plane, p);
    if (!p) return null;
    p.y = this.world.mapService.getHeightAt(p.x, p.z);
    return { x: p.x, z: p.z };
  }

  worldToScreen(x, y, z) {
    const cam = this.camera.camera;
    cam.updateMatrixWorld();
    const v = new THREE.Vector3(x, y, z);
    v.project(cam);
    const canvas = this.webgl.domElement;
    return {
      x: (v.x + 1) / 2 * canvas.clientWidth,
      y: (-v.y + 1) / 2 * canvas.clientHeight
    };
  }
}