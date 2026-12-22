import type { Agent } from '../../domain/types.js';
import { CHANNEL_ACCOUNT } from '../../openclaw/configWriter.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import { normalizeHandle, type Store } from '../../store/store.js';
import { whileBusy } from '../coordination/busy.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import { isKnockWindow } from '../members/claim.js';
import { admitMember, AdmitError, pairingEpochs, PRESS_WAIT_MS } from '../members/members.js';
import type { ChangeAnswer } from './botChanges.js';
import type { Knocks } from './knocks.js';

/**
 * Pairing (HB-1621): a knock let in, and whether anyone may knock, as
 * operations of the channels service.
 *
 *  - `approve`: a pending request on one of the agent's chat apps let in,
 *    with the agent held from reading its requests to the seat being
 *    written; as a new member, as the owner ("That's me"), or as the person
 *    a named invite waits for. The knock window that named them closes, and
 *    the door goes back to rest.
 *  - `setAllowKnocks`: "Anyone can knock" on or off, written on the running
 *    bot at once, or put back when the bot does not take it; only the latest
 *    request may undo its setting (`knockChanges`, HB-1584).
 *
 * Each answers what the route sends as it is (`ChangeAnswer`): the route
 * asks whose agent it is and reads the body, then hands both here. Nothing
 * here knows about HTTP. Its one piece of state is `knockChanges`, a lock
 * held only while a request runs (docs/architecture.md, "In-memory state,
 * sorted").
 */
export interface PairingChanges {
  /**
   * Let a pending request in. `ask`: the body as the route read it (its
   * `code`, its `kind`, `asSelf` for "That's me", `asMember` for the person
   * a named invite waits for), or `refusal`, a body not of its shape,
   * refused in its turn with the route's words for it. `ownedNow`: the agent
   * as the caller owns it now (read again once its requests are read).
   */
  approve(agent: Agent & { runtimeRef: string }, ask: ApproveAsk | { refusal: string }, ownedNow: () => Agent | undefined): Promise<ChangeAnswer>;
  /** "Anyone can knock" on or off: the setting, and the door of a running bot at once. */
  setAllowKnocks(agent: Agent, on: boolean): Promise<ChangeAnswer>;
}

/** A request to let in, as the route read it. */
export interface ApproveAsk { code?: string | undefined; kind?: string | undefined; asSelf?: boolean | undefined; asMember?: string | undefined; generation?: string | undefined }

