/** HB-1608: the summary follows the stale binding while the attached bot is up. */
export function staleTelegramChannel(accountId: string) {
  return {
    configured: false, running: false, lastError: 'not configured: unknown accountId "OldBot" in multi-bot setup',
    accounts: [{ accountId: 'OldBot', configured: false, tokenStatus: 'missing' },
      { accountId, configured: true, running: true, connected: true }],
  };
}
