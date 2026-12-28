import { z } from 'zod';
import { isFileField, namedFields, placeholdersIn, putBack } from '../../domain/templateParams.js';
import type { Agent, TemplateParam } from '../../domain/types.js';
import { DATA_SOURCES_HEADING, GOOGLE_ACCOUNTS_HEADING, INSTALL_HEADING, OPERATOR_HEADING, PEERS_HEADING, readSection, removeInstallSections, removeSectionEverywhere, replaceSection, SCHEDULED_RESULTS_HEADING, unsureSections, withInstallSection } from '../../openclaw/workspace.js';
import { OPS_MANAGED_HEADINGS, OPS_RENAMED_HEADINGS } from '../../ops/opsAgent.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { AgentBusyError, whileBusy } from '../coordination/busy.js';
import { refused, said, type Answer } from '../consult/answers.js';
import { workspacePath } from '../files/coreFiles.js';
import { TurnRefused } from '../files/coreFileTurns.js';
import { autoSnapshot, CoreFileLinkError, CoreFileTooBigError, MAX_FILE_BYTES, putFileInPlace, readCoreFile, SnapshotError, writeFileInAgent } from '../files/snapshots.js';
import { applyParamValues, checkedFileHashes, readTemplateOriginal, renderedTooBig, renderPersona, resolveParamValues } from '../transfer/template.js';
import { TransferError } from '../transfer/transfer.js';

/** The AGENTS.md sections Hatchabot keeps (files/agentsMd.ts, syncDataSourceDocs), but its install section. */
const KEPT_SECTIONS = [DATA_SOURCES_HEADING, '## Memory policy', '## Memory budget', OPERATOR_HEADING, GOOGLE_ACCOUNTS_HEADING, SCHEDULED_RESULTS_HEADING, PEERS_HEADING];

/**
 * AGENTS.md rendered from the layer, with the sections Hatchabot keeps as the
 * live file has them now. The layer holds them as they were when it was made
 * (a master's own file on its first edit): rendered over the file, it put
 * back the accounts, folders and peers taken away since and dropped the ones
 * added, until the next rebuild (HB-0959). A section the live file does not
 * have goes; one either text's code fences leave unsure is refused, naming it,
 * as a pushed definition is.
 */
function withLiveSections(rendered: string, live: string, ops: boolean): string {
  const headings = [...KEPT_SECTIONS, ...(ops ? [...OPS_MANAGED_HEADINGS, ...Object.keys(OPS_RENAMED_HEADINGS)] : [])];
  const unsure = [...unsureSections(live, [...headings, INSTALL_HEADING]), ...unsureSections(rendered, [...headings, INSTALL_HEADING])][0];
  if (unsure) throw new TransferError(`AGENTS.md has a code fence that doesn't close above "${unsure.replace(/^#+ /, '')}"; fix it, then apply the values again.`);
  let out = rendered;
  for (const heading of headings) {
    const now = readSection(live, heading).text;
    out = now ? replaceSection(out, heading, now) : removeSectionEverywhere(out, heading);
  }
  return readSection(live, INSTALL_HEADING).text ? withInstallSection(out) : removeInstallSections(out);
}

/** The setup values a form sends, or those it showed. */
const SentValues = z.record(z.string().max(64), z.string().max(2000)).refine((r) => Object.keys(r).length <= 24).optional();

/**
 * What a form sent, with a field it left as it showed it (`was`) as it is
 * stored now: one set from another page since went back to its older value
 * (HB-2207). A stored value its field no longer takes (the option is gone) is
 * what the form showed; a field it never showed is only as stored.
 */
