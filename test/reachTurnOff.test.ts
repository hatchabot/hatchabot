import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

it.each(['retry', 'status', 'restart with a held-Off mark'])('keeps the 409 advice through an inconclusive status until %s confirms cleanup', async (confirmation) => {
  const elements = new Map<string, { textContent: string; hidden: boolean; disabled?: boolean; dataset: Record<string, string>; innerHTML: string; addEventListener: () => void }>();
  const $ = (id: string) => {
    if (!elements.has(id)) elements.set(id, { textContent: '', hidden: false, dataset: {}, innerHTML: '', addEventListener: vi.fn() });
    return elements.get(id)!;
  };
  const warning = 'Public cleanup is incomplete. Run hatchabot reach off.';
  const off = { on: false, listening: false };
  const api = vi.fn().mockRejectedValueOnce(Object.assign(new Error(warning), { status: 409, data: { ...off, warning } }))
    .mockResolvedValueOnce(off).mockResolvedValueOnce(off);
  const heldOffReason = 'Hatchabot stopped during Off. Choose Turn on public access to restore it.';
  if (confirmation === 'restart with a held-Off mark') api.mockResolvedValueOnce({ ...off, heldOffReason });
  else if (confirmation === 'retry') api.mockResolvedValueOnce(off).mockResolvedValueOnce(off);
  else api.mockResolvedValueOnce({ ...off, recovered: { rolledBack: true } });
  const src = readFileSync('web/app/signin.js', 'utf8');
  const panel = runInNewContext(src + '\nappConfig = { authMode: "accounts" }; loadConfig = async () => {}; ({ press: reachTurnOff, refresh: loadReach })', {
    registerActions() {}, registerPageHooks() {},
    document: { addEventListener: vi.fn() }, $, api, askConfirm: async () => true, withBusy: (_btn: unknown, fn: () => unknown) => fn(), toast: vi.fn(),
    html: String.raw,
  }) as { press(button: unknown): Promise<void>; refresh(): Promise<void> };
  $('reachAddress').hidden = false;
  await panel.press($('reachOffBtn'));
  expect($('reachAddress').hidden).toBe(true);
  expect($('reachStatus').innerHTML).toContain('closed');
  expect($('reachErr').textContent).toBe(warning);
  await panel.refresh();
  expect($('reachErr').textContent).toBe(warning);
  expect($('reachOffBtn').hidden).toBe(false);
  expect($('reachOffBtn').textContent).toBe('Retry cleanup');
  if (confirmation === 'retry') await panel.press($('reachOffBtn'));
  else await panel.refresh();
  expect($('reachOffBtn').hidden).toBe(true);
  expect($('reachStatus').innerHTML).toContain('Off.');
  expect($('reachErr').textContent).toBe('');
  if (confirmation === 'restart with a held-Off mark') {
    expect($('reachStatus').innerHTML).toContain(heldOffReason);
    expect($('reachOnBtn').hidden).toBe(false);
    expect($('reachOnBtn').disabled).toBe(false);
  }
});
