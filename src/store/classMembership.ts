import type Database from 'better-sqlite3';
import type { Agent, AgentClass, AIProfile } from '../domain/types.js';
import { effectiveModel } from '../domain/modelRefs.js';
import type { BudgetPauseRow } from './budgetStore.js';

interface MembershipStore {
  getAIProfile(id: string): AIProfile | undefined;
  openCheaperPause(id: string): BudgetPauseRow | undefined;
  getAgent(id: string): Agent | undefined;
  getAgentClass(id: string): AgentClass | undefined;
  setAgentClassIf(id: string, from: string | null, to: string | null): boolean;
  rawDb(): Database.Database;
  listAgentClasses(ownerId: string): AgentClass[];
  agentHolds(kind: 'class-detach'): { agentId: string; value: string }[];
  setAgentHold(id: string, kind: 'class-limits', classId: string): void;
  clearAgentHold(id: string, kind: 'class-detach', classId: string): boolean;
}

type ClassSettings = Pick<AgentClass, 'model' | 'aiProfileId' | 'image'>;

/** Only load the class settings after finding the owner's index entry, in the same read snapshot. */
export function ownedAgentClass(store: Pick<MembershipStore, 'rawDb' | 'getAgentClass'>, ownerId: string, id: string): AgentClass | undefined {
  const db = store.rawDb();
  return db.transaction(() => {
    const owned = db.prepare('SELECT 1 FROM agent_classes INDEXED BY agent_classes_owner_id WHERE owner_id = ? AND id = ?').get(ownerId, id);
    return owned ? store.getAgentClass(id) : undefined;
  })();
}

/** A budget's temporary cheaper model still follows the model the agent will return to. */
export function driftedFrom(store: Pick<MembershipStore, 'getAIProfile' | 'openCheaperPause'>, agent: Agent, cls: ClassSettings): boolean {
  if (cls.aiProfileId && cls.aiProfileId !== agent.aiProfileId || cls.image && cls.image !== agent.image) return true;
  const profile = cls.model && store.getAIProfile(agent.aiProfileId);
  if (!profile || effectiveModel(agent, profile) === cls.model) return false;
  const cheap = store.openCheaperPause(agent.id);
  return !(cheap && cheap.toModel === agent.model && cheap.fromModel === cls.model);
}

/** Called inside the transaction that clears this class's hold. */
export function detachDriftedMember(store: Pick<MembershipStore, 'getAgent' | 'getAIProfile' | 'openCheaperPause' | 'setAgentClassIf'>,
  agentId: string, classId: string, cls: AgentClass | undefined): boolean {
  const now = store.getAgent(agentId);
  return now?.classId === classId && now.state !== 'DELETED' && (!cls || driftedFrom(store, now, cls))
    && store.setAgentClassIf(agentId, classId, null);
}

/** Account cleanup keeps inherited limits on surviving members. Decide their holds in the deletion transaction first. */
export function forgetClassesOfOwner(store: MembershipStore, ownerId: string): number {
  const db = store.rawDb();
  return db.transaction(() => {
    const classes = new Map(store.listAgentClasses(ownerId).map(cls => [cls.id, cls]));
    for (const { agentId, value } of store.agentHolds('class-detach')) {
      const cls = classes.get(value);
      if (!cls) continue;
      if (detachDriftedMember(store, agentId, value, cls) && (cls.memoryCap || cls.swapAllowance)) {
        store.setAgentHold(agentId, 'class-limits', cls.id);
      }
      store.clearAgentHold(agentId, 'class-detach', value);
    }
    db.prepare(
      `UPDATE agents SET
         memory_cap = COALESCE(memory_cap, (SELECT c.memory_cap FROM agent_classes c WHERE c.id = agents.class_id)),
         swap_allowance = COALESCE(swap_allowance, (SELECT c.swap_allowance FROM agent_classes c WHERE c.id = agents.class_id)),
         class_id = NULL
       WHERE class_id IN (SELECT id FROM agent_classes WHERE owner_id = ?)`,
    ).run(ownerId);
    return db.prepare(`DELETE FROM agent_classes WHERE owner_id = ?`).run(ownerId).changes;
  })();
}