function leftAsStored(fields: TemplateParam[], sent: Record<string, string>, was: Record<string, string>, stored: Record<string, string> = {}): Record<string, string> {
  const own = (r: Record<string, string>, key: string) => (Object.hasOwn(r, key) ? r[key] : undefined);
  const out = { ...sent };
  for (const p of fields) {
    const shown = own(was, p.key);
    if (own(sent, p.key) !== shown) continue;
    // As a form drawn now would show it.
    const now = own(stored, p.key) ?? (shown === undefined ? undefined : p.default ?? '');
    if (now === undefined) continue;
    try { resolveParamValues([p], { [p.key]: now }); } catch (err) { if (err instanceof TransferError) continue; throw err; }
    out[p.key] = now;
  }
  return out;
}

/** What PUT /v1/agents/:id/params sends: the values to apply (with `was`, those the form showed before they were changed), or a reset to the defaults. */
export interface SetupValuesAsk { values?: unknown; was?: unknown; reset?: unknown }
/** The answer once the values are in the files. */
export interface SetupValuesApplied { applied: true; values: Record<string, string>; warning?: string }

/**
 * An agent's setup values, edited (or reset) in place (HB-0808 step 15,
 * part C): the agent keeps its raw placeholder-bearing layer (paramFiles,
 * from its import, or seeded from a master's own files on its first edit)
 * and SOUL.md, AGENTS.md and its description are rendered again from it
 * with the new values, in the agent's core-files turn and under its busy
 * flag, snapshot first. No state of its own.
 */
export interface SetupValues {
  /**
   * The checks made before the busy flag, in their order: the fields it
   * declares, running, what was sent. Refused, or the change to run once the
   * route has found the agent free (`refuseAgentWork`).
   */
  prepare(agent: Agent, body: SetupValuesAsk): Answer<() => Promise<Answer<SetupValuesApplied>>>;
}

export interface SetupValuesDeps {
  store: Store;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** The agent's core-files turn (the files service's). */
  withCoreFilesTurn: <T>(agentId: string, fn: () => Promise<T>, waitMs?: number) => Promise<T>;
  /** The agent as it is now, running, or the turn is refused in these words (the files service's). */
  freshRunning: (agentId: string, notRunning: (a: Agent) => string) => Agent & { runtimeRef: string };
}

