import { expect, it } from 'vitest';
import { runStartPhases, StartPlan, type StartPhase } from '../src/util/startPhases.js';

it('derives the sequence before running work and awaits each prerequisite', async () => {
  const events: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const phases: StartPhase[] = [
    { name: 'listen', needs: ['recover'], run() { events.push('listen'); } },
    { name: 'recover', needs: ['construct'], async run() { events.push('recovering'); await held; events.push('recover'); } },
    { name: 'construct', needs: [], run() { events.push('construct'); } },
  ];
  const running = runStartPhases(new StartPlan().order(phases), undefined);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(events).toEqual(['construct', 'recovering']);
  } finally { release(); await running; }
  expect(events).toEqual(['construct', 'recovering', 'recover', 'listen']);
  const independent = { name: 'independent', needs: [], run() { events.push('independent'); } };
  for (const [broken, reason] of [
    [phases.filter(p => p.name !== 'recover'), /listen needs missing phase recover/],
    [[...phases.slice(0, 2), { ...phases[2]!, needs: ['listen'] }], /cycle: listen -> recover -> construct -> listen/],
    [[...phases, phases[0]!], /Duplicate startup phase: listen/],
  ] as const) {
    events.length = 0;
    expect(() => new StartPlan().order([independent, ...broken])).toThrow(reason);
    expect(events).toEqual([]);
  }
});