/** What pairing needs from the process it runs in. Functions only, so a test hands them fakes. */
export interface PairingDeps {
  store: Store;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** Being archived right now (the agent lifecycle service's marker): the agent is not free. */
  isArchiving: (agentId: string) => boolean;
}

/** The management agent is its owner's alone (OPS_ALONE in src/api/routeContext.ts; test/channelChanges.test.ts holds them equal). */
export const OPS_ALONE = 'Your Hatchabot agent is yours alone.';

const answer = (status: number, body: Record<string, unknown>): ChangeAnswer => ({ status, body });
const refuse = (status: number, error: string): ChangeAnswer => ({ status, body: { error } });

/** Pairing as one process runs it: its deps, the door, and the requests under way. */
interface Pairing {
  deps: PairingDeps;
  knocks: Pick<Knocks, 'kindForCode' | 'forgetKnocks' | 'restDoor' | 'openDoor' | 'openDoorWhenFree'>;
  /** Only the latest request may undo its desired setting (HB-1584): one marker per agent, only while requests run. */
  knockChanges: Map<string, { was: boolean }>;
}

function refuseAgentWork({ deps }: Pairing, agent: Agent): ChangeAnswer | undefined {
  const block = agentWorkRefusal(agent.id, { store: deps.store, requesterId: agent.ownerId, isArchiving: deps.isArchiving });
  return block && answer(409, { error: block.message, ...(block.operation && { operation: block.operation }) });
}

async function approve(p: Pairing, agent: Agent & { runtimeRef: string }, ask: ApproveAsk | { refusal: string }, ownedNow: () => Agent | undefined): Promise<ChangeAnswer> {
  const { store, providerFor, trace } = p.deps;
  const { kindForCode, forgetKnocks, restDoor } = p.knocks;
  const busy = refuseAgentWork(p, agent);
  if (busy) return busy;
  if (agent.state !== 'RUNNING') return refuse(409, 'Start the agent before approving a request.');
  if ('refusal' in ask) return refuse(400, ask.refusal);
  const code = ask.code;
  if (!code) return refuse(400, 'code required');
  // Hold through channel discovery, runtime approval and the seat commit.
  // A removal, move or stop must not finish underneath a late approval.
  return whileBusy(agent.id, 'pairing-approve', async reservation => {
    try {
      const epochs = ask.kind === 'telegram' || ask.kind === 'slack' ? undefined
        : pairingEpochs(store, agent, ask.asSelf ? agent.ownerId : ask.asMember);
      const kind = await kindForCode(agent, ask.kind, code);
      const fresh = ownedNow();
      if (!fresh || fresh.runtimeRef !== agent.runtimeRef || fresh.hostId !== agent.hostId || fresh.state !== agent.state) {
        return refuse(409, 'The agent changed while reading requests. Refresh and try again.');
      }
      if (!kind) return refuse(400, 'Unknown channel.');
      const channel = store.getChannelForAgent(agent.id, kind);
      // "That's me — link & approve" (owner-only by construction: the route
      // asks whose agent it is). Binds the owner seat + links the account's Telegram.
      const asSelf = ask.asSelf === true;
      const asMember = ask.asMember;
      if (asSelf && asMember) return refuse(400, 'Either this is you, or the person invited: not both.');
      if (!channel) return refuse(404, 'Not found');
      // Linking yourself is fine; letting anyone else into it is not (2026-09-30).
      if (agent.ops && !asSelf) return refuse(400, OPS_ALONE);
      const admitted = await admitMember(
        { store, provider: providerFor(agent.hostId), log: trace(agent.id) },
        {
          agentId: agent.id,
          runtimeRef: agent.runtimeRef,
          accountId: kind === 'telegram' ? channel.accountId : CHANNEL_ACCOUNT,
          code,
          kind,
          agentName: agent.name,
          sharedMemory: agent.sharedMemory,
          asSelf, epochs, reservation,
          ...(asMember ? { asMember, generation: ask.generation } : {}),
        },
      );
      // The Telegram invite's knock window has done its job once its person
      // is in: the one that named them, or else one that named nobody —
      // left open, it kept showing strangers for the rest of the half hour
      // (2026-09-30).
      if (kind === 'telegram' && !asSelf && !admitted.linkedInvitee) {
        const knockWins = store.pairingWindows(agent.id).filter((w) => w.seat.startsWith('telegram:') && isKnockWindow(w));
        const handle = normalizeHandle(admitted.username);
        const answered = knockWins.find((w) => w.expect && (w.expect === handle || w.expect === normalizeHandle(admitted.channelUserId)))
          ?? knockWins.find((w) => !w.expect);
        if (answered) store.closePairingWindow(agent.id, answered.seat);
      }
      // They are on the list now, so the door goes back to silence (unless
      // a window is still open for someone else, or the agent is open).
      await restDoor(agent);
      return answer(200, { approved: true, member: admitted });
    } catch (err) {
      if (err instanceof AdmitError) return refuse(err.status, err.userMessage);
      throw err;
    } finally {
      // Forgotten however it ends, as deny does: one refused after the
      // approval had taken the request from the store (the agent changed,
      // the seat could not be linked) left the knocks read before it for
      // half a minute, the request shown as waiting still (HB-1309).
      forgetKnocks(agent.id);
    }
  });
}

/**
 * Who may reach this agent on a messaging app. Off (the default) means
 * invitees and people you already know; on restores the old behaviour where
 * anyone who finds the bot can knock and wait for you to approve.
 */
async function setAllowKnocks(p: Pairing, agent: Agent, on: boolean): Promise<ChangeAnswer> {
  const { store, trace } = p.deps;
  const { restDoor, openDoor, openDoorWhenFree } = p.knocks;
  const { knockChanges } = p;
  // Turning it OFF is always allowed (it shuts a door); on, never for the manager (2026-09-30).
  if (agent.ops && on) return refuse(400, OPS_ALONE);
  // An overlapping request inherits the settled baseline, not an earlier
  // request's optimistic value: if both fail, that value must not survive.
  const change = { was: knockChanges.get(agent.id)?.was ?? !!agent.allowKnocks };
  knockChanges.set(agent.id, change);
  const superseded = () => answer(409, {
    allowKnocks: !!store.getAgent(agent.id)?.allowKnocks,
    error: 'Another request changed this setting. The latest setting has been kept; refresh to see it.',
  });
  try {
    const was = change.was;
    store.setAllowKnocks(agent.id, on);
    trace(agent.id)('agent.allow_knocks', { on });
    // Opened on the running bot, or not at all. A write its runtime refused
    // (its volume unavailable) was ignored: 200, the setting kept, and the
    // bot went on dropping new people's messages, with nothing to try again,
    // since the sweep leaves an open door alone (HB-0995). Not taken: the
    // setting goes back, and a door this opened rests again (the sweep
    // finishes that if it fails too). An app its running config does not
    // have (`no-account`: an image without that app's plugin is built
    // without it) has no door to open now, and is not a refusal: its next
    // build writes the door from the setting. Only a write that failed is
    // (openDoor).
    // Turned on while a change holds the agent (a rebuild that may have
    // written its config, the door shut, already): the live write is skipped
    // while it rebuilds, or lands on a config the rebuild then replaces, and
    // "on" waited for the next rebuild (HB-1156). Once the change ends, the
    // door is opened on what runs then, the same way. One that does not take
    // it keeps the setting the owner was answered with (its next build writes
    // the door from it), and says so on its timeline: put back, the setting
    // changed with no word to anyone (HB-1156 review). Kept in the store
    // meanwhile: a restart during the wait lost it (HB-1264).
    if (on && !was && agentWorkRefusal(agent.id)) openDoorWhenFree(agent.id);
    // Live, not at the next rebuild: "anyone can knock" that only takes
    // effect in a minute or two is a setting people press twice.
    // Each of a press's writes waits for the agent's turn at its chat apps
    // half a minute at most (one for each app, and one for a look again: a
    // few times that, with several apps): behind a slow one (a removal on a
    // machine that answers slowly) it waited as long as that took, the
    // button pressed and nothing said (HB-1554). A rest that waited that long
    // is left waiting, on its own, and lands when its turn comes: turned off,
    // the setting is off, and the door shuts then (the sweep shuts it too);
    // turned on again by then, it writes nothing (restDoor asks in its turn).
    const rest = async (a: typeof agent, wait = true) => {
      const r = wait ? await restDoor(a, { waitMs: PRESS_WAIT_MS }) : 'busy';
      if (r === 'busy') void restDoor(a).catch(() => {});
    };
    if (agent.runtimeRef && agent.state === 'RUNNING') {
      if (on) {
        const refused = await openDoor(agent, { waitMs: PRESS_WAIT_MS });
        if (knockChanges.get(agent.id) !== change) return superseded();
        if (refused) {
          store.setAllowKnocks(agent.id, was);
          trace(agent.id)('agent.allow_knocks', { on: was, undone: true });
          // Refused for its wait, the rest behind it would wait as long again: left to wait on its own.
          if (!was) await rest({ ...agent, allowKnocks: false }, !refused.busy);
          if (knockChanges.get(agent.id) !== change) return superseded();
          const stays = `It stays ${was ? 'open to knocks' : 'invite only'}.`;
          return answer(refused.busy ? 409 : 502, {
            allowKnocks: was,
            error: refused.busy ? `${refused.why} ${stays}` : `Its bot did not take the change — is its machine awake? ${stays} Try again in a moment, or Rebuild it.`,
          });
        }
      } else {
        await rest({ ...agent, allowKnocks: false });
      }
    }
    if (knockChanges.get(agent.id) !== change) return superseded();
    return answer(200, { allowKnocks: on });
  } finally {
    if (knockChanges.get(agent.id) === change) knockChanges.delete(agent.id);
  }
}

export function createPairingChanges(deps: PairingDeps, knocks: Pairing['knocks']): PairingChanges {
  // Only the latest request may undo its desired setting (HB-1584). Markers
  // exist only while requests run; persisted settings remain in the Store.
  const knockChanges = new Map<string, { was: boolean }>();
  const p: Pairing = { deps, knocks, knockChanges };
  return {
    approve: (agent, ask, ownedNow) => approve(p, agent, ask, ownedNow),
    setAllowKnocks: (agent, on) => setAllowKnocks(p, agent, on),
  };
}
