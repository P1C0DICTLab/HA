// RenderAdapter.js — 共享 WebGLRenderer
import * as THREE from 'three';
import { RtsRenderer } from './RtsRenderer.js';
import { Renderer3D } from './Renderer3D.js';

export class RenderAdapter {
  constructor(canvas, world, assets = {}) {
    this.canvas = canvas;
    this.world = world;
    this.assets = assets;
    this.mode = '2.5D';

    this.webgl = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.webgl.setPixelRatio(window.devicePixelRatio);

    this.rts = new RtsRenderer(this.webgl, world, assets);
    this.d3 = new Renderer3D(this.webgl, world, assets);
    this.d3.controls.setEnabled(false);

    this.resize(canvas.clientWidth, canvas.clientHeight);
  }

  setMode(mode) {
    this.mode = mode;
    this.d3.controls.setEnabled(mode === '3D');
  }

  resize(w, h) {
    this.webgl.setSize(w, h, false);
    this.rts.resize(w, h);
    this.d3.resize(w, h);
  }

  get active() { return this.mode === '2.5D' ? this.rts : this.d3; }

  render() {
    const a = this.active;
    a.prepare();
    this.webgl.render(a.scene, a.getCamera());
  }

  screenToGround(clientX, clientY) {
    if (this.mode !== '2.5D') return null;
    return this.rts.screenToGround(clientX, clientY);
  }

  worldToScreen(x, y, z) {
    if (this.mode !== '2.5D') return null;
    return this.rts.worldToScreen(x, y, z);
  }
}