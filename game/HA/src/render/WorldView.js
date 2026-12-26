import * as THREE from 'three';
import { RtsCamera } from './RtsCamera.js';
import { OrbitController } from './OrbitController.js';
import { clamp } from '../core/math.js';
import { activeWeapon, bodyProfile } from '../sim/components/index.js';
import { nextObjectiveTarget } from '../sim/systems/MissionSystem.js';
import { tierOf } from '../sim/systems/ActivationSystem.js';

/**
 * 统一世界渲染：2.5D RTS 正交视角、3D 轨道视角、单兵第三人称视角。
 * 负责地形、建筑、单位、战争迷雾、弹道、爆炸、区域、补给箱与沙暴。
 */
export class WorldView {
  constructor(canvas, world, data) {
    this.canvas = canvas;
    this.world = world;
    this.data = data;
    this.map = world.mapService;
    this.mode = 'rts';
    this.selection = new Set();
    this.hovered = null;
    this.unitViews = new Map();
    this.ghosts = new Map();
    this.effectViews = new Map();
    this.rayViews = new Map();
    this.zoneViews = new Map();
    this.crateViews = new Map();
    this.projectileViews = new Map();
    this.featureViews = new Map();
    this.featureMeshes = [];
    this.shake = 0;
    this.lastShake = new THREE.Vector3();
    this.directUnit = null;
    this.directPitch = 0.16;
    this.directAiming = false;
    this.time = 0;
    this._lastFeatureSync = -1;
    this.showVision = false;
    this.visionViews = new Map();
    this.renderResolution = '1080p';
    this.renderSize = { w: 1920, h: 1080 };
    this._terrainPatches = [];
    this._terrainPatchAt = 0;
    this.guidance = null;

    // 离屏固定分辨率渲染：显示尺寸变化不会改变可视范围与构图。
    this.renderCanvas = document.createElement('canvas');
    this.webgl = new THREE.WebGLRenderer({ canvas: this.renderCanvas, antialias: true, powerPreference: 'high-performance' });
    this.webgl.setPixelRatio(1);
    this.webgl.outputColorSpace = THREE.SRGBColorSpace;
    this.webgl.shadowMap.enabled = true;
    this.webgl.shadowMap.type = THREE.PCFShadowMap;
    this.quality = 'medium';
    this.scene = new THREE.Scene();
    this.ctx = canvas.getContext('2d');

    const w = canvas.clientWidth || 1200, h = canvas.clientHeight || 800;
    this.rts = new RtsCamera(w, h);
    this.orbitCamera = new THREE.PerspectiveCamera(55, w / h, 0.5, 9000);
    this.directCamera = new THREE.PerspectiveCamera(72, w / h, 0.1, 3000);
    this.orbit = new OrbitController(this.orbitCamera, canvas);
    this.orbit.enabled = false;
    this.orbit.radius = 110;
    this.orbit.phi = Math.PI / 3;
    this.orbit.setTarget(
      world.session?.insertionPoint?.x || 0,
      world.session?.insertionPoint?.z || 0,
      (world.session?.insertionPoint?.y ?? this.map.getHeightAt(world.session?.insertionPoint?.x || 0, world.session?.insertionPoint?.z || 0)) + 2
    );

    this.initLights();
    this.buildMap();
    this.bindEvents();
    this.setRenderResolution('1080p');
    this.resize(w, h);
    this.rts.setTarget(world.session?.insertionPoint?.x || 0, world.session?.insertionPoint?.z || 0);
  }

  setRenderResolution(resolution) {
    this.renderResolution = resolution === '720p' ? '720p' : '1080p';
    this.renderSize = this.renderResolution === '720p' ? { w: 1280, h: 720 } : { w: 1920, h: 1080 };
    this.webgl.setPixelRatio(1);
    this.webgl.setSize(this.renderSize.w, this.renderSize.h, false);
    this.resize(this.canvas.clientWidth || window.innerWidth, this.canvas.clientHeight || window.innerHeight);
  }

