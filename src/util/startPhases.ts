export interface PhaseNeeds {
  readonly name: string;
  readonly needs: readonly string[];
}

/** A background handoff is complete as soon as its action returns. */
export interface StartPhase<Context = void> extends PhaseNeeds {
  run(context: Context): void | Promise<void>;
}

export function startPhase(name: string, needs: readonly string[], run: StartPhase['run']): StartPhase {
  return { name, needs, run };
}

/** Each scope may depend only on its own phases and the results available on entry.
 * Every scope, including templates run once per manager, shares one namespace. */
export class StartPlan {
  private readonly names: string[] = [];

  order<P extends PhaseNeeds>(phases: readonly P[], completed: readonly string[] = []): P[] {
    const available = new Map<string, P>();
    for (const phase of phases) {
      if (this.names.includes(phase.name)) throw new Error('Duplicate startup phase: ' + phase.name);
      this.names.push(phase.name);
      available.set(phase.name, phase);
    }
    const done = new Set(completed);
    const visiting = new Set<string>();
    const ordered: P[] = [];
    function visit(phase: P) {
      if (done.has(phase.name)) return;
      if (visiting.has(phase.name)) throw new Error('Startup phase cycle: ' + [...visiting, phase.name].join(' -> '));
      visiting.add(phase.name);
      for (const name of phase.needs) {
        if (done.has(name)) continue;
        const need = available.get(name);
        if (!need) throw new Error('Startup phase ' + phase.name + ' needs missing phase ' + name);
        visit(need);
      }
      visiting.delete(phase.name);
      done.add(phase.name);
      ordered.push(phase);
    }
    for (const phase of phases) visit(phase);
    return ordered;
  }
}

export async function runStartPhases<C>(ordered: readonly StartPhase<C>[], context: C, stopping = () => false): Promise<void> {
  for (const phase of ordered) {
    if (stopping()) break;
    const pending = phase.run(context);
    if (pending) await pending;
  }
}

/** Factories supply their synchronous actions as construction reaches them. Even
 * when factories arrive in reverse order, only actions whose needs finished run. */
export class FactoryStartup {
  readonly phases: readonly PhaseNeeds[];
  private readonly steps: Array<{ phase: PhaseNeeds; done: boolean; action?: () => void }>;

  constructor(plan: StartPlan, phases: readonly PhaseNeeds[]) {
    this.phases = plan.order(phases);
    this.steps = this.phases.map(phase => ({ phase, done: false }));
  }

  supply(phase: PhaseNeeds, action: () => void) {
    const supplied = this.steps.find(step => step.phase === phase);
    if (!supplied || supplied.done || supplied.action) throw new Error('Unexpected factory startup phase: ' + phase.name);
    supplied.action = action;
    for (const step of this.steps) {
      if (!step.action) continue;
      const ready = step.phase.needs.every(name => this.steps.some(producer => producer.phase.name === name && producer.done));
      if (ready) {
        step.action();
        step.done = true;
        step.action = undefined;
      }
    }
  }

  assertComplete() {
    const missing = this.steps.find(s => !s.done);
    if (missing) throw new Error('Factory did not supply startup phase: ' + missing.phase.name);
  }
}

/** A factory declares the actions and their needs together. An isolated caller
 * supplies the external prerequisites by constructing just this service. */
export function factoryPhases<C>(phases: Array<PhaseNeeds & { run(context: C): undefined }>) {
  function bind(startup: FactoryStartup | undefined, context: C) {
    if (!startup) {
      const local = phases.map(p => p.name);
      const external = phases.flatMap(p => p.needs.filter(name => !local.includes(name)));
      for (const p of new StartPlan().order(phases, external)) p.run(context);
      return;
    }
    for (const p of phases) startup.supply(p, () => p.run(context));
  }
  return { phases, bind };
}
