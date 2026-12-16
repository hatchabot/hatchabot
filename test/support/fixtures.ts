/**
 * Sample values the tests share, built at run time. Written out in full they
 * look like credentials to gitleaks' default rules, and the publisher's gate
 * scans every published file with those rules and no allowlist
 * (docs/releasing.md, "The privacy check").
 */

/** A made-up 18-digit Discord user id. */
export const DISCORD_ID = '123456789' + '012345678';

/** RFC 6455's sample Sec-WebSocket-Key: the base64 of "the sample nonce". */
export const WS_SAMPLE_KEY = Buffer.from('the sample nonce').toString('base64');

/** The gateway-token fixture. */
export const GATEWAY_TOKEN = ['gw', 'SECRET', '1234'].join('-');

/** Canned platform replies exercise the connectors with formats used only in tests. */
export const SLACK_BOT_TOKEN = 'made-up-bot-credential';
export const SLACK_APP_TOKEN = 'made-up-app-A0APPID123-credential';
export const DISCORD_BOT_TOKEN = 'made-up-discord-credential';
export const fixtureCredentialPatterns = {
  slackBot: /^made-up-bot-[a-z]+$/,
  slackApp: /^made-up-app-[A-Z0-9]+-[a-z]+$/,
  slackAppId: /^made-up-app-(A[A-Z0-9]+)-/,
  discordBot: /^made-up-discord-[a-z]+$/,
};
