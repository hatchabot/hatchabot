/** Credential formats used by the connectors when validating pasted fields. */
export const credentialPatterns = {
  slackBot: /^xoxb-[A-Za-z0-9-]{20,}$/,
  slackApp: /^xapp-[A-Za-z0-9-]{20,}$/,
  slackAppId: /^xapp-\d+-(A[A-Z0-9]+)-/,
  discordBot: /^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}$/,
};
