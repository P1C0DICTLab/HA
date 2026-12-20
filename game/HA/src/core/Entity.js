// Entity.js — 轻量组件容器
export class Entity {
  constructor(id) {
    this.id = id;
    this.alive = true;
    this.components = {};
  }
  add(type, data) { this.components[type] = data; return this; }
  get(type) { return this.components[type]; }
  has(type) { return type in this.components; }
  remove(type) { delete this.components[type]; }
}