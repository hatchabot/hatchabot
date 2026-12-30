/**
 * The sections of an agent's AGENTS.md that Hatchabot keeps: its data
 * sources, memory policy and budget, operator, where to install tools, its
 * Google accounts, where scheduled results go, the manager's own notes, and
 * its peers with their call-agent tool. Written at setup and at each rebuild,
 * and by the held sync of a running agent (docsSync.ts); the memory budget on
 * its own when its cap changes; and Hatchabot's install notes taken out of
 * TOOLS.md. (HB-1620: this was in lifecycle/provision.ts.)
 */
import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { Store } from '../../store/store.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import { readWholeCoreFile, workspacePath, writeFileInAgent } from './snapshots.js';
import { foldersAtBuild } from '../coordination/foldersAtBuild.js';
import { conversationDeliverySupported } from '../schedules/crons.js';
import { attachedGoogleAccounts } from '../google/googleConnections.js';
import { dataSourcesSection, GOOGLE_ACCOUNTS_HEADING, googleAccountsSection, memoryPolicySection, operatorSection, peerOneLine, peerToolsSection, extractSection, fenceDisagreement, readFences, removeSection, replaceSection, scheduledResultsSection, unsureSections, PEERS_HEADING, DATA_SOURCES_HEADING, INSTALL_HEADING, OPERATOR_HEADING, SCHEDULED_RESULTS_HEADING, toolsMdWithoutInstallSection, withInstallSection } from '../../openclaw/workspace.js';
import { memoryBudgetSection, memoryCapFor } from '../../domain/memoryCap.js';
import type { Agent } from '../../domain/types.js';
import { opsSection, OPS_MANAGED_HEADINGS, OPS_RENAMED_HEADINGS } from '../../ops/opsAgent.js';

/**
 * The `call-agent` tool installed on agents granted peers: consults a peer by
 * name (resolved via ~/.openclaw/peers.json) through the control plane, using
 * the agent's injected call token, and prints the reply. Node so JSON handling
 * and fetch are clean; base64-shipped onto the volume.
 */
const CALL_AGENT_SCRIPT = `#!/usr/bin/env node
const fs = require('fs');
const [peer, msg] = process.argv.slice(2);
if (!peer || !msg) { console.error('usage: call-agent "<peer name>" "<message>"'); process.exit(2); }
const url = process.env.HATCHABOT_INTERNAL_URL ?? process.env.AGENTCLAW_INTERNAL_URL, tok = process.env.HATCHABOT_AGENT_TOKEN ?? process.env.AGENTCLAW_AGENT_TOKEN; // pre-rename containers carry the old names
if (!url || !tok) { console.error('This agent has no peers configured.'); process.exit(1); }
let peers = [];
try { peers = JSON.parse(fs.readFileSync(process.env.HOME + '/.openclaw/peers.json', 'utf8')); } catch {}
const q = peer.toLowerCase();
const hit = peers.find((p) => p.name.toLowerCase() === q) || peers.find((p) => p.name.toLowerCase().includes(q));
if (!hit) { console.error('Unknown peer "' + peer + '". Available: ' + peers.map((p) => p.name).join(', ')); process.exit(1); }
(async () => {
  try {
    const r = await fetch(url + '/v1/agents/' + hit.id + '/message', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
      body: JSON.stringify({ text: msg }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('consult failed: ' + (j.error || r.status)); process.exit(1); }
    console.log(j.reply || '(no reply)');
  } catch (e) { console.error('consult error: ' + e.message); process.exit(1); }
})();
`;

/**
 * What agentsmd.section_unsure last said of each agent: a hash of the file and
 * the headings. Every sync (each rebuild, each change to its sources, peers or
 * accounts) found the same fence, and the agent's Activity filled with the
 * same line (third review of HB-0520). Said again when either changes. At
 * most UNSURE_SAID_MAX agents, the least lately said going first: nothing
 * else forgets an agent deleted or archived with its fence unsure (sixth
 * review); one forgotten is said again at its next sync.
 */
const unsureSaid = new Map<string, string>();

/** The same for syncMemoryBudget's own Memory budget section (agentsmd.sync_unsure): said once per file. */
const budgetUnsureSaid = new Map<string, string>();

const UNSURE_SAID_MAX = 200;

/**
 * Say it once for this agent's file: `what` is what is said of it (a hash
 * of the file and its unsure headings, or that it is a link, HB-2061); said
 * again when that changes. The map holds what was last said of each agent's
 * AGENTS.md (and of its TOOLS.md, under a key of its own), and forgets it
 * once a plain file is read with nothing to say.
 */
function sayOnce(said: Map<string, string>, agentId: string, what: string, say: () => void): void {
  if (said.get(agentId) === what) return;
  said.delete(agentId);
  if (said.size >= UNSURE_SAID_MAX) said.delete(said.keys().next().value!);
  said.set(agentId, what);
  say();
}

/**
 * Keep AGENTS.md's "## Data sources" section in step with what the agent
 * actually has mounted/checked out. Without this, adding a repo dropped the
 * files on the volume and left the agent with no idea they existed — the owner
 * had to describe the paths by hand. Only that one section is rewritten; the
 * rest of the file is the user's. Best-effort: a failure here must never fail a
 * provision or rebuild. True when there is nothing more for it to do: the
 * sections are on the file (written now, or already), or there is no file
 * yet (its seed writes them) or no agent; false when its read or its write
 * failed or did not answer, so a sync owed (routes.ts `syncDocsHeld`) stays
 * owed (HB-0834 review).
 * Read by the checked read (readWholeCoreFile), never through a link
 * (HB-2061): `cat` followed one, and the sections were written back with
 * what it led to as the agent's own AGENTS.md, which every checked read then
 * took for its own. An AGENTS.md that is a link, a hard link, a folder or
 * another kind of entry, or too large to read (HB-2162), is left as it is,
 * nothing written into it, and said on the agent once
 * (agentsmd.sync_skipped); true, as there is nothing more it can do until a
 * file of the agent's own that it reads is there. Its peers' tool is still
 * kept in step.
 */
export async function syncDataSourceDocs(
  deps: { store: Store; provider: RuntimeProvider },
  agentId: string,
  runtimeRef: string,
  log: (event: string, detail: Record<string, unknown>) => void,
  /** `turn`: the per-agent turn its AGENTS.md write waits for, the one a save and the budget's write take (withAgentsMdTurn). */
  opts: { turn?: <T>(write: () => Promise<T>) => Promise<T> } = {},
): Promise<boolean> {
  const { store, provider } = deps;
  const agent = store.getAgent(agentId);
  if (!agent) return true;
  // Legacy shared folders are read-only mounts and belong in the list too.
  const built = foldersAtBuild(store, agentId);
  const sources = [
    ...(agent.sharedPaths ?? []).map((p) => ({
      kind: 'folder',
      access: 'ro',
      mountName: basename(p.replace(/\/+$/, '')),
      hostPath: p,
      atBuild: built.get(p),
    })),
    ...store.listDataSources(agentId).map((d) => ({ ...d, atBuild: d.kind === 'folder' && d.hostPath ? built.get(d.hostPath) : undefined })),
  ];
  const path = `/home/node/.openclaw/agents/${agent.slug}/agent/AGENTS.md`;
  /**
   * The call-agent tool and its peer manifest, for the peers it is granted
   * now; with none, a previous grant's taken away, so it is neither still
   * advertised nor installed. Best-effort. Its peers, for their section.
   */
  const peerTools = async (): Promise<Agent[]> => {
    const peers = store.listAgentPeers(agentId).map((id) => store.getAgent(id)).filter((a): a is Agent => !!a && a.state !== 'DELETED');
    if (peers.length) {
      const b64s = Buffer.from(CALL_AGENT_SCRIPT, 'utf8').toString('base64');
      const b64m = Buffer.from(JSON.stringify(peers.map((p) => ({ name: peerOneLine(p.name), id: p.id }))), 'utf8').toString('base64');
      await provider
        .execShell(
          runtimeRef,
          `set -e; mkdir -p ~/.local/bin ~/.openclaw; ` +
            `echo ${JSON.stringify(b64s)} | base64 -d > ~/.local/bin/call-agent && chmod 755 ~/.local/bin/call-agent; ` +
            `echo ${JSON.stringify(b64m)} | base64 -d > ~/.openclaw/peers.json`,
        )
        .catch((e) => log('peer_tools.failed', { agentId, error: String((e as Error).message ?? e) }));
    } else {
      await provider
        .execShell(runtimeRef, 'rm -f ~/.local/bin/call-agent ~/.openclaw/peers.json')
        .catch(() => {});
    }
    return peers;
  };
  try {
    // Read → compute HERE → write, applying BOTH platform-managed AGENTS.md
    // sections in ONE read-modify-write: the data-sources list AND the
    // memory-policy habit. Folding memory-policy in here (rather than a second
    // sync) means a single write, and it reaches EXISTING agents on rebuild —
    // not just freshly-seeded ones (2026-09-06: the memory-save/recover
    // instruction otherwise never landed on agents already created).
    const read = await readWholeCoreFile(provider, runtimeRef, agent.slug, 'AGENTS.md', 'text');
    if ('failed' in read) return false; // not run (its container not up, its machine not answering)
    if ('refused' in read) {
      const { kind } = read.refused;
      sayOnce(unsureSaid, agentId, `not-plain:${kind}`, () => log('agentsmd.sync_skipped', { agentId, kind }));
      await peerTools();
      return true;
    }
    const text = read.content;
    if (!text.trim()) return true; // no file yet — seed owns it
    // A section its code fences make unsure is left as it is (HB-0520): said
    // on the agent, so an owner who took an account or a peer away can see why
    // AGENTS.md still names it, and what to fix.
    // Each text's fences are read once and passed to every question asked of
    // it; a section that changes the text reads the new one (seventh review),
    // then lets the others in: a dozen readings of a long file in one piece
    // held the server for seconds (HB-2162).
    let next = text;
    let fences = readFences(next);
    const take = async (to: string) => {
      if (to === next) return;
      next = to;
      fences = readFences(next);
      await new Promise((r) => setImmediate(r));
    };
    const unsure = unsureSections(next, [
      DATA_SOURCES_HEADING, '## Memory policy', '## Memory budget', OPERATOR_HEADING, INSTALL_HEADING,
      GOOGLE_ACCOUNTS_HEADING, SCHEDULED_RESULTS_HEADING, PEERS_HEADING, ...(agent.ops ? OPS_MANAGED_HEADINGS : []),
    ], fences);
    if (!unsure.length) unsureSaid.delete(agentId);
    else {
      const said = createHash('sha256').update(text).update('\0').update(unsure.join('\n')).digest('hex');
      sayOnce(unsureSaid, agentId, said, () => log('agentsmd.section_unsure', { agentId, headings: unsure, ...fenceDisagreement(next, fences) }));
    }
    await take(replaceSection(next, DATA_SOURCES_HEADING, dataSourcesSection(sources), fences));
    await take(replaceSection(next, '## Memory policy', memoryPolicySection(agent.sharedMemory), fences));
    // Its memory budget: what its container has, so it sizes jobs to fit.
    // A section that already says the cap it has now, in either wording, is
    // left as it is: AGENTS.md is not rewritten for no change. One that does
    // not is written in the seed's words when its container has just started
    // on that cap (no `turn`: a seed or a rebuild), and otherwise, in a
    // running container (a held sync, `turn`), in the live words, as
    // syncMemoryBudget writes them: the cap changed after it started, so
    // `HATCHABOT_MEMORY_CAP` in its environment is the old one.
    const cap = memoryCapFor(store, agent);
    if (!next.includes(memoryBudgetSection(cap)) && !next.includes(memoryBudgetSection(cap, { live: true }))) {
      await take(replaceSection(next, '## Memory budget', memoryBudgetSection(cap, { live: !!opts.turn }), fences));
    }
    // The operator identity: injected so every agent already knows who it serves.
    await take(replaceSection(next, OPERATOR_HEADING, operatorSection(store.getOperatorProfile(agent.ownerId)), fences));
    // Where to install tools: here, not TOOLS.md, which OpenClaw 2026.9 does not read (HB-0397).
    await take(withInstallSection(next, fences));
    // The Google accounts it holds: it could not otherwise know (HB-0394).
    const google = attachedGoogleAccounts(store, agentId);
    await take(google.length ? replaceSection(next, GOOGLE_ACCOUNTS_HEADING, googleAccountsSection(google), fences) : removeSection(next, GOOGLE_ACCOUNTS_HEADING, fences));
    // Where scheduled results go, for an agent in no chat app only: one asked
    // in its web chat told its owner it needed Telegram (2026-10-12). Adding or
    // removing a chat app rebuilds the agent, which brings this back here.
    if (store.listChannelsForAgent(agentId).length === 0) {
      const version = await provider.info(runtimeRef).then((i) => i.openclawVersion, () => undefined);
      await take(replaceSection(next, SCHEDULED_RESULTS_HEADING, scheduledResultsSection(agent.slug, conversationDeliverySupported(version)), fences));
    } else {
      await take(removeSection(next, SCHEDULED_RESULTS_HEADING, fences));
    }
    // The management agent's own notes are Hatchabot's: keep the sections that
    // go stale between releases current on every build, instead of only when
    // the agent was first created (it refused work it could do, 2026-09-19).
    if (agent.ops) {
      // A renamed section takes the old one's place; never both.
      for (const [was, now] of Object.entries(OPS_RENAMED_HEADINGS)) {
        if (!next.split('\n').some((l) => l.trimEnd() === was)) continue;
        await take(next.split('\n').some((l) => l.trimEnd() === now) ? removeSection(next, was, fences) : replaceSection(next, was, opsSection(now) ?? '', fences));
      }
      for (const heading of OPS_MANAGED_HEADINGS) {
        const section = opsSection(heading);
        if (section) await take(replaceSection(next, heading, section, fences));
      }
    }
    // Agent-to-agent: install the call-agent tool + peer manifest, and list the
    // granted peers in AGENTS.md so the agent knows it can consult them.
    const peers = await peerTools();
    await take(peers.length ? replaceSection(next, '## Peers', peerToolsSection(peers.map((p) => ({ name: p.name }))), fences) : removeSection(next, '## Peers', fences));
    if (next === text) return true; // already current: never churn the user's file
    const b64 = Buffer.from(next, 'utf8').toString('base64');
    // tmp+mv so a failure can't leave AGENTS.md truncated.
    // Through the helper: above ~96 KB it goes on stdin (one shell argument
    // caps at 128 KiB; a big AGENTS.md never synced again — night review).
    const write = () => writeFileInAgent(provider, runtimeRef, path, b64);
    const res = await (opts.turn ? opts.turn(write) : write());
    if (res.code !== 0) { log('agentsmd.sync_failed', { agentId, stderr: res.stderr.slice(0, 300) }); return false; }
    log('agentsmd.synced', { agentId, sources: sources.length });
    return true;
  } catch (e) {
    log('agentsmd.sync_error', { agentId, error: String((e as Error).message ?? e) });
    return false;
  }
}

/**
 * Only the "## Memory budget" section of AGENTS.md, rewritten for the cap
 * the agent's container has now (tellMemoryBudget, HB-0599): read, that
 * section replaced, and written only if the file is still what was read,
 * checked and renamed in `turn`, the per-agent turn a save of AGENTS.md
 * takes (writeFileInAgent's ifUnchanged). It runs without the busy flag, so
 * it touches nothing else: the agent's peers, its call-agent tool and the
 * other sections stay with the syncs that hold it (syncDataSourceDocs).
 * Read as bytes (base64), so the hash checked before the rename is of the
 * file as it is, and every byte outside the section is written back as it
 * was, one that is not UTF-8 included; by the checked read, never through a
 * link (HB-2061), as syncDataSourceDocs reads it: one that is a link, a hard
 * link, a folder or another kind of entry is left as it is, and said once
 * ('failed': the budget was not told).
 * 'changed': the file changed after it was read; nothing was written.
 */
export async function syncMemoryBudget(
  deps: { store: Store; provider: RuntimeProvider },
  agentId: string,
  runtimeRef: string,
  log: (event: string, detail: Record<string, unknown>) => void,
  turn?: <T>(commit: () => Promise<T>) => Promise<T>,
): Promise<'written' | 'current' | 'changed' | 'failed'> {
  const { store, provider } = deps;
  const slug = store.getAgent(agentId)?.slug;
  if (!slug) return 'failed';
  const path = workspacePath(slug, 'AGENTS.md');
  try {
    const read = await readWholeCoreFile(provider, runtimeRef, slug, 'AGENTS.md', 'base64');
    if ('failed' in read) return 'failed';
    if ('refused' in read) {
      const { kind } = read.refused;
      sayOnce(budgetUnsureSaid, agentId, `not-plain:${kind}`, () => log('agentsmd.sync_skipped', { agentId, kind, heading: '## Memory budget' }));
      return 'failed';
    }
    const raw = Buffer.from(read.content, 'base64');
    // One char per byte: the section is found by its ASCII heading, and the bytes around it kept.
    const text = raw.toString('latin1');
    if (!text.trim()) { budgetUnsureSaid.delete(agentId); return 'current'; } // no file yet — seed owns it
    // The cap as stored once the file is read: a change since asks again.
    const agent = store.getAgent(agentId);
    if (!agent) return 'failed';
    // A section that already says the cap it has, in either wording (as a
    // seed wrote it, or as a change of its cap made while it ran wrote it),
    // is current, as syncDataSourceDocs reads it: not rewritten for no change.
    const cap = memoryCapFor(store, agent);
    if ([memoryBudgetSection(cap), memoryBudgetSection(cap, { live: true })].some((said) => raw.includes(Buffer.from(said, 'utf8')))) { budgetUnsureSaid.delete(agentId); return 'current'; }
    const mark = `hatchabot-memory-budget-${randomUUID()}`;
    const parts = replaceSection(text, '## Memory budget', mark).split(mark);
    // A section its code fences leave unsure is left as it is (HB-0520): the
    // budget is not told there. Said once for this file, as syncDataSourceDocs
    // says its own: a class edit tells each member, and each would say it again.
    if (parts.length !== 2) {
      // The file and the cap it was not told: another cap that fails on the same fence is said too.
      const said = createHash('sha256').update(raw).update('\0').update(memoryBudgetSection(cap)).digest('hex');
      sayOnce(budgetUnsureSaid, agentId, said, () => log('agentsmd.sync_unsure', { agentId, heading: '## Memory budget' }));
      return 'failed';
    }
    budgetUnsureSaid.delete(agentId);
    const [before, after] = parts as [string, string];
    const next = Buffer.concat([Buffer.from(before, 'latin1'), Buffer.from(memoryBudgetSection(cap, { live: true }), 'utf8'), Buffer.from(after, 'latin1')]);
    if (next.equals(raw)) return 'current';
    const sha256 = createHash('sha256').update(raw).digest('hex');
    const res = await writeFileInAgent(provider, runtimeRef, path, next.toString('base64'), {}, { sha256, hold: turn });
    if (res.code === 3 && /it changed meanwhile/.test(res.stderr)) { log('agentsmd.sync_raced', { agentId }); return 'changed'; }
    if (res.code !== 0) { log('agentsmd.sync_failed', { agentId, stderr: res.stderr.slice(0, 300) }); return 'failed'; }
    log('memory.budget_told', { agentId, cap });
    return 'written';
  } catch (e) {
    log('agentsmd.sync_error', { agentId, error: String((e as Error).message ?? e) });
    return 'failed';
  }
}

