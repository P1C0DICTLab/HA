/** 轻量组件容器。组件均为普通对象，便于序列化与调试。 */
export class Entity {
  constructor(id, world = null) {
    this.id = id;
    this.world = world;
    this.alive = true;
    this.components = {};
    this.createdAt = 0;
  }
  add(type, data) { this.components[type] = data; return this; }
  get(type) { return this.components[type]; }
  has(type) { return type in this.components; }
  remove(type) { delete this.components[type]; }
  teamFaction() { return this.components.team?.faction || null; }
  isPlayer() { return this.components.team?.faction === 'player'; }
  pos() { return this.components.transform || null; }
}
