import { pick, relativeDirName } from '../core/math.js';

export function bark(world, entity, kind, vars = {}, force = false) {
  if (!entity || !entity.alive) return;
  const b = entity.get('bark');
  if (!b) return;
  if (!force && world.time < (b.until || 0)) return;
  const type = entity.get('unit')?.type;
  const table = world.config.barks?.[type] || world.config.barks?.enemy;
  const lines = table?.[kind];
  if (!lines || !lines.length) return;
  let text = pick(world.rng, lines);
  const tr = entity.get('transform');
  const tgt = vars.target || '';
  let dir = vars.dir || '';
  if (!dir && vars.x !== undefined && tr) {
    dir = relativeDirName(tr.yaw, vars.x, vars.z, tr.x, tr.z);
  }
  text = text.replaceAll('{dir}', dir || '前方')
    .replaceAll('{n}', String(vars.n ?? '数'))
    .replaceAll('{target}', tgt || '目标');
  b.text = text;
  b.kind = kind;
  b.until = world.time + Math.max(2.6, Math.min(5.5, 1.2 + text.length * 0.12));
  const ai = entity.get('ai');
  if (ai) ai.lastBark[kind] = world.time;
  world.eventBus.emit('bark', { entity, text, color: b.color, kind, until: b.until });
}

export function canBark(world, entity, kind, cooldown = 6) {
  const ai = entity.get('ai');
  if (!ai) return false;
  return (world.time - (ai.lastBark[kind] || -999)) > cooldown;
}

export function barkIf(world, entity, kind, cooldown = 6, vars = {}) {
  if (canBark(world, entity, kind, cooldown)) bark(world, entity, kind, vars);
}
