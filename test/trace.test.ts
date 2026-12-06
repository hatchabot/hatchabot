import { describe, expect, it } from 'vitest';
import { createTrace } from '../src/orchestrator/coordination/trace.js';

/** The log and the agent's timeline (src/orchestrator/coordination/trace.ts, HB-1619). Every id is made up. */
describe('trace', () => {
  const world = (opts: { failing?: boolean } = {}) => {
    const logged: Array<[string, Record<string, unknown>]> = [];
    const timeline: Array<[string, string, Record<string, unknown>]> = [];
    const store = {
      recordEvent: (id: string, event: string, detail: Record<string, unknown>) => {
        if (opts.failing) throw new Error('the database is closing');
        timeline.push([id, event, detail]);
      },
    };
    return { logged, timeline, trace: createTrace({ store, info: (detail, event) => { logged.push([event, detail]); } }) };
  };

  it('logs every line, and puts it on the named agent\'s timeline', () => {
    const { logged, timeline, trace } = world();
    trace('recipe-box')('agent.started', { took: 3 });
    expect(logged).toEqual([['agent.started', { took: 3 }]]);
    expect(timeline).toEqual([['recipe-box', 'agent.started', { took: 3 }]]);
  });

  it('with no agent named, the one its detail carries; with neither, the log only', () => {
    const { logged, timeline, trace } = world();
    trace()('connection.token_ended', { agentId: 'garden-notes', email: 'someone@example.org' });
    trace()('runtime.pin_sweep_failed', { err: 'made up' });
    trace()('odd.line', { agentId: 42 });
    expect(logged.map(([e]) => e)).toEqual(['connection.token_ended', 'runtime.pin_sweep_failed', 'odd.line']);
    expect(timeline).toEqual([['garden-notes', 'connection.token_ended', { agentId: 'garden-notes', email: 'someone@example.org' }]]);
  });

  it('a timeline write that fails never breaks what it describes', () => {
    const { logged, trace } = world({ failing: true });
    expect(() => trace('recipe-box')('agent.stopped', {})).not.toThrow();
    expect(logged).toEqual([['agent.stopped', {}]]);
  });
});
