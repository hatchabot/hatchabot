import { createAgentSettings } from '../orchestrator/lifecycle/agentSettings.js';
import { createMachines } from '../orchestrator/machines/machines.js';
import { createConnectionsAndAccess } from '../orchestrator/google/connectionsAndAccess.js';
import { createBackups, snapshotStartup } from '../orchestrator/backups/backups.js';
import { googleStartup } from '../orchestrator/google/connectionVault.js';
import { classStartup } from '../orchestrator/lifecycle/classChanges.js';
import { imageStartup } from '../orchestrator/machines/runtimeImages.js';
import { FactoryStartup, StartPlan, type PhaseNeeds } from '../util/startPhases.js';

const declarations = {
  createAgentSettings: classStartup,
  createBackups: snapshotStartup,
  createMachines: imageStartup,
  createConnectionsAndAccess: googleStartup,
};

export function routeFactoryBindings(startup: FactoryStartup) {
  function bind<D, A extends unknown[], R>(group: { phases: readonly PhaseNeeds[] }, create: (deps: D, ...args: A) => R) {
    const build = (deps: D, ...args: A) => create({ ...deps, factoryStartup: startup }, ...args);
    return Object.assign(build, { phases: group.phases });
  }
  return {
    createAgentSettings: bind(classStartup, createAgentSettings),
    createBackups: bind(snapshotStartup, createBackups),
    createMachines: bind(imageStartup, createMachines),
    createConnectionsAndAccess: bind(googleStartup, createConnectionsAndAccess),
  };
}

/** Check the actual constructors that routes will call, before any recovery write. */
export function routeFactoryStartup(plan = new StartPlan(), bind = routeFactoryBindings) {
  const startup = new FactoryStartup(plan, Object.values(declarations).flatMap<PhaseNeeds>(group => group.phases));
  const factories = bind(startup);
  for (const key of Object.keys(declarations) as Array<keyof typeof declarations>) {
    if (factories[key]?.phases !== declarations[key].phases) throw new Error('Missing factory binding: ' + key);
  }
  return { ...factories, phases: startup.phases, assertComplete: () => startup.assertComplete() };
}
