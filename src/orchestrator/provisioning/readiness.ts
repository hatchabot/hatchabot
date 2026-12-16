/**
 * What a new container is waited for (its gateway answering, its skills
 * settling), and the agent's own rebuild hook, run once it answers.
 * (HB-1620: this was in lifecycle/provision.ts.)
 */
import { createHash } from 'node:crypto';
import { readRuntimeHookKeys, type HookKeys } from './runtimeHookKeys.js';
import { HOOK_CAPTURE_BYTES, redactHookDetail } from './hookDiagnostics.js';
import { type RuntimeProvider, CommandNotStartedError, ProviderError } from '../../providers/provider.js';
import { type ProvisionDeps, defaultSleep } from './provisionDeps.js';
import { currentBootId, type OperationJournal } from '../coordination/operations.js';
import { coalescer } from '../../util/queues.js';

const HOOK_SECONDS = 300;
const EXEC_REFUSED = /^(?:Error response from daemon: )?(?:container (?:[\w.-]+ )?is (?:not running|restarting(?:, wait until the container is running)?)|no such container(?:: [\w.-]+)?)$/i;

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
  snapshot?: { keys: HookKeys | undefined },
): Promise<void> {
  const { provider } = deps;
  const due = deps.store?.getAgent(agentId)?.rebuildHookDue;
  const keys = snapshot ? snapshot.keys : await readRuntimeHookKeys(provider, runtimeRef);
  const hook = '/home/node/.openclaw/on-rebuild.sh';
  try {
    // Keep the supervisor and reader alive until the pipe closes or timeout kills the group.
    // Only the wrapper writes the status on stderr, including when there is no hook.
    const res = await provider.execShell(
      runtimeRef,
      `rc=0; if [ -x ${JSON.stringify(hook)} ]; then timeout --kill-after=10 ${HOOK_SECONDS} bash -c 'trap : TERM; set -o pipefail; bash "$1" 2>&1 | (trap "" TERM; exec tail -c ${HOOK_CAPTURE_BYTES + 1})' _ ${JSON.stringify(hook)} || rc=$?; fi; echo HB_HOOK_STATUS=$rc >&2`,
      { timeoutMs: (HOOK_SECONDS + 30) * 1000 },
    );
    if (res.unreachable) throw new CommandNotStartedError('The runner was offline before the hook started.', 'The runner is offline.');
    const complete = !res.timedOut && !res.signalled && !res.incomplete;
    if (complete && res.code === 1 && !res.stdout && EXEC_REFUSED.test(res.stderr.trim())) {
      throw new CommandNotStartedError('Docker refused to start the hook because the container is stopped, restarting or gone.', 'The container is stopped, restarting or gone.');
    }
    const status = complete && res.code === 0 && /(?:^|\n)HB_HOOK_STATUS=(\d{1,3})$/.exec(res.stderr.trimEnd());
    if (!status || Number(status[1]) > 255) throw new Error('The runtime did not report the rebuild hook’s outcome.');
    const code = Number(status[1]);
    if (!tracked && due && deps.store?.getAgent(agentId)?.rebuildHookDue === due) deps.store.setRebuildHookDue(agentId, null);
    if (code === 0 && !res.stdout.trim()) return; // absent, or silent success
    // A deadline can cut the writer mid-credential. Preserve the original capture limit
    // and pass only complete lines from an interrupted capture to the redactor.
    const interrupted = code === 124 || code === 137;
    const captured = interrupted && Buffer.byteLength(res.stdout) <= HOOK_CAPTURE_BYTES
      ? res.stdout.slice(0, res.stdout.lastIndexOf('\n') + 1) : res.stdout;
    const output = await redactHookDetail(deps, agentId, keys, captured);
    if (code === 0) log('rebuild_hook.ran', { agentId, redacted: true, output });
    else log('rebuild_hook.failed', { agentId, redacted: true, code, output });
  } catch (e) {
    const error = await redactHookDetail(deps, agentId, keys, String((e as Error)?.message ?? e));
    log('rebuild_hook.error', { agentId, redacted: true, error });
    if (tracked && e instanceof CommandNotStartedError) throw new CommandNotStartedError(error, 'The rebuild hook has not started.');
    if (tracked) throw new Error(error);
  }
}

