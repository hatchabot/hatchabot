import { serviceEnvironment } from '../config/liveSettings.js';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGzip } from 'node:zlib';
import { dockerConnArgs } from './runnerEndpoint.js';

/**
 * The docker CLI that puts this machine's runtime image on a runner
 * (HB-1629): which CPU each daemon runs on and an image is built for, a pull,
 * a read of labels, a tag and a build there, and the copy itself (docker save
 * here, gzip, docker load there). runnerSetup.ts installRuntimeImage decides
 * which of them to run and says what came of each; they run here, inside the
 * provider boundary, with the docker arguments, time limits and words they
 * had there.
 *
 * Not methods of a provider: the copy talks to two daemons at once, and every
 * call runs as the install always ran it, with no reach probe first, a time
 * limit and a stop of its own, and docker's exit and output handed back, not
 * thrown (dockerRun). The runner's provider (localDockerProvider.ts with a
 * host) checks reach first and throws its own words.
 */
export function runnerImageDocker(docker: string, endpoint: string) {
  return {
    /** What CPU this machine's daemon runs on (dockerArch). */
    hereCpu: (signal?: AbortSignal) => dockerArch(docker, [], signal),
    /** What CPU the runner's daemon runs on (dockerArch). */
    thereCpu: (signal?: AbortSignal) => dockerArch(docker, dockerConnArgs(endpoint), signal),
    /** What CPU an image here was built for (imageArch). */
    imageCpu: (image: string, signal?: AbortSignal) => imageArch(docker, image, signal),
    /** Pull `ref` there, saying nothing while it runs (`--quiet`). */
    pull: (ref: string, timeoutMs: number, signal?: AbortSignal) => dockerRun(docker, [...dockerConnArgs(endpoint), 'pull', '--quiet', ref], timeoutMs, signal),
    /** These labels of `ref` there, in this order, `|` between them (docker says `<no value>` for one it lacks). */
    labels: (ref: string, keys: readonly string[], signal?: AbortSignal) =>
      dockerRun(docker, [...dockerConnArgs(endpoint), 'image', 'inspect', '--format', keys.map((k) => `{{ index .Config.Labels "${k}" }}`).join('|'), ref], 60_000, signal),
    /** Name `from` as `to` there. */
    tag: (from: string, to: string, signal?: AbortSignal) => dockerRun(docker, [...dockerConnArgs(endpoint), 'tag', from, to], 60_000, signal),
    /** Build one Dockerfile there, tagged and labelled (buildOn). */
    build: (tag: string, dockerfile: string, labels: Record<string, string>, timeoutMs: number, signal?: AbortSignal) =>
      buildOn(docker, dockerConnArgs(endpoint), tag, dockerfile, labels, timeoutMs, signal),
    /** Copy the one image a tag names from here to there (copyImage): a bare repository name or a digest is refused, and nothing runs. */
    copy: (ref: string, opts: CopyOptions) => copyImage(docker, ref, dockerConnArgs(endpoint), opts),
  };
}

/** How a copy is followed and limited: see copyImage. */
export interface CopyOptions {
  stallMs?: number;
  timeoutMs?: number;
  total?: number;
  onProgress?: (p: { bytes: number; total?: number }) => void;
  signal?: AbortSignal;
}

/**
 * A name with its own tag, so one image (HB-2032): `docker save` of a bare
 * repository name saves every tag of it, and a load there replaced tags no
 * one had checked; a digest names no tag the load could give it.
 */
export const oneTaggedName = (ref: string): boolean => /^[^\s@]+:[^\s:/@]+$/.test(ref);

/**
 * `docker save <ref> | gzip | docker <conn> load` (load reads gzip as is), of
 * the one image a tag names (oneTaggedName): any other name is refused, and
 * nothing runs. Stopped when nothing has moved for `stallMs` (default 3
 * minutes), or after `timeoutMs` (default 3 hours) at worst; `onProgress`
 * follows it. `signal` kills both dockers, and it ends `stopped` (its caller
 * says why).
 */
