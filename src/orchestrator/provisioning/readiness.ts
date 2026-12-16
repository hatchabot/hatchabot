/**
 * What a new container is waited for (its gateway answering, its skills
 * settling), and the agent's own rebuild hook, run once it answers.
 * (HB-1620: this was in lifecycle/provision.ts.)
 */
import { createHash } from 'node:crypto';
import { readRuntimeHookKeys } from './runtimeHookKeys.js';
import { HOOK_CAPTURE_BYTES, redactHookDetail } from './hookDiagnostics.js';
import { type RuntimeProvider, CommandNotStartedError, ProviderError } from '../../providers/provider.js';
import { type ProvisionDeps, defaultSleep } from './provisionDeps.js';
import { underWay } from '../../util/queues.js';

const HOOK_SECONDS = 300;

/**
 * Run the agent's own `~/.openclaw/on-rebuild.sh`, if it wrote one.
 *
 * $HOME persists, so state and user-installed tools survive a rebuild by
 * themselves. What cannot survive is anything installed OUTSIDE $HOME — an apt
 * package, a system-wide binary — because /usr comes from the image. Rather
 * than grow a framework for that, the agent records how to reconstitute it in
 * one script it maintains itself, and we run it after every rebuild.
 *
 * Best-effort and bounded: a broken or slow hook must never fail a rebuild or
 * hold the agent hostage, so failures are logged and the run is capped.
 */
export async function runRebuildHook(
  deps: Pick<ProvisionDeps, 'store' | 'secrets' | 'provider'>,
  agentId: string,
  runtimeRef: string,
  log: (event: string, detail: Record<string, unknown>) => void,
  tracked = false,
  due = deps.store?.getAgent(agentId)?.rebuildHookDue,
): Promise<void> {
  const { provider } = deps;
  const keys = await readRuntimeHookKeys(provider, runtimeRef);
  const hook = '/home/node/.openclaw/on-rebuild.sh';
  try {
    // pipefail: the hook's own exit status (or timeout's 124), not tail's 0 —
    // a failed hook was logged as having run (audit #088).
    const res = await provider.execShell(
      runtimeRef,
      `[ -x ${JSON.stringify(hook)} ] || exit 0; set -o pipefail; timeout ${HOOK_SECONDS} bash ${JSON.stringify(hook)} 2>&1 | tail -c ${HOOK_CAPTURE_BYTES + 1}`,
      { timeoutMs: (HOOK_SECONDS + 30) * 1000 },
    );
    if (res.unreachable) throw new CommandNotStartedError('The runner was offline before the hook started.', 'The runner is offline.');
    if (res.timedOut || res.signalled || res.incomplete) throw new Error('The runtime did not report the rebuild hook’s outcome.');
    // It ran in this container: nothing is owed to its next start (runOwedRebuildHook).
    if (!tracked && due && deps.store?.getAgent(agentId)?.rebuildHookDue === due) deps.store.setRebuildHookDue(agentId, null);
    if (res.code === 0 && !res.stdout.trim()) return; // absent, or silent success
    const output = await redactHookDetail(deps, agentId, keys, res.stdout || res.stderr);
    if (res.code === 0) log('rebuild_hook.ran', { agentId, redacted: true, output });
    else log('rebuild_hook.failed', { agentId, redacted: true, code: res.code, output });
  } catch (e) {
    const error = await redactHookDetail(deps, agentId, keys, String((e as Error)?.message ?? e));
    log('rebuild_hook.error', { agentId, redacted: true, error });
    if (tracked && e instanceof CommandNotStartedError) throw new CommandNotStartedError(error, 'The rebuild hook has not started.');
    if (tracked) throw new Error(error);
  }
}

/** The owed rebuild hooks under way, by agent and container: one run of each at a time (HB-1768). */
const owedHooks = underWay();

/**
 * The rebuild hook a container came up without — moved while stopped, it was
 * not started to run it (audit #087) — run once its gateway answers after a
 * start, as a rebuild runs it. Best-effort: still owed if it never answers.
 * One run per agent and container at a time: a second hand-off of the same
 * start (two callers of what follows it) leaves the hook to the run waiting
 * already, which clears what is owed (HB-1768). It ran twice at once.
 */