  initLights() {
    const env = this.world.session?.environment || {};
    const dark = env.night || env.biome === 'vacuum';
    this.hemi = new THREE.HemisphereLight(dark ? 0x334466 : 0xcfe4ff, dark ? 0x111111 : 0x4a3a22, dark ? 0.65 : 1.15);
    this.scene.add(this.hemi);
    this.ambient = new THREE.AmbientLight(0xffffff, dark ? 0.28 : 0.5);
    this.scene.add(this.ambient);
    this.sun = new THREE.DirectionalLight(dark ? 0x9ab0ff : 0xfff2d8, dark ? 0.85 : 1.4);
    this.sun.position.set(250, 380, 140);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(1024, 1024);
    this.sun.shadow.camera.left = -260;
    this.sun.shadow.camera.right = 260;
    this.sun.shadow.camera.top = 260;
    this.sun.shadow.camera.bottom = -260;
    this.sun.shadow.camera.near = 20;
    this.sun.shadow.camera.far = 900;
    this.sun.shadow.bias = -0.0006;
    this.sun.shadow.normalBias = 0.03;
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);
    this.fill = new THREE.DirectionalLight(0x8899ff, dark ? 0.2 : 0.15);
    this.fill.position.set(-200, 120, -160);
    this.scene.add(this.fill);
  }

  bindEvents() {
    this.world.eventBus.on('screenShake', (e) => {
      this.shake = Math.min(1.6, this.shake + (e.power || 0.3));
    });
    this.world.eventBus.on('explosion', (e) => {
      if ((e.blast?.damage || 0) >= 1000) this._terrainPatches.push({ x: e.x, z: e.z, r: (e.radius || 8) * 0.8 + 3 });
    });
  }

  clearGroup(group) {
    if (!group) return;
    group.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        if (Array.isArray(o.material)) o.material.forEach(m => m.dispose());
        else o.material.dispose();
      }
    });
    this.scene.remove(group);
  }

  buildMap() {
    for (const g of ['terrainGroup', 'featureGroup', 'blockGroup', 'decorGroup', 'unitGroup', 'effectGroup', 'markerGroup', 'zoneGroup', 'crateGroup', 'projectileGroup', 'ghostGroup', 'guidanceGroup']) {
      if (this[g]) this.clearGroup(this[g]);
    }
    this.terrainGroup = new THREE.Group();
    this.featureGroup = new THREE.Group();
    this.blockGroup = new THREE.Group();
    this.decorGroup = new THREE.Group();
    this.blockMask = null;
    this.decorChunks = [];
    this._decorMaskApplied = false;
    this.unitGroup = new THREE.Group();
    this.effectGroup = new THREE.Group();
    this.markerGroup = new THREE.Group();
    this.zoneGroup = new THREE.Group();
    this.crateGroup = new THREE.Group();
    this.projectileGroup = new THREE.Group();
    this.ghostGroup = new THREE.Group();
    this.guidanceGroup = new THREE.Group();
    this.visionGroup = new THREE.Group();
    this.visionGroup.visible = false;
    this.scene.add(this.terrainGroup, this.featureGroup, this.blockGroup, this.decorGroup, this.unitGroup, this.effectGroup, this.markerGroup, this.zoneGroup, this.crateGroup, this.projectileGroup, this.ghostGroup, this.guidanceGroup, this.visionGroup);

    this.unitViews.clear();
    this.ghosts.clear();
    this.effectViews.clear();
    this.rayViews.clear();
    this.zoneViews.clear();
    this.crateViews.clear();
    this.projectileViews.clear();
    this.featureViews.clear();
    this.featureMeshes = [];
    this.blockVersion = -1;
    this.blockMesh = null;

    const map = this.map;
    const size = map.size;
    const segs = clamp(Math.round(size / 7), 64, 220);
    const geo = new THREE.PlaneGeometry(size, size, segs, segs);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    const colors = new Float32Array(pos.count * 3);
    const col = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), z = pos.getZ(i);
      const y = map.baseHeightAt ? map.baseHeightAt(x, z) : map.getHeightAt(x, z);
      pos.setY(i, y);
      col.set(map.colorAt(x, z));
      const heightShade = clamp(0.9 + (y - map.waterLevel) * 0.035, 0.78, 1.22);
      const shade = (1.1 + ((Math.sin(x * 0.13) + Math.cos(z * 0.11)) * 0.055)) * heightShade;
      colors[i * 3] = Math.min(1, col.r * shade);
      colors[i * 3 + 1] = Math.min(1, col.g * shade);
      colors[i * 3 + 2] = Math.min(1, col.b * shade);
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();
    const mat = new THREE.MeshLambertMaterial({
      vertexColors: true, map: this.makeGroundTexture()
    });
    mat.map.repeat.set(Math.max(12, Math.round(size / 18)), Math.max(12, Math.round(size / 18)));
    mat.map.wrapS = mat.map.wrapT = THREE.RepeatWrapping;
    this.terrain = new THREE.Mesh(geo, mat);
    this.terrain.receiveShadow = true;
    this.terrainGeo = geo;
    this.terrainSegs = segs;
    this.terrainGroup.add(this.terrain);
    this.buildGroundGrid(size);

    const waterGeo = new THREE.PlaneGeometry(size, size, 1, 1);
    waterGeo.rotateX(-Math.PI / 2);
    const waterMat = new THREE.MeshLambertMaterial({
      color: new THREE.Color(map.biomeDef.water), transparent: true, opacity: 0.6,
      depthWrite: false
    });
    this.water = new THREE.Mesh(waterGeo, waterMat);
    this.water.position.y = map.waterLevel + 0.05;
    this.terrainGroup.add(this.water);

    this.buildFeatures();
    this.buildBlocks();
    this.buildDecor();
    this.buildAtmosphere();

    const b = map.biomeDef;
    this.scene.background = new THREE.Color(b.sky);
    this.scene.fog = new THREE.Fog(new THREE.Color(b.fog), size * 0.9, size * 2.5);
  }

  makeGroundTexture() {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(128, 128);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = 195 + Math.random() * 60;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
      img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    // 细碎石粒，避免地面看起来像一整块纯色塑料
    ctx.globalAlpha = 0.22;
    for (let i = 0; i < 260; i++) {
      ctx.fillStyle = Math.random() > 0.5 ? '#ffffff' : '#30363c';
      const r = 0.4 + Math.random() * 1.4;
      ctx.beginPath(); ctx.arc(Math.random() * 128, Math.random() * 128, r, 0, Math.PI * 2); ctx.fill();
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    return tex;
  }

  buildGroundGrid(size) {
    const half = size / 2;
    const step = Math.max(8, size / 48);
    const pts = [];
    for (let x = -half; x <= half; x += step) {
      for (let z = -half; z < half; z += step) {
        const z2 = Math.min(half, z + step);
        pts.push(x, this.map.getHeightAt(x, z) + 0.06, z, x, this.map.getHeightAt(x, z2) + 0.06, z2);
      }
    }
    for (let z = -half; z <= half; z += step) {
      for (let x = -half; x < half; x += step) {
        const x2 = Math.min(half, x + step);
        pts.push(x, this.map.getHeightAt(x, z) + 0.06, z, x2, this.map.getHeightAt(x2, z) + 0.06, z);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const mat = new THREE.LineBasicMaterial({ color: 0x9fd8ff, transparent: true, opacity: 0.11, depthWrite: false });
    const grid = new THREE.LineSegments(geo, mat);
    grid.frustumCulled = false;
    this.terrainGroup.add(grid);
  }

  buildFeatures() {
    const kinds = {};
    for (const f of this.map.features) {
      if (f.destroyed) continue;
      if (f.blocks || f.kind === 'bridge') continue; // 这些由 0.5m 方块渲染（可逐块破坏）
      if (!kinds[f.kind]) kinds[f.kind] = [];
      kinds[f.kind].push(f);
    }
    for (const [kind, list] of Object.entries(kinds)) {
      const geo = this.geometryFor(kind);
      const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
      const mesh = new THREE.InstancedMesh(geo, mat, list.length);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      list.forEach((f, i) => {
        const color = new THREE.Color(f.color || this.defaultFeatureColor(kind));
        mesh.setColorAt(i, color);
        mesh.setMatrixAt(i, this.featureMatrix(f));
        this.featureViews.set(f.id, { mesh, index: i, f, hidden: false });
      });
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.instanceMatrix.needsUpdate = true;
      this.featureMeshes.push(mesh);
      this.featureGroup.add(mesh);
    }
  }

  geometryFor(kind) {
    if (kind === 'rock') return new THREE.DodecahedronGeometry(0.62, 0);
    if (kind === 'sandbag') {
      const g = new THREE.BoxGeometry(1, 1, 1);
      return g;
    }
    return new THREE.BoxGeometry(1, 1, 1);
  }

  defaultFeatureColor(kind) {
    const b = this.map.biomeDef;
    switch (kind) {
      case 'wall': return '#8c8678';
      case 'tower': return '#77716a';
      case 'container': return '#5b6470';
      case 'sandbag': return '#8d7d5c';
      case 'rubble': return '#6b665e';
      case 'rock': return b.rock;
      case 'bridge': return '#8a8377';
      default: return b.rock;
    }
  }

  featureMatrix(f) {
    const ground = f.kind === 'bridge' ? (f.deck || this.map.waterLevel + 0.75) : this.map.getHeightAt(f.x, f.z);
    const y = f.kind === 'bridge' ? ground - f.h / 2 : ground + f.h / 2;
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, f.rot || 0, 0));
    const s = new THREE.Vector3(f.w, f.h, f.d);
    const p = new THREE.Vector3(f.x, y, f.z);
    return new THREE.Matrix4().compose(p, q, s);
  }

  /** 0.5m 体素方块渲染：所有非隐藏方块一个 InstancedMesh；blocks.version 变化时重建（爆炸/破坏后）。 */
  buildBlocks() {
    const blocks = this.map.blocks;
    if (!blocks || !this.blockGroup) return;
    if (this.blockMesh) {
      this.blockGroup.remove(this.blockMesh);
      this.blockMesh.geometry?.dispose?.();
      this.blockMesh.material?.dispose?.();
      this.blockMesh = null;
    }
    const list = blocks.visibleBlocks ? blocks.visibleBlocks() : [];
    this.blockVersion = blocks.version;
    if (!list.length) return;
    const cs = blocks.cell || 0.5;
    const geo = new THREE.BoxGeometry(cs, cs, cs);
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const mesh = new THREE.InstancedMesh(geo, mat, list.length);
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const m = new THREE.Matrix4();
    const color = new THREE.Color();
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      m.makeTranslation((b.ix + 0.5) * cs, (b.iy + 0.5) * cs, (b.iz + 0.5) * cs);
      mesh.setMatrixAt(i, m);
      const def = blocks.material ? blocks.material(b.mat) : { color: '#8c8678' };
      color.set(def.color || '#8c8678');
      // 轻微明暗抖动，避免整面墙一片死色
      const h = ((b.ix * 73856093) ^ (b.iy * 19349663) ^ (b.iz * 83492791)) & 255;
      color.multiplyScalar(0.86 + (h / 255) * 0.26);
      if (b.hp < b.maxHp * 0.55) color.multiplyScalar(0.82); // 受损变暗
      mesh.setColorAt(i, color);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    this.blockMesh = mesh;
    this.blockGroup.add(mesh);
  }

  /** 低模草树装饰：全图统一 1 个树 InstancedMesh + 1 个草 InstancedMesh（不按区块拆分）。 */
  buildDecor() {
    const decor = this.map.decor || [];
    if (!this.decorGroup) return;
    for (const child of [...this.decorGroup.children]) {
      this.decorGroup.remove(child);
      try { child.geometry?.dispose?.(); } catch {}
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      for (const m of mats) { try { m?.dispose?.(); } catch {} }
    }
    this.treeInstanced = null;
    this.grassInstanced = null;
    this._decorMaskApplied = false;
    const trees = [], grass = [];
    for (const d of decor) {
      if (!d.alive) continue;
      if (d.type === 'tree') trees.push(d); else grass.push(d);
    }
    const dummy = new THREE.Object3D();
    const col = new THREE.Color();
    const fill = (mesh, list, isTree) => {
      list.forEach((d, i) => {
        dummy.position.set(d.x, d.y, d.z);
        dummy.rotation.set(0, d.rot || 0, 0);
        dummy.scale.setScalar(d.scale || 1);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        if (!isTree) {
          col.set(d.tint || '#6f8f4a');
          mesh.setColorAt(i, col);
        }
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.visible = true;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
    };
    if (trees.length) {
      const geo = this.makeTreeGeometry();
      const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true });
      const mesh = new THREE.InstancedMesh(geo, mat, trees.length);
      fill(mesh, trees, true);
      this.treeInstanced = mesh;
      this.decorGroup.add(mesh);
    }
    if (grass.length) {
      const geo = this.makeGrassGeometry();
      const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
      const mesh = new THREE.InstancedMesh(geo, mat, grass.length);
      fill(mesh, grass, false);
      this.grassInstanced = mesh;
      this.decorGroup.add(mesh);
    }
  }

  makeTreeGeometry() {
    // 低模树：棕色树干 + 双层绿色锥形树冠；颜色烘进顶点色（单 InstancedMesh 保留树干/树冠配色）。
    const trunkMat = new THREE.MeshLambertMaterial({ color: 0x6b4a2f });
    const crownMat = new THREE.MeshLambertMaterial({ color: 0x3f6b3a });
    const crownMat2 = new THREE.MeshLambertMaterial({ color: 0x4a7a42 });
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.2, 2.0, 5), trunkMat);
    trunk.position.y = 1.0;
    const crown1 = new THREE.Mesh(new THREE.ConeGeometry(1.15, 1.9, 6), crownMat);
    crown1.position.y = 2.4;
    const crown2 = new THREE.Mesh(new THREE.ConeGeometry(0.85, 1.5, 6), crownMat2);
    crown2.position.y = 3.35;
    const merged = this.mergeGeometries([trunk, crown1, crown2]);
    return merged || new THREE.ConeGeometry(1.0, 3.5, 6);
  }

  makeGrassGeometry() {
    // 交叉双面小锥/面片（略微放大，远处也能看清）
    const g1 = new THREE.ConeGeometry(0.3, 0.78, 3);
    g1.translate(0, 0.39, 0);
    const g2 = new THREE.ConeGeometry(0.22, 0.56, 3);
    g2.translate(0.24, 0.28, 0.12);
    return this.mergeGeometries([g1, g2]) || g1;
  }

  mergeGeometries(meshes) {
    try {
      const hasColor = meshes.some(m => m.isMesh && m.material?.color);
      const geos = meshes.map(m => {
        const g = (m.geometry || m).clone();
        if (m.isMesh || m.isObject3D) { m.updateMatrix(); g.applyMatrix4(m.matrix); }
        else if (m.matrix) g.applyMatrix4(m.matrix);
        return g.index ? g.toNonIndexed() : g;
      });
      const total = geos.reduce((s, g) => s + g.attributes.position.count, 0);
      const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3);
      const cols = hasColor ? new Float32Array(total * 3) : null;
      let o = 0;
      for (let i = 0; i < geos.length; i++) {
        const g = geos[i];
        g.computeVertexNormals?.();
        const n = g.attributes.position.count;
        pos.set(g.attributes.position.array, o * 3);
        if (g.attributes.normal) nor.set(g.attributes.normal.array, o * 3);
        const m = meshes[i];
        if (cols && m.isMesh && m.material?.color) {
          const c = m.material.color;
          for (let k = 0; k < n; k++) { cols[(o + k) * 3] = c.r; cols[(o + k) * 3 + 1] = c.g; cols[(o + k) * 3 + 2] = c.b; }
        }
        o += n;
      }
      const out = new THREE.BufferGeometry();
      out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      if (cols) out.setAttribute('color', new THREE.BufferAttribute(cols, 3));
      return out;
    } catch { return null; }
  }

  /** 草树可见性：direct 第三人称 / 3d 观察视角恒可见；RTS 仅在镜头放大到阈值内时显示（缩小时整批隐藏避免卡顿）。 */
  updateDecorVisibility() {
    if (!this.treeInstanced && !this.grassInstanced) return;
    if (this.mode === 'rts' && this.rts) {
      const zoom = this.rts.zoom || 42;
      if (this.treeInstanced) this.treeInstanced.visible = zoom <= 260;
      if (this.grassInstanced) this.grassInstanced.visible = zoom <= 130;
      return;
    }
    if (this.treeInstanced) this.treeInstanced.visible = true;
    if (this.grassInstanced) this.grassInstanced.visible = true;
  }

  /** 清场：投放/落舱/爆炸按半径清除草树（8m 内全清、8–16m 概率衰减由地图层计算 alive）。 */
  clearDecorAt(x, z, radius) {
    const decor = this.map.decor;
    if (!decor) return;
    const dummy = new THREE.Object3D();
    let changed = false;
    for (const d of decor) {
      if (!d.alive) continue;
      const dist = Math.hypot(d.x - x, d.z - z);
      if (dist > radius) continue;
      d.alive = false;
      changed = true;
    }
    if (changed) this.buildDecor();
  }

  buildAtmosphere() {
    const env = this.world.session?.environment || {};
    const storm = env.sandstorm || 0;
    this._fogBase = null;
    if (storm > 0.05) {
      // 沙尘粒子改为相机附近 160m 立方体范围（原先铺满整张地图，单粒 0.65m 根本看不见）。
      const n = 2200;
      const box = 160;
      const arr = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        arr[i * 3] = (Math.random() - 0.5) * box;
        arr[i * 3 + 1] = Math.random() * 46 + 1;
        arr[i * 3 + 2] = (Math.random() - 0.5) * box;
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
      const m = new THREE.PointsMaterial({ color: 0xd9b06a, size: 0.55, transparent: true, opacity: 0.5, depthWrite: false });
      this.sand = new THREE.Points(g, m);
      this.sand.frustumCulled = false;
      this._sandBox = box;
      this.terrainGroup.add(this.sand);
    }
  }

  setQuality(level = 'medium') {
    const presets = {
      high: { shadows: true, shadowSize: 2048, shadowType: THREE.PCFSoftShadowMap },
      medium: { shadows: true, shadowSize: 1024, shadowType: THREE.PCFShadowMap },
      low: { shadows: false, shadowSize: 512, shadowType: THREE.BasicShadowMap }
    };
    const q = presets[level] || presets.medium;
    this.quality = level;
    // 分辨率由离屏目标固定，画质档位只影响阴影与采样，不改变画面构图。
    this.webgl.setPixelRatio(1);
    this.webgl.setSize(this.renderSize.w, this.renderSize.h, false);
    this.webgl.shadowMap.enabled = q.shadows;
    this.webgl.shadowMap.type = q.shadowType;
    if (this.sun) {
      this.sun.castShadow = q.shadows;
      this.sun.shadow.mapSize.set(q.shadowSize, q.shadowSize);
      if (this.sun.shadow.map) {
        this.sun.shadow.map.dispose();
        this.sun.shadow.map = null;
      }
    }
    this.resize(this.canvas.clientWidth || innerWidth, this.canvas.clientHeight || innerHeight);
  }

  setMode(mode) {
    this.mode = mode;
    this.orbit.enabled = mode === '3d';
    if (mode === '3d') {
      this.orbit.setTarget(this.rts.target.x, this.rts.target.z, this.map.getHeightAt(this.rts.target.x, this.rts.target.z) + 2);
    }
    if (mode === 'rts' && this.directUnit) this.directUnit = null;
  }

  setDirectUnit(entity) {
    this.directUnit = entity;
    this.mode = entity ? 'direct' : 'rts';
    this.orbit.enabled = false;
    this.directAiming = false;
    this.directCamera.fov = 72;
    this.directCamera.updateProjectionMatrix();
  }

  setSelection(set) {
    this.selection = set;
  }

  resize(w, h) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.max(1, Math.round((w || window.innerWidth) * dpr));
    const ch = Math.max(1, Math.round((h || window.innerHeight) * dpr));
    this.canvas.width = cw;
    this.canvas.height = ch;
    const rw = this.renderSize.w, rh = this.renderSize.h;
    const scale = Math.min(cw / rw, ch / rh);
    this.layout = {
      scale,
      dx: (cw - rw * scale) / 2,
      dy: (ch - rh * scale) / 2,
      cssScaleX: this.canvas.getBoundingClientRect().width / cw,
      cssScaleY: this.canvas.getBoundingClientRect().height / ch
    };
    this.rts.resize(rw, rh);
    this.orbitCamera.aspect = rw / rh;
    this.orbitCamera.updateProjectionMatrix();
    this.directCamera.aspect = rw / rh;
    this.directCamera.updateProjectionMatrix();
  }

  /** 客户端坐标 → 离屏渲染像素坐标（含黑边偏移）。 */
  clientToRender(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const px = (clientX - rect.left) * (this.canvas.width / Math.max(1, rect.width));
    const py = (clientY - rect.top) * (this.canvas.height / Math.max(1, rect.height));
    const l = this.layout || { scale: 1, dx: 0, dy: 0 };
    return { x: (px - l.dx) / l.scale, y: (py - l.dy) / l.scale };
  }

  projectToRender(x, y, z) {
    const cam = this.getCamera();
    cam.updateMatrixWorld();
    const v = new THREE.Vector3(x, y, z).project(cam);
    return {
      x: (v.x + 1) / 2 * this.renderSize.w,
      y: (-v.y + 1) / 2 * this.renderSize.h,
      visible: v.z > -1 && v.z < 1
    };
  }

  blit() {
    if (!this.ctx) return;
    const l = this.layout;
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.fillStyle = '#05080c';
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.imageSmoothingEnabled = true;
    this.ctx.drawImage(
      this.renderCanvas, 0, 0, this.renderSize.w, this.renderSize.h,
      l.dx, l.dy, this.renderSize.w * l.scale, this.renderSize.h * l.scale
    );
  }

  getCamera() {
    if (this.mode === 'direct') return this.directCamera;
    if (this.mode === '3d') return this.orbitCamera;
    return this.rts.camera;
  }

  updateDirectCamera(dt) {
    if (!this.directUnit || !this.directUnit.alive) { this.directUnit = null; this.mode = 'rts'; return; }
    const t = this.directUnit.get('transform');
    if (!t) return;
    // 第三人称越肩视角：相机位于角色背后偏右上方，看向前方；右键瞄准拉近 FOV。
    const body = bodyProfile(this.directUnit);
    const fx = Math.sin(t.yaw), fz = Math.cos(t.yaw);
    const rx = Math.cos(t.yaw), rz = -Math.sin(t.yaw);
    const pitch = clamp(this.directPitch, -0.35, 0.65);
    const dist = this.directAiming ? 2.6 : 3.4;
    const shoulder = this.directAiming ? 0.32 : 0.52;
    const camX = t.x - fx * dist + rx * shoulder;
    const camZ = t.z - fz * dist + rz * shoulder;
    const groundY = this.map.getHeightAt ? this.map.getHeightAt(camX, camZ) : t.y;
    const baseY = t.y + Math.max(1.15, Math.min(body.standHeight || 1.8, 1.75)) + 0.28;
    const camY = Math.max(groundY + 0.45, baseY - Math.tan(pitch) * 2.4);
    this.directCamera.position.set(camX, camY, camZ);
    const look = 18;
    const aimY = t.y + Math.max(0.95, (body.standHeight || 1.8) * 0.78);
    const lookY = aimY + Math.tan(pitch) * look;
    this.directCamera.lookAt(t.x + fx * look + rx * shoulder, lookY, t.z + fz * look + rz * shoulder);
    const targetFov = this.directAiming ? 46 : 72;
    if (Math.abs(this.directCamera.fov - targetFov) > 0.01) {
      this.directCamera.fov += (targetFov - this.directCamera.fov) * Math.min(1, dt * 14);
      this.directCamera.updateProjectionMatrix();
    }
  }

syncPods() {
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const s = this.world?.session;
    if (!this.podGroup) {
      this.podGroup = new THREE.Group();
      this.scene.add(this.podGroup);
      this._podViews = new Map();
    }
    const seen = new Set();
    const mkDropPod = () => {
      const g = new THREE.Group();
      const body = new THREE.Mesh(new THREE.CylinderGeometry(1.25, 1.6, 3.4, 8), new THREE.MeshLambertMaterial({ color: 0x9fb4c8 }));
      const nose = new THREE.Mesh(new THREE.ConeGeometry(1.3, 1.7, 8), new THREE.MeshLambertMaterial({ color: 0xe3f2ff }));
      nose.position.y = 2.5;
      const base = new THREE.Mesh(new THREE.CylinderGeometry(1.7, 1.9, 0.5, 8), new THREE.MeshLambertMaterial({ color: 0x5f6b78 }));
      base.position.y = -1.9;
      const flame = new THREE.Mesh(new THREE.ConeGeometry(1.15, 4.2, 8), new THREE.MeshBasicMaterial({ color: 0xffb45a, transparent: true, opacity: 0.85, depthWrite: false }));
      flame.rotation.x = Math.PI;
      flame.position.y = -4.6;
      g.add(body, nose, base, flame);
      g.userData.flame = flame;
      return g;
    };
    const mkReturnPod = () => {
      const g = new THREE.Group();
      const body = new THREE.Mesh(new THREE.CylinderGeometry(4.6, 5.4, 8.4, 12), new THREE.MeshLambertMaterial({ color: 0xd9e3ee }));
      const nose = new THREE.Mesh(new THREE.ConeGeometry(4.6, 5.0, 12), new THREE.MeshLambertMaterial({ color: 0xbfd0e0 }));
      nose.position.y = 6.6;
      const ring = new THREE.Mesh(new THREE.TorusGeometry(5.2, 0.45, 6, 18), new THREE.MeshLambertMaterial({ color: 0x6fd8a8 }));
      ring.rotation.x = Math.PI / 2; ring.position.y = -3.6;
      const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.6, 8, 6), new THREE.MeshBasicMaterial({ color: 0x7dffb0 }));
      lamp.position.y = 9.4;
      g.add(body, nose, ring, lamp);
      g.userData.lamp = lamp;
      return g;
    };
    // 投放舱：按真实时间从高空落下（仿真暂停时也在动）
    const dropPods = s?.drop?.pods || [];
    for (let i = 0; i < dropPods.length; i++) {
      const pod = dropPods[i];
      const key = `D:${i}:${pod.squadId}:${Math.round(pod.x * 10)}:${Math.round(pod.z * 10)}`;
      seen.add(key);
      let m = this._podViews.get(key);
      if (!m) { m = mkDropPod(); this.podGroup.add(m); this._podViews.set(key, m); }
      const ground = this.map.getHeightAt ? this.map.getHeightAt(pod.x, pod.z) : 0;
      const t = Math.max(0, Math.min(1, (now - pod.start) / Math.max(1, pod.duration)));
      const y = ground + Math.pow(1 - t, 2) * 140 + 1.9;
      m.position.set(pod.x, y, pod.z);
      // 下落动感：高速自旋 + 轻微摆动 + 尾焰脉动
      m.rotation.y = t * 9 + i * 1.3;
      m.rotation.x = t < 1 ? Math.sin(t * 22 + i) * 0.07 : 0;
      m.rotation.z = t < 1 ? Math.cos(t * 17 + i) * 0.06 : 0;
      const flame = m.userData.flame;
      if (flame) {
        flame.visible = !pod.landed && !pod.gone;
        if (flame.visible) {
          const pulse = 0.85 + Math.sin(now * 0.045 + i * 2) * 0.28;
          flame.scale.set(1 + (1 - t) * 0.35, pulse * (1.25 + (1 - t) * 0.9), 1 + (1 - t) * 0.35);
          flame.material.opacity = 0.65 + (1 - t) * 0.3;
        }
      }
      m.visible = !pod.gone;
      if (t >= 1 && !pod.landed) {
        pod.landed = true;
        this.world.addEffect?.({ kind: 'explosion', x: pod.x, y: ground + 1, z: pod.z, radius: 11, color: 0x9fe8ff, life: 1.0 });
        this.world.addEffect?.({ kind: 'explosion', x: pod.x, y: ground + 0.4, z: pod.z, radius: 17, color: 0xd8f6ff, life: 1.35 });
        this.world.eventBus?.emit?.('screenShake', { power: 0.9, duration: 0.55 });
        this.world.eventBus?.emit?.('explosion', { x: pod.x, y: ground + 1, z: pod.z, radius: 14, drop: true });
      }
      if (pod.landed) {
        const after = now - pod.start - pod.duration;
        // 碎裂：短暂震动、倾斜并伴随二次火花后消失（载荷已抛出）
        m.visible = after < 480;
        m.rotation.z = after > 0 ? Math.sin(after * 0.055) * 0.5 * (1 - Math.min(1, after / 480)) : 0;
        m.scale.setScalar(after > 0 ? 1 + Math.min(0.22, after / 900) : 1);
        if (after >= 480) pod.gone = true;
      }
    }
    // 返回舱：站点被呼叫后降落 → 着陆 → 撤离 / 被击毁
    const sites = s?.extractionSites || [];
    for (const site of sites) {
      const pod = site.pod;
      if (!pod || pod.state === 'leaving' || site.state === 'used') continue;
      const key = 'R:' + site.id;
      seen.add(key);
      let m = this._podViews.get(key);
      if (!m) { m = mkReturnPod(); this.podGroup.add(m); this._podViews.set(key, m); }
      const gy = this.map.getHeightAt ? this.map.getHeightAt(site.x, site.z) : 0;
      if (pod.state === 'falling') {
        const tt = Math.max(0, Math.min(1, (now - (pod.fallStart || now)) / Math.max(1, pod.fallMs || 2500)));
        m.position.set(site.x, gy + Math.pow(1 - tt, 2) * 160 + 4.4, site.z);
        m.scale.setScalar(1);
        m.visible = true;
      } else if (pod.state === 'landed') {
        m.position.set(site.x, gy + 4.4, site.z);
        m.scale.setScalar(1);
        m.visible = true;
        const lamp = m.userData.lamp;
        if (lamp) lamp.material.color.setHex(pod.hp / pod.maxHp < 0.35 ? 0xff7a5a : 0x7dffb0);
      } else {
        m.visible = false;
      }
    }
    for (const [key, m] of this._podViews) {
      if (!seen.has(key)) {
        this.podGroup.remove(m);
        this._podViews.delete(key);
        m.traverse?.(o => { try { o.geometry?.dispose?.(); } catch {} try { o.material?.dispose?.(); } catch {} });
      }
    }
  }

