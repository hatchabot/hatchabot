import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The nightly backup was set for 03:30, and in the countries on Eastern
 * European time (Finland, the Baltics, Ukraine, Romania, Bulgaria, Greece,
 * Cyprus) there is no 03:30 on the night the clocks go forward (HB-2197). systemd does
 * not move a time that does not exist: it passes over that day, `Persistent`
 * or not (`systemd-analyze calendar`, systemd 255: from Saturday 27 March 2027
 * the next run is Monday 29 March). No backup that night, and no word of it.
 */
describe('the nightly backup', () => {
  it('has an hour that every night of the year has, wherever the household lives', () => {
    const timer = readFileSync(new URL('../deploy/hatchabot-backup.timer', import.meta.url), 'utf8');
    const at = /^OnCalendar=\*-\*-\* (\d\d:\d\d):00$/m.exec(timer)![1]!;
    // A Mac's job has the same hour.
    const mac = /<key>Hour<\/key><integer>(\d+)<\/integer><key>Minute<\/key><integer>(\d+)<\/integer>/.exec(readFileSync(new URL('../scripts/launchd-plist.sh', import.meta.url), 'utf8'))!;
    expect(`${mac[1]!.padStart(2, '0')}:${mac[2]!.padStart(2, '0')}`).toBe(at);
    const skipped: string[] = [];
    for (const timeZone of Intl.supportedValuesOf('timeZone')) {
      const f = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' });
      const offset = (t: number) => { const m = /GMT(?:([+-])(\d\d):(\d\d))?$/.exec(f.format(t)); return m?.[1] ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000 : 0; };
      const WEEK = 7 * 86_400_000;
      for (let t = Date.UTC(2027, 0, 1), was = offset(t); t < Date.UTC(2028, 0, 1); t += WEEK) {
        const is = offset(t + WEEK);
        if (is > was) { // the clocks go forward in this week: the minute they do
          let lo = t, hi = t + WEEK;
          while (hi - lo > 60_000) { const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000; if (offset(mid) > was) hi = mid; else lo = mid; }
          const from = new Date(hi + was).toISOString(), to = new Date(hi + is).toISOString();
          if (at >= from.slice(11, 16) && at < to.slice(11, 16)) skipped.push(`${timeZone} ${from.slice(0, 10)}`);
        }
        was = is;
      }
    }
    expect(skipped).toEqual([]);
  });
});