export async function runOwedRebuildHook(
  deps: Pick<ProvisionDeps, 'store' | 'secrets' | 'provider' | 'sleep'>,
  agentId: string,
  runtimeRef: string,
  log: (event: string, detail: Record<string, unknown>) => void,
): Promise<void> {
  const agent = deps.store.getAgent(agentId);
  const due = agent?.rebuildHookDue;
  if (!due) return;
  const release = owedHooks.tryEnter(`${agentId} ${runtimeRef}`);
  if (!release) return;
  try {
    let healthy;
    try {
      healthy = await waitForHealthy(deps.provider, runtimeRef, deps.sleep ?? defaultSleep, 120);
    } catch (err) {
      const keys = await readRuntimeHookKeys(deps.provider, runtimeRef);
      log('rebuild_hook.error', { agentId, redacted: true, error: await redactHookDetail(deps, agentId, keys, String((err as Error)?.message ?? err)) });
      return;
    }
    // A tracked replacement owns its hook from REBUILDING until it consumes this due value.
    const current = deps.store.getAgent(agentId);
    if (current?.rebuildHookDue !== due || current.runtimeRef !== runtimeRef || current.state === 'REBUILDING' || !healthy.instanceRef) return;
    await runRebuildHook(deps, agentId, healthy.instanceRef, log, false, due);
  } finally { release(); }
}

/**
 * Wait until the agent will not throw away its conversation on the first
 * message.
 *
 * Healthy is not the same as ready. An agent restored at 16:24 answered its
 * health check at 16:24:24 and was messaged 35 seconds later; that message
 * began a NEW session and the previous thread was archived. The same agent,
 * messaged five minutes after a restore, carried on exactly where it left off.
 * The difference is on our side: we call an agent live the moment its gateway
 * responds, while the things a reply is judged against are still moving — not
 * least because `runRebuildHook` may have just installed skills, seconds
 * earlier, on this very code path.
 *
 * So this waits for the agent's skill inventory to stop changing: two identical
 * readings in a row and it is settled. Deliberately a PROXY, not a claim about
 * the mechanism — the exact trigger inside OpenClaw is still unidentified
 * (docs/pre-production.md §9), and a probe that waits for the agent to stop
 * moving is useful whether or not skills are the cause. It is bounded and
 * never fails a provision: an agent that will not settle goes live anyway,
 * because a late agent beats a failed one.
 *
 * The measurement is logged, so the next question — is this the right proxy,
 * and how long does settling actually take — is answered by production rather
 * than by argument.
 */
export async function waitForSkillsSettled(
  provider: RuntimeProvider,
  runtimeRef: string,
  slug: string,
  sleep: (ms: number) => Promise<void>,
  log: (event: string, detail: Record<string, unknown>) => void,
  opts: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const intervalMs = opts.intervalMs ?? Number(process.env.HATCHABOT_READY_POLL_MS ?? 3000);
  const timeoutMs = opts.timeoutMs ?? Number(process.env.HATCHABOT_READY_TIMEOUT_MS ?? 90_000);
  const started = Date.now();
  let previous: string | undefined;
  let polls = 0;
  while (Date.now() - started < timeoutMs) {
    polls++;
    let fingerprint: string;
    try {
      const res = await provider.exec(runtimeRef, ['skills', 'check', '--agent', slug]);
      // A failing probe is itself "not settled" — an agent whose CLI can't yet
      // answer is exactly the state we're waiting out.
      fingerprint = res.code === 0 ? createHash('sha256').update(res.stdout).digest('hex') : `err:${res.code}`;
    } catch (err) {
      fingerprint = `throw:${String(err).slice(0, 40)}`;
    }
    if (previous !== undefined && fingerprint === previous && !fingerprint.startsWith('err')
        && !fingerprint.startsWith('throw')) {
      log('runtime.ready', { settled: true, afterHealthyMs: Date.now() - started, polls });
      return;
    }
    previous = fingerprint;
    await sleep(intervalMs);
  }
  // Bounded: going live late is a nuisance, refusing to go live is an outage.
  log('runtime.ready', { settled: false, afterHealthyMs: Date.now() - started, polls });
}

export async function waitForHealthy(
  provider: RuntimeProvider,
  runtimeRef: string,
  sleep: (ms: number) => Promise<void>,
  attempts = 30,
  intervalMs = 1000,
): Promise<Extract<Awaited<ReturnType<RuntimeProvider['status']>>, { phase: 'running' }>> {
  // Time as well as tries: on a stalled daemon each status() waits out the
  // docker timeout, and 120 tries became two hours holding a rebuild slot and
  // the busy flag (night review, 2026-09-27). Sleeps are the caller's (tests
  // pass a no-op), so the deadline counts only real waiting.
  const deadline = Date.now() + Math.max(attempts * intervalMs, 60_000) * 2;
  for (let i = 0; i < attempts && Date.now() < deadline; i++) {
    const status = await provider.status(runtimeRef, true);
    if (status.phase === 'running' && status.healthy) return status;
    if (status.phase === 'error') {
      throw new ProviderError(status.message, 'The agent started but reported an error.');
    }
    await sleep(intervalMs);
  }
  throw new ProviderError(
    `runtime ${runtimeRef} never became healthy`,
    'Your agent started but never came online. We stopped it so it will not keep billing.',
  );
}