/**
 * Take Hatchabot's install section out of the agent's TOOLS.md, once
 * syncDataSourceDocs has put it in AGENTS.md (HB-0397): OpenClaw 2026.9 does
 * not read TOOLS.md, and on an image that still does, two copies would go out
 * with every call. The agent's own notes in TOOLS.md stay; a file left with
 * nothing of the agent's (the title Hatchabot gave one it created) is removed.
 * Nothing is done while AGENTS.md lacks the section (no AGENTS.md yet, a read
 * that failed): the notes are never in neither file.
 */
export async function syncInstallDocs(
  deps: { store: Store; provider: RuntimeProvider },
  agentId: string,
  runtimeRef: string,
  log: (event: string, detail: Record<string, unknown>) => void,
): Promise<void> {
  const { store, provider } = deps;
  const agent = store.getAgent(agentId);
  if (!agent) return;
  const path = workspacePath(agent.slug, 'TOOLS.md');
  const q = JSON.stringify(path);
  try {
    // Both by the checked read, never through a link (HB-2061): `cat` read
    // what one led to, and a TOOLS.md that was one was written back as a
    // plain copy of it; a fifo held each `cat` until its call timed out, at
    // every rebuild and setup. An AGENTS.md that is not a plain file of its
    // own decides nothing here: the docs sync, run just before, says so.
    const agentsRead = await readWholeCoreFile(provider, runtimeRef, agent.slug, 'AGENTS.md', 'text');
    if ('failed' in agentsRead) { log('installdocs.failed', { agentId, stderr: agentsRead.failed.stderr.slice(0, 300) }); return; }
    if ('refused' in agentsRead) return;
    // Fence-aware: a heading quoted in an example is not the section.
    if (!extractSection(agentsRead.content, INSTALL_HEADING)) return;
    // A read that failed (a timeout, a restarting container) is not an empty file.
    const read = await readWholeCoreFile(provider, runtimeRef, agent.slug, 'TOOLS.md', 'text');
    if ('failed' in read) { log('installdocs.failed', { agentId, stderr: read.failed.stderr.slice(0, 300) }); return; }
    // Left as it is, and said, once: any old notes in it stay until a file of its own that is read is there.
    const said = `${agentId}/TOOLS.md`;
    if ('refused' in read) {
      const { kind } = read.refused;
      sayOnce(unsureSaid, said, `not-plain:${kind}`, () => log('installdocs.skipped', { agentId, name: 'TOOLS.md', kind }));
      return;
    }
    unsureSaid.delete(said);
    if (!read.content) return; // no TOOLS.md: nothing to take out
    const next = toolsMdWithoutInstallSection(read.content);
    if (next === read.content) return; // none of Hatchabot's in it: never churn the agent's file
    const res = next === null
      ? await provider.execShell(runtimeRef, `rm -f ${q}`)
      // Through the helper: above ~96 KB it goes on stdin (one shell argument caps at 128 KiB).
      : await writeFileInAgent(provider, runtimeRef, path, Buffer.from(next, 'utf8').toString('base64'));
    if (res.code !== 0) { log('installdocs.failed', { agentId, stderr: res.stderr.slice(0, 300) }); return; }
    log('installdocs.toolsmd_cleaned', { agentId, removed: next === null });
  } catch (e) {
    log('installdocs.error', { agentId, error: String((e as Error).message ?? e) });
  }
}
