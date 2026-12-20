// DebugOverlay.js — 跳过已死 target 的 observation
import * as THREE from 'three';

export class DebugOverlay {
  constructor(world) {
    this.world = world;
    this.group = new THREE.Group();
    this.observationPoints = new Map();
    this.targetLines = new Map();
  }

  update() {
    this.syncObservations();
    this.syncTargetLines();
  }

  syncObservations() {
    const seen = new Set();
    for (const o of this.world.dataLine) {
      // 跳过 target 已死的 observation
      const targetEntity = this.world.entities.get(o.target);
      if (!targetEntity || !targetEntity.alive) continue;

      const key = o.source + '->' + o.target;
      seen.add(key);
      let obj = this.observationPoints.get(key);
      if (!obj) {
        const geo = new THREE.SphereGeometry(0.4, 6, 6);
        const mat = new THREE.MeshBasicMaterial({ color: 0xffff00 });
        obj = new THREE.Mesh(geo, mat);
        this.group.add(obj);
        this.observationPoints.set(key, obj);
      }
      obj.position.set(o.position.x, o.position.y + 2.0, o.position.z);
    }
    for (const [key, obj] of this.observationPoints) {
      if (!seen.has(key)) {
        this.group.remove(obj);
        obj.geometry.dispose();
        obj.material.dispose();
        this.observationPoints.delete(key);
      }
    }
  }

  syncTargetLines() {
    const seen = new Set();
    for (const e of this.world.entities.values()) {
      if (!e.alive) continue;
      const ai = e.get('ai');
      const transform = e.get('transform');
      if (!ai || !ai.targetId || !transform) continue;
      const target = this.world.entities.get(ai.targetId);
      if (!target || !target.alive) continue;
      const otransform = target.get('transform');
      if (!otransform) continue;

      seen.add(e.id);
      let line = this.targetLines.get(e.id);
      if (!line) {
        const geo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(), new THREE.Vector3()
        ]);
        const mat = new THREE.LineBasicMaterial({ color: 0xff00ff });
        line = new THREE.Line(geo, mat);
        this.group.add(line);
        this.targetLines.set(e.id, line);
      }
      const pos = line.geometry.attributes.position;
      pos.setXYZ(0, transform.x, transform.y + 2.0, transform.z);
      pos.setXYZ(1, otransform.x, otransform.y + 2.0, otransform.z);
      pos.needsUpdate = true;
    }
    for (const [id, line] of this.targetLines) {
      if (!seen.has(id)) {
        this.group.remove(line);
        line.geometry.dispose();
        line.material.dispose();
        this.targetLines.delete(id);
      }
    }
  }
}