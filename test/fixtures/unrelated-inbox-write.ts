export function reopen(shares: { reopenShare(id: string): void }, id: string) {
  shares['reopenShare'](id);
}
