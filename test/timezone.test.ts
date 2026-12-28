import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { agentTimeZone, machineTimeZone, validTimeZone, zoneIntlTakes } from '../src/orchestrator/schedules/timezone.js';
import { buildConfigCommands } from '../src/openclaw/configWriter.js';

/**
 * Agents live in a time zone (2026-10-07: with OpenClaw's userTimezone unset and
 * containers on UTC, every agent was four hours off for an owner in Toronto).
 */
describe('agent time zone', () => {
  it('takes HATCHABOT_TIMEZONE when it is a real zone, else the machine\'s', () => {
    expect(agentTimeZone({ HATCHABOT_TIMEZONE: 'America/Vancouver' })).toBe('America/Vancouver');
    expect(agentTimeZone({ HATCHABOT_TIMEZONE: 'Mars/Olympus' })).toBe(machineTimeZone());
    expect(agentTimeZone({ HATCHABOT_TIMEZONE: '$(rm -rf /)' })).toBe(machineTimeZone());
    expect(agentTimeZone({})).toBe(machineTimeZone());
    expect(validTimeZone('UTC')).toBe(true);
    expect(validTimeZone('Asia/Tokyo')).toBe(true);
    expect(validTimeZone('')).toBe(false);
  });

  it('gives a zone typed in other capitals as a container needs it, whose TZ is a file\'s name (HB-2198)', () => {
    const given = (typed: string) => agentTimeZone({ HATCHABOT_TIMEZONE: typed });
    for (const typed of ['america/toronto', 'AMERICA/TORONTO', 'America/toronto']) expect(given(typed)).toBe('America/Toronto');
    // Another name for a zone, typed as it is written, is not renamed to Intl's.
    for (const typed of ['Asia/Kolkata', 'Asia/Ho_Chi_Minh', 'Europe/Kyiv', 'US/Eastern', 'EST5EDT', 'UTC', 'America/Port-au-Prince']) expect(given(typed)).toBe(typed);
    // What a process with that TZ makes of 13:00 UTC in January, as OpenClaw does in its container: never 13:00.
    const hour = (TZ: string) => execFileSync(process.execPath, ['-p', 'new Date(Date.UTC(2027, 0, 11, 13)).getHours()'], { env: { TZ }, encoding: 'utf8' }).trim();
    for (const [typed, there] of [['america/toronto', '8'], ['asia/kolkata', '18'], ['ASIA/KOLKATA', '18'], ['Asia/Ho_chi_minh', '20'], ['America/Argentina/Buenos_aires', '10'], ['us/eastern', '8']] as const) {
      expect(hour(typed), typed).toBe('13'); // as it was given before
      expect(hour(given(typed)), typed).toBe(there);
    }
  });

  it('reads the current override each time and uses a supplied environment on its own', () => {
    try {
      vi.stubEnv('HATCHABOT_TIMEZONE', '  Asia/Tokyo ');
      expect(agentTimeZone()).toBe('Asia/Tokyo');
      expect(agentTimeZone({})).toBe(machineTimeZone());
      expect(agentTimeZone({ HATCHABOT_TIMEZONE: '  ' })).toBe(machineTimeZone());
      vi.stubEnv('HATCHABOT_TIMEZONE', 'UTC');
      expect(agentTimeZone()).toBe('UTC');
    } finally { vi.unstubAllEnvs(); }
  });

  it('uses the current machine zone on each call when the override is unset', () => {
    const options = Intl.DateTimeFormat().resolvedOptions();
    const machine = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions');
    try {
      for (const timeZone of ['Asia/Tokyo', 'America/Vancouver']) {
        machine.mockReturnValue({ ...options, timeZone });
        expect(agentTimeZone({})).toBe(timeZone);
      }
    } finally { machine.mockRestore(); }
  });

  it('takes a zone with digits in its name, and still no offset or path (audit, 2026-10-22)', () => {
    expect(validTimeZone('EST5EDT')).toBe(true);
    expect(validTimeZone('Etc/GMT+5')).toBe(true);
    expect(agentTimeZone({ HATCHABOT_TIMEZONE: 'CST6CDT' })).toBe('CST6CDT');
    for (const bad of ['+05:00', '../etc/passwd', '/UTC', '5EST', 'America/Toronto; x']) expect(validTimeZone(bad), bad).toBe(false);
  });

  it('a scheduled task\'s zone is any Intl takes, offsets too, trimmed as the gateway trims it (HB-1018)', () => {
    for (const ok of ['UTC', ' UTC', 'America/Toronto ', '+05:00', '-0800', 'Etc/GMT+5']) expect(zoneIntlTakes(ok), ok).toBe(true);
    for (const bad of ['', ' ', 'Mars/Olympus_Mons', '+25:00']) expect(zoneIntlTakes(bad), bad).toBe(false);
  });

  it('is written into the agent\'s OpenClaw config', () => {
    const cmds = buildConfigCommands({ agentId: 'a1', authMode: 'api-key', userTimezone: 'America/Toronto' } as never);
    const set = cmds.flatMap((c) => c.argv.join(' ').includes('userTimezone') ? [c.argv] : []);
    expect(set).toEqual([['config', 'set', 'agents.defaults.userTimezone', JSON.stringify('America/Toronto')]]);
    const none = buildConfigCommands({ agentId: 'a1', authMode: 'api-key' } as never);
    expect(none.some((c) => c.argv.join(' ').includes('userTimezone'))).toBe(false);
  });
});
