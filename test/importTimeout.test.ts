import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { until } from './helpers/until.js';

/**
 * A volume import that times out (or whose client dies) is reported only once
 * its one-shot container is removed (#205). The kill used to close the client
 * at once and the caller heard "failed" while the container was still
 * extracting, so its rollback wrote into the same volume.
 *
 * A docker stub: `run` does what the test says (hang, exit 3, die by a
 * signal); `rm` takes a moment and then leaves a mark. Each test asks whether
 * the mark was there when the caller heard.
 */
const REF = 'docker://hatchabot-kitchen-helper-df918a55';
let dir: string;
let LocalDockerProvider: typeof import('../src/providers/localDockerProvider.js').LocalDockerProvider;
// From the same fresh load as the provider, or instanceof sees another class.
let ProviderError: typeof import('../src/providers/provider.js').ProviderError;
let VolumeUntouchedError: typeof import('../src/providers/provider.js').VolumeUntouchedError;

beforeAll(async () => {
  // Read when the module loads: a short deadline for this file only. A second,
  // not less: on a loaded runner bash alone can take over 300 ms to print.
  vi.stubEnv('HATCHABOT_DOCKER_IO_TIMEOUT_MS', '1000');
  vi.resetModules();
  ({ LocalDockerProvider } = await import('../src/providers/localDockerProvider.js'));
  ({ ProviderError, VolumeUntouchedError } = await import('../src/providers/provider.js'));
});
afterAll(() => { vi.unstubAllEnvs(); vi.resetModules(); });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hb-import-timeout-'));
  return () => rmSync(dir, { recursive: true, force: true });
});

const provider = (run: string) => {
  const stub = join(dir, 'docker');
  writeFileSync(stub, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, 'argv.log'))}
case "$1" in
  run) prev=; for a in "$@"; do [ "$prev" = --cidfile ] && printf f00dfeed > "$a"; prev=$a; done # docker writes the id once it has made the one-shot
    ${run} ;;
  rm) sleep 0.5; touch ${JSON.stringify(join(dir, 'removed'))} ;;
esac
exit 0
`, { mode: 0o755 });
  return new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest' });
};
/** Whether the one-shot had been removed when the call settled. */
const removedWhenSettled = (p: Promise<unknown>) =>
  p.then(() => ({ ok: true, removed: existsSync(join(dir, 'removed')) }), (err: Error) => ({ ok: false, err, removed: existsSync(join(dir, 'removed')) }));
const ioName = () => /--name (\S+)/.exec(readFileSync(join(dir, 'argv.log'), 'utf8'))![1];

describe('an import that does not finish is heard only once its one-shot is gone (#205)', () => {
  it('importState: a timeout waits for the removal', async () => {
    const r = await removedWhenSettled(provider('exec sleep 10').importState(REF, Buffer.from('fixture archive')));
    expect(r).toMatchObject({ ok: false, removed: true });
    expect(String((r as { err: Error }).err)).toMatch(/timed out/);
    expect(readFileSync(join(dir, 'argv.log'), 'utf8')).toContain(`rm -f ${ioName()}`);
  });

  it('importWorkspace: a timeout waits for the removal', async () => {
    const r = await removedWhenSettled(provider('exec sleep 10').importWorkspace(REF, 'kitchen-helper', Buffer.from('fixture archive')));
    expect(r).toMatchObject({ ok: false, removed: true });
  });

  it('a client killed by a signal it did not get from us: removed first, then the failure', async () => {
    const r = await removedWhenSettled(provider('kill -KILL $$').importState(REF, Buffer.from('fixture archive')));
    expect(r).toMatchObject({ ok: false, removed: true });
    expect(String((r as { err: Error }).err)).toMatch(/volume import failed/);
  });

  it('an error exit keeps its own message, after the removal', async () => {
    const r = await removedWhenSettled(provider('exit 3').importState(REF, Buffer.from('fixture archive')));
    expect(r).toMatchObject({ ok: false, removed: true });
    expect((r as unknown as { err: { userMessage: string } }).err.userMessage).toMatch(/would expand to more than/);
  });

  it('a clean import is not held by the removal of its finished one-shot', async () => {
    const r = await removedWhenSettled(provider('cat > /dev/null').importState(REF, Buffer.from('fixture archive')));
    expect(r).toMatchObject({ ok: true, removed: false });
    // The removal goes on after the answer: wait for it, or the stub's `rm` writes into the
    // folder while the cleanup removes it (ENOTEMPTY on CI, 2026-11-09, HB-0505).
    await vi.waitFor(() => expect(existsSync(join(dir, 'removed'))).toBe(true), { timeout: 10_000, interval: 50 });
  });

  it('writeToVolume (stdin to a one-shot): a timeout waits for the removal too', async () => {
    const r = await removedWhenSettled(provider('exec sleep 10').writeToVolume(REF, ['sh', '-c', 'cat > /home/node/x'], Buffer.from('fixture')));
    expect(r).toMatchObject({ ok: false, removed: true });
  });
});

describe('a timed-out import says whether its one-shot ever ran (HB-0384)', () => {
  /** As `provider`, with docker's --cidfile and `container inspect`: `made` writes the id, as docker does once it has made the one-shot. */
  const withIds = (run: string, inspect: string) => {
    const stub = join(dir, 'docker');
    writeFileSync(stub, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, 'argv.log'))}
cid=; prev=; for a in "$@"; do [ "$prev" = --cidfile ] && cid=$a; prev=$a; done
made() { [ -z "$cid" ] || printf 'f00dfeed%056d' 0 > "$cid"; }
case "$1" in
  run) ${run} ;;
  container) ${inspect} ;;
  rm) sleep 0.5; touch ${JSON.stringify(join(dir, 'removed'))} ;;
esac
exit 0
`, { mode: 0o755 });
    return new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', reapRetryMs: 10 });
  };
  const noSuch = 'echo "Error: No such container: ${@: -1}" >&2; exit 1';

  it('docker never made it (no id, no container): untouched', async () => {
    const err = await withIds('exec sleep 10', noSuch).importState(REF, Buffer.from('fixture archive')).catch((e) => e);
    expect(err).toBeInstanceOf(VolumeUntouchedError);
    expect(String(err)).toMatch(/timed out/);
  });

  it('made and never started: untouched, and removed before the caller hears', async () => {
    const r = await removedWhenSettled(withIds('made; exec sleep 10', 'echo "created|0001-01-01T00:00:00Z"').importState(REF, Buffer.from('fixture archive')));
    expect(r).toMatchObject({ ok: false, removed: true });
    expect((r as { err: Error }).err).toBeInstanceOf(VolumeUntouchedError);
  });

  it('made and running: it may have begun, so not untouched; removed before the caller hears', async () => {
    const r = await removedWhenSettled(withIds('made; exec sleep 10', 'echo "running|2026-11-06T08:00:00Z"').importState(REF, Buffer.from('fixture archive')));
    expect(r).toMatchObject({ ok: false, removed: true });
    expect((r as { err: Error }).err).toBeInstanceOf(ProviderError);
    expect((r as { err: Error }).err).not.toBeInstanceOf(VolumeUntouchedError);
    expect(String((r as { err: Error }).err)).toMatch(/timed out/);
  });
});

