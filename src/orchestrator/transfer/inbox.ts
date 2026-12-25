import { randomUUID } from 'node:crypto';
import type { OpHandle } from '../coordination/operations.js';
import type { Agent } from '../../domain/types.js';
import type { InboxStore } from '../../store/inboxStore.js';
import type { Store } from '../../store/store.js';
import { readTemplate, templateParameters, type TemplateManifest, type ImportTemplateResult } from './template.js';
import type { Copies } from './copies.js';

/** Who is asking, as a share needs it: their account, and the address a share to them is sent to. */
export interface ShareCaller { ownerId: string; email?: string }

/** How many shares a page of the inbox lists (HB-1167). */
export const INBOX_PAGE = 50;

/**
 * A page of the inbox: its shares, newest first; how many wait in all (the badge); and, while
 * more wait after them, `next`, the place the next page starts from (ask with it as `after`).
 */
export interface InboxPage { shares: Array<Record<string, unknown>>; total: number; next?: string }

/** Where a page ends, as `next` carries it: the last share's created_at and id, opaque to the page. */
function placeOf(s: { createdAt: string; id: string }): string {
  return Buffer.from(JSON.stringify([s.createdAt, s.id]), 'utf8').toString('base64url');
}
/** A `next` read back: undefined when it is not one this gave. */
function placeFrom(text: string): { createdAt: string; id: string } | undefined {
  try {
    const v: unknown = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string' && placeOf({ createdAt: v[0], id: v[1] }) === text) {
      return { createdAt: v[0], id: v[1] };
    }
  } catch { /* not one of ours */ }
  return undefined;
}

export class ShareNoLongerPending extends Error {}

/**
 * Sharing an agent in the app (HB-0808 step 12): its template sent to
 * another account's inbox (the same bytes as a shared file, with no bot,
 * members or secrets), the inbox, and a share accepted (a fresh agent the
 * recipient owns, with their own bot) or turned away.
 *
 * Its state: none. A share is the store's (`shares`); one accepted is
 * claimed with its draft and import operation, and put back when rollback completes.
 *
 * Nothing here knows about HTTP: a route checks who is asking and what they
 * sent, asks this, and words the answer.
 */
export interface Inbox {
  /** Send its template to `toEmail`'s inbox. 'too-large' past 8 MB; TransferError when it cannot be made. */
  send(agent: Agent, from: ShareCaller, toEmail: string, message: string | undefined): Promise<'sent' | 'too-large' | { filesNotCopied: string[] }>;
  /**
   * A page of the shares waiting for the caller (INBOX_PAGE, or `limit`),
   * newest first, from `after` (a page's `next`) or from the newest. Each
   * has its template's setup fields (none when its file does not read):
   * kept beside the share when it was sent, so a list does not inflate every
   * file (HB-0960), and only the page's are read (HB-1167). 'bad-place':
   * `after` is not a `next` this gave.
   */
  list(me: ShareCaller, page?: { limit?: number; after?: string }): Promise<InboxPage | 'bad-place'>;
  /**
   * Stand a pending share up as a fresh agent the caller owns, set up in the
   * background. On a failure the share is put back for another try and the
   * error thrown (TransferError for the file's refusals).
   */
  accept(shareId: string, share: { blob: Buffer; sourceAgentId?: string | null }, me: ShareCaller, o: { name?: string; aiProfileId?: string; hostId?: string; values?: Record<string, string>; onRow?: () => void }): Promise<{ agent: Agent; needs: unknown }>;
  /** A share turned away (HB-1621: the route's write). */
  dismiss(shareId: string, me: ShareCaller): boolean;
}

/** What the inbox needs from the process it runs in. Functions only, so a test hands it fakes. */
export interface InboxDeps {
  store: Pick<InboxStore, 'insertShare' | 'listInbox' | 'countInbox' | 'setShareParameters' | 'setShareStatus'>;
  support: Pick<Store, 'transact' | 'ownerForEmail' | 'getShareFor' | 'getAgent' | 'setAgentParent' | 'listHosts'>;
  beginShareImport: (agent: Agent, shareId: string, claim: string) => OpHandle;
  importTemplate: (manifest: TemplateManifest, opts: {
    ownerId: string; hostId?: string; aiProfileId?: string; name?: string; values?: Record<string, string>; share?: boolean;
  }) => Pick<ImportTemplateResult, 'agent' | 'needs' | 'envValues' | 'dataSourceValues'>;
  /** The setup answers' credentials and repo bindings (the copies' `materializeImportEffects`), and its template as sent. */
  copies: Pick<Copies, 'materializeImportEffects' | 'template'>;
}

