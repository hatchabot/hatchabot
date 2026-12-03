import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { IMAGE_AVAILABILITY_SCRIPT, imageAvailabilityShell } from '../src/orchestrator/skills/imageGenerationStatus.js';

const provider = (extra: Record<string, unknown> = {}) => ({
  id: 'fixture', configured: true, modes: ['generate', 'edit'], models: ['fixture-model'],
  authEnvVars: ['FIXTURE_KEY'], label: 'private provider label', ...extra,
});
const result = (providers: unknown[] = [provider()]) => ({ ok: true, result: { details: { kind: 'image_generation', providers } } });

/** Execute the exact container script with fake filesystem and fetch. This test
 * cannot read real config, contact a provider or invoke a model. */
async function runScript(answer: unknown = result(), options: {
  status?: number; config?: unknown; configError?: boolean; raw?: string; response?: Response;
  env?: Record<string, string | undefined>; fetchError?: boolean;
} = {}) {
  let stdout = '';
  const readFileSync = vi.fn(() => {
    if (options.configError) throw new Error('private config error');
    return JSON.stringify(options.config ?? { gateway: { auth: { mode: 'token', token: 'made-up-secret' } } });
  });
  const fetch = vi.fn(async () => {
    if (options.fetchError) throw new Error('private timeout or network error');
    return options.response ?? new Response(options.raw ?? JSON.stringify(answer), { status: options.status ?? 200 });
  });
  const timeout = vi.fn(() => new AbortController().signal);
  await runInNewContext(IMAGE_AVAILABILITY_SCRIPT, {
    require: (name: string) => {
      if (name === 'fs') return { readFileSync };
      if (name === 'path') return path;
      throw new Error('unexpected module');
    },
    process: { env: { HOME: '/fake-home', SLUG: 'test-agent', PROBE_TIMEOUT_MS: '15000', ...options.env },
      stdout: { write: (text: string) => { stdout += text; } } },
    Buffer, fetch, AbortSignal: { timeout },
  });
  return { stdout, value: JSON.parse(stdout) as { status: string }, fetch, readFileSync, timeout };
}

describe('image generation availability script', () => {
  it('asks only the running gateway list action and exports one status, keeping credentials and provider details inside', async () => {
    const run = await runScript();
    expect(run.value).toEqual({ status: 'present' });
    expect(run.fetch).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:18789/tools/invoke', {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: 'Bearer made-up-secret' },
      body: JSON.stringify({ tool: 'image_generate', args: { action: 'list' }, agentId: 'test-agent', sessionKey: 'agent:test-agent:main' }),
      signal: expect.any(AbortSignal),
    });
    expect(run.timeout).toHaveBeenCalledExactlyOnceWith(15000);
    expect(run.readFileSync).toHaveBeenCalledExactlyOnceWith('/fake-home/.openclaw/openclaw.json', 'utf8');
    expect(run.stdout).not.toMatch(/private|fixture|secret|KEY|model/);
  });

  it.each([
    [[], 'missing'],
    [[provider({ configured: false })], 'missing'],
    [[provider({ configured: false }), provider({ id: 'other' })], 'present'],
    [[provider({ modes: ['edit'] })], 'missing'],
  ])('projects explicit generation configuration without treating installed providers as ready: %j', async (providers, status) => {
    expect((await runScript(result(providers as unknown[]))).value).toEqual({ status });
  });

  it('accepts the empty-list response without a kind from the pinned runtime', async () => {
    expect((await runScript({ ok: true, result: { details: { providers: [] } } })).value).toEqual({ status: 'missing' });
  });

  it.each([
    null, {}, { ok: true }, { ...result(), ok: false }, { ...result(), error: 'private' },
    { ok: true, result: { isError: true, details: { providers: [] } } },
    { ok: true, result: { details: { providers: [], error: 'private' } } },
    { ok: true, result: { details: { providers: [], kind: 'video_generation' } } },
    { ok: true, result: { details: { providers: [provider()] } } },
    { ok: true, result: { content: [{ type: 'text', text: 'private unsupported action list' }] } },
    result([null]), result([provider({ configured: undefined })]), result([provider({ configured: 'true' })]),
    result([provider({ modes: undefined })]), result([provider({ modes: ['unknown'] })]),
    result([provider({ id: '' })]), result([provider({ id: 'x'.repeat(129) })]),
    result(Array.from({ length: 257 }, () => provider())),
  ])('keeps malformed/unsupported lists and tool errors unchecked', async (answer) => {
    expect((await runScript(answer)).value).toEqual({ status: 'unchecked' });
  });

  it.each([400, 401, 403, 404, 500, 503])('does not mistake HTTP %s auth/policy/old runtime failure for missing provider auth', async (status) => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { status });
    expect((await runScript(undefined, { response })).value).toEqual({ status: 'unchecked' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cancels an oversized response before reading further chunks', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(1024 * 1024 + 1)); }, cancel,
    }));
    expect((await runScript(undefined, { response })).value).toEqual({ status: 'unchecked' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    { raw: 'private malformed json' }, { configError: true }, { fetchError: true },
    { config: { gateway: { auth: { mode: 'unsupported', token: 'private' } } } },
    { config: { gateway: { auth: { mode: 'token' } } } },
    { config: { gateway: { port: 70000 } } },
    { env: { SLUG: 'bad;command' } }, { env: { PROBE_TIMEOUT_MS: '15001' } },
  ])('returns only unchecked for local failures', async (options) => {
    const run = await runScript(undefined, options);
    expect(run.stdout).toBe('{"status":"unchecked"}');
    expect(run.fetch.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it.each(['token', 'password'])('reads %s credentials from runtime environment when config names only its mode', async (mode) => {
    const run = await runScript(undefined, {
      config: { gateway: { port: 18790, auth: { mode } } },
      env: { OPENCLAW_GATEWAY_TOKEN: 'made-up-secret', OPENCLAW_GATEWAY_PASSWORD: 'made-up-secret', PROBE_TIMEOUT_MS: '5000' },
    });
    expect(run.value.status).toBe('present');
    expect(run.timeout).toHaveBeenCalledExactlyOnceWith(5000);
    expect(run.fetch.mock.calls[0]).toMatchObject(['http://127.0.0.1:18790/tools/invoke', { headers: { authorization: 'Bearer made-up-secret' } }]);
  });

  it('validates shell arguments and executes only the fixed encoded script without a temporary file', () => {
    for (const slug of ['', "x'; command", '../agent', 'x'.repeat(65)]) expect(() => imageAvailabilityShell(slug, 15000)).toThrow();
    for (const timeout of [0, -1, 15001, 1.5, NaN]) expect(() => imageAvailabilityShell('test-agent', timeout)).toThrow();
    const shell = imageAvailabilityShell('test-agent', 5000);
    expect(shell).toMatch(/^SLUG='test-agent' PROBE_TIMEOUT_MS=5000 node -e /);
    const encoded = /Buffer.from\("([A-Za-z0-9+/=]+)", "base64"\)/.exec(shell)![1]!;
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(IMAGE_AVAILABILITY_SCRIPT);
    expect(shell).not.toMatch(/\/tmp\/|made-up-secret/);
  });
});
