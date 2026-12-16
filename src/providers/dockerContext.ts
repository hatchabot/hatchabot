import { execFile, execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { bindLiveSettings, setLiveSetting } from '../config/liveSettings.js';
import { coalescer } from '../util/queues.js';
import type { PinAsk, PinState } from './daemonKind.js';

const execFileP = promisify(execFile);

/**
 * The docker CLI's current context, by name: read from its config, with no
 * daemon asked. `context inspect` with no name inspects the current one on
 * every client since 19.03 (`context show` came in 23.0), and refuses a
 * current context that does not exist, which `show` names anyway.
 */
export const CURRENT_CONTEXT_ARGS = ['context', 'inspect', '--format', '{{.Name}}'] as const;

/** A context name as the docker CLI makes them. */
const CONTEXT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.+-]*$/;

/**
 * The client's own word that it has no context named `name`: `context "x":
 * context not found: …` (docker CLI 23 on), `context "x" not found`, or
 * `context "x" does not exist` (20.10, Debian 12's docker.io). One about
 * another context (a current one it does not have, which an older client
 * tripped on at every command) says nothing of this one. The one rule of the
 * start and of the commands' readers (`serviceContextEnv`, and
 * scripts/service-env.sh's `service_docker_context`, which matches the same
 * three): only this moves them off the record (HB-1732 review).
 */
export function contextNotFound(name: string, error: string): boolean {
  const said = `context ${JSON.stringify(name)}`;
  return error.includes(`${said}: context not found`) || error.includes(`${said} not found`) || error.includes(`${said} does not exist`);
}

/**
 * Where the start writes the context it pinned, for the commands and the
 * timer that run docker on the service's behalf (HB-1728): beside the
 * database it runs on, named for it (`<database>.docker-context`), as the
 * folder may hold another install's database. scripts/service-env.sh
 * (`service_docker_context`) reads the same file.
 */
export const CONTEXT_RECORD_SUFFIX = '.docker-context';

export function contextRecordPath(dbPath: string): string {
  return `${resolve(dbPath)}${CONTEXT_RECORD_SUFFIX}`;
}

/** The most a record may hold: a name and a line of words. scripts/service-env.sh holds it to the same. */
export const CONTEXT_RECORD_MAX = 4096;

/**
 * The record's first line, read only from a regular file of at most
 * CONTEXT_RECORD_MAX bytes (HB-1728 review): a FIFO there held the doctor and
 * `upgrade-image` for ever, and a link to a large file was read whole.
 * `lstat` first, a link never followed (O_NOFOLLOW), and the file opened
 * without waiting (O_NONBLOCK) and looked at again once open, as it may have
 * been replaced in between. None there: undefined.
 */