/** The owed rebuild hooks under way, by agent and container: one run of each at a time (HB-1768). */
const owedHooks = coalescer<void>();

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
  journal: OperationJournal,
  startedOn?: string,
  verified?: Awaited<ReturnType<typeof waitForHealthy>>,
): Promise<void> {
  const { store } = deps;
  const agent = store.getAgent(agentId);
  if (!agent || agent.runtimeRef !== runtimeRef || (startedOn !== undefined && agent.hostId !== startedOn)) return;
  let due = agent.rebuildHookDue;
  if (!due) {
    // This Start arrived while a previous exec still owned the due value.
    const receipt = store.agentHold(agentId, 'owed-hook-attempt');
    if (!receipt) return;
    const waiter = activeWaiter(receipt);
    if (!waiter) return;
    await owedHooks.get(waiter);
    const current = store.getAgent(agentId);
    if (current?.state !== 'RUNNING' || current.hostId !== agent.hostId || current.runtimeRef !== runtimeRef) return;
    due = current.rebuildHookDue;
    if (!due || due !== JSON.parse(receipt).due) return;
  }
  const waiter = JSON.stringify([agentId, agent.hostId, runtimeRef, due]);
  const report = (event: string, detail: Record<string, unknown>) => {
    store.recordEvent(agentId, event, detail);
    store.afterCommit(() => journal(event, detail));
  };
  return owedHooks.run(waiter, async () => {
    let healthy;
    try {
      healthy = verified ?? await waitForHealthy(deps.provider, runtimeRef, deps.sleep ?? defaultSleep, 120);
    } catch (err) {
      const keys = await readRuntimeHookKeys(deps.provider, runtimeRef);
      report('rebuild_hook.error', { agentId, redacted: true, error: await redactHookDetail(deps, agentId, keys, String((err as Error)?.message ?? err)) });
      return;
    }
    const instanceRef = healthy.instanceRef;
    if (!instanceRef) return;
    const attempt = JSON.stringify({ bootId: currentBootId(), due, instanceRef, waiter });
    // Claim after the credential read, immediately before dispatch to this
    // immutable instance. A tracked replacement or a newer move owns its hook.
    const prior = store.agentHold(agentId, 'owed-hook-attempt');
    if (prior) {
      const previous = activeWaiter(prior);
      if (previous && previous !== waiter) await owedHooks.get(previous)?.catch(() => {});
    }
    const keys = await readRuntimeHookKeys(deps.provider, instanceRef);
    const claimed = store.transact(() => {
      const current = store.getAgent(agentId);
      if (current?.rebuildHookDue !== due || current.hostId !== agent.hostId || current.runtimeRef !== runtimeRef
        || current.state === 'REBUILDING') return false;
      const remaining = store.agentHold(agentId, 'owed-hook-attempt');
      if (remaining) {
        if (activeWaiter(remaining)) return false;
        interruptOwedHook(store, agentId, journal, remaining);
      }
      store.setAgentHold(agentId, 'owed-hook-attempt', attempt);
      store.setRebuildHookDue(agentId, null);
      return true;
    }, 'immediate');
    if (!claimed) return;
    let result: [string, Record<string, unknown>] | undefined;
    let failure: unknown;
    try {
      await runRebuildHook(deps, agentId, instanceRef, (event, detail) => { result = [event, detail]; }, true, { keys });
    } catch (err) { failure = err; }
    store.transact(() => {
      const receipt = store.agentHold(agentId, 'owed-hook-attempt');
      const superseded = receipt === supersededReceipt(attempt);
      if (!superseded && receipt !== attempt) return;
      if (result) report(result[0], { ...result[1], due, instanceRef });
      if (failure instanceof CommandNotStartedError) {
        // A replacement owns its own hook, even when the old container name is reused.
        const current = store.getAgent(agentId);
        if (!superseded && current?.runtimeRef === runtimeRef && current.hostId === agent.hostId && !current.rebuildHookDue) store.setRebuildHookDue(agentId, due);
      } else if (failure) {
        report('rebuild_hook.interrupted', { agentId, due, instanceRef });
      }
      store.clearAgentHold(agentId, 'owed-hook-attempt', receipt);
    }, 'immediate');
  });
}

function activeWaiter(receipt: string): string | undefined {
  try {
    const { bootId, waiter } = JSON.parse(receipt);
    if (bootId === currentBootId() && typeof waiter === 'string' && owedHooks.has(waiter)) return waiter;
  } catch { /* An unreadable receipt still represents a consumed obligation. */ }
  return undefined;
}

function supersededReceipt(receipt: string): string {
  return JSON.stringify({ ...JSON.parse(receipt), superseded: true });
}

/** Commit the replacement with the fate of the previous container's receipt. */
export function supersedeOwedHook(store: Pick<ProvisionDeps['store'], 'agentHold' | 'setAgentHold' | 'clearAgentHold' | 'recordEvent' | 'afterCommit'>,
  agentId: string, journal: OperationJournal): void {
  const receipt = store.agentHold(agentId, 'owed-hook-attempt');
  if (!receipt) return;
  if (activeWaiter(receipt)) store.setAgentHold(agentId, 'owed-hook-attempt', supersededReceipt(receipt));
  else interruptOwedHook(store, agentId, journal, receipt);
}

/** Inside the caller's transaction, retire an abandoned or superseded receipt with its Activity warning. */
function interruptOwedHook(store: Pick<ProvisionDeps['store'], 'clearAgentHold' | 'recordEvent' | 'afterCommit'>,
  agentId: string, journal: OperationJournal, receipt: string): void {
  if (!store.clearAgentHold(agentId, 'owed-hook-attempt', receipt)) return;
  const detail = { agentId };
  store.recordEvent(agentId, 'rebuild_hook.interrupted', detail);
  store.afterCommit(() => journal('rebuild_hook.interrupted', detail));
}

/** Report an interrupted attempt once, including after a previous settlement write failed. */
export function recoverOwedHookAttempts(store: Pick<ProvisionDeps['store'], 'agentHolds' | 'transact' | 'clearAgentHold' | 'recordEvent' | 'afterCommit'>, journal: OperationJournal): void {
  for (const { agentId, value } of store.agentHolds('owed-hook-attempt')) {
    if (activeWaiter(value)) continue;
    try {
      store.transact(() => interruptOwedHook(store, agentId, journal, value), 'immediate');
    } catch { /* The receipt remains for the next periodic pass. */ }
  }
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
