import { expect, it } from 'vitest';
import { discordConnector } from '../src/channels/discord.js';
import { slackAppIdFromAppToken, slackConnector } from '../src/channels/slack.js';
import { credentialPatterns } from '../src/channels/credentialPatterns.js';

it('publishes the production credential patterns with their prefixes, alphabets and length bounds', () => {
  expect(slackConnector().fields.map(f => [f.key, f.pattern])).toEqual([
    ['botToken', /^xoxb-[A-Za-z0-9-]{20,}$/],
    ['appToken', /^xapp-[A-Za-z0-9-]{20,}$/],
  ]);
  expect(discordConnector().fields.map(f => [f.key, f.pattern])).toEqual([
    ['token', /^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}$/],
  ]);
  expect(credentialPatterns.slackAppId).toEqual(/^xapp-\d+-(A[A-Z0-9]+)-/);
  // The app ID parser only needs the header. This fragment has no secret.
  expect(slackAppIdFromAppToken('xapp-2-A1-')).toBe('A1');
});