function copyImage(docker: string, ref: string, conn: string[], opts: CopyOptions): Promise<{ ok: boolean; error?: string; stopped?: true }> {
  const { signal } = opts;
  if (!oneTaggedName(ref)) return Promise.resolve({ ok: false, error: `${ref} is not one tagged name, so nothing was copied: a repository with no tag would copy every tag of it.` });
  return new Promise((resolve) => {
    const save = spawn(docker, ['save', ref], { env: serviceEnvironment() });
    const load = spawn(docker, [...conn, 'load'], { env: serviceEnvironment() });
    // Fast compression: the layers are plain tars, so even level 1 roughly
    // halves what crosses the link, at little CPU here.
    const gzip = createGzip({ level: 1 });
    save.stdout.pipe(gzip).pipe(load.stdin);
    // A dead receiver EPIPEs the sender; without handlers that's an uncaught
    // stream error that kills the whole control plane.
    save.stdout.on('error', () => {});
    gzip.on('error', () => {});
    load.stdin.on('error', () => {});
    let stderr = '';
    save.stderr.on('data', (d) => (stderr += d));
    load.stderr.on('data', (d) => (stderr += d));
    let settled = false;
    const onStop = () => { save.kill('SIGKILL'); load.kill('SIGKILL'); finish({ ok: false, stopped: true }); };
    const finish = (r: { ok: boolean; error?: string; stopped?: true }) => {
      if (settled) return;
      settled = true;
      clearTimeout(overall);
      clearTimeout(stall);
      signal?.removeEventListener('abort', onStop);
      resolve(r);
    };
    const kill = (error: string) => { save.kill('SIGKILL'); load.kill('SIGKILL'); finish({ ok: false, error }); };
    signal?.addEventListener('abort', onStop, { once: true });
    const stallMs = opts.stallMs ?? 3 * 60_000;
    let stall = setTimeout(() => kill('The copy stopped moving (nothing for 3 minutes): is the runner still reachable?'), stallMs);
    const overall = setTimeout(() => kill('Timed out copying the image to the runner.'), opts.timeoutMs ?? 3 * 3600_000);
    stall.unref();
    overall.unref();
    let bytes = 0;
    let told = 0;
    save.stdout.on('data', (c: Buffer) => {
      bytes += c.length;
      clearTimeout(stall);
      stall = setTimeout(() => kill('The copy stopped moving (nothing for 3 minutes): is the runner still reachable?'), stallMs);
      stall.unref();
      if (opts.onProgress && Date.now() - told > 1000) { told = Date.now(); opts.onProgress({ bytes, total: opts.total }); }
    });
    let saveCode: number | null = null;
    let loadCode: number | null | undefined; // undefined until the receiver has closed
    const judge = () => {
      if (loadCode === 0 && saveCode === 0) return finish({ ok: true });
      // The receiver is gone: a sender left running blocks on its full pipe
      // for good, holding a daemon export (audit, 2026-10-22).
      if (saveCode === null) save.kill('SIGKILL');
      finish({ ok: false, error: stderr.slice(-400) || `exit ${saveCode ?? '?'}/${loadCode}` });
    };
    save.on('close', (code) => {
      saveCode = code;
      if (code !== 0) load.kill('SIGKILL');
      // Everything is sent: the runner unpacks the last layers now, and on a
      // slow disk that can take minutes with nothing moving here — it was
      // killed as "stalled" just before it finished (2026-10-09). The overall
      // limit still stands.
      else clearTimeout(stall);
      if (loadCode !== undefined) judge();
    });
    load.on('close', (code) => {
      loadCode = code;
      opts.onProgress?.({ bytes, total: opts.total });
      // Loaded, and the sender has sent everything but not yet closed: its
      // exit decides, not a kill that reported a good copy as failed (HB-0319).
      if (code === 0 && saveCode === null) return;
      judge();
    });
    save.on('error', (err) => { load.kill('SIGKILL'); finish({ ok: false, error: String(err.message).slice(0, 200) }); });
    load.on('error', (err) => { save.kill('SIGKILL'); finish({ ok: false, error: String(err.message).slice(0, 200) }); });
  });
}

