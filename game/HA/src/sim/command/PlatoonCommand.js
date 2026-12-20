import { issueMove, issueAttack, issueHold, issueCover, issueRetreat, issueSuppress } from './SquadCommand.js';

/** 多小队指令入口（保留给排级指挥 UI）。 */
export class PlatoonCommand {
  constructor(world) { this.world = world; }
  move(entities, x, z) { return issueMove(this.world, entities, x, z); }
  attackMove(entities, x, z) { return issueMove(this.world, entities, x, z, 'attackMove'); }
  attack(entities, id) { return issueAttack(this.world, entities, id); }
  hold(entities) { return issueHold(this.world, entities); }
  cover(entities) { return issueCover(this.world, entities); }
  suppress(entities, id) { return issueSuppress(this.world, entities, id); }
  retreat(entities) { return issueRetreat(this.world, entities); }
}