describe('a download from a volume that stalls fails instead of hanging (#217)', () => {
  /** Reads the whole stream; `pauseMs` first, as a slow reader would. */
  const drain = async (s: import('node:stream').Readable, pauseMs = 0) => {
    if (pauseMs) { s.pause(); await new Promise((r) => setTimeout(r, pauseMs)); }
    let bytes = 0;
    try { for await (const c of s) bytes += (c as Buffer).length; return { bytes }; } catch (err) { return { bytes, err: err as Error }; }
  };

  it('docker sends nothing and never exits: the download fails and its one-shot is removed', async () => {
    // Its docker hangs until the test lets it go (a minute at most, so none outlives a failed test), then
    // leaves a mark: the download must fail on its own deadline while docker still hangs, whatever the
    // machine's load (HB-1631), where a wall-clock budget of 3 s stood for "before docker ends".
    // The deadline's look is an interval on a clock the test moves (setInterval and Date faked), from docker's
    // start: nothing at 999 ms of the file's 1000, the stall at 1000. A wait on the wall clock alone also passed a
    // deadline floored at 10 s (HB-1631 review).
    const go = join(dir, 'go'), ended = join(dir, 'ended');
    const p = provider(`i=0; while [ ! -e ${JSON.stringify(go)} ] && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i + 1)); done; touch ${JSON.stringify(ended)}`);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      let r: Awaited<ReturnType<typeof drain>> | undefined;
      void drain(p.streamFromVolume(REF, ['cat', '/home/node/notes.md'])).then((x) => { r = x; });
      // The stub notes each call as it starts; the deadline's look is set as the one-shot's docker is.
      await until('docker to be asked to run the one-shot', () => existsSync(join(dir, 'argv.log')) && /^run /m.test(readFileSync(join(dir, 'argv.log'), 'utf8')));
      await vi.advanceTimersByTimeAsync(999);
      expect(r, 'the download failed before its deadline').toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await until('the download to end while its docker still hangs', () => r);
      expect(String(r!.err)).toMatch(/stalled/);
      expect(existsSync(ended)).toBe(false);
      await until('its one-shot to be removed', () => existsSync(join(dir, 'removed')));
      expect(readFileSync(join(dir, 'argv.log'), 'utf8')).toContain(`rm -f ${/--name (\S+)/.exec(readFileSync(join(dir, 'argv.log'), 'utf8'))![1]}`);
    } finally {
      vi.useRealTimers();
      writeFileSync(go, '');
    }
  });

  it('a slow transfer that keeps moving is not cut off', async () => {
    // A chunk every 300 ms for 2.4 seconds: longer than the deadline in all, never silent that long.
    const r = await drain(provider('for i in 1 2 3 4 5 6 7 8; do printf "chunk-%s " $i; sleep 0.3; done').streamFromVolume(REF, ['cat', 'x']));
    expect(r.err).toBeUndefined();
    expect(r.bytes).toBe(8 * 'chunk-1 '.length);
  });

  it('a reader that is slow is waiting on itself: not a stall', async () => {
    // Far more than the buffers hold, sent at once; the reader starts late.
    const r = await drain(provider('head -c 4000000 /dev/zero').streamFromVolume(REF, ['cat', 'x']), 900);
    expect(r.err).toBeUndefined();
    expect(r.bytes).toBe(4_000_000);
  });
});
