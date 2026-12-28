import { createHash } from 'node:crypto';
import { fieldsLeftOut, leftOutNote } from '../../domain/templateParams.js';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { AgentBusyError, whileBusy } from '../coordination/busy.js';
import { autoSnapshot, CORE_FILES, CoreFileLinkError, CoreFileTooBigError, MAX_FILE_BYTES, putFileInPlace, readCoreFile, SnapshotError, writeFileInAgent } from './snapshots.js';
import { TurnRefused, type CoreFileTurns } from './coreFileTurns.js';

// Workspace file editing — the "full OpenClaw interface" promise (§9.3):
// the persona and memory are the user's files, editable from the app.
// Same triple the snapshot system protects — one source of truth.
export const EDITABLE_FILES = new Set<string>(CORE_FILES);
export const workspacePath = (slug: string, name: string) =>
  `/home/node/.openclaw/agents/${slug}/agent/${name}`;

/** Why not, with the status the route answers and its words; `code` names a case the page decides on. */
export type FileRefusal = { ok: false; status: number; error: string; code?: 'changed' };

/**
 * An agent's core files (SOUL.md, AGENTS.md, MEMORY.md) read and saved from
 * the app's Personality and Knowledge panes (HB-0808 step 13, part of the
 * agent files service, files.ts). Who may ask, the file's name, the body and
 * the agent's state are the route's checks (src/api/data/fileRoutes.ts); a save
 * then takes the agent's core-files turn and the busy flag, snapshots first,
 * and keeps the template layer in step. Nothing here knows HTTP: a refusal
 * is a result with its status and words.
 */
export interface CoreFiles {
  /** The file as it is, read under the snapshot's cap; one that is not there is editable as empty, its `revision` null. */
  read(agent: Agent, name: string): Promise<{ ok: true; body: { name: string; content: string; revision: string | null; missing?: true } } | FileRefusal>;
  /**
   * Save it: the files turn, then the busy flag, a snapshot first. Throws what it does not word.
   * `expected`: the revision the text was written from (HB-2111). The file is then replaced only
   * while it is still that one, or refused as `changed`: an agent writes to its own MEMORY.md.
   * Without it (the manager, a page from before it) the file is replaced whatever it is now.
   * `warning`: the setup fields the file filled in before and does not now (HB-2110).
   */
  save(agent: Agent, name: string, content: string, expected?: string | null): Promise<{ ok: true; body: { saved: true; revision: string; warning?: string } } | FileRefusal>;
}

export interface CoreFilesDeps {
  store: Store;
  providerFor: (hostId: string) => RuntimeProvider;
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  turns: CoreFileTurns;
}

