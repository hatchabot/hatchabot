import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { STUB } from '../docs/deck/shot-data.mjs';
import { checkReadShape, installRecorder, legacyRequests } from '../scripts/ui-request-stub.mjs';

it('an unscripted read or change fails its scenario even when the page catches the refusal', async () => {
  const attrs = new Map<string, string>();
  const documentElement = {
    getAttribute: (key: string) => attrs.get(key),
    setAttribute: (key: string, value: string) => attrs.set(key, value),
    removeAttribute: (key: string) => attrs.delete(key),
  };
  const frames = new Map<number, () => void>();
  let next = 0;
  const requestAnimationFrame = (f: () => void) => { frames.set(++next, f); return next; };
  const window = { requestAnimationFrame, cancelAnimationFrame: (id: number) => frames.delete(id), fetch, setTimeout, clearTimeout, setInterval, clearInterval };
  const page = { window, Response, document: { documentElement, querySelector: () => null }, innerWidth: 1200, innerHeight: 800, performance, setTimeout,
    scenarioPage: () => ({ prepare() {}, closeDialogs() {}, restore() {} }) };
  runInNewContext(STUB, page);
  // Exercise the retirement diagnostic with test-only entries.
  installRecorder(window, ['iconMenu POST /v1/agents/a1/rebuild', 'iconMenu POST /v1/agents/a10/start'], checkReadShape);
  Object.assign(window, { __settleDialogs() {} });
  const results: Array<{ name: string; ok: boolean; error?: string; detail?: string }> = [];
  const T = {
    async unexpected() {
      for (const [path, method] of [['/v1/unknown/members', 'GET'], ['/v1/groups/move', 'DELETE']] as const) {
        await window.fetch(path, { method }).catch(() => {});
      }
    },
    async iconMenu() {
      // The exception is exact. Its sibling is now scripted, so it should be retired.
      const url = '/v1/agents/a10/start';
      Object.assign(window, { __answer: { ['POST ' + url]: [{ body: { state: 'RUNNING' } }] } });
      await window.fetch('/v1/agents/a1/rebuild', { method: 'POST' });
      await window.fetch(url, { method: 'POST' });
    },
    async renamedField() {
      Object.assign(window, { __override: { '/v1/images': { renamed: [] } } });
      await window.fetch('/v1/images');
    },
    async closingPanel() {
      expect(await (await window.fetch('/v1/images')).json()).toMatchObject({ images: expect.any(Array) });
      Object.assign(window, { __override: { '/v1/channels/slack/manifest': { name: 'old manifest' } } });
      const url = '/v1/agents/a1/browser/panel/pp1';
      Object.assign(window, { __routes: { ['DELETE ' + url]: { status: 204, body: null } } });
      const closed = await window.fetch(url, { method: 'DELETE' });
      expect(closed.status).toBe(204);
      expect(await closed.text()).toBe('');
    },
    async unrelatedPanel() {
      await window.fetch('/v1/channels/slack/manifest').catch(() => {});
      await window.fetch('/v1/agents/a1/browser/panel/pp1', { method: 'DELETE' }).catch(() => {});
    },
    async timerBeforeNext() {
      window.requestAnimationFrame(() => { void window.fetch('/v1/previous-frame').catch(() => {}); });
      window.setTimeout(() => window.fetch('/v1/delayed').catch(() => {}), 50);
    },
    async known() {
      for (const f of frames.values()) f();
      Object.assign(window, { __override: { '/v1/delayed': {} } });
      expect((await window.fetch('/v1/agents')).ok).toBe(true);
    },
    async last() {
      window.requestAnimationFrame(() => { void window.fetch('/v1/final-frame').catch(() => {}); });
      window.setTimeout(() => window.fetch('/v1/after-last').catch(() => {}), 50);
    },
  };
  await runInNewContext(readFileSync('scripts/ui/run.js', 'utf8'), { ...page, T, results });
  expect(frames.size).toBe(0);
  expect(results.map(r => [r.name, r.ok])).toEqual([['unexpected', false], ['iconMenu', false], ['renamedField', false], ['closingPanel', true], ['unrelatedPanel', false], ['timerBeforeNext', false], ['known', true], ['last', false]]);
  expect(JSON.stringify(results[0])).toContain('GET /v1/unknown/members');
  expect(JSON.stringify(results[0])).toContain('DELETE /v1/groups/move');
  expect(results[1]?.detail).toBe('Remove unused exception: iconMenu POST /v1/agents/a10/start');
  expect(results[4]?.detail).toContain('unrelatedPanel DELETE /v1/agents/a1/browser/panel/pp1');
  expect(results[4]?.detail).toContain('unrelatedPanel GET /v1/channels/slack/manifest');
  expect(results[5]?.detail).toContain('timerBeforeNext GET /v1/delayed');
  expect(results[7]?.detail).toContain('last GET /v1/after-last');
  expect(results[2]?.detail).toContain('GET /v1/images: expected an array in images');
});

it('the click-through has no remaining unscripted request exceptions', () => {
  expect(legacyRequests).toEqual([]);
});

