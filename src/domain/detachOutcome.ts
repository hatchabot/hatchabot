/** A successful detach can still lose the spare. Older servers omit parked. */
export function telegramDetachOutcome(result: unknown, fallback?: string): string {
  const answer = result as { released?: string; parked?: boolean; botLeft?: string } | null;
  // Left to a downloaded copy, or to its container on the other Docker, in the server's words (HB-2200).
  if (typeof answer?.botLeft === 'string') return `Telegram detached. ${answer.botLeft}`;
  const handle = answer?.released ?? fallback;
  const bot = handle ? `@${handle}` : 'Telegram';
  if (answer?.parked === true) return `${bot} is back in its pool.`;
  if (answer?.parked === false) return `${bot} detached. Its token could not be saved in its pool.`;
  return `${bot} detached.`;
}

export function spareDetachOutcome(result: unknown): string {
  const parked = (result as { parked?: boolean } | null)?.parked;
  if (parked === false) return 'It could not be saved as a spare.';
  if (parked === true) return 'It was saved as a spare.';
  return '';
}