export function readContextRecord(record: string): { named: string } | { unreadable: string } | undefined {
  let st;
  try { st = lstatSync(record); } catch { return undefined; }
  if (!st.isFile()) return { unreadable: 'not a regular file' };
  let fd: number | undefined;
  try {
    fd = openSync(record, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const open = fstatSync(fd);
    if (!open.isFile()) return { unreadable: 'not a regular file' };
    if (open.size > CONTEXT_RECORD_MAX) return { unreadable: `larger than ${CONTEXT_RECORD_MAX} bytes` };
    const buf = Buffer.alloc(CONTEXT_RECORD_MAX);
    const n = readSync(fd, buf, 0, CONTEXT_RECORD_MAX, 0);
    return { named: buf.subarray(0, n).toString('utf8').split('\n', 1)[0]!.trim() };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return undefined;
    return { unreadable: e.code === 'ELOOP' ? 'not a regular file' : String(e.message ?? err).slice(-200) };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Where the start says what it pinned: `app.log`. */
export interface ContextPinLog {
  info(detail: object, event: string): void;
  warn(detail: object, event: string): void;
}

/** The start's pin, as `pinDockerContext` leaves it. */
export interface DockerContextPin {
  /** The copy of the start's settings that the local provider's daemon read takes: DOCKER_CONTEXT is in it from the pin on. */
  readonly env: NodeJS.ProcessEnv;
  /** The context pinned, once one is. */
  context(): string | undefined;
  /**
   * Pin the context the record names while the client has it, else the
   * current one, while none is pinned and neither DOCKER_HOST nor
   * DOCKER_CONTEXT was set: the start's own try, then the local provider's
   * around each time it asks Docker what it is, until one pins
   * (`readPinned`, src/providers/daemonKind.ts). One try at a time. `held`
   * when a context is held (set in the settings, or pinned); `refused` when
   * the client itself named none; `unknown` when the ask was killed at its
   * time limit or the client could not be run. Given `after` (a read that
   * did not answer, while held): a record's context the client did not
   * confirm is asked for once more, and `moved` when the client now says it
   * has none, this run pinned to the current context instead (HB-1732
   * review); else `held`.
   */
  pin: PinAsk;
}

/** One ask of the docker client for a context: its name, or why not (`refused` by the client itself, or `unknown`). */
type Inspected = { name: string } | { state: 'refused' | 'unknown'; error: string };

export interface PinOptions {
  docker?: string;
  timeoutMs?: number;
  /** `contextRecordPath(dbPath)`: written once a context is pinned (or DOCKER_CONTEXT names one), removed by a start that pins none. */
  record?: string;
  /**
   * The volumes of the live agents of this machine the database names (HB-1733): asked only when no record is
   * there yet. The first record is written only when the context the start pins has one of them, or there
   * are none; one whose Docker answers with none of them is pinned for this run alone, and said.
   */
  agentVolumes?: () => string[];
}

/**
 * Every docker call this process makes goes to the daemon its start judged
 * (HB-1724). The docker CLI picks its daemon at each call: `-H`, then
 * DOCKER_HOST, then DOCKER_CONTEXT, then the current context its config
 * names, which `docker context use` rewrites, and Docker Desktop on Linux
 * too when it opens (`desktop-linux`). The start asks Docker once what it is
 * (rootless, Docker Desktop: whether loopback is this machine, the ops door's
 * address, the host alias) and keeps the answer, while each later call, the
 * next agent's start among them, went to whichever daemon the config named
 * by then: an agent started under Docker Desktop reached Hatchabot from
 * loopback, still taken for someone at the machine.
 *
 * So the current context is named once, before anything asks Docker, and
 * pinned as DOCKER_CONTEXT: in the service's settings, which every child it
 * starts inherits (serviceEnvironment: the provider's calls, the image and
 * build helpers, the backup and drill scripts), and in the copy of `env`
 * the pin hands the local provider for its daemon read. By name, the context
 * keeps its TLS settings, which a bare DOCKER_HOST would lose. A runner's
 * calls name its machine with `-H`, which the CLI takes before any context:
 * untouched.
 *
 * Left alone when DOCKER_HOST or DOCKER_CONTEXT is set: they pin it already.
 * When the client names no context (it cannot run, the current context does
 * not exist, or it has not answered in `timeoutMs`: killed, so a hung client
 * cannot hold the boot), no docker call works either: said once, and the
 * calls follow the client's config. A pin left at that held nothing for the
 * run: once the owner fixed the config, a context switched later moved the
 * calls again (HB-1728). So `pin()` names it again, and the local provider
 * asks for it before each read of what the daemon is: the read that first
 * answers is made on the context then pinned, and every call after it too.
 *
 * The context pinned is written to `record`, so that `hatchabot doctor`,
 * `hatchabot upgrade-image` and the nightly backup, which run docker for the
 * service from a shell or a timer of their own, go to the same daemon
 * (`serviceContextEnv`, and scripts/service-env.sh's `service_docker_context`).
 * A stop leaves it, naming where the agents are.
 *
 * And the next start pins the context the record names, not the current one,
 * while the client still has it (HB-1732): the agents' containers and volumes
 * are on that Docker. A restart after Docker Desktop opened on Linux (an
 * upgrade, the automatic one, a reboot) pinned `desktop-linux`, where none of
 * them are: every agent "runtime missing", a Retry made empty volumes under
 * their names there, and the nightly backup, which follows the record, took
 * complete sets of those and pruned the sets that held the real data. When
 * the current context is another, both names are said
 * (`docker.context_kept`); moving Hatchabot is DOCKER_CONTEXT in .env, which
 * wins, as before, and is written down as the record (unless DOCKER_HOST is
 * set too), so a later start without it stays there (HB-1732 review). A
 * record that is no context name, or not a regular file, is said, and the
 * current context is pinned and written down in its place. A record naming a
 * context the client says it does not have now (`contextNotFound`: a Docker
 * app that removes its context while stopped, such as Colima, not started
 * yet) is said, and this run is pinned to the current one, the record left as
 * it is: a later start finds that context again once it is back (HB-1732
 * review). A client that did not say it has no such context (killed at the
 * time limit, not run, any other error) pins the record's all the same,
 * `unchecked`: never the current one in its place; it is asked once more
 * after a daemon read on it does not answer (`readPinned`). A start that pins
 * none removes the record, unless it names a context the client lacks now.
 */
export async function pinDockerContext(env: NodeJS.ProcessEnv, log: ContextPinLog, opts: PinOptions = {}): Promise<DockerContextPin> {
  const { docker = 'docker', timeoutMs = 10_000, record } = opts;
  const settings: NodeJS.ProcessEnv = { ...env };
  const host = env.DOCKER_HOST?.trim(), named = env.DOCKER_CONTEXT?.trim();
  const preset = !!(host || named);
  let pinned: string | undefined;
  // The record's context, pinned with nothing confirmed by the client: asked once more (`recheck`).
  let unchecked = false;
  // The record names a context the client said it lacks: this run is on another, the record kept for when it is back.
  let away = false;
  // That context, asked for again after a read on the one this run took does not answer (`back`).
  let missing: string | undefined;
  // One ask at a time, which every read of the daemon meanwhile shares.
  const asking = coalescer<PinState>();
  let tries = 0;
  // Into this start's settings, whoever asks for a later pin: a request, a timer.
  const pinTo = bindLiveSettings((named: string) => {
    setLiveSetting('DOCKER_CONTEXT', named);
    settings.DOCKER_CONTEXT = named;
    pinned = named;
  });
  // Where the agents are, as the last start wrote it down (HB-1732).
  let recorded = record && !preset ? recordedContext(record, log) : undefined;
  // None there before this start (not one it could not use): the first is written only where the agents are (HB-1733).
  const first = !!record && !preset && readContextRecord(record) === undefined;
  // The client's current context, or one by name, which it has only if it names it back. Asks no daemon.
  const inspect = async (name?: string): Promise<Inspected> => {
    let said: string;
    try {
      said = (await execFileP(docker, name ? [...CURRENT_CONTEXT_ARGS, name] : [...CURRENT_CONTEXT_ARGS], { env, timeout: timeoutMs, killSignal: 'SIGKILL' })).stdout.trim();
    } catch (err) {
      const e = err as { stderr?: unknown; message?: unknown; killed?: boolean; code?: unknown; signal?: unknown };
      const error = e.killed ? `docker context inspect did not answer in ${timeoutMs / 1000} s`
        : (String(e.stderr ?? '').trim() || String(e.message ?? err)).slice(-300);
      // The client's own refusal is an exit code of its own; a kill (the
      // time limit) or a client that could not be run says nothing of it.
      return { error, state: typeof e.code === 'number' && !e.killed && !e.signal ? 'refused' : 'unknown' };
    }
    if (name ? said.split('\n').pop() === name : CONTEXT_NAME.test(said)) return { name: name ?? said };
    return { state: 'refused', error: `docker context inspect named ${name ? 'another' : 'no'} context: ${JSON.stringify(said.slice(0, 120))}` };
  };
  const ask = async (): Promise<PinState> => {
    // This start's first ask; a later one is a late pin (HB-1728).
    const firstAsk = ++tries === 1;
    const when = firstAsk ? {} : { late: true };
    if (recorded) {
      const kept = await inspect(recorded);
      if ('name' in kept || !contextNotFound(recorded, kept.error)) {
        // Only the client's plain word that it has no such context moves the
        // start off the record. Anything else (killed at the time limit, not
        // run, a config it could not read as Docker Desktop rewrote it at a
        // boot) pins the record's all the same: the current one in its place,
        // or calls left to follow it until the client answered, is how the
        // agents were looked for on a Docker that has none of them. A context
        // that is gone after all fails every call, which takes nothing for
        // "absent".
        pinTo(recorded);
        // Missing at an earlier ask, back now: none is missing any more (HB-1734).
        missing = undefined;
        log.info({ context: recorded, recorded: true, ...when, ...('name' in kept ? {} : { unchecked: kept.error }) }, 'docker.context_pinned');
        unchecked = !('name' in kept);
        if (unchecked) return 'held';
        // Both names, when the client's current one is another: its owner may have meant to move.
        const now = await inspect();
        if ('name' in now && now.name !== recorded) log.warn({ context: recorded, current: now.name }, 'docker.context_kept');
        return 'held';
      }
      // Gone for now, and perhaps back later (a Docker app that removes its
      // context while stopped, not started yet): this run goes to the
      // current one, and the record is kept for a later start to find it
      // again. Rewritten, a short absence moved Hatchabot for good (HB-1732
      // review).
      // Said once: asked again at each later ask while none is pinned, it would say so every few seconds.
      if (missing !== recorded) log.warn({ record, context: recorded, error: kept.error, ...when }, 'docker.context_recorded_missing');
      missing = recorded;
      away = true;
      // Kept: while nothing is pinned (the client named no current context
      // either), each later ask looks for it first, so a run that pinned
      // nothing goes back to it once the client has it, not to whichever
      // context became current meanwhile (HB-1734).
    }
    const now = await inspect();
    if (!('name' in now)) {
      // Said once: asked again around each read of the daemon, it would say so every few seconds.
      if (firstAsk) log.warn({ error: now.error }, 'docker.context_unpinned');
      return now.state;
    }
    pinTo(now.name);
    if (record && !away) {
      // A Docker that answers with none of the database's agents is not where they are: written down, it kept
      // Hatchabot there across restarts, with the commands and the nightly backup (HB-1733). Pinned for this run only.
      // Judged when no record was there before this start, at its first ask or a late pin (review 1 #2); one there,
      // even one it could not use, is not.
      const none = first ? await noneOfTheAgents(now.name) : undefined;
      if (none) log.warn({ record, context: now.name, agents: none, ...when }, 'docker.context_record_withheld');
      else writeRecord(record, now.name, log);
    }
    log.info({ context: now.name, ...when }, 'docker.context_pinned');
    return 'held';
  };
  // How many agents the database names when the Docker on `context` answers with a volume for none of them;
  // undefined when it has one, there are none, or it does not answer (written as before, HB-1728).
  const noneOfTheAgents = async (context: string): Promise<number | undefined> => {
    let names: string[];
    try { names = opts.agentVolumes?.() ?? []; } catch { return undefined; }
    if (!names.length) return undefined;
    let listed: string;
    try {
      listed = (await execFileP(docker, ['volume', 'ls', '--format', '{{.Name}}'], { env: { ...env, DOCKER_CONTEXT: context }, timeout: timeoutMs, killSignal: 'SIGKILL' })).stdout;
    } catch { return undefined; }
    const there = new Set(listed.split('\n').map((v) => v.trim()).filter(Boolean));
    return names.some((n) => there.has(n)) ? undefined : names.length;
  };
  // The record's context, pinned unconfirmed, asked for once more after a
  // read on it did not answer (HB-1732 review): a context removed since,
  // whose first ask a starved boot killed, failed every call until a
  // restart. Gone now: this run moves to the current one, as a start does.
  const recheck = async (): Promise<PinState> => {
    const was = pinned!;
    const kept = await inspect(was);
    if ('name' in kept) return 'held';
    if (!contextNotFound(was, kept.error)) {
      // Killed again (the boot still starved): asked once more at the next read that does not answer (HB-1732 review 2).
      unchecked = true;
      return 'held';
    }
    log.warn({ record, context: was, error: kept.error, late: true }, 'docker.context_recorded_missing');
    missing = was;
    away = true;
    const now = await inspect();
    // Nothing to move to: the calls stay where they were.
    if (!('name' in now)) return 'held';
    pinTo(now.name);
    log.info({ context: now.name, late: true }, 'docker.context_pinned');
    return 'moved';
  };
  // The record's context, missing when this run left it, asked for again
  // after a read on the one it took does not answer (HB-1732 review 2): back
  // now (Colima started after the service), the calls go there. Never after
  // a read that answered, so the daemon judged is the one the calls go to.
  const back = async (): Promise<PinState> => {
    const was = missing!;
    if (!('name' in await inspect(was))) return 'held';
    missing = undefined;
    pinTo(was);
    log.info({ context: was, recorded: true, late: true }, 'docker.context_pinned');
    return 'moved';
  };
  const pin = (after?: { unanswered: string }): Promise<PinState> => {
    if (after && unchecked) {
      unchecked = false;
      return asking.run('current', recheck);
    }
    if (after && missing) return asking.run('current', back);
    if (preset || pinned) return Promise.resolve('held');
    return asking.run('current', ask);
  };
  await pin();
  if (record && !pinned && !away) {
    // DOCKER_CONTEXT set (in .env) is where the service runs: written down,
    // so that a later start without it stays there rather than on whatever
    // is current then (HB-1732 review). DOCKER_HOST names no context.
    if (!host && named && CONTEXT_NAME.test(named)) writeRecord(record, named, log);
    else dropRecord(record, log);
  }
  return { env: settings, context: () => pinned, pin };
}

/**
 * The context the record names, for the start to prefer (HB-1732). One it
 * cannot use (not a regular file of at most CONTEXT_RECORD_MAX bytes, or no
 * context name) is said, and the start goes on as with none.
 */
function recordedContext(record: string, log: ContextPinLog): string | undefined {
  const read = readContextRecord(record);
  if (!read) return undefined;
  if ('named' in read && CONTEXT_NAME.test(read.named)) return read.named;
  const why = 'named' in read ? { context: read.named.slice(0, 120), error: 'not a docker context name' } : { error: read.unreadable };
  log.warn({ record, ...why }, 'docker.context_record_unusable');
  return undefined;
}

/**
 * What a person is told when the Docker that Hatchabot runs its agents on
 * does not answer (HB-1732): the page's refusal (the local provider) and the
 * doctor's fix. Hatchabot stays on that context across restarts, so the two
 * ways on are to start that Docker, or to move Hatchabot on purpose.
 */
export function contextUnansweredWords(context: string): string {
  return `Docker did not answer on the docker context "${context}", the one Hatchabot runs its agents on. Start that Docker; or, to move Hatchabot to another, set DOCKER_CONTEXT=<its context> in .env and restart Hatchabot (its agents' containers and volumes stay on the Docker they were made on).`;
}

/**
 * The record, whole or not at all: written beside it, then renamed over it.
 * The temporary file is made new (`wx`: never through a link left at its
 * name), after one of an earlier start with this pid is removed.
 */
function writeRecord(record: string, named: string, log: ContextPinLog): void {
  const part = `${record}.${process.pid}.tmp`;
  try {
    rmSync(part, { force: true });
    writeFileSync(part, `${named}\n# The docker context Hatchabot's service runs its agents on, for its later starts, its commands and its nightly backup (HB-1728, HB-1732). Written by a start that pins the current context or finds DOCKER_CONTEXT set; kept while the docker client has it, and while it lacks it for now.\n`, { mode: 0o600, flag: 'wx' });
    renameSync(part, record);
  } catch (err) {
    try { rmSync(part, { force: true }); } catch { /* left: the error below is the one to say */ }
    dropRecord(record, log, err);
  }
}

/**
 * No record, so the commands follow the docker CLI's current context: by a
 * start that pins none, and by one whose write failed (a full disk), where
 * the previous start's would name another context than this one's (HB-1728
 * review). An unlink needs no free space. One that cannot be removed either
 * is said, with the name it keeps; nothing here fails the start.
 */
function dropRecord(record: string, log: ContextPinLog, failed?: unknown): void {
  const words = (err: unknown) => String((err as Error)?.message ?? err).slice(-300);
  const wrote = failed !== undefined ? { error: words(failed) } : {};
  try {
    rmSync(record, { force: true });
    if (failed !== undefined) log.warn({ record, ...wrote }, 'docker.context_unrecorded');
  } catch (err) {
    let kept: string | undefined;
    try { const r = readContextRecord(record); kept = r && 'named' in r && CONTEXT_NAME.test(r.named) ? r.named : undefined; } catch { kept = undefined; }
    log.warn({ record, ...wrote, removeError: words(err), ...(kept ? { kept } : {}) }, 'docker.context_unrecorded');
  }
}

/** What `serviceContextEnv` made of the service's record. */
export interface ServiceContext {
  /** The settings to run docker with: `env`, with DOCKER_CONTEXT from the record when it was used. */
  env: NodeJS.ProcessEnv;
  /** The context the record named, used. */
  context?: string;
  /** Used, though the client did not confirm it (killed at the time limit, not run, another error): its words, and the record's path. */
  unchecked?: { why: string; record: string };
  /**
   * A record not used: its name, the client's words, and the record's path.
   * `gone`: the client said it has no such context now (`contextNotFound`);
   * else the record is no context name, or cannot be read. `env` is left as
   * it was.
   */
  unusable?: { context: string; why: string; record: string; gone?: true };
}

/**
 * The settings a command of this install runs docker with, as the service
 * does (HB-1728): `env` (the service's .env over the shell's, as the command
 * reads it), with DOCKER_CONTEXT as the service's last start pinned it (the
 * record beside the database at `dbPath`), unless DOCKER_HOST or
 * DOCKER_CONTEXT is set in `env`. The doctor and `hatchabot upgrade-image`
 * followed the docker CLI's current context while the service stayed on the
 * one current at its start: after Docker Desktop opened on Linux, they
 * reported on, and built for, a Docker the service does not use. No record:
 * `env` as it is. A record naming a context the client says it does not
 * have now (`contextNotFound`), or that is no name: `unusable`, with `env` as
 * it is, so the command goes on as the service's start does, on the current
 * context, and says so (`unusableContextWords`). Any other failure to confirm
 * it (killed at the time limit, a client that cannot run, another error)
 * keeps the record's context, `unchecked`, as the start does (HB-1732
 * review): a command must not go where the service does not. Asks no daemon.
 */
export function serviceContextEnv(env: NodeJS.ProcessEnv, dbPath: string, docker = 'docker', timeoutMs = 10_000): ServiceContext {
  if (env.DOCKER_HOST?.trim() || env.DOCKER_CONTEXT?.trim()) return { env };
  const record = contextRecordPath(dbPath);
  const read = readContextRecord(record);
  if (!read) return { env };
  if ('unreadable' in read) return { env, unusable: { context: '', why: read.unreadable, record } };
  const named = read.named;
  if (!CONTEXT_NAME.test(named)) return { env, unusable: { context: named.slice(0, 120), why: 'not a docker context name', record } };
  let why: string;
  try {
    const out = execFileSync(docker, ['context', 'inspect', '--format', '{{.Name}}', named], { env, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
    if (out.trim().split('\n').pop() === named) return { env: { ...env, DOCKER_CONTEXT: named }, context: named };
    why = `docker context inspect answered ${JSON.stringify(out.trim().slice(-120))}`;
  } catch (err) {
    const e = err as { stderr?: unknown; message?: unknown; signal?: unknown };
    why = e.signal === 'SIGKILL' ? `docker context inspect did not answer in ${timeoutMs / 1000} s`
      : (String(e.stderr ?? '').trim() || String(e.message ?? err)).slice(-300);
    if (contextNotFound(named, why)) return { env, unusable: { context: named, why, record, gone: true } };
  }
  return { env: { ...env, DOCKER_CONTEXT: named }, context: named, unchecked: { why, record } };
}

/**
 * What a command says when it does not use the service's record
 * (`serviceContextEnv`'s `unusable`), and what a restart does about it. A
 * context the client lacks now: a start of the service runs on the current
 * one too while it is missing, and keeps the record for when it is back. A
 * record that is no name or cannot be read: the next start writes down the
 * context it pins in its place.
 */
export function unusableContextWords(u: NonNullable<ServiceContext['unusable']>): string {
  if (u.gone) {
    return `The docker context "${u.context}" Hatchabot's service runs its agents on (${u.record}) is not in the docker client now (${u.why}): this goes to the docker CLI's current context instead, as a start of the service does while it is missing; the record is kept, for when it is back. If it is gone for good, set DOCKER_CONTEXT=<the context to use> in .env, then restart Hatchabot.`;
  }
  const what = u.context
    ? `The record of the docker context Hatchabot's service runs its agents on (${u.record}) names "${u.context}", which is no docker context name`
    : `The record of the docker context Hatchabot's service runs its agents on (${u.record}) cannot be read (${u.why})`;
  return `${what}: this goes to the docker CLI's current context instead, as the service's next start does, which writes down the context it pins in its place. Or set DOCKER_CONTEXT in .env.`;
}

/** What a command says when it uses the record's context unconfirmed: `serviceContextEnv`'s `unchecked`. */
export function uncheckedContextWords(context: string, u: NonNullable<ServiceContext['unchecked']>): string {
  return `The docker client did not confirm the docker context "${context}" Hatchabot's service runs its agents on (${u.record}) (${u.why}): this goes to it all the same, as the service does.`;
}
