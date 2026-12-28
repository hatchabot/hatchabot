import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pageMarkup } from './helpers/pageMarkup.js';
import { drillDay } from '../src/orchestrator/backups/drills.js';

/**
 * The days and times the page shows are the household's own, and say which
 * day they mean (HB-2196). An ISO stamp cut to its date is UTC's day: a
 * restore drill at 05:10 in Sydney was dated the day before the backup it
 * checked; a drill's day is the server's to say. And a task's next run a month away was only "next Fri". The page's
 * own functions (web/app/), run as they are in that zone.
 */
const source = (file: string, name: string): string => {
  const text = readFileSync(new URL(`../web/app/${file}`, import.meta.url), 'utf8');
  const m = new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm').exec(text) ?? new RegExp(`^const ${name} = [^\\n]*$`, 'm').exec(text);
  if (!m) throw new Error(`no ${name} in web/app/${file}`);
  return m[0];
};
const day = source('core.js', 'localDay');
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('a day the page shows', () => {
  it('is the day it was here, east and west of UTC, and nothing for no moment', () => {
    const localDay = vm.runInNewContext(`${day}; localDay`) as (iso: unknown) => string;
    vi.stubEnv('TZ', 'Australia/Sydney');
    expect(localDay('2026-12-27T18:10:00.000Z')).toBe('2026-12-28');
    vi.stubEnv('TZ', 'America/New_York');
    expect(localDay('2026-12-28T01:30:00.000Z')).toBe('2026-12-27');
    expect(localDay('2026-10-05T09:20:00.000Z')).toBe('2026-10-05'); // two figures each (Chrome's Swedish date has one)
    for (const none of [undefined, null, '', 'soon']) expect(localDay(none)).toBe('');
  });

  it('no page file cuts a stamp of the server\'s to its first ten letters', () => {
    const dir = new URL('../web/app/', import.meta.url);
    const cut = readdirSync(dir).filter((f) => f.endsWith('.js')).flatMap((f) =>
      [...readFileSync(new URL(f, dir), 'utf8').matchAll(/[\w.()]+\.slice\(0, ?10\)/g)].map((m) => `${f} ${m[0]}`));
    // Docker's own time for an image is local already, and Brave's month is counted in UTC days.
    expect(cut.sort()).toEqual(['images.js t.createdAt.slice(0, 10)', 'keys.js 1).toISOString().slice(0, 10)', 'keys.js Date().toISOString().slice(0, 10)', 'keys.js d.slice(0, 10)']);
  });

  // The server's clock names a backup and starts the drills (from 05 to 07), so the server says the day a drill was,
  // and a page open in another zone shows that one: by its own clock it was often the day before.
  it.each([
    ['Australia/Sydney', 'Australia/Sydney', '2026-12-28T05:10:00+11:00'],
    ['UTC', 'America/Los_Angeles', '2026-12-28T05:10:00Z'],
    ['America/Los_Angeles', 'Asia/Tokyo', '2026-12-28T18:10:00-08:00'],
  ])('dates a restore drill like the backup it checked: a server in %s, a page in %s', async (server, browser, ended) => {
    vi.stubEnv('TZ', server);
    const at = new Date(ended).toISOString();
    const drill = { at, day: drillDay({ startedAt: at, finishedAt: at }), set: '2026-12-28', passed: true };
    vi.stubEnv('TZ', browser);
    const { html } = pageMarkup();
    const els: Record<string, { style: Record<string, string>; textContent: string; innerHTML: unknown; disabled?: boolean }> = {};
    const $ = (id: string) => (els[id] ??= { style: {}, textContent: '', innerHTML: '' });
    const answer = {
      drill: { every: 'weekly', hours: { from: 5, to: 7 }, run: { status: 'idle' }, last: { ...drill, checked: 3, restored: 3, failed: 0, database: 'ok', key: 'ok' } },
      agents: [{ agentId: 'a1', name: 'Homework Helper', status: 'ready', line: '', latestUsable: { date: '2026-12-28', ageDays: 0 }, leftOut: { count: 0, of: 1 }, drill }],
    };
    const page = vm.createContext({ $, html, RECOVERY_BAD: [], bkDrillTimer: null, setTimeout, clearTimeout, v2LoadReadiness: async () => answer });
    vm.runInContext([source('backups.js', 'renderDrillRun'), source('backups.js', 'loadReadiness')].join('\n'), page);
    await (page as unknown as { loadReadiness(): Promise<void> }).loadReadiness();
    expect(els.bkDrill!.textContent).toContain('Last drill 2026-12-28 on the 2026-12-28 backup: passed');
    expect(String(els.bkReady!.innerHTML).replace(/\s+/g, ' ')).toContain('>2026-12-28 passed</td>');
  });
});

describe('a task\'s next run', () => {
  const next = (now: string, at: string): string => {
    vi.stubEnv('TZ', 'America/New_York');
    vi.useFakeTimers({ now: Date.parse(now), toFake: ['Date'] });
    const { html } = pageMarkup();
    const page = vm.createContext({ html, Date });
    vm.runInContext([source('core.js', 'ago'), source('core.js', 'clock'), source('panels.js', 'cronRunLine')].join('\n'), page);
    return String((page as unknown as { cronRunLine(c: unknown): unknown }).cronRunLine({ enabled: true, nextRunAtMs: Date.parse(at) })).replace(/\s+/g, ' ');
  };
  it('six days away or more says its date', () => {
    // "0 9 1 * *", asked on the 2nd of December: the 1st of January is a Friday, and so is the 4th of December.
    expect(next('2026-12-02T10:00:00-05:00', '2027-01-01T09:00:00-05:00')).toMatch(/next Fri, Jan 1, 9:00.AM/);
    expect(next('2026-12-02T10:00:00-05:00', '2026-12-08T10:00:00-05:00')).toMatch(/next Tue, Dec 8, 10:00.AM/);
  });
  it('sooner says the weekday and the hour, as before', () => {
    expect(next('2026-12-02T10:00:00-05:00', '2026-12-08T09:59:00-05:00')).toMatch(/next Tue 9:59.AM/);
  });
});