it('only the declared agent, panel and method reach a scenario response', async () => {
  const window = { fetch, __intercept: (_key: string, _handler: () => Response) => {} };
  runInNewContext(STUB, { window, Response });
  installRecorder(window, [], checkReadShape);
  const panel = '/v1/agents/a1/browser/panel/pp1';
  window.__intercept('POST ' + panel + '/input', () => new Response(null, { status: 204 }));
  expect((await window.fetch(panel + '/input', { method: 'POST' })).status).toBe(204);
  for (const [method, path] of [
    ['GET', panel + '/input'], ['POST', panel.replace('a1', 'a2') + '/input'],
    ['POST', panel.replace('pp1', 'pp2') + '/input'],
  ] as const) await expect(window.fetch(path, { method })).rejects.toThrow('Unscripted UI request');
  expect(() => Object.assign(window, { fetch: () => new Response() })).toThrow();
  expect(() => Object.assign(window, { __reply: () => new Response() })).toThrow();
});

it('phone panel streams, input and cleanup require the scenario agent and panel', async () => {
  const window = { fetch, __pageLoops: [] };
  const page = { window, Response, ReadableStream, TextEncoder, clearTimeout, clearInterval, pollTimer: undefined,
    v2Find: () => ({}), document: { getElementById() { throw new Error('panel fixtures installed'); } } };
  runInNewContext(STUB, page);
  installRecorder(window, [], checkReadShape);
  const setup = readFileSync('scripts/ui/shared.js', 'utf8') + readFileSync('scripts/ui/phone.js', 'utf8');
  await expect(runInNewContext(setup + '\nP.phoneBrowserSignIn()', page)).rejects.toThrow('panel fixtures installed');
  const panel = '/v1/agents/a1/browser/panel/pp1';
  expect((await window.fetch(panel + '/stream')).headers.get('content-type')).toBe('text/event-stream');
  const input = { method: 'POST', body: JSON.stringify({ ops: [] }) };
  expect((await window.fetch(panel + '/input', input)).status).toBe(204);
  expect((await window.fetch(panel, { method: 'DELETE' })).status).toBe(204);
  await expect(window.fetch(panel.replace('a1', 'a2') + '/input', input)).rejects.toThrow('Unscripted UI request');
  await expect(window.fetch(panel.replace('pp1', 'pp2') + '/stream')).rejects.toThrow('Unscripted UI request');
  await expect(window.fetch(panel + '/stream', { method: 'POST' })).rejects.toThrow('Unscripted UI request');
});

it.each([
  ['POST', '/v1/agents/a1/move'], ['POST', '/v1/agents/missing/move'],
  ['GET', '/v1/agents/missing/crons'], ['GET', '/v1/agents/missing/members'], ['GET', '/v1/agents/missing/snapshots'],
])('an unrelated scenario refuses %s %s', async (method, url) => {
  const window = { fetch };
  runInNewContext(STUB, { window, Response });
  installRecorder(window, [], checkReadShape);
  await expect(window.fetch(url, { method })).rejects.toThrow('Unscripted UI request');
});

it('a fleet override removes shared detail and file reads for the omitted agent', async () => {
  const window = { fetch, __override: { '/v1/agents': [] as { id: string; name: string }[] } };
  runInNewContext(STUB, { window, Response });
  installRecorder(window, [], checkReadShape);
  window.__override['/v1/agents'] = [{ id: 'a2', name: 'Garden Notes' }];
  for (const suffix of ['', '/files/SOUL.md']) {
    await expect(window.fetch('/v1/agents/a1' + suffix)).rejects.toThrow('Unscripted UI request');
    expect((await window.fetch('/v1/agents/a2' + suffix)).status).toBe(200);
  }
});

it('ending a scenario releases a held fetch and prevents a late delegate using the next reply table', async () => {
  const window = { fetch, __resetReplies() {}, __cancelReplies() {}, __reply: fetch,
    __heldReply<T>(start: (resolve: (value: T) => void) => void) { return new Promise<T>(start); },
    __override: {} as Record<string, unknown>, __pendingReplies: new Set(), __intercept(_key: string, _f: typeof fetch) {} };
  runInNewContext(STUB, { window, Response });
  installRecorder(window, [], checkReadShape);
  const previous = window.__reply;
  let calls = 0;
  let resume!: () => void;
  const gate = new Promise<void>(r => { resume = r; });
  const path = '/v1/agents';
  window.__intercept('GET ' + path, async () => {
    calls++;
    await window.__heldReply<void>(resolve => gate.then(resolve));
    return previous(path);
  });
  const installed = window.__reply;
  const held = window.fetch(path).catch(err => err.name);
  window.__cancelReplies();
  expect(await held).toBe('AbortError');
  expect(window.__pendingReplies.size).toBe(0);
  window.__resetReplies();
  window.__override[path] = [{ id: 'new', name: 'New fixture' }];
  resume();
  calls = 0;
  await expect(installed(path)).rejects.toMatchObject({ name: 'AbortError' });
  expect(calls).toBe(0);
  await expect(previous(path)).rejects.toMatchObject({ name: 'AbortError' });
  expect(await (await window.fetch(path)).json()).toEqual(window.__override[path]);
});
