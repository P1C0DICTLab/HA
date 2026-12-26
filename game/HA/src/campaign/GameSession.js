import { Simulation } from '../sim/Simulation.js';
import { medicalUpdate } from '../sim/systems/MedicalSystem.js';
import { activationUpdate } from '../sim/systems/ActivationSystem.js';
import { perceptionUpdate } from '../sim/systems/PerceptionSystem.js';
import { dataLineUpdate } from '../sim/systems/DataLineSystem.js';
import { commandUpdate } from '../sim/systems/CommandSystem.js';
import { commandQueueUpdate } from '../sim/command/SquadCommand.js';
import { movementUpdate } from '../sim/systems/MovementSystem.js';
import { combatUpdate } from '../sim/systems/CombatSystem.js';
import { projectileUpdate } from '../sim/systems/ProjectileSystem.js';
import { explosionUpdate } from '../sim/systems/ExplosionSystem.js';
import { missionUpdate } from '../sim/systems/MissionSystem.js';
import { effectsUpdate } from '../sim/systems/EffectsSystem.js';
import { perkUpdate } from '../sim/systems/PerkSystem.js';
import { buildMission } from './MissionBuilder.js';

export class GameSession {
  constructor({ data, mission, deployment, campaign }) {
    const built = buildMission(data, mission, deployment, campaign);
    this.world = built.world;
    this.map = built.map;
    this.session = built.session;
    this.playerUnits = built.playerUnits;
    this.world.session = this.session;
    this.world.sessionRef = this;
    this.session.facilities = { ...(campaign?.facilities || {}) };

    this.sim = new Simulation(this.world);
    this.sim.addSystem(medicalUpdate);
    this.sim.addSystem(activationUpdate);
    this.sim.addSystem(perceptionUpdate);
    this.sim.addSystem(dataLineUpdate);
    this.sim.addSystem(commandQueueUpdate);
    this.sim.addSystem(commandUpdate);
    this.sim.addSystem(perkUpdate);
    this.sim.addSystem(movementUpdate);
    this.sim.addSystem(combatUpdate);
    this.sim.addSystem(projectileUpdate);
    this.sim.addSystem(explosionUpdate);
    this.sim.addSystem(missionUpdate);
    this.sim.addSystem(effectsUpdate);
    this._acc = 0;
    this._step = 1 / (data.sim.tickRate || 40);
  }

  tick(dt) {
    if (this.session.status !== 'active') return;
    this._acc += Math.min(0.25, dt);
    let steps = 0;
    while (this._acc >= this._step && steps < 8) {
      this.sim.tick(this._step);
      this._acc -= this._step;
      steps++;
    }
    if (steps >= 8) this._acc = 0;
  }

  get mission() { return this.session.mission; }
  get environment() { return this.session.environment; }
  get objectives() { return this.session.objectives; }
  get deployment() { return this.session.deployment; }
  get elapsed() { return this.session.elapsed; }
  get threat() { return this.session.threat; }
  get extractionUnlocked() { return this.session.extractionUnlocked; }
  get insertionPoint() { return this.session.insertionPoint; }
  get extractionPoint() { return this.session.extractionPoint; }
  get status() { return this.session.status; }
  get crates() { return this.session.crates; }
  get extracted() { return this.session.extracted; }
  get deadRosterIds() { return this.session.deadRosterIds; }
  get kills() { return this.session.kills; }
  get extractionZoneId() { return this.session.extractionZoneId; }
  get result() { return this.session.result; }
  get ended() { return this.session.status !== 'active'; }
  get reserve() { return this.session.reserve || []; }
  get pods() { return this.session.pods || []; }
  get pointWarnings() { return this.session.pointWarnings || []; }
  get awaitingDrop() { return !!this.session.awaitingDrop; }
  get drop() { return this.session.drop || null; }
  get extractionSites() { return this.session.extractionSites || []; }
}
