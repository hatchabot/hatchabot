import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildConfigCommands } from '../src/openclaw/configWriter.js';
// @ts-expect-error a plain script module, no types
import { judgeSend, readBindings, telegramHealth, telegramTurn } from '../scripts/telegram-live-helpers.mjs';

const bind = (agentId: string, accountId: string, channel = 'telegram') => ({ agentId, match: { channel, accountId } });

describe("the telegram channel in a gateway's health", () => {
  it('is connected when the channel and its one account are configured, running and connected', () => {
    const h = telegramHealth({ channels: { telegram: { configured: true, running: true, accounts: [{ accountId: 'MealPlannerBot', configured: true, running: true, connected: true, lastInboundAt: 5, lastOutboundAt: 9 }] } } });
    expect(h).toMatchObject({ connected: true, error: '', lastInboundAt: 5, lastOutboundAt: 9 });
  });

  it('is not connected beside an account that is gone, though the current bot works (HB-1608)', () => {
    const h = telegramHealth({ channels: { telegram: {
      configured: false, running: false, lastError: 'not configured: unknown accountId "OldBot" in multi-bot setup',
      accounts: [{ accountId: 'OldBot', configured: false, tokenStatus: 'missing' }, { accountId: 'MealPlannerBot', configured: true, running: true, connected: true }],
    } } });
    expect(h.connected).toBe(false);
    expect(h.error).toContain('unknown accountId');
    expect(h.detail).toContain('2 account(s)');
  });

  it('is not connected while the bot is still starting, or when health names no telegram', () => {
    expect(telegramHealth({ channels: { telegram: { configured: true, running: true, accounts: [{ configured: true, running: true, connected: false }] } } }).connected).toBe(false);
    expect(telegramHealth({ channels: {} })).toMatchObject({ connected: false, detail: 'health names no telegram channel' });
    expect(telegramHealth(undefined).connected).toBe(false);
  });

  it('reads times given as dates too', () => {
    expect(telegramHealth({ channels: { telegram: { configured: true, running: true, connected: true, lastInboundAt: '2026-11-30T10:00:00Z' } } }).lastInboundAt).toBe(Date.parse('2026-11-30T10:00:00Z'));
  });
});

describe('the route bindings of an agent with a Telegram bot', () => {
  const config = (bindings: unknown[]) => ({ channels: { telegram: { accounts: { MealPlannerBot: {} } } }, bindings });

  it('passes when its account is routed to it, whatever the letters case', () => {
    expect(readBindings(config([bind('meal-planner', 'mealplannerbot')]), 'meal-planner')).toEqual({ ok: true, detail: '1 account(s), each routed to this agent' });
  });

  it('names an account with no route (its chats would go to the default agent), a route to a bot that is gone, and a route to another agent', () => {
    expect(readBindings(config([]), 'meal-planner').detail).toBe('1 account(s) with no route to this agent');
    expect(readBindings(config([bind('meal-planner', 'MealPlannerBot'), bind('meal-planner', 'OldBot')]), 'meal-planner').detail).toBe('1 route(s) to an account that is gone');
    expect(readBindings(config([bind('main', 'MealPlannerBot')]), 'meal-planner').detail).toBe('1 account(s) with no route to this agent; 1 route(s) of its account to another agent');
    expect(readBindings({ bindings: [] }, 'meal-planner')).toEqual({ ok: false, detail: 'the config has no Telegram account' });
  });

  it('leaves the other chat apps out', () => {
    expect(readBindings(config([bind('meal-planner', 'MealPlannerBot'), bind('meal-planner', 'default', 'discord')]), 'meal-planner').ok).toBe(true);
  });
});

describe('what a send through the gateway said', () => {
  it('is sent on a clean exit, and a failure says why', () => {
    expect(judgeSend({ code: 0, out: '{"ok":true,"messageId":"12"}' }, 'TestBot')).toEqual({ ok: true, detail: 'sent' });
    expect(judgeSend({ code: 1, out: 'Error: network unreachable' }, 'TestBot').detail).toBe('the send failed (exit 1): Error: network unreachable');
    expect(judgeSend({ code: 0, out: '{"ok":false,"error":"rate limited"}' }, 'TestBot').ok).toBe(false);
  });

  it('tells the owner to press Start when Telegram refuses a first message from a bot', () => {
    const r = judgeSend({ code: 1, out: "403: Forbidden: bot can't initiate conversation with a user" }, 'TestBot');
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('open @TestBot in Telegram and press Start once');
  });
});

