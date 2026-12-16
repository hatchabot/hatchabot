import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { credentialPatterns } from '../src/channels/credentialPatterns.js';
import { slackConnector } from '../src/channels/slack.js';

const page = readFileSync('web/app/channels.js', 'utf8');
function extractor(pattern: string): RegExp | null {
  const fn = page.match(/^function chanPastePattern\(pattern\) \{[\s\S]*?^\}/m)?.[0];
  if (!fn) throw new Error('Missing chanPastePattern');
  return runInNewContext(fn + '\nchanPastePattern(pattern)', { pattern });
}

it('finds each Slack field in prose with the published suffix alphabet and bounds', () => {
  const fields = slackConnector().fields;
  for (const [key, prefix, standIn] of [['botToken', 'xoxb-', 'made-up-bot-'], ['appToken', 'xapp-', 'made-up-app-']] as const) {
    const pattern = fields.find(f => f.key === key)!.pattern.source;
    expect(extractor(pattern)?.source.startsWith(prefix + '[')).toBe(true);
    const search = extractor(pattern.replace(prefix, standIn))!;
    const token = standIn + 'Az9-'.repeat(5);
    expect(search.exec('before ' + token + ' after')?.[0]).toBe(token);
    expect(search.test(token.slice(0, -1))).toBe(false);
    expect(search.test(token + 'A'.repeat(4096))).toBe(false);
  }
  expect(extractor('^abc-[a-z]+$')?.exec('text abc-abc.')?.[0]).toBe('abc-abc');
  expect(extractor('^sample-[a-z]{2,4}$')?.test('sample-abcde')).toBe(false);
});

it('declines broad, malformed and unsupported field patterns', () => {
  for (const pattern of ['^p[a-z]+$', '^please[a-z]+$', '^ab-[a-z]+$', '^.+$', '^(a+)+$', '^sample-[a-z+$', '^abc-[.-z]+$', '^abc-[a-z]{0,}$', '^abc-[a-z]{5,3}$', '^abc-[a-z]{9999,}$']) {
    expect(extractor(pattern), pattern).toBeNull();
  }
});

it('fills both paste boxes and preserves their values when the server sends unsupported patterns', () => {
  const box = (pattern: string) => ({ dataset: { pattern }, value: '' });
  const bot = box(credentialPatterns.slackBot.source.replace('xoxb', 'sample-bot'));
  const app = box(credentialPatterns.slackApp.source.replace('xapp', 'sample-app'));
  const error = { textContent: '' };
  const elements = { 'chanF-botToken': bot, 'chanF-appToken': app, chanErr: error };
  const paste = runInNewContext(page.match(/^function chanPastePattern\([\s\S]*?^function chanPasteTokens\([\s\S]*?^\}/m)![0] + '\nchanPasteTokens', {
    $: (id: keyof typeof elements) => elements[id], chanCheckField() {},
  });
  const suffix = 'invented-Example-1234';
  paste({ value: `copied sample-app-${suffix}, then sample-bot-${suffix}.` });
  expect([bot.value, app.value, error.textContent]).toEqual(['sample-bot-' + suffix, 'sample-app-' + suffix, '']);
  bot.dataset.pattern = '^.+$';
  app.dataset.pattern = '^(a+)+$';
  paste({ value: 'aaa' });
  expect([bot.value, app.value]).toEqual(['sample-bot-' + suffix, 'sample-app-' + suffix]);
  expect(error.textContent).toBe('Still missing the bot token (xoxb-) and the app-level token (xapp-).');
  bot.dataset.pattern = app.dataset.pattern = '^p[a-z]+$';
  paste({ value: 'please copy both tokens' });
  expect([bot.value, app.value]).toEqual(['sample-bot-' + suffix, 'sample-app-' + suffix]);
  expect(error.textContent).toBe('Still missing the bot token (xoxb-) and the app-level token (xapp-).');
});