export function createCoreFiles(deps: CoreFilesDeps): CoreFiles {
  const { store, providerFor, trace, turns } = deps;
  const { withCoreFilesTurn, freshRunning } = turns;
  const snapshotDeps = (agent: Agent) => ({
    store,
    provider: providerFor(agent.hostId),
    log: trace(agent.id),
  });

  const read: CoreFiles['read'] = async (agent, name) => {
    // The snapshot read: the same cap (an unbounded cat of a corrupt
    // multi-MB file would balloon responses, audit 2026-09-04 #3), counted
    // in bytes (a multibyte-heavy file just over the cap arrived truncated
    // mid-character and was saved back truncated, 10th audit), and it tells
    // a failed read from an empty file. `head … || true` answered a runner
    // asleep or a daemon down with 200 and '', the editor showed an empty
    // file ready to save, and a Save wrote nothing over the real one
    // (review 2026-10-23). A failed read is a 502 now, and nothing loads.
    // Never through a link (HB-2033): SOUL.md made a link to another file of
    // the agent's home (its config, keys and all) showed that file here, to
    // a signed-in read the Files tab's step-up never asked of. One that is a
    // link, a hard link, a folder or not a plain file is refused, saying what
    // it is and how to put a file in its place; a Save writes a file of its
    // own over a link, never through it.
    let content: string | undefined, revision: string | null = null;
    try {
      content = await readCoreFile(providerFor(agent.hostId), agent.runtimeRef!, agent.slug, name, { onRevision: (sha256) => { revision = sha256; } });
    } catch (err) {
      if (err instanceof CoreFileLinkError) {
        const folder = err.kind !== 'link' && err.kind !== 'hardlink';
        return { ok: false, status: 409, error: `${name} is ${err.what}, which the editor does not open. To edit it here, ${putFileInPlace(name, err.kind)}${folder ? ', then open it again' : ''}.` };
      }
      if (err instanceof CoreFileTooBigError) {
        return { ok: false, status: 413, error: `${name} is over ${MAX_FILE_BYTES / 1024}KB — edit it in chat instead.` };
      }
      if (err instanceof SnapshotError) return { ok: false, status: 502, error: `${err.userMessage} Nothing was loaded.` };
      return { ok: false, status: 502, error: `Couldn't read ${name} — is the agent's machine awake? Nothing was loaded.` };
    }
    // A file that is not there is editable as empty: saving creates it.
    // Said apart from one that is there and empty.
    return content === undefined
      ? { ok: true, body: { name, content: '', revision, missing: true } }
      : { ok: true, body: { name, content, revision } };
  };

  const save: CoreFiles['save'] = async (agent, name, content, expected) => {
    // base64 through the shell so arbitrary content can't break quoting.
    const b64 = Buffer.from(content, 'utf8').toString('base64');
    const revision = createHash('sha256').update(content, 'utf8').digest('hex');
    let changed = false, warning: string | undefined;
    try {
      // The files turn first, then the busy flag, as Apply values takes
      // them: a snapshot by hand reading the files meanwhile kept the old
      // file with the layer this save stores, or the reverse (HB-0566).
      const res = await withCoreFilesTurn(agent.id, () => whileBusy(agent.id, 'file-save', async () => {
        const fresh = freshRunning(agent.id, () => 'Start the agent to edit its files.');
        // Version the files BEFORE overwriting — a bad save must be recoverable.
        await autoSnapshot(snapshotDeps(fresh), agent.id, 'pre-edit');
        let r = await writeFileInAgent(providerFor(fresh.hostId), fresh.runtimeRef, workspacePath(fresh.slug, name), b64, {},
          expected === undefined ? undefined : { sha256: expected });
        if (r.code === 3 && /it changed meanwhile/.test(r.stderr)) {
          // This very text is there already (Save pressed again, its first answer lost): saved, and its layer below.
          const found = await read(fresh, name);
          if (found.ok && found.body.revision === revision) r = { ...r, code: 0 };
          else changed = true;
        }
        // Keep the template layer in step with a direct edit: the layer is
        // what "Apply values" re-renders from, and a frozen import-time copy
        // silently REVERTED any approved rewrite on the next value change
        // (audit 2026-09-03). The edited content becomes the layer — any
        // {{placeholders}} it still contains keep rendering; prose it
        // hard-coded stays as written.
        // Its one key, the rest as it is now: written back whole as read
        // before the write, a persona changed meanwhile went back (HB-0567).
        // Before the turn ends, so a snapshot after it has the pair.
        const now = store.getAgent(agent.id);
        if (r.code === 0 && now?.paramFiles && (name === 'SOUL.md' || name === 'AGENTS.md')) {
          const key = name === 'SOUL.md' ? 'soul' : 'agents';
          warning = leftOutNote(name, fieldsLeftOut(now.parameters, now.paramFiles[key], content));
          store.setAgentParamFile(agent.id, key, content);
        }
        return r;
      }));
      if (changed) {
        return { ok: false, status: 409, code: 'changed', error: `${name} changed after you opened it (an agent writes to its own files too), so nothing was saved.` };
      }
      if (res.code !== 0) return { ok: false, status: 500, error: 'Write failed' };
      return { ok: true, body: { saved: true, revision, ...(warning && { warning }) } };
    } catch (err) {
      if (err instanceof TurnRefused) return { ok: false, status: err.status, error: err.message };
      if (err instanceof AgentBusyError) return { ok: false, status: 409, error: err.userMessage };
      throw err;
    }
  };

  return { read, save };
}