/** 屏幕坐标 → 3D 场景地面世界坐标（投放选点用）。 */
  pickGround(clientX, clientY) {
    const canvas = this.canvas || document.getElementById('game-canvas');
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ny = -((clientY - rect.top) / rect.height) * 2 + 1;
    const cam = this.getCamera();
    if (!cam) return null;
    const rc = new THREE.Raycaster();
    rc.setFromCamera(new THREE.Vector2(nx, ny), cam);
    if (this.terrain) {
      const hits = rc.intersectObject(this.terrain, false);
      if (hits.length) {
        const p = hits[0].point;
        const gy = this.map.getHeightAt ? this.map.getHeightAt(p.x, p.z) : p.y;
        return { x: p.x, z: p.z, y: gy };
      }
    }
    // 兜底：与水平面求交（相机垂直向下时也可靠）
    const o = rc.ray.origin, d = rc.ray.direction;
    const pl = this.map.waterLevel ?? 0;
    if (Math.abs(d.y) > 1e-6) {
      const t = (pl - o.y) / d.y;
      if (t > 0) {
        const x = o.x + d.x * t, z = o.z + d.z * t;
        if (!this.map.inBounds || this.map.inBounds(x, z)) {
          return { x, z, y: this.map.getHeightAt ? this.map.getHeightAt(x, z) : pl };
        }
      }
    }
    return null;
  }

  /** 3D 场景中的投放点预览：15m 冲击范围环 + 光柱。 */
  setDropPreview(point, radius = 15) {
    if (!point) return;
    if (!this.dropPreview) {
      const g = new THREE.Group();
      const mkFlat = (geo, color, opacity) => {
        const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false }));
        m.rotation.x = -Math.PI / 2;
        m.renderOrder = 18;
        return m;
      };
      const ring = mkFlat(new THREE.RingGeometry(Math.max(0.5, radius - 0.5), radius, 56), 0x7fe3ff, 0.95);
      const inner = mkFlat(new THREE.RingGeometry(radius * 0.33, radius * 0.36, 48), 0x7fe3ff, 0.55);
      const disc = mkFlat(new THREE.CircleGeometry(radius, 48), 0x7fe3ff, 0.16);
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(0.35, 0.35, 70, 8, 1, true),
        new THREE.MeshBasicMaterial({ color: 0x7fe3ff, transparent: true, opacity: 0.32, depthWrite: false, side: THREE.DoubleSide })
      );
      beam.position.y = 35;
      const marker = new THREE.Mesh(new THREE.ConeGeometry(1.1, 2.4, 6), new THREE.MeshBasicMaterial({ color: 0x9fe8ff }));
      marker.position.y = 78;
      marker.rotation.x = Math.PI;
      g.add(ring, inner, disc, beam, marker);
      this.scene.add(g);
      this.dropPreview = g;
    }
    const gy = this.map.getHeightAt ? this.map.getHeightAt(point.x, point.z) : (point.y ?? 0);
    this.dropPreview.position.set(point.x, gy + 0.35, point.z);
    this.dropPreview.visible = true;
  }

  clearDropPreview() {
    if (this.dropPreview) this.dropPreview.visible = false;
  }

  render(dt = 1 / 60) {
    this.time += dt;
    if (this.world?.decorDirty) { this.world.decorDirty = false; this.buildDecor(); }
    this.syncFeatures();
    this.syncUnits();
    // F1 调试视图含逐帧重建的路径线/胶囊环：~10Hz 刷新即可，避免每个单位每帧新建几何体与材质造成 GC 抖动。
    if (this.showVision) {
      const now = performance.now();
      if (this._visionShown !== true || now - (this._visionSyncAt || 0) >= 100) {
        this._visionShown = true;
        this._visionSyncAt = now;
        this.syncVision();
      }
    } else if (this._visionShown !== false) {
      this._visionShown = false;
      this.syncVision();
    }
    this.syncZones();
    this.syncCrates();
    this.syncEffects();
    this.syncPods();
    this.syncRays();
    this.syncProjectiles();
    this.syncGuidance();
    this.syncAtmosphere(dt);
    this.refreshTerrainPatches();
    if (this.mode === 'direct') this.updateDirectCamera(dt);
    this.followShadowFocus();
    this.applyShake();
    this.updateDecorVisibility();
    this.webgl.render(this.scene, this.getCamera());
    this.blit();
  }

  refreshTerrainPatches() {
    if (!this._terrainPatches.length || !this.terrainGeo) return;
    const now = performance.now();
    if (now - this._terrainPatchAt < 350) return;
    this._terrainPatchAt = now;
    const patches = this._terrainPatches.splice(0, 8);
    const pos = this.terrainGeo.attributes.position;
    let touched = false;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), z = pos.getZ(i);
      if (!patches.some(p => Math.hypot(x - p.x, z - p.z) <= p.r)) continue;
      const y = this.map.baseHeightAt ? this.map.baseHeightAt(x, z) : this.map.getHeightAt(x, z);
      if (Math.abs(pos.getY(i) - y) > 0.01) { pos.setY(i, y); touched = true; }
    }
    if (touched) {
      pos.needsUpdate = true;
      this.terrainGeo.computeVertexNormals();
      this.terrainGeo.attributes.normal.needsUpdate = true;
    }
  }

  syncGuidance() {
    const s = this.world.session;
    const target = s ? nextObjectiveTarget(this.world, s) : null;
    if (!target) {
      if (this.guidance) this.guidance.group.visible = false;
      return;
    }
    if (!this.guidance) {
      const group = new THREE.Group();
      const beamMat = new THREE.MeshBasicMaterial({
        color: 0xffc46a, transparent: true, opacity: 0.14,
        side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending
      });
      const beam = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 1.1, 1, 12, 1, true), beamMat);
      const ringGeo = new THREE.RingGeometry(3.2, 4.0, 32);
      ringGeo.rotateX(-Math.PI / 2);
      const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0xffc46a, transparent: true, opacity: 0.75, side: THREE.DoubleSide, depthWrite: false }));
      const arrow = new THREE.Mesh(new THREE.ConeGeometry(1.5, 3.2, 8), new THREE.MeshBasicMaterial({ color: 0xffe0a0 }));
      arrow.rotation.x = Math.PI;
      const label = this.createTextSprite('下一步', '#ffe0a0', 0.9);
      group.add(beam, ring, arrow, label);
      this.guidanceGroup.add(group);
      this.guidance = { group, beam, ring, arrow, label, lastText: '' };
    }
    const g = this.guidance;
    g.group.visible = true;
    const baseY = this.map.getHeightAt(target.x, target.z);
    const topY = baseY + 26;
    g.beam.position.set(target.x, (baseY + topY) / 2, target.z);
    g.beam.scale.y = topY - baseY;
    g.ring.position.set(target.x, baseY + 0.35, target.z);
    g.arrow.position.set(target.x, topY - 1.5 + Math.sin(this.time * 2.4) * 0.5, target.z);
    g.label.position.set(target.x, topY + 2, target.z);
    const pulse = 1 + Math.sin(this.time * 2.6) * 0.08;
    g.ring.scale.setScalar(pulse);
    const text = `下一步：${target.label}`;
    if (text !== g.lastText) {
      g.lastText = text;
      const sprite = this.createTextSprite(text, '#ffe0a0', 0.9);
      g.group.remove(g.label);
      this.disposeObject(g.label);
      g.label = sprite;
      g.group.add(sprite);
    }
  }

  followShadowFocus() {
    let x = this.rts.target.x, z = this.rts.target.z;
    if (this.mode === '3d') { x = this.orbit.target.x; z = this.orbit.target.z; }
    else if (this.mode === 'direct' && this.directUnit) {
      const tr = this.directUnit.get('transform');
      if (tr) { x = tr.x; z = tr.z; }
    }
    const y = this.map.baseHeightAt ? this.map.baseHeightAt(x, z) : this.map.getHeightAt(x, z);
    this.sun.position.set(x + 250, y + 380, z + 140);
    this.sun.target.position.set(x, y, z);
    this.sun.target.updateMatrixWorld();
  }

  applyShake() {
    const cam = this.getCamera();
    cam.position.sub(this.lastShake);
    if (this.shake > 0.01) {
      const p = this.shake * 0.8;
      this.lastShake.set((Math.random() - 0.5) * p, (Math.random() - 0.5) * p, (Math.random() - 0.5) * p);
      cam.position.add(this.lastShake);
      this.shake = Math.max(0, this.shake - 0.06);
    } else {
      this.lastShake.set(0, 0, 0);
    }
  }

  syncAtmosphere(dt) {
    const env = this.world.session?.environment || {};
    const storm = Math.max(0, Math.min(1, env.sandstorm || 0));
    // 风沙与命中惩罚同源：沙暴越大 → 雾越近、背景越黄、沙尘越密；晴天则完全恢复原样。
    if (this.scene?.fog) {
      if (!this._fogBase) {
        this._fogBase = {
          near: this.scene.fog.near, far: this.scene.fog.far,
          color: this.scene.fog.color.clone(),
          bg: this.scene.background?.isColor ? this.scene.background.clone() : null
        };
      }
      const b = this._fogBase;
      if (storm > 0.05) {
        const dusty = new THREE.Color(0xc7ad7c);
        this.scene.fog.color.copy(b.color).lerp(dusty, 0.65 * storm);
        this.scene.fog.near = b.near * (1 - 0.65 * storm);
        this.scene.fog.far = b.far * (1 - 0.72 * storm);
        if (b.bg) this.scene.background.copy(b.bg).lerp(dusty, 0.45 * storm);
      } else {
        this.scene.fog.color.copy(b.color);
        this.scene.fog.near = b.near;
        this.scene.fog.far = b.far;
        if (b.bg) this.scene.background.copy(b.bg);
      }
    }
    if (!this.sand) return;
    const wind = env.wind || 8;
    const cam = (this.mode === 'rts' && this.rts?.target)
      ? { x: this.rts.target.x, y: 0, z: this.rts.target.z }
      : this.getCamera().position;
    const box = this._sandBox || 160, half = box / 2;
    // 直接移动 Points 整体并循环回绕（不再逐帧改写 2200 个顶点，CPU 成本接近 0）。
    this._sandWindX = ((this._sandWindX || 0) + wind * dt * 1.6) % box;
    this._sandWindZ = ((this._sandWindZ || 0) + wind * dt * 0.4) % box;
    const offX = (this._sandWindX + box) % box - half;
    const offZ = (this._sandWindZ + box) % box - half;
    this.sand.position.set(cam.x + offX, 0, cam.z + offZ);
  }

  syncFeatures() {
    if (this.map?.blocks && this.map.blocks.version !== this.blockVersion) this.buildBlocks();
    if (this.time - this._lastFeatureSync < 0.4) return;
    this._lastFeatureSync = this.time;
    for (const [id, v] of this.featureViews) {
      const f = v.f;
      if (f.destroyed && !v.hidden) {
        const m = this.featureMatrix(f);
        m.scale(new THREE.Vector3(0.001, 0.001, 0.001));
        v.mesh.setMatrixAt(v.index, m);
        v.mesh.instanceMatrix.needsUpdate = true;
        v.hidden = true;
      }
    }
  }

  createUnitView(e) {
    const def = e.get('unit').def;
    const team = e.get('team');
    const size = def.size || 1;
    const isPlayer = team.faction === 'player';
    const color = new THREE.Color(def.color || (isPlayer ? '#7fd4ff' : '#d06a5a'));
    const group = new THREE.Group();
    const model = new THREE.Group();
    group.add(model);

    const bodyMat = new THREE.MeshLambertMaterial({ color });
    const darkMat = new THREE.MeshLambertMaterial({ color: color.clone().multiplyScalar(0.55) });
    const headMat = new THREE.MeshLambertMaterial({ color: color.clone().lerp(new THREE.Color('#ffffff'), 0.22) });

    let body;
    if (def.kind === 'robot') {
      body = new THREE.Mesh(new THREE.BoxGeometry(0.72 * size, 1.0 * size, 0.58 * size), bodyMat);
    } else {
      body = new THREE.Mesh(new THREE.CapsuleGeometry(0.34 * size, 0.78 * size, 4, 10), bodyMat);
    }
    body.position.y = 1.0 * size;
    model.add(body);

    const head = new THREE.Mesh(
      def.kind === 'robot' ? new THREE.BoxGeometry(0.4 * size, 0.32 * size, 0.4 * size) : new THREE.SphereGeometry(0.25 * size, 12, 9),
      headMat
    );
    head.position.y = 1.66 * size;
    model.add(head);

    const visorColor = isPlayer ? 0x8ff4ff : 0xff6a5a;
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.34 * size, 0.07 * size, 0.05 * size), new THREE.MeshBasicMaterial({ color: visorColor }));
    visor.position.set(0, 1.66 * size, 0.23 * size);
    model.add(visor);

    const legL = new THREE.Mesh(new THREE.BoxGeometry(0.16 * size, 0.72 * size, 0.18 * size), darkMat);
    const legR = legL.clone();
    legL.position.set(-0.17 * size, 0.4 * size, 0);
    legR.position.set(0.17 * size, 0.4 * size, 0);
    model.add(legL, legR);

    const armMat = new THREE.MeshLambertMaterial({ color: color.clone().multiplyScalar(0.8) });
    const armL = new THREE.Mesh(new THREE.BoxGeometry(0.13 * size, 0.5 * size, 0.13 * size), armMat);
    const armR = armL.clone();
    armL.position.set(-0.43 * size, 1.02 * size, 0.05);
    armR.position.set(0.43 * size, 1.02 * size, 0.05);
    model.add(armL, armR);

    const weapon = new THREE.Mesh(
      new THREE.BoxGeometry(0.1 * size, 0.1 * size, 0.8 * size),
      new THREE.MeshLambertMaterial({ color: 0x2a2d33 })
    );
    weapon.position.set(0.32 * size, 1.08 * size, 0.34 * size);
    model.add(weapon);

    let wingL = null, wingR = null;
    if (def.flight) {
      const wingMat = new THREE.MeshLambertMaterial({ color: color.clone().lerp(new THREE.Color('#ffffff'), 0.35), transparent: true, opacity: 0.85 });
      wingL = new THREE.Mesh(new THREE.BoxGeometry(1.1 * size, 0.05, 0.34 * size), wingMat);
      wingR = wingL.clone();
      wingL.position.set(-0.75 * size, 1.25 * size, -0.1);
      wingR.position.set(0.75 * size, 1.25 * size, -0.1);
      wingL.rotation.z = 0.2; wingR.rotation.z = -0.2;
      model.add(wingL, wingR);
    }
    if (def.role === 'radio') {
      const pack = new THREE.Mesh(new THREE.BoxGeometry(0.3 * size, 0.55 * size, 0.2 * size), new THREE.MeshLambertMaterial({ color: 0x6b3fa0 }));
      pack.position.set(0, 1.18 * size, -0.38 * size);
      model.add(pack);
      const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.8 * size, 5), new THREE.MeshBasicMaterial({ color: 0xb98cff }));
      antenna.position.set(0.12 * size, 1.8 * size, -0.4 * size);
      model.add(antenna);
    }
    if (def.role === 'laser') {
      armR.material = new THREE.MeshLambertMaterial({ color: 0x3dff7a, emissive: 0x1a7a3a, emissiveIntensity: 0.8 });
    }

    const selGeo = new THREE.RingGeometry(0.95 * size, 1.12 * size, 28);
    selGeo.rotateX(-Math.PI / 2);
    const selMat = new THREE.MeshBasicMaterial({ color: isPlayer ? 0x7dffb0 : 0xff6a6a, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false });
    const ring = new THREE.Mesh(selGeo, selMat);
    ring.position.y = 0.06;
    ring.visible = false;
    group.add(ring);

    const hoverGeo = new THREE.RingGeometry(1.18 * size, 1.28 * size, 28);
    hoverGeo.rotateX(-Math.PI / 2);
    const hover = new THREE.Mesh(hoverGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }));
    hover.position.y = 0.05;
    hover.visible = false;
    group.add(hover);

    model.traverse(o => { if (o.isMesh) { o.castShadow = false; o.receiveShadow = false; } });

    const bar = this.createHealthBar();
    bar.position.y = 2.45 * size;
    group.add(bar);

    let squadMarker = null;
    if (isPlayer) {
      squadMarker = this.createTextSprite(team.squadId, team.faction === 'player' ? '#9fe3ff' : '#ffb0a0', 0.55);
      squadMarker.position.set(-0.7, 2.45 * size, 0);
      group.add(squadMarker);
    }

    group.userData = { entity: e, model, body, head, legL, legR, armL, armR, wingL, wingR, weapon, ring, hover, bar, squadMarker, baseY: 0, downed: false, size, isPlayer };
    return group;
  }

  createHealthBar() {
    const canvas = document.createElement('canvas');
    canvas.width = 96; canvas.height = 20;
    const ctx = canvas.getContext('2d');
    const tex = new THREE.CanvasTexture(canvas);
    const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(2.1, 0.44, 1);
    sprite.userData = { canvas, ctx, tex, lastHp: -1, lastBlood: -1, lastDown: false };
    return sprite;
  }

  createTextSprite(text, color = '#ffffff', scale = 0.6) {
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 32;
    const ctx = canvas.getContext('2d');
    ctx.font = 'bold 22px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    ctx.fillText(text, 32, 17);
    const tex = new THREE.CanvasTexture(canvas);
    const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true });
    const s = new THREE.Sprite(mat);
    s.scale.set(scale * 2, scale, 1);
    s.userData = { canvas, ctx, tex, text, color };
    return s;
  }

  updateHealthBar(sprite, e) {
    const ud = sprite.userData;
    const h = e.get('health');
    if (!h) return;
    const med = e.get('medical');
    const hpRatio = clamp(h.total / Math.max(1, h.maxTotal), 0, 1);
    const blood = med ? clamp(med.BL / Math.max(0.001, med.B), 0, 1.3) : -1;
    if (Math.abs(ud.lastHp - hpRatio) < 0.005 && Math.abs(ud.lastBlood - blood) < 0.005 && ud.lastDown === h.downed) return;
    ud.lastHp = hpRatio; ud.lastBlood = blood; ud.lastDown = h.downed;
    const ctx = ud.ctx, w = ud.canvas.width, hgt = ud.canvas.height;
    ctx.clearRect(0, 0, w, hgt);
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(0, 0, w, hgt);
    ctx.fillStyle = hpRatio > 0.5 ? '#5ce07a' : hpRatio > 0.25 ? '#e0c04a' : '#e05a5a';
    ctx.fillRect(1, 1, (w - 2) * hpRatio, 8);
    if (blood >= 0) {
      ctx.fillStyle = blood > 0.85 ? '#4aa0e0' : blood > 0.65 ? '#e0a04a' : '#e05a5a';
      ctx.fillRect(1, 11, (w - 2) * Math.min(1, blood), 6);
    } else {
      ctx.fillStyle = '#666';
      ctx.fillRect(1, 11, w - 2, 6);
    }
    if (h.downed) {
      ctx.fillStyle = '#ff4a4a';
      ctx.fillRect(1, 11, w - 2, 6);
    }
    ud.tex.needsUpdate = true;
  }

  syncUnits() {
    const alive = new Set();
    for (const e of this.world.entities.values()) {
      if (!e.alive) {
        this.hideUnitView(e);
        this.removeGhost(e.id);
        continue;
      }
      const unit = e.get('unit');
      const tr = e.get('transform');
      if (!unit || !tr) continue;
      const team = e.get('team');
      const isPlayer = team?.faction === 'player';
      // 玩家是规划者：即使小队没有发现敌人，玩家也能直接看到战场上的敌人。
      // AI 单位是否发现敌人仍由 PerceptionSystem 独立判定。
      alive.add(e.id);
      this.removeGhost(e.id);

      let view = this.unitViews.get(e.id);
      if (!view) {
        view = this.createUnitView(e);
        this.unitGroup.add(view);
        this.unitViews.set(e.id, view);
      }
      const ud = view.userData;
      // 第三人称接管：自己的模型也要显示；投放前/降落中（休眠或等待投放）隐藏玩家单位，落地后才显示。
      const dormant = !!e.get('unit')?.dormant;
      const hideForDrop = dormant || (isPlayer && (this.world?.session?.awaitingDrop || this.world?.session?.drop?.animating));
      view.visible = !hideForDrop;
      view.position.set(tr.x, tr.y, tr.z);
      view.rotation.y = tr.yaw;
      const speed = Math.hypot(tr.vx || 0, tr.vz || 0);
      const moving = speed > 0.35;
      const t = this.time * (moving ? 8 + speed : 2);
      if (moving && !ud.downed) {
        ud.legL.rotation.x = Math.sin(t) * 0.55;
        ud.legR.rotation.x = -Math.sin(t) * 0.55;
        ud.body.position.y = 1.0 * ud.size + Math.abs(Math.sin(t)) * 0.04;
      } else {
        ud.legL.rotation.x *= 0.85;
        ud.legR.rotation.x *= 0.85;
        ud.body.position.y = 1.0 * ud.size;
      }
      const h = e.get('health');
      const parts = h?.parts || {};
      const lost = (k) => !!(parts[k] && (parts[k].disabled || parts[k].hp <= 0));
      ud.armL.visible = !lost('handL');
      ud.armR.visible = !lost('handR');
      ud.legL.visible = !lost('legL');
      ud.legR.visible = !lost('legR');
      if (ud.wingL) ud.wingL.visible = !lost('wingL');
      if (ud.wingR) ud.wingR.visible = !lost('wingR');
      const downed = !!h?.downed;
      if (downed !== ud.downed) {
        ud.downed = downed;
        ud.model.rotation.z = downed ? Math.PI / 2 : 0;
        ud.model.position.y = downed ? -0.55 : 0;
      }
      const ai = e.get('ai');
      if (ai?.stance === 'crouch') ud.model.scale.y = 0.85;
      else ud.model.scale.y = 1;
      if (e.get('health')?.empStun > 0) view.visible = Math.floor(this.time * 10) % 2 === 0;

      const direct = this.mode === 'direct' && this.directUnit === e;
      this.updateHealthBar(ud.bar, e);
      ud.bar.visible = !direct;
      ud.ring.visible = this.selection.has(e) && !direct;
      ud.hover.visible = this.hovered === e && !direct;
      if (ud.squadMarker) ud.squadMarker.visible = isPlayer && !direct;
    }
    for (const [id, view] of this.unitViews) {
      if (!alive.has(id)) {
        this.unitGroup.remove(view);
        this.disposeObject(view);
        this.unitViews.delete(id);
      }
    }
    for (const [id] of this.ghosts) {
      if (!this.world.entities.has(id)) this.removeGhost(id);
    }
  }

  isObserved(e) {
    if (!this.world.dataLine.length) return false;
    for (let i = this.world.dataLine.length - 1; i >= 0; i--) {
      const o = this.world.dataLine[i];
      if (o.target === e.id && o.type === 'enemy' && o.sourceFaction === 'player') {
        return this.world.time - o.timestamp < 1.2;
      }
    }
    return false;
  }

  hideUnitView(e) {
    const v = this.unitViews.get(e.id);
    if (v) v.visible = false;
  }

  updateGhost(e) {
    const k = this.world.playerKnowledge.get(e.id);
    if (!k) return;
    let g = this.ghosts.get(e.id);
    if (!g) {
      g = new THREE.Group();
      const geo = new THREE.OctahedronGeometry(0.55, 0);
      const mat = new THREE.MeshBasicMaterial({ color: 0xff5a5a, transparent: true, opacity: 0.55, wireframe: true });
      const m = new THREE.Mesh(geo, mat);
      m.position.y = 1.2;
      g.add(m);
      const label = this.createTextSprite('?', '#ff9a9a', 0.5);
      label.position.y = 2.2;
      g.add(label);
      this.ghostGroup.add(g);
      this.ghosts.set(e.id, g);
    }
    g.position.set(k.x, k.y || this.map.getHeightAt(k.x, k.z), k.z);
    const age = clamp((this.world.time - k.time) / 5, 0, 1);
    g.children[0].material.opacity = 0.65 * (1 - age * 0.6);
  }

  removeGhost(id) {
    const g = this.ghosts.get(id);
    if (!g) return;
    this.ghostGroup.remove(g);
    this.disposeObject(g);
    this.ghosts.delete(id);
  }

  syncVision() {
    this.visionGroup.visible = !!this.showVision;
    if (this.visionGroup.userData?.pathLines) {
      for (const ln of this.visionGroup.userData.pathLines) {
        this.visionGroup.remove(ln);
        ln.geometry?.dispose?.();
        ln.material?.dispose?.();
      }
    }
    this.visionGroup.userData.pathLines = [];
    if (!this.showVision) return;
    const seen = new Set();
    for (const e of this.world.queryTeam('player')) {
      const tr = e.get('transform');
      if (!tr || !e.alive || e.get('unit')?.dormant) continue;
      seen.add(e.id);
      const aw = activeWeapon(e);
      const hasSniper = aw?.def?.class === 'sniper' || aw?.def?.class === 'laserSniper';
      let v = this.visionViews.get(e.id);
      if (v && v.userData.sniper !== hasSniper) {
        this.visionGroup.remove(v);
        this.disposeObject(v);
        this.visionViews.delete(e.id);
        v = null;
      }
      if (!v) {
        v = new THREE.Group();
        v.userData.sniper = hasSniper;
        const layers = [
          { radius: 5, angle: 360, color: 0x7fe3ff, opacity: 0.08 },
          { radius: 150, angle: 140, color: 0x7dffb0, opacity: 0.05 },
          { radius: 400, angle: 60, color: 0xffd27a, opacity: 0.04 }
        ];
        if (hasSniper) layers.push({ radius: 1300, angle: 20, color: 0xff7a6a, opacity: 0.035 });
        for (const l of layers) {
          const half = l.angle * Math.PI / 360;
          const geo = new THREE.CircleGeometry(l.radius, 28, -Math.PI / 2 - half, half * 2);
          geo.rotateX(-Math.PI / 2);
          const mat = new THREE.MeshBasicMaterial({
            color: l.color, transparent: true, opacity: l.opacity,
            side: THREE.DoubleSide, depthWrite: false
          });
          const mesh = new THREE.Mesh(geo, mat);
          mesh.position.y = 0.12;
          v.add(mesh);
        }
        this.visionGroup.add(v);
        this.visionViews.set(e.id, v);
      }
      v.position.set(tr.x, tr.y, tr.z);
      v.rotation.y = tr.yaw;
      v.visible = true;
    }
    for (const [id, v] of this.visionViews) {
      if (!seen.has(id)) {
        this.visionGroup.remove(v);
        this.disposeObject(v);
        this.visionViews.delete(id);
      }
    }
    // 调试模式附带：所有单位实时预定路线（玩家青色 / 敌方红色）+ 路径终点标记。
    const lines = this.visionGroup.userData.pathLines;
    for (const e of this.world.entities.values()) {
      if (!e.alive) continue;
      const tr = e.get('transform');
      const ai = e.get('ai');
      if (!tr || !ai || e.get('unit')?.dormant) continue;
      const path = ai.path;
      if (!Array.isArray(path) || !path.length) continue;
      const startIdx = Math.max(0, Math.min(path.length - 1, ai.pathIndex || 0));
      const pts = [new THREE.Vector3(tr.x, (this.map.getHeightAt?.(tr.x, tr.z) ?? tr.y) + 0.4, tr.z)];
      for (let i = startIdx; i < path.length; i++) {
        const p = path[i];
        if (!p) continue;
        pts.push(new THREE.Vector3(p.x, (this.map.getHeightAt?.(p.x, p.z) ?? tr.y) + 0.4, p.z));
      }
      if (ai.moveTarget && Number.isFinite(ai.moveTarget.x)) {
        pts.push(new THREE.Vector3(ai.moveTarget.x, (this.map.getHeightAt?.(ai.moveTarget.x, ai.moveTarget.z) ?? tr.y) + 0.4, ai.moveTarget.z));
      }
      if (pts.length < 2) continue;
      const isPlayer = e.get('team')?.faction === 'player';
      const sleeping = !isPlayer && tierOf(e) === 'cold';
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const mat = new THREE.LineBasicMaterial({ color: isPlayer ? 0x35f0ff : (sleeping ? 0x777777 : 0xff5a4a), transparent: true, opacity: sleeping ? 0.3 : (ai.pathPartial ? 0.65 : 0.92), depthTest: false });
      const line = new THREE.Line(geo, mat);
      line.renderOrder = 20;
      this.visionGroup.add(line);
      lines.push(line);
    }
    // 调试模式附带：每个存活单位的胶囊底面圆环（玩家青色 / 敌方红色），方便核对碰撞体位置。
    for (const e of this.world.entities.values()) {
      if (!e.alive) continue;
      const u = e.get('unit');
      const tr = e.get('transform');
      if (!u || u.dormant || !tr) continue;
      const bp = bodyProfile(e);
      const r = bp.radius || 0.225;
      const isPlayer = e.get('team')?.faction === 'player';
      const pts = [];
      for (let k = 0; k <= 12; k++) {
        const a = (k / 12) * Math.PI * 2;
        pts.push(new THREE.Vector3(tr.x + Math.cos(a) * r, tr.y + 0.08, tr.z + Math.sin(a) * r));
      }
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const sleeping = !isPlayer && tierOf(e) === 'cold';
      const mat = new THREE.LineBasicMaterial({ color: isPlayer ? 0x7dffb0 : (sleeping ? 0x777777 : 0xff6a6a), transparent: true, opacity: sleeping ? 0.35 : 0.75, depthTest: false });
      const ring = new THREE.Line(geo, mat);
      ring.renderOrder = 20;
      this.visionGroup.add(ring);
      lines.push(ring);
    }
  }

  syncZones() {
    const seen = new Set();
    for (const e of this.world.entities.values()) {
      if (!e.alive) continue;
      const z = e.get('zone');
      const tr = e.get('transform');
      if (!z || !tr) continue;
      seen.add(e.id);
      let v = this.zoneViews.get(e.id);
      if (!v) {
        v = this.createZoneView(z, tr);
        this.zoneGroup.add(v.group);
        this.zoneViews.set(e.id, v);
      }
      const color = this.zoneColor(z);
      const baseY = z.baseY ?? tr.y;
      const topY = z.topY ?? tr.y;
      // 圆环抬到判定圆柱的上沿，柱体覆盖完整的竖直判定范围；平坦地形也能看出高度。
      const gateTop = baseY + (z.verticalRange ?? 8);
      const displayY = Math.max(topY + 0.8, gateTop);
      v.ring.material.color.set(color);
      v.disc.material.color.set(color);
      v.column.material.color.set(color);
      v.ring.material.opacity = z.active ? 0.72 : 0.28;
      v.disc.material.opacity = z.active ? 0.1 : 0.035;
      v.column.material.opacity = z.active ? 0.14 : 0.06;
      v.ring.position.set(tr.x, displayY + 0.14, tr.z);
      v.disc.position.set(tr.x, displayY + 0.08, tr.z);
      v.column.position.set(tr.x, (baseY + displayY) / 2, tr.z);
      v.column.scale.y = Math.max(0.6, displayY - baseY);
      const pulse = z.active ? 1 + Math.sin(this.time * 2.2) * 0.015 : 1;
      v.ring.scale.setScalar(pulse);
      v.label.position.set(tr.x, displayY + 8, tr.z);
      this.updateZoneLabel(v, z);
    }
    for (const [id, v] of this.zoneViews) {
      if (!seen.has(id)) {
        this.zoneGroup.remove(v.group);
        this.disposeObject(v.group);
        this.zoneViews.delete(id);
      }
    }
  }

  createZoneView(z, tr) {
    const group = new THREE.Group();
    const color = this.zoneColor(z);
    const ringGeo = new THREE.RingGeometry(z.radius - 0.9, z.radius, 64);
    ringGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.7, side: THREE.DoubleSide, depthWrite: false }));
    const discGeo = new THREE.CircleGeometry(z.radius, 48);
    discGeo.rotateX(-Math.PI / 2);
    const disc = new THREE.Mesh(discGeo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.08, side: THREE.DoubleSide, depthWrite: false }));
    const column = new THREE.Mesh(
      new THREE.CylinderGeometry(z.radius, z.radius, 1, 32, 1, true),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.07, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending })
    );
    const label = this.createTextSprite(z.label, '#ffffff', 0.9);
    group.add(ring, disc, column, label);
    return { group, ring, disc, column, label, lastText: '' };
  }

  zoneColor(z) {
    if (z.kind === 'extraction') return z.active ? 0x6dff9a : 0x667788;
    if (z.kind === 'recon') return 0x6ad4ff;
    if (z.kind === 'control') return z.owner === 'player' ? 0x6dff9a : z.owner === 'enemy' ? 0xff5a5a : 0xffcf5a;
    return 0x9aa0aa;
  }

  updateZoneLabel(v, z) {
    let text = z.label || z.kind;
    if (z.kind === 'control' && z.progress) text += ` ${Math.floor(z.progress)}s`;
    if (z.kind === 'extraction' && z.progress > 0) text += ` ${(z.progress * 100).toFixed(0)}%`;
    if (text === v.lastText) return;
    v.lastText = text;
    const s = this.createTextSprite(text, z.active ? '#eaffef' : '#aab0b8', 0.85);
    v.group.remove(v.label);
    this.disposeObject(v.label);
    v.label = s;
    v.group.add(s);
  }

  syncCrates() {
    const seen = new Set();
    for (const e of this.world.entities.values()) {
      if (!e.alive) continue;
      const loot = e.get('loot');
      const tr = e.get('transform');
      if (!loot || !tr) continue;
      seen.add(e.id);
      let v = this.crateViews.get(e.id);
      if (!v) {
        const kind = loot.kind || 'supply';
        const airdrop = kind === 'airdrop';
        const objective = kind === 'objective';
        const size = airdrop ? 1.35 : objective ? 1.1 : 1.0;
        const group = new THREE.Group();
        const box = new THREE.Mesh(
          new THREE.BoxGeometry(1.0 * size, 0.7 * size, 0.9 * size),
          new THREE.MeshLambertMaterial(airdrop
            ? { color: 0xb85a34, emissive: 0x5a1e0c, emissiveIntensity: 0.7 }
            : objective ? { color: 0x8a7a3c, emissive: 0x3a2e0a, emissiveIntensity: 0.55 }
              : { color: 0x8a7048, emissive: 0x2a1e0a, emissiveIntensity: 0.5 })
        );
        box.position.y = 0.45 * size * 0.7 + 0.15 * size;
        const ringGeo = new THREE.RingGeometry(0.8 * size, 1.0 * size, 24);
        ringGeo.rotateX(-Math.PI / 2);
        const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({
          color: airdrop ? 0xff8a5c : objective ? 0xa6ff8a : 0xffd06a,
          transparent: true, opacity: airdrop ? 0.75 : 0.55, side: THREE.DoubleSide, depthWrite: false
        }));
        ring.position.y = 0.06;
        const label = this.createTextSprite(airdrop ? '空投' : objective ? '任务物资' : '补给', airdrop ? '#ffb08a' : objective ? '#d8ffb0' : '#ffd98a', airdrop ? 0.68 : 0.55);
        label.position.y = (airdrop ? 2.25 : 1.8);
        group.add(box, ring, label);
        this.crateGroup.add(group);
        v = { group, box, ring, label, baseY: box.position.y, size, airdrop };
        this.crateViews.set(e.id, v);
      }
      v.group.position.set(tr.x, tr.y, tr.z);
      v.box.position.y = (v.baseY || 0.45) + Math.sin(this.time * (v.airdrop ? 3.2 : 2) + tr.x) * 0.06;
      v.ring.rotation.y = this.time * (v.airdrop ? 1.5 : 0.8);
      if (v.airdrop) v.group.scale.setScalar(1 + Math.sin(this.time * 3) * 0.025);
    }
    for (const [id, v] of this.crateViews) {
      if (!seen.has(id)) {
        this.crateGroup.remove(v.group);
        this.disposeObject(v.group);
        this.crateViews.delete(id);
      }
    }
  }

  syncEffects() {
    const seen = new Set();
    for (const e of this.world.effects) {
      seen.add(e.id);
      let v = this.effectViews.get(e.id);
      if (!v) {
        v = this.createEffectView(e);
        if (!v) continue;
        this.effectGroup.add(v.mesh);
        if (v.light) this.effectGroup.add(v.light);
        this.effectViews.set(e.id, v);
      }
      const t = clamp((e.t || 0) / Math.max(0.001, (e.t || 0) + e.life), 0, 1);
      if (e.kind === 'explosion') {
        const s = (e.radius || 8) * (0.25 + t * 0.9);
        v.mesh.scale.setScalar(s);
        v.mesh.material.opacity = Math.max(0, 0.7 * (1 - t));
        if (v.light) v.light.intensity = Math.max(0, (e.radius || 8) * 0.35 * (1 - t));
      } else if (e.kind === 'muzzle') {
        v.mesh.scale.setScalar(0.4 + t * 0.6);
        v.mesh.material.opacity = 1 - t;
      } else if (e.kind === 'blood') {
        v.mesh.scale.setScalar(0.3 + t * 0.8);
        v.mesh.material.opacity = 1 - t;
      } else if (e.kind === 'impact') {
        v.mesh.scale.setScalar(0.15 + t * 0.45);
        v.mesh.material.opacity = 1 - t;
      } else if (e.kind === 'fire') {
        v.mesh.scale.setScalar(1 + t * 0.3);
        v.mesh.material.opacity = 0.45 * (1 - t);
      }
    }
    for (const [id, v] of this.effectViews) {
      if (!seen.has(id)) {
        this.effectGroup.remove(v.mesh);
        if (v.light) this.effectGroup.remove(v.light);
        this.disposeObject(v.mesh);
        this.effectViews.delete(id);
      }
    }
  }

  createEffectView(e) {
    let mesh, light = null;
    if (e.kind === 'explosion') {
      mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: e.color || 0xffa04a, transparent: true, opacity: 0.65, depthWrite: false }));
      mesh.position.set(e.x, e.y, e.z);
      light = new THREE.PointLight(e.color || 0xffa04a, 20, 60, 2);
      light.position.set(e.x, e.y + 2, e.z);
    } else if (e.kind === 'fire') {
      mesh = new THREE.Mesh(new THREE.CylinderGeometry(e.radius || 3, e.radius || 3, 1.2, 20, 1, true), new THREE.MeshBasicMaterial({ color: 0xff6a2a, transparent: true, opacity: 0.4, side: THREE.DoubleSide, depthWrite: false }));
      mesh.position.set(e.x, e.y, e.z);
    } else {
      mesh = new THREE.Mesh(new THREE.SphereGeometry(0.5, 8, 6), new THREE.MeshBasicMaterial({ color: e.color || 0xffd27a, transparent: true, opacity: 1, depthWrite: false }));
      mesh.position.set(e.x, e.y, e.z);
    }
    return { mesh, light };
  }

  syncRays() {
    const seen = new Set();
    for (const r of this.world.activeRays) {
      seen.add(r.id);
      let v = this.rayViews.get(r.id);
      if (!v) {
        const geo = new THREE.CylinderGeometry(r.kind === 'laser' ? 0.06 : 0.035, r.kind === 'laser' ? 0.06 : 0.035, 1, 6);
        geo.rotateX(Math.PI / 2);
        const mat = new THREE.MeshBasicMaterial({ color: r.color || 0x8fd8ff, transparent: true, opacity: 0.9, depthWrite: false, blending: THREE.AdditiveBlending });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.renderOrder = 999;
        this.effectGroup.add(mesh);
        v = { mesh };
        this.rayViews.set(r.id, v);
      }
      const dx = r.x2 - r.x1, dy = r.y2 - r.y1, dz = r.z2 - r.z1;
      const len = Math.hypot(dx, dy, dz);
      v.mesh.position.set(r.x1 + dx * 0.5, r.y1 + dy * 0.5, r.z1 + dz * 0.5);
      v.mesh.scale.set(1, 1, Math.max(0.1, len));
      const dir = new THREE.Vector3(dx, dy, dz);
      if (dir.lengthSq() > 0.0001) {
        dir.normalize();
        v.mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
      }
      const elapsed = (performance.now() - r.startMs) / r.durationMs;
      v.mesh.material.opacity = Math.max(0, 1 - elapsed);
    }
    for (const [id, v] of this.rayViews) {
      if (!seen.has(id)) {
        this.effectGroup.remove(v.mesh);
        this.disposeObject(v.mesh);
        this.rayViews.delete(id);
      }
    }
  }

  syncProjectiles() {
    const seen = new Set();
    for (const p of this.world.projectiles) {
      seen.add(p.id);
      let v = this.projectileViews.get(p.id);
      if (!v) {
        const geo = p.kind === 'rocket' ? new THREE.CylinderGeometry(0.1, 0.14, 0.7, 6) : new THREE.SphereGeometry(0.18, 8, 6);
        if (p.kind === 'rocket') geo.rotateX(Math.PI / 2);
        const mat = new THREE.MeshBasicMaterial({ color: p.color || 0xffcf6a });
        const mesh = new THREE.Mesh(geo, mat);
        this.projectileGroup.add(mesh);
        v = { mesh };
        this.projectileViews.set(p.id, v);
      }
      v.mesh.position.set(p.x, p.y, p.z);
      if (p.kind === 'rocket') {
        const dir = new THREE.Vector3(p.vx, p.vy, p.vz).normalize();
        v.mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
      }
    }
    for (const [id, v] of this.projectileViews) {
      if (!seen.has(id)) {
        this.projectileGroup.remove(v.mesh);
        this.disposeObject(v.mesh);
        this.projectileViews.delete(id);
      }
    }
  }

  disposeObject(obj) {
    obj.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        if (Array.isArray(o.material)) o.material.forEach(m => m.dispose());
        else o.material.dispose();
      }
    });
  }

  worldToScreen(x, y, z) {
    const p = this.projectToRender(x, y, z);
    const l = this.layout || { scale: 1, dx: 0, dy: 0 };
    const rect = this.canvas.getBoundingClientRect();
    const px = l.dx + p.x * l.scale;
    const py = l.dy + p.y * l.scale;
    return {
      x: px * (rect.width / Math.max(1, this.canvas.width)),
      y: py * (rect.height / Math.max(1, this.canvas.height)),
      visible: p.visible
    };
  }

  screenToGround(clientX, clientY) {
    const r = this.clientToRender(clientX, clientY);
    if (r.x < 0 || r.y < 0 || r.x > this.renderSize.w || r.y > this.renderSize.h) return null;
    const nx = (r.x / this.renderSize.w) * 2 - 1;
    const ny = -(r.y / this.renderSize.h) * 2 + 1;
    const ray = new THREE.Raycaster();
    ray.setFromCamera({ x: nx, y: ny }, this.getCamera());
    if (this.terrain) {
      const hits = ray.intersectObject(this.terrain, false);
      if (hits.length) {
        const p = hits[0].point;
        return { x: p.x, z: p.z, y: this.map.getHeightAt(p.x, p.z) };
      }
    }
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const p = new THREE.Vector3();
    if (!ray.ray.intersectPlane(plane, p)) return null;
    return { x: p.x, z: p.z, y: this.map.getHeightAt(p.x, p.z) };
  }

  pickEntity(clientX, clientY, opts = {}) {
    const r = this.clientToRender(clientX, clientY);
    if (r.x < 0 || r.y < 0 || r.x > this.renderSize.w || r.y > this.renderSize.h) return null;
    const sx = r.x, sy = r.y;
    const rect = this.canvas.getBoundingClientRect();
    const dpr = this.canvas.width / Math.max(1, rect.width);
    const scale = this.layout?.scale || 1;
    // 阈值按 CSS 像素配置，换算到离屏渲染像素。
    let best = null, bestD = (opts.threshold || 34) * dpr / Math.max(0.0001, scale);
    for (const e of this.world.entities.values()) {
      if (!e.alive) {
        this.hideUnitView(e);
        this.removeGhost(e.id);
        continue;
      }
      const unit = e.get('unit');
      const tr = e.get('transform');
      if (!unit || !tr) continue;
      const isPlayer = e.get('team')?.faction === 'player';
      if (!isPlayer && !opts.includeEnemies) continue;
      const s = this.projectToRender(tr.x, tr.y + 1.1, tr.z);
      const d = Math.hypot(s.x - sx, s.y - sy);
      if (d < bestD) { bestD = d; best = e; }
    }
    return best;
  }

  focusOn(x, z) {
    this.rts.setTarget(x, z);
    this.orbit.setTarget(x, z, this.map.getHeightAt(x, z) + 2);
  }
}