export function createInbox(deps: InboxDeps): Inbox {
  const { store, support } = deps;
  const { materializeImportEffects } = deps.copies;
  return {
    dismiss: (shareId, me) => store.setShareStatus(shareId, 'dismissed', me.ownerId, me.email),
    send: async (agent, me, toEmail, message) => {
      // The template is exactly what a shared file carries: SOUL/AGENTS,
      // its tasks, declared needs, NO bot/members/secrets — and whatever
      // personal notes the agent wrote there, which the dialog showed first.
      // In its core-files turn, as every copy of its template is made (copies.ts, HB-0964).
      const { data, filesNotCopied } = await deps.copies.template(agent, false);
      if (data.length > 8 * 1024 * 1024) return 'too-large';
      // Its setup fields, read once here, as the list shows them (HB-0960).
      const parameters = await templateParameters(data);
      // A sign-in on another connection must bind this share or already own its address.
      support.transact(() => {
        store.insertShare({
          id: randomUUID(),
          fromOwner: me.ownerId,
          fromEmail: me.email,
          toEmail,
          // Bind now if the recipient has signed in; else it binds on their
          // first sign-in (claimSharesForEmail).
          toOwner: support.ownerForEmail(toEmail),
          agentName: agent.name,
          message: message?.slice(0, 500),
          blob: data,
          parameters,
          createdAt: new Date().toISOString(),
          sourceAgentId: agent.id, // lineage: an accepted copy records its master
        });
      }, 'immediate');
      return filesNotCopied ? { filesNotCopied } : 'sent';
    },

    list: async (me, page = {}) => {
      const after = page.after === undefined ? undefined : placeFrom(page.after);
      if (page.after !== undefined && !after) return 'bad-place';
      const limit = page.limit ?? INBOX_PAGE;
      // Capture uncached files for the displayed rows in the page's snapshot. A dismissal
      // during inflation can change the next page, but cannot erase this page's setup fields.
      const { shown, total, next } = support.transact(() => {
        const rows = store.listInbox(me.ownerId, me.email, { limit: limit + 1, after });
        const shown = rows.slice(0, limit).map(row => ({
          row, blob: row.parameters ? undefined : support.getShareFor(row.id, me.ownerId, me.email)?.blob,
        }));
        const last = shown.at(-1);
        return { shown, total: store.countInbox(me.ownerId, me.email),
          next: rows.length > limit && last ? placeOf(last.row) : undefined };
      });
      // Each share with its template's setup fields, so the Import dialog can
      // render the form before accepting. They are kept beside the share:
      // read from every file on every list, a full inbox inflated them all
      // in one go and held every other request up (HB-0960). A share sent
      // before they were kept has its file read once, off the event loop,
      // and its fields kept then. Best-effort: a share whose file won't
      // parse still lists, with none (Accept will surface the real error).
      const out: Array<Record<string, unknown>> = [];
      for (const { row: { parameters, ...s }, blob } of shown) {
        if (parameters) { out.push({ ...s, parameters }); continue; }
        if (!blob) { out.push({ ...s, parameters: [] }); continue; }
        const read = await templateParameters(blob);
        store.setShareParameters(s.id, read);
        out.push({ ...s, parameters: read });
      }
      return { shares: out, total, ...(next ? { next } : {}) };
    },

    accept: async (shareId, share, me, body) => {
      // Bind an unclaimed email delivery to its verified recipient even if the file is refused.
      // It stays in that inbox while the template is read.
      if (!store.setShareStatus(shareId, 'pending', me.ownerId, me.email)) throw new ShareNoLongerPending();
      const manifest = await readTemplate(share.blob);
      const { agent, needs, envValues, dataSourceValues, op } = support.transact(() => {
        const claim = randomUUID();
        if (!store.setShareStatus(shareId, 'accepted', me.ownerId, me.email, claim)) throw new ShareNoLongerPending();
        const host = body.hostId ?? support.listHosts(me.ownerId).find(h => h.kind === 'local')?.id;
        // A share: its originals are checked only if the app that sent it
        // stamped it (HB-1948); one sent before, or while rolled back, is not.
        const draft = deps.importTemplate(manifest, {
          ownerId: me.ownerId, name: body.name?.trim(), aiProfileId: body.aiProfileId, hostId: host, values: body.values, share: true,
        });
        const parent = share.sourceAgentId && support.getAgent(share.sourceAgentId);
        if (parent && parent.state !== 'DELETED' && parent.state !== 'DELETING') {
          support.setAgentParent(draft.agent.id, parent.id);
        }
        return { ...draft, op: deps.beginShareImport(draft.agent, shareId, claim) };
      }, 'immediate');
      body.onRow?.();
      await materializeImportEffects(agent, envValues, dataSourceValues, { shareImport: op });
      return { agent: support.getAgent(agent.id)!, needs };
    },
  };
}
