import type { PlannedAgentRow, PlannedAgentStore } from '../../store/plannedAgentStore.js';
import type { Store } from '../../store/store.js';
import { refused, said, type Answer } from '../consult/answers.js';
import { agentNamed, shortNameTaken } from '../coordination/agentName.js';

/** A planned agent, as the store lists it. */
export type PlannedAgent = PlannedAgentRow;

/**
 * What the service takes of the store: the plans' three operations
 * (`store.plannedAgents`, src/store/plannedAgentStore.ts) and, of Store, the
 * owner's agents, for a name one of them has already; nothing else
 * (test/plannedAgentStore.test.ts holds the type).
 */
export type PlansStore = { plannedAgents: Pick<PlannedAgentStore, 'listAgentTodos' | 'addAgentTodo' | 'deleteAgentTodo'> } & Pick<Store, 'listAgents'>;

/**
 * Planned agents (HB-0808 step 15, part C): a launchpad of agents its owner
 * means to create later, each a name and a note, per owner, at most 100.
 * No state of its own: the store's.
 */
export interface PlannedAgents {
  list(ownerId: string): PlannedAgent[];
  /** Plan one (a name not already an agent of the owner's, archived ones too). */
  add(ownerId: string, b: { name?: string | null; note?: string | null }): Answer<{ todo: PlannedAgent }>;
  /** Take one away: false when the owner has none of that id. */
  remove(ownerId: string, id: string): boolean;
}

export function createPlannedAgents(deps: { store: PlansStore }): PlannedAgents {
  const { store } = deps;
  const { plannedAgents: plans } = store;
  return {
    list: (ownerId) => plans.listAgentTodos(ownerId),
    add: (ownerId, b) => {
      const name = (b.name ?? '').trim().slice(0, 64);
      if (!name) return refused(400, 'Give the planned agent a name.');
      if (plans.listAgentTodos(ownerId).length >= 100) return refused(400, 'That is a lot of plans — create or remove some first.');
      // Yours already, archived ones too: said now, not a plan that can never be carried out (HB-0447).
      const taken = agentNamed(store, ownerId, name);
      if (taken) return refused(409, `You already have an agent called "${taken.name}"${taken.state === 'ARCHIVED' ? ' (archived)' : ''}. Plan another name.`);
      const short = shortNameTaken(store, ownerId, name);
      if (short) return refused(409, `${short} Plan another name.`);
      return said({ todo: plans.addAgentTodo(ownerId, name, (b.note ?? '').trim().slice(0, 500) || undefined) });
    },
    remove: (ownerId, id) => plans.deleteAgentTodo(ownerId, id),
  };
}