describe('a route to a bot the agent no longer has (HB-1608)', () => {
  const base = { agentId: 'meal-planner', model: 'm', authMode: 'api-key' as const, provider: 'ollama' as const, gatewayToken: 'x' };
  const withBot = { ...base, telegram: { accountId: 'MealPlannerBot', botToken: 't', dmPolicy: 'pairing' as const, allowFrom: ['1'] } };
  const step = (patch: Parameters<typeof buildConfigCommands>[0]) => buildConfigCommands(patch).find((c) => c.rawShell?.includes('c.bindings.filter'));

  /** The step's own line on a made-up config in a temp folder, and whether its skipIf would skip it. */
  function run(patch: Parameters<typeof buildConfigCommands>[0], bindings: unknown[]) {
    const dir = mkdtempSync(join(tmpdir(), 'hb-stale-binding-'));
    try {
      const file = join(dir, 'openclaw.json');
      const c = { bindings, other: 'kept' };
      writeFileSync(file, JSON.stringify(c));
      const cmd = step(patch)!;
      // eslint-disable-next-line no-new-func
      const skipped = new Function('c', `return (${cmd.skipIf});`)(c) as boolean;
      const r = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${cmd.rawShell!.replaceAll('/home/node/.openclaw/openclaw.json', file)}\necho seed-continues`], { encoding: 'utf8', env: { PATH: `${join(process.execPath, '..')}:/usr/bin:/bin`, HOME: dir } });
      return { skipped, out: r.stdout, after: JSON.parse(readFileSync(file, 'utf8')) as { bindings: unknown[]; other: string } };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it('removes this agent\'s route to the old bot and keeps the current one, other apps and other agents', () => {
    const kept = [bind('meal-planner', 'mealplannerbot'), bind('meal-planner', 'default', 'discord'), bind('main', 'OldBot')];
    const r = run(withBot, [bind('meal-planner', 'OldBot'), ...kept]);
    expect(r.skipped).toBe(false);
    expect(r.out).toContain('seed-continues');
    expect(r.after).toEqual({ bindings: kept, other: 'kept' });
  });

  it('is skipped when nothing is stale, and removes every telegram route of an agent with no bot', () => {
    expect(run(withBot, [bind('meal-planner', 'MealPlannerBot')]).skipped).toBe(true);
    const none = run(base, [bind('meal-planner', 'OldBot'), bind('meal-planner', 'default', 'slack')]);
    expect(none.skipped).toBe(false);
    expect(none.after.bindings).toEqual([bind('meal-planner', 'default', 'slack')]);
  });

  it('comes before the bind of the current bot, and is left out when a name could not go into the line safely', () => {
    const cmds = buildConfigCommands(withBot);
    const at = cmds.findIndex((c) => c.rawShell?.includes('c.bindings.filter'));
    const bindAt = cmds.findIndex((c) => c.argv[0] === 'agents' && c.argv[1] === 'bind' && c.argv.includes('telegram:MealPlannerBot'));
    expect(at).toBeGreaterThan(-1);
    expect(bindAt).toBeGreaterThan(at);
    expect(step({ ...withBot, telegram: { ...withBot.telegram, accountId: `x"');process.exit(1)//` } })).toBeUndefined();
  });

  it('a config with no bindings, or none at all, lets the seed go on', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-stale-binding-'));
    try {
      const line = step(withBot)!.rawShell!.replaceAll('/home/node/.openclaw/openclaw.json', join(dir, 'missing.json'));
      const r = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${line}\necho seed-continues`], { encoding: 'utf8', env: { PATH: `${join(process.execPath, '..')}:/usr/bin:/bin`, HOME: dir } });
      expect(r.stdout).toContain('seed-continues');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// The first real run: the message arrived and was answered, and the test saw neither,
// reading health counters that are null and the sessions of another agent.
describe("a Telegram chat in the agent's own sessions", () => {
  const session = (over: Record<string, unknown> = {}) => ({ key: 'agent:fern:main', updatedAt: 2000, lastInteractionAt: 2000, status: 'done', outputTokens: 10, abortedLastRun: false,
    participants: [{ identity: { type: 'observation', pluginId: 'telegram', accountId: 'made_up_bot', id: '1' } }], ...over });
  it('sees a message that arrived and was answered since the prompt', () => {
    expect(telegramTurn({ sessions: [session()] }, 1000)).toMatchObject({ got: true, answered: true });
    expect(telegramTurn({ sessions: [session({ participants: [], runtimePolicySessionKey: 'agent:fern:telegram:made_up_bot:direct:1' })] }, 1000)).toMatchObject({ got: true, answered: true });
  });
  it('does not take an older chat, a chat from elsewhere, or no sessions for it', () => {
    expect(telegramTurn({ sessions: [session()] }, 3000)).toMatchObject({ got: false, answered: false });
    expect(telegramTurn({ sessions: [session({ participants: [] })] }, 1000)).toMatchObject({ got: false, answered: false });
    expect(telegramTurn({ sessions: [] }, 0)).toMatchObject({ got: false, answered: false });
    expect(telegramTurn(undefined, 0)).toMatchObject({ got: false, answered: false });
  });
  it.each([{ status: 'running' }, { outputTokens: 0 }, { abortedLastRun: true }])('sees a message that arrived but is not answered yet: %j', (over) => {
    expect(telegramTurn({ sessions: [session(over)] }, 1000)).toMatchObject({ got: true, answered: false });
  });
});