export function createSetupValues(deps: SetupValuesDeps): SetupValues {
  const { store, providerFor, trace, withCoreFilesTurn, freshRunning } = deps;
  const snapshotDeps = (agent: Agent) => ({
    store,
    provider: providerFor(agent.hostId),
    log: trace(agent.id),
  });

  /**
   * Edit (or reset) a configured template copy's setup values in place —
   * standing preferences change over time, and a Share→Import round-trip is
   * a terrible way to flip "enable LEAPS". The agent keeps its raw
   * placeholder-bearing layer from import (paramFiles); this re-renders
   * SOUL/AGENTS/persona from it with the new values. A snapshot is taken
   * first, so a re-render over hand-edits is always recoverable.
   */
  const prepare: SetupValues['prepare'] = (agent, body) => {
    const NO_FIELDS = 'This agent declares no setup fields — add them first: its Personality tab → Setup fields.';
    const NO_FILE_FIELDS = "All of this agent's setup fields are env credentials or repo bindings — change those on its Advanced tab (Environment) or its Data tab.";
    if (!agent.parameters?.length) return refused(400, NO_FIELDS);
    // Env-target fields (Phase 2b) are write-only credentials managed under
    // Settings → Environment, and datasource-target fields materialized as
    // git sources managed under Settings → Data — neither lives in
    // paramValues, and neither may block (as "required") the re-render of
    // the file-target fields.
    const fileFields = (fields: TemplateParam[]) => fields.filter(isFileField);
    const editableParams = fileFields(agent.parameters);
    if (!editableParams.length) return refused(400, NO_FILE_FIELDS);
    if (agent.state !== 'RUNNING') {
      return refused(409, 'Start the agent to change its setup values.');
    }
    // An empty body would resolve as {} and silently re-apply every default
    // over the current values — a reset nobody asked for. Require intent.
    if (body.values === undefined && !body.reset) {
      return refused(400, 'Send { values } to apply, or { reset: true } to restore defaults.');
    }
    const vals = SentValues.safeParse(body.values), was = SentValues.safeParse(body.was);
    if (!vals.success || !was.success) return refused(400, 'Malformed setup values.');
    /** What is asked for, over the values stored in `of`. */
    const asked = (fields: TemplateParam[], of: Agent) => (was.data ? leftAsStored(fields, vals.data ?? {}, was.data, of.paramValues) : vals.data ?? {});
    let resolved: Record<string, string>;
    try {
      // reset → resolve with nothing supplied: defaults fill in (a required
      // field WITHOUT a default correctly refuses a blanket reset).
      resolved = resolveParamValues(editableParams, body.reset ? {} : asked(editableParams, agent));
    } catch (err) {
      if (err instanceof TransferError) return refused(400, err.userMessage);
      throw err;
    }
    return said(async (): Promise<Answer<SetupValuesApplied>> => {
      // Seed + write both run INSIDE the busy guard: the master-seeding reads
      // become this agent's permanent template layer, and a concurrent file
      // save or restore interleaving with them would freeze a torn layer
      // (audit 2026-09-03).
      let warning: string | undefined;
      /** Fields with a value and a {{key}} in no text: nothing to fill in (HB-2110). */
      let nowhere: TemplateParam[] = [];
      /** Whether the pre-params snapshot was taken: a failed write names it only then. */
      let snapped = false;
      /**
       * The values and the layer the files now hold, recorded before the turn
       * ends: a snapshot waiting on it took the new files with the old values
       * and layer (HB-0566).
       */
      const recordApplied = (layer: NonNullable<Agent['paramFiles']>) => {
        const personaLayer = store.getAgent(agent.id)?.paramFiles?.persona;
        // Checked above when it was the one read then. A newer one that these
        // values make too long is left as its owner set it, and said: answered
        // as applied, the description silently kept its old values.
        if (typeof personaLayer === 'string') {
          try { store.setAgentPersona(agent.id, renderPersona(personaLayer, resolved)); }
          catch (err) {
            if (!(err instanceof TransferError) || personaLayer === layer.persona) throw err;
            warning = `The files have the new values, but the description was changed meanwhile and was not filled in with them: ${err.userMessage}`;
          }
        }
        store.setAgentParamState(agent.id, resolved);
      };
      try {
        // The files turn first, the busy flag once it is ours: waiting behind a
        // snapshot does not make the agent busy for everything else.
        const res = await withCoreFilesTurn(agent.id, () => whileBusy(agent.id, 'setup-values', async () => {
          // As it is at its turn, not as read before the wait: a file saved
          // or values applied meanwhile stored the layer it renders from, and
          // the old one written over them undid them.
          const fresh = freshRunning(agent.id, () => 'Start the agent to change its setup values.');
          // Its fields as they are now too: a definition pushed meanwhile may
          // have added one. One the caller never saw keeps the value it has,
          // a reset too: a reset puts back only the fields it showed.
          if (!fresh.parameters?.length) throw new TurnRefused(400, NO_FIELDS);
          const fields = fileFields(fresh.parameters);
          if (!fields.length) throw new TurnRefused(400, NO_FILE_FIELDS);
          const unseen = Object.fromEntries(Object.entries(fresh.paramValues ?? {}).filter(([key]) => !editableParams.some((p) => p.key === key)));
          resolved = resolveParamValues(fields, body.reset ? unseen : { ...unseen, ...asked(fields, fresh) });
          let paramFiles = fresh.paramFiles;
          // The live file (its sections Hatchabot keeps) is read never through
          // a link (HB-2051), as the editor and a merge read: `head` followed
          // one, and the sections of what it led to were written into the new
          // AGENTS.md. One that is a link, a hard link or a folder refuses the
          // change, saying what to do; nothing is changed yet. A master's
          // first edit reads its originals by HB-1938's rule (a share's).
          const provider = providerFor(fresh.hostId);
          const read = (name: string, original = false) => (original
            ? readTemplateOriginal(provider, fresh.runtimeRef!, fresh.slug, name)
            : readCoreFile(provider, fresh.runtimeRef!, fresh.slug, name)).catch((err: unknown) => {
            if (err instanceof CoreFileTooBigError) throw new TransferError(`${name} is over ${MAX_FILE_BYTES / 1024}KB — trim it before changing its setup values.`);
            if (err instanceof CoreFileLinkError) {
              throw new TransferError(`${name} is ${err.what}, which Apply values does not read — ${putFileInPlace(name, err.kind)}, then apply the values again. Nothing was changed.`);
            }
            throw err;
          });
          let liveAgents: string | undefined;
          if (!paramFiles) {
            // The raw placeholder-bearing layer normally arrives on import.
            // On a MASTER — fields authored here, live files still carrying
            // their {{placeholders}} — seed the layer from the live files on
            // first edit, so the author can fill values directly instead of
            // the Send→Import round-trip this feature exists to kill.
            // A read that failed refuses the edit: `cat … || true` read an
            // unreadable SOUL.md as missing, and the layer stored without it
            // never configured that file again (audit #014).
            const soul = await read('SOUL.md', true);
            const agentsMd = liveAgents = await read('AGENTS.md', true);
            paramFiles = {
              soul: soul || undefined,
              agents: agentsMd || undefined,
              persona: fresh.persona || undefined,
            };
          }
          // A text saved in the app holds the values, not their {{keys}}: applied, nothing changed in it while
          // the answer said it had, and the form showed the new value (HB-2110).
          const used = placeholdersIn([paramFiles.soul, paramFiles.agents, paramFiles.persona].join('\n'));
          if (!fields.some((p) => used.has(p.key))) {
            throw new TransferError(`No {{placeholders}} found in SOUL.md/AGENTS.md/persona for its setup fields, so applying values would change nothing. ` +
              `Put ${namedFields(fields)} where ${fields.length === 1 ? 'its value belongs' : 'their values belong'}, save, then press Apply values.`);
          }
          nowhere = fields.filter((p) => !used.has(p.key) && (resolved[p.key] || fresh.paramValues?.[p.key]));
          const writes: Array<{ name: string; content: string }> = [];
          // Rendered past the core-file limit: refused before the snapshot and the writes (review R16),
          // SOUL.md before AGENTS.md is read for its live sections.
          const fits = () => { for (const w of writes) if (Buffer.byteLength(w.content, 'utf8') > MAX_FILE_BYTES) throw renderedTooBig(w.name); };
          if (typeof paramFiles.soul === 'string') {
            writes.push({ name: 'SOUL.md', content: applyParamValues(paramFiles.soul, resolved) });
          }
          fits();
          if (typeof paramFiles.agents === 'string') {
            const live = liveAgents ?? await read('AGENTS.md');
            writes.push({ name: 'AGENTS.md', content: withLiveSections(applyParamValues(paramFiles.agents, resolved), live ?? '', !!fresh.ops) });
          }
          fits();
          // The description too: over the limit, the agent's own backup could not be imported (HB-0309).
          if (typeof paramFiles.persona === 'string') renderPersona(paramFiles.persona, resolved);
          snapped = (await autoSnapshot(snapshotDeps(fresh), agent.id, 'pre-params')) !== undefined;
          if (!fresh.paramFiles) {
            // Seal the original before a runtime write can land. A restart or
            // failed write may leave the live files with a partially applied answer.
            // Read by HB-1938's rule, never through a link, so each is checked (HB-1948).
            const original = store.getAgent(agent.id)?.persona || undefined;
            store.setAgentParamState(agent.id, fresh.paramValues ?? null, {
              ...paramFiles, persona: original,
              originalHashes: fresh.templateFileHashes === undefined ? checkedFileHashes(paramFiles) : {},
            }, fresh.paramValues ? undefined : original);
          }
          // All the files or none: a SOUL.md written and an AGENTS.md that
          // failed left the agent half on the new values while its stored
          // values said the old ones (audit #013). What was written goes back
          // as it was, as push-definition does; a file whose read failed, or
          // that was not there, is not written back as nothing: the
          // pre-params snapshot is the way back for it.
          const write = (name: string, text: string) =>
            writeFileInAgent(providerFor(fresh.hostId), fresh.runtimeRef!, workspacePath(fresh.slug, name), Buffer.from(text, 'utf8').toString('base64'));
          const written: Array<[string, string | undefined]> = [];
          for (const w of writes) {
            let beforeRead = true;
            // Never through a link (HB-2041): what a link led to, put back,
            // became the agent's own file. One refused is not put back.
            const before = await readCoreFile(providerFor(fresh.hostId), fresh.runtimeRef!, fresh.slug, w.name).catch(() => {
              beforeRead = false;
              return undefined;
            });
            // A write that threw (the runner's daemon gone mid-call) is a
            // failed write too: it skipped the putting back (HB-0310). It may
            // have landed before the call was lost, and so may one that
            // answered with a failure (a timeout, the runner out of reach):
            // taken as not landed, it stayed on the new values while the
            // answer said nothing was changed (HB-1083). So the file is read
            // again after any failure, and it goes back too unless it reads
            // as it was (both reads worked, missing included) or as anything
            // but the new text (the write replaces the file whole).
            const r = await write(w.name, w.content).catch((err: unknown) => (
              { code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }));
            if (r.code !== 0) {
              let nowRead = true;
              const now = await readCoreFile(providerFor(fresh.hostId), fresh.runtimeRef!, fresh.slug, w.name).catch(() => {
                nowRead = false;
                return undefined;
              });
              const landed = !(nowRead && (now !== w.content || (beforeRead && now === before)));
              const undo = landed ? [...written, [w.name, before] as [string, string | undefined]] : written;
              const back = await Promise.all(undo.map(([name, was]) => (was !== undefined ? write(name, was).then((x) => x.code === 0, () => false) : false)));
              const lost = undo.filter((_, i) => !back[i]).map(([name]) => name);
              return { ...r, lost };
            }
            written.push([w.name, before]);
          }
          store.transact(() => recordApplied(paramFiles));
          return { code: 0, stdout: '', stderr: '', lost: [] as string[] };
        }));
        if (res.code !== 0) {
          return refused(500,
            res.lost.length
              ? snapped
                ? `Write failed, and ${res.lost.join(', ')} could not be put back: restore the pre-params snapshot.`
                : `Write failed, and ${res.lost.join(', ')} could not be put back; no snapshot could be taken before the change (the agent's events say why), so put ${res.lost.length === 1 ? 'it' : 'them'} back by hand.`
              : 'Write failed. Nothing was changed.',
          );
        }
      } catch (err) {
        if (err instanceof TurnRefused) return refused(err.status, err.message);
        if (err instanceof AgentBusyError) return refused(409, err.userMessage);
        if (err instanceof TransferError) return refused(400, err.userMessage);
        if (err instanceof SnapshotError) return refused(502, `${err.userMessage} Nothing was changed.`);
        throw err;
      }
      trace(agent.id)('params.applied', { reset: !!body.reset, keys: Object.keys(resolved).length });
      if (nowhere.length) {
        warning = [warning, `${namedFields(nowhere)}: in no file, so not filled in anywhere. To use ${nowhere.length === 1 ? 'it' : 'them'}, ` +
          `${putBack(nowhere)}, then press Apply values; or take ${nowhere.length === 1 ? 'the field' : 'the fields'} out under Setup fields.`].filter(Boolean).join(' ');
      }
      return said({ applied: true as const, values: resolved, ...(warning ? { warning } : {}) });
    });
  };

  return { prepare };
}