/** What CPU a Docker daemon runs on (`docker info`'s Architecture: x86_64, aarch64), in an image platform's words (cpuName), or undefined when it does not say. */
export async function dockerArch(docker: string, conn: string[], signal?: AbortSignal): Promise<string | undefined> {
  const r = await dockerRun(docker, [...conn, 'info', '--format', '{{.Architecture}}'], 30_000, signal);
  const a = r.stdout.trim();
  return r.code === 0 && /^[A-Za-z0-9_-]{1,32}$/.test(a) ? cpuName(a) : undefined;
}

/**
 * What CPU an image here was built for (its platform's Architecture: amd64,
 * arm64) (HB-1188); 'missing' when there is no such image here, 'unsaid' when
 * it is here and says none, undefined when docker could not be asked.
 */
export async function imageArch(docker: string, image: string, signal?: AbortSignal): Promise<{ cpu: string } | 'missing' | 'unsaid' | undefined> {
  const r = await dockerRun(docker, ['image', 'inspect', '--format', '{{.Architecture}}', image], 30_000, signal);
  const a = r.stdout.trim();
  if (r.code !== 0) return /No such (image|object)|image not known/i.test(r.stderr) ? 'missing' : undefined;
  if (a === '' || a === '<no value>') return 'unsaid';
  return /^[A-Za-z0-9_-]{1,32}$/.test(a) ? { cpu: cpuName(a) } : undefined;
}

/**
 * A CPU in the words of Docker's platforms (amd64, arm64, arm, 386): `docker
 * info` gives the kernel's (x86_64, aarch64), an image its platform's, and the
 * two are compared.
 */
function cpuName(arch: string): string {
  const a = arch.toLowerCase();
  if (a === 'x86_64' || a === 'x86-64' || a === 'x64') return 'amd64';
  if (a === 'aarch64' || a === 'armv8' || a === 'armv8l') return 'arm64';
  if (/^armv[5-7]/.test(a) || a === 'armhf' || a === 'armel') return 'arm';
  if (/^i[3-6]86$/.test(a) || a === 'x86') return '386';
  return a;
}

/** `docker build` of one Dockerfile (the whole context, so it streams to a remote daemon as easily), tagged and labelled. */
export async function buildOn(docker: string, conn: string[], tag: string, dockerfile: string, labels: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<DockerRan> {
  const dir = await mkdtemp(join(tmpdir(), 'hatchabot-install-'));
  try {
    await writeFile(join(dir, 'Dockerfile'), dockerfile, 'utf8');
    return await dockerRun(docker, [...conn, 'build', '-t', tag, ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]), dir], timeoutMs, signal);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** What one docker call said; `timedOut` when its time limit killed it, `stopped` when its signal did. */
export type DockerRan = { code: number; stdout: string; stderr: string; timedOut?: true; stopped?: true };

/** One docker call with no input, its output, and a time limit; `signal` kills it (HB-1254), and an aborted one never starts. */
export function dockerRun(docker: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<DockerRan> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ code: 1, stdout: '', stderr: 'stopped', stopped: true });
    const child = spawn(docker, args, { env: serviceEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let why: 'timedOut' | 'stopped' | undefined;
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => { why ??= 'timedOut'; child.kill('SIGKILL'); }, timeoutMs);
    timer.unref();
    const onStop = () => { why ??= 'stopped'; child.kill('SIGKILL'); };
    signal?.addEventListener('abort', onStop, { once: true });
    const done = (r: DockerRan) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onStop);
      resolve(why ? { ...r, [why]: true } : r);
    };
    child.on('error', (err) => done({ code: 1, stdout, stderr: String(err.message) }));
    child.on('close', (code) => done({ code: code ?? 1, stdout, stderr }));
  });
}
