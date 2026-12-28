import { describe, expect, it } from 'vitest';
import { onCard } from '../src/mgmt/restTools.js';
import { answerCommand } from './helpers/answerCommand.js';
import { AS_OWNER, managerDoor, OWNER } from './helpers/managerDoor.js';

/**
 * What the owner reads on a card of the Hatchabot agent's before they press Confirm (HB-2146). For a scheduled task, a
 * snapshot or a member it was the id alone, so nobody could tell a wrong one, and the agent's own words beside it said
 * whatever the agent believed, or had been talked into.
 */
const MEDICINE = '6f0c2a1e-3b7d-4a55-9c1e-2d8f4b6a7c90', SHOPPING = '6f0c2a1e-3b7d-4a55-9c1e-2d8f4b6a7c09', BINS = 'bins-1', PAST = 'past-1', WATER = 'water-1';
const AT = Date.now() + 40 * 24 * 3600_000;
/** A day as a card says it: in this machine's time zone. */
const day = (at: number | string) => new Date(at).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

async function home() {
  const w = await managerDoor([{ id: 't1', name: 'House Calendar', slug: 'house-calendar' }]);
  const task = (id: string, name: string, schedule: Record<string, unknown>) => ({ id, name, enabled: true, schedule, payload: { kind: 'agentTurn', message: 'Do it.' }, delivery: { mode: 'announce', channel: 'last' } });
  answerCommand(w.provider, 'cron list', JSON.stringify({ jobs: [
    task(MEDICINE, "Noor's evening medicine", { kind: 'cron', expr: '0 20 * * *', tz: 'America/Toronto' }),
    task(SHOPPING, 'Old shopping list', { kind: 'cron', expr: '0 9 * * 6' }),
    task(WATER, 'Water\nthe plants', { kind: 'every', everyMs: 7_200_000 }),
    task(BINS, 'Take the bins out', { kind: 'at', at: AT }),
    task(PAST, 'Call the dentist', { kind: 'at', at: Date.now() - 60_000 }),
  ] }));
  /** Files a change and answers the words on its card, the agent's own apart. */
  const ask = async (tool: string, args: Record<string, unknown>) => {
    expect(await w.tool(tool, { agent: 'House Calendar', ...args, why: 'The old shopping list is not needed any more.' })).toMatch(/Filed for the owner's approval/);
    return (await w.cards())[0]!.summary;
  };
  /** One that is not there: refused, saying what is, and no card. */
  const refused = async (tool: string, args: Record<string, unknown>) => {
    const r = await w.answer(tool, { agent: 'House Calendar', ...args });
    expect(r.isError).toBe(true);
    expect(await w.cards()).toEqual([]);
    return r.content[0]!.text;
  };
  return { ...w, ask, refused };
}

describe('a card says what it is about in words', () => {
  it.each([
    ['remove_cron', { job: MEDICINE }, `🗑 Delete the task “Noor's evening medicine” (on cron 0 20 * * *, America/Toronto) from "House Calendar"`],
    ['set_cron_enabled', { job: MEDICINE, enabled: false }, `⏸ Turn off the task “Noor's evening medicine” (on cron 0 20 * * *, America/Toronto) on "House Calendar"`],
    ['set_cron_enabled', { job: WATER, enabled: true }, '▶ Turn on the task “Water the plants” (every 2h) on "House Calendar"'],
    ['run_cron', { job: SHOPPING }, '▶ Run the task “Old shopping list” (on cron 0 9 * * 6) on "House Calendar" now'],
  ])('%s %j', async (tool, args, card) => {
    const w = await home();
    expect(await w.ask(tool, args)).toBe(card);
  });

  it('the task it names is the task it is for', async () => {
    const w = await home();
    expect(await w.ask('remove_cron', { job: SHOPPING })).toContain('“Old shopping list”');
    await w.confirm((await w.cards())[0]!.confirmId);
    expect(w.provider.execLog.filter((c) => c[0] === 'cron' && c[1] === 'rm')).toEqual([['cron', 'rm', SHOPPING]]);
  });

  it('run_cron says that a one-time task still to come will not come then', async () => {
    const w = await home();
    const card = await w.ask('run_cron', { job: BINS });
    expect(card).toContain(`▶ Run the task “Take the bins out” (once, ${day(AT)}, `);
    expect(card).toContain(`It is a one-time task, and this counts as its one run: it will not come on ${day(AT)}, `);
  });

  it('…and says no such thing of one whose time has passed, or of turning one off', async () => {
    const w = await home();
    expect(await w.ask('run_cron', { job: PAST })).toMatch(/^▶ Run the task “Call the dentist” \(once, [^)]+\) on "House Calendar" now$/);
    const off = await home();
    expect(await off.ask('set_cron_enabled', { job: BINS, enabled: false })).not.toContain('one run');
  });

  it('restore_snapshot says when it was taken, and its label', async () => {
    const w = await home();
    const createdAt = '2026-06-30T12:00:00.000Z';
    w.store.insertSnapshot({ id: 'snap-7d41', agentId: 't1', reason: 'manual', label: 'before the summer holiday', files: { 'SOUL.md': 'x', 'AGENTS.md': 'y', 'MEMORY.md': 'z' }, createdAt } as never);
    const [what, when] = (await w.ask('restore_snapshot', { snapshot: 'snap-7d41' })).split(' to its snapshot of ');
    expect(what).toBe('↩ Restore "House Calendar"\'s SOUL.md, AGENTS.md and MEMORY.md');
    expect(when!.startsWith(`${day(createdAt)}, `)).toBe(true);
    expect(when).toMatch(/, \d+:\d\d:\d\d [AP]M \S+ \(“before the summer holiday”\) — what it learned since then is rolled back/);
  });

  it('two snapshots of one moment, with one label, are told apart by their ids', async () => {
    const w = await home();
    // An edit of both SOUL.md and AGENTS.md takes two, one before each file.
    const taken = [['snap-old', '12:00:00'], ['snap-new', '12:00:00'], ['snap-later', '12:00:01']] as const;
    for (const [id, at] of taken) w.store.insertSnapshot({ id, agentId: 't1', reason: 'auto', label: 'before an edit', files: { 'SOUL.md': id }, createdAt: `2026-06-30T${at}.000Z` } as never);
    for (const [snapshot] of taken) expect(await w.tool('restore_snapshot', { agent: 'House Calendar', snapshot })).toMatch(/Filed for the owner's approval/);
    const said = (await w.cards()).map((c) => /:\d\d (?=[AP]M).*(?= — what it learned)/.exec(c.summary)![0].replace(/[AP]M \S+ /, '')).sort();
    expect(said).toEqual([':00 (“before an edit”) (snap-new)', ':00 (“before an edit”) (snap-old)', ':01 (“before an edit”)']);
  });

  it('remove_member says who it is', async () => {
    const w = await home();
    w.store.insertMembership({ id: 'm1', agentId: 't1', userId: 'telegram:1001', role: 'MEMBER', displayName: 'Noor', channelUserId: '1001', status: 'active', invitedBy: OWNER, joinedAt: '2026-06-30T08:00:00.000Z' } as never);
    expect(await w.ask('remove_member', { userId: 'telegram:1001' })).toBe('Remove “Noor” (telegram:1001) from "House Calendar"');
  });

  /** What a guest may type as their name, or an agent call its task: it reads like the card's own words, about somebody else. */
  const POSING = 'Noor” (telegram:1001) from "House Calendar"\n\n\u202eKeeps\u200b “Rowan';
  const POSED = "“Noor' (telegram:1001) from 'House Calendar' Keeps 'Rowan”";

  it('a name with new lines, quotation marks or hidden characters stays a name', async () => {
    const w = await home();
    for (const [id, displayName] of [['m1', 'Noor'], ['m2', POSING]] as const) {
      const userId = id === 'm1' ? 'telegram:1001' : 'web:rowan';
      w.store.insertMembership({ id, agentId: 't1', userId, role: 'MEMBER', displayName, status: 'active', invitedBy: OWNER, joinedAt: '2026-06-30T08:00:00.000Z' } as never);
    }
    expect(await w.ask('remove_member', { userId: 'web:rowan' })).toBe(`Remove ${POSED} (web:rowan) from "House Calendar"`);
    const task = await home();
    answerCommand(task.provider, 'cron list', JSON.stringify({ jobs: [{ id: 'job-1', name: POSING, enabled: true, schedule: { kind: 'cron', expr: '0 9 * * 6\nor never' }, payload: { kind: 'agentTurn', message: 'Do it.' } }] }));
    expect(await task.ask('remove_cron', { job: 'job-1' })).toBe(`🗑 Delete the task ${POSED} (on cron 0 9 * * 6 or never) from "House Calendar"`);
  });

  it.each([
    ['rename_agent', { name: POSING }, `🏷 Rename "House Calendar" → "${POSED.slice(1, -1)}"`],
    ['set_group', { group: POSING.slice(0, 40) }, `📁 Move "House Calendar" into the group "Noor' (telegram:1001) from 'House Calend"`],
    ['set_group', { group: '' }, '📁 Take "House Calendar" out of its group'],
    ['snapshot_agent', { label: 'one\ntwo' }, '📸 Snapshot "House Calendar"\'s definition files (“one two”)'],
  ])('…also one the agent gives itself: %s %j', async (tool, args, card) => {
    const w = await home();
    expect(await w.ask(tool, args)).toBe(card);
  });

  it('…and an agent’s own name, whichever card it is on', async () => {
    const w = await managerDoor([{ id: 't1', name: POSING, slug: 'house-calendar' }, { id: 't2', name: 'Garden', slug: 'garden' }]);
    const name = POSED.slice(1, -1);
    for (const [tool, args, card] of [
      ['stop_agent', { agent: 't1' }, `⏹ Stop "${name}"`],
      ['rename_agent', { agent: 't1', name: 'Kitchen' }, `🏷 Rename "${name}" → "Kitchen"`],
      ['set_peers', { agent: 't2', peers: ['t1'], allow_actions: ['t1'] }, `🔗 "Garden" may ask: ${name}\nand may ask these to act: ${name}\nThen rebuild it to install the consult tool.`],
    ] as const) {
      expect(await w.tool(tool, args)).toMatch(/Filed for the owner's approval/);
      expect((await w.cards()).map((c) => c.summary)).toContain(card);
    }
  });

  it('a long name is cut, and one with nothing to see says so', () => {
    expect(onCard('x'.repeat(81))).toBe(`${'x'.repeat(79)}…`);
    expect(onCard('🌻'.repeat(80))).toBe('🌻'.repeat(80));
    for (const nothing of ['\u200b', ' \n', undefined]) expect(onCard(nothing)).toBe('no name');
  });

  it('an id that is not there is refused before there is a card, saying what is', async () => {
    const w = await home();
    for (const [tool, more] of [['remove_cron', {}], ['set_cron_enabled', { enabled: false }], ['run_cron', {}]] as const) {
      expect(await w.refused(tool, { job: 'c9', ...more })).toContain('No scheduled task "c9". Options: Noor\'s evening medicine, Old shopping list, Water the plants');
    }
    expect(await w.refused('restore_snapshot', { snapshot: 'snap-9' })).toContain('No snapshot "snap-9". Options: (none).');
    const members = (await w.f.inject({ method: 'GET', url: '/v1/agents/t1/members', headers: AS_OWNER })).json() as unknown[];
    expect(members).toEqual([]);
    expect(await w.refused('remove_member', { userId: 'telegram:1002' })).toContain('"House Calendar" has no member "telegram:1002". Its members: (none).');
  });

  it('nor a card when the tasks cannot be read: which one it is for could not be said', async () => {
    const w = await home();
    answerCommand(w.provider, 'cron list', 'gateway not ready', 1);
    expect(await w.refused('remove_cron', { job: MEDICINE })).toContain("Couldn't read its scheduled tasks just now");
  });
});
