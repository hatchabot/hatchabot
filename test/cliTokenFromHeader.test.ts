import { expect, it } from 'vitest';
import { cliTokenFromHeader } from '../src/api/principal.js';
import { cpuMs } from './helpers/cpuTime.js';

it('selects CLI tokens only under the Bearer scheme and preserves the token text', () => {
  expect(cliTokenFromHeader('Bearer hatchabot_')).toBe('hatchabot_');
  expect(cliTokenFromHeader('bEaReR\t \tagentclaw_example \t')).toBe('agentclaw_example \t');
  expect(cliTokenFromHeader('Bearer hatchabot_two words')).toBe('hatchabot_two words');
  for (const header of [
    undefined, '', 'Bearer', 'Bearer \t', 'Basic hatchabot_example', 'Bearerhatchabot_example',
    ' Bearer hatchabot_example', 'Bearer\u00a0hatchabot_example', 'Bearer other', 'Bearer HATCHABOT_example',
  ]) {
    expect(cliTokenFromHeader(header)).toBeUndefined();
  }
  for (const separator of ['\r', '\n', '\u2028', '\u2029']) {
    expect(cliTokenFromHeader('Bearer hatchabot_example' + separator)).toBeUndefined();
  }
});

it('reads a 16 KiB authorization field in under 50 ms of CPU time, ordinary or worst case', () => {
  const token = 'hatchabot_example'.padEnd(16 * 1024 - 'Bearer '.length, 'x');
  expect(cliTokenFromHeader('Bearer ' + token)).toBe(token);
  expect(cpuMs(() => cliTokenFromHeader('Bearer ' + token), 50)).toBeLessThan(50);
  // A long run of separators the match then fails after: quadratic for /^Bearer[ \t]+(.*)$/i (about 280 ms here).
  for (const end of ['\n', '\u2028']) {
    const worst = 'Bearer ' + '\t'.repeat(16 * 1024) + end;
    expect(cliTokenFromHeader(worst)).toBeUndefined();
    expect(cpuMs(() => cliTokenFromHeader(worst), 50)).toBeLessThan(50);
  }
});

