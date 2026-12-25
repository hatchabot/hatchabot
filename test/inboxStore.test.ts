import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { PersonalScan } from '../src/domain/personalData.js';
import type { Agent, Host, TemplateParam } from '../src/domain/types.js';
import { createInbox } from '../src/orchestrator/transfer/inbox.js';
import type { TemplateManifest } from '../src/orchestrator/transfer/template.js';
import type { OpHandle } from '../src/orchestrator/coordination/operations.js';
import type { InboxStore } from '../src/store/inboxStore.js';
import { Store } from '../src/store/store.js';
import { testWorld } from './helpers/testWorld.js';
import { fresh } from './helpers/oneAgentStore.js';

function twoInboxes() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-inbox-'));
  const path = join(dir, 'store.sqlite');
  const first = fresh(path);
  const second = new Store(new Database(path));
  onTestFinished(() => {
    second.rawDb().close();
    first.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { first, second };
}

const recipient = 'user-recipient';
const address = 'you@example.com';
const share = {
  id: 'share', agentName: 'Example', fromOwner: 'user-sender', toEmail: address,
  blob: Buffer.from('example'), createdAt: '2026-01-01',
};

function inboxFor(store: Store) {
  return createInbox({
    store: store.inbox, support: store, beginShareImport: vi.fn(), importTemplate: vi.fn(),
    copies: {
      template: async () => ({
        filename: 'example', data: share.blob, edited: [], originalHashes: {},
        personal: { emails: 0, phones: 0, tokens: 0, hits: [], more: 0 },
      }),
      materializeImportEffects: vi.fn(),
    },
  });
}

it('a sign-in binds a share even when it starts just after the sender looks up the recipient', async () => {
  const { first, second } = twoInboxes();
  second.rawDb().pragma('busy_timeout = 0');
  const signIn = () => second.transact(() => {
    second.recordAccount(recipient, address);
    return second.claimSharesForEmail(recipient, address);
  });
  const signInIsBlocked = () => expect(signIn).toThrowError(expect.objectContaining({ code: 'SQLITE_BUSY' }));
  const lookup = first.ownerForEmail.bind(first);
  const read = vi.spyOn(first, 'ownerForEmail').mockImplementationOnce(email => {
    const found = lookup(email);
    signInIsBlocked();
    return found;
  });
  const insert = first.inbox.insertShare.bind(first.inbox);
  const write = vi.spyOn(first.inbox, 'insertShare').mockImplementationOnce(row => {
    signInIsBlocked();
    insert(row);
  });
  const send = () => inboxFor(first).send(first.getAgent('a1')!, { ownerId: 'user-sender' }, address, undefined);
  expect(await send()).toBe('sent');
  expect(read).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
  expect(signIn()).toBe(1);
  expect(second.countInbox(recipient)).toBe(1);
  expect(await send()).toBe('sent');
  expect(second.listInbox(recipient)).toHaveLength(2);
});

it('the page and its total describe the same snapshot while a different connection settles a share', async () => {
  const { first, second } = twoInboxes();
  first.insertShare({ ...share, toOwner: recipient, parameters: [] });
  const list = first.inbox.listInbox.bind(first.inbox);
  const count = first.inbox.countInbox.bind(first.inbox);
  const dismiss = vi.fn().mockImplementationOnce(() => {
    expect(second.setShareStatus(share.id, 'dismissed', recipient)).toBe(true);
  });
  vi.spyOn(first.inbox, 'listInbox').mockImplementationOnce((...args) => {
    const rows = list(...args);
    dismiss();
    return rows;
  });
  vi.spyOn(first.inbox, 'countInbox').mockImplementationOnce((...args) => {
    const total = count(...args);
    dismiss();
    return total;
  });
  const inbox = inboxFor(first);
  expect(await inbox.list({ ownerId: recipient })).toMatchObject({ shares: [{ id: share.id }], total: 1 });
  expect(await inbox.list({ ownerId: recipient })).toEqual({ shares: [], total: 0 });
});

it('only the first settlement wins when another connection accepts immediately before the update', () => {
  const { first, second } = twoInboxes();
  first.insertShare({ ...share, toOwner: recipient });
  const db = first.rawDb();
  const prepare = db.prepare.bind(db);
  const hook = vi.spyOn(db, 'prepare').mockImplementation(sql => {
    const statement = prepare(sql);
    if (!statement.readonly) {
      const run = statement.run.bind(statement);
      vi.spyOn(statement, 'run').mockImplementationOnce((...args) => {
        expect(second.setShareStatus(share.id, 'accepted', recipient, undefined, 'claim')).toBe(true);
        return run(...args);
      });
    }
    return statement;
  });
  try {
    expect(first.inbox.setShareStatus(share.id, 'dismissed', recipient)).toBe(false);
  } finally { hook.mockRestore(); }
  expect(second.rawDb().prepare('SELECT status FROM agent_shares WHERE id = ?').get(share.id)).toEqual({ status: 'accepted' });
  second.reopenShare(share.id, 'claim');
  expect(first.getShareFor(share.id, recipient)).toBeDefined();
  expect(first.getShareFor(share.id, 'user-other', address)).toBeUndefined();
  expect(second.setShareStatus(share.id, 'dismissed', recipient)).toBe(true);
  first.reopenShare(share.id, 'claim');
  expect(first.countInbox(recipient)).toBe(0);
});

it.each(['accept', 'dismiss'])('%s leaves a share pending for the account bound since lookup', async action => {
  const { first, second } = twoInboxes();
  first.insertShare(share);
  const world = testWorld({ store: first });
  world.f.addHook('onRequest', async req => {
    req.principal = { ownerId: recipient, via: 'identity', email: address };
  });
  const routes = await world.register();
  try {
    const lookup = first.getShareFor.bind(first);
    vi.spyOn(first, 'getShareFor').mockImplementationOnce((...args) => {
      const row = lookup(...args);
      expect(row).toBeDefined();
      expect(second.claimSharesForEmail('user-other', address)).toBe(1);
      return row;
    });
    const response = await world.f.inject({ method: 'POST', url: `/v1/inbox/share/${action}`, payload: {} });
    expect(response.statusCode).toBe(409);
    expect(second.getShareFor(share.id, 'user-other')).toBeDefined();
    expect(second.listAgents(recipient)).toEqual([]);

    // A fresh unbound delivery to this address can be settled by the same route.
    first.insertShare({ ...share, id: 'fresh' });
    const fresh = await world.f.inject({ method: 'POST', url: `/v1/inbox/fresh/${action}`, payload: {} });
    // Accept binds this unreadable delivery and leaves it pending.
    expect(fresh.statusCode).toBe(action === 'dismiss' ? 200 : 400);
    expect(second.rawDb().prepare("SELECT to_owner, status FROM agent_shares WHERE id = 'fresh'").get()).toEqual({
      to_owner: recipient, status: action === 'dismiss' ? 'dismissed' : 'pending',
    });
  } finally { await routes.stop(); await world.f.close(); }
});

it('Dismiss returns a conflict when another connection accepted the pending share', async () => {
  const { first, second } = twoInboxes();
  first.insertShare({ ...share, toOwner: recipient });
  const world = testWorld({ store: first });
  const routes = await world.register();
  try {
    const lookup = first.getShareFor.bind(first);
    vi.spyOn(first, 'getShareFor').mockImplementationOnce((...args) => {
      const row = lookup(...args);
      expect(row).toBeDefined();
      expect(second.setShareStatus(share.id, 'accepted', recipient, undefined, 'claim')).toBe(true);
      return row;
    });
    const response = await world.f.inject({
      method: 'POST', url: '/v1/inbox/share/dismiss', headers: { 'x-hatchabot-owner': recipient },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toHaveProperty('error');
    expect(second.rawDb().prepare('SELECT status FROM agent_shares WHERE id = ?').get(share.id)).toEqual({ status: 'accepted' });
  } finally { await routes.stop(); await world.f.close(); }
});

it('an unbound share settles only with its verified address and binds the recipient', () => {
  const { first, second } = twoInboxes();
  first.insertShare(share);
  expect(first.setShareStatus(share.id, 'accepted', recipient)).toBe(false);
  expect(first.setShareStatus(share.id, 'accepted', recipient, 'other@example.com')).toBe(false);
  expect(first.setShareStatus(share.id, 'accepted', 'acct-local', address)).toBe(false);
  expect(first.setShareStatus(share.id, 'accepted', recipient, address.toUpperCase(), 'claim')).toBe(true);
  second.reopenShare(share.id, 'claim');
  expect(second.getShareFor(share.id, recipient)).toBeDefined();
});

it('an aborted outer transaction rolls back insertion, cached fields and reopening', () => {
  const { first, second } = twoInboxes();
  first.insertShare({ ...share, toOwner: recipient, parameters: [] });
  first.insertShare({ ...share, id: 'accepted', toOwner: recipient });
  expect(first.setShareStatus('accepted', 'accepted', recipient, undefined, 'claim')).toBe(true);
  const fields: TemplateParam[] = [{ key: 'title', label: 'Title', type: 'text', required: true, target: 'soul' }];
  expect(() => first.transact(() => {
    first.inbox.insertShare({ ...share, id: 'new', toOwner: recipient });
    first.inbox.setShareParameters(share.id, fields);
    first.inbox.reopenShare('accepted', 'claim');
    expect(first.getShareFor('new', recipient)).toBeDefined();
    expect(first.listInbox(recipient).find(row => row.id === share.id)?.parameters).toEqual(fields);
    expect(first.getShareFor('accepted', recipient)).toBeDefined();
    throw new Error('abort');
  })).toThrow('abort');
  expect(second.listInbox(recipient)).toEqual([expect.objectContaining({ id: share.id, parameters: [] })]);
  expect(second.rawDb().prepare('SELECT id, status FROM agent_shares ORDER BY id').all()).toEqual([
    { id: 'accepted', status: 'accepted' }, { id: share.id, status: 'pending' },
  ]);
});

it('a failed outer transaction restores the share, its delivery address and the account together', () => {
  const { first, second } = twoInboxes();
  first.insertShare(share);
  const deliver = () => {
    first.recordAccount(recipient, address);
    expect(first.claimSharesForEmail(recipient, address)).toBe(1);
    expect(first.inbox.setShareStatus(share.id, 'accepted', recipient)).toBe(true);
    expect(first.inbox.countInbox(recipient, address)).toBe(0);
    expect(second.countInbox(recipient, address)).toBe(1);
  };
  expect(() => first.transact(() => {
    deliver();
    throw new Error('cancel delivery');
  })).toThrow('cancel delivery');
  expect(second.ownerForEmail(address)).toBeUndefined();
  expect(second.countInbox(recipient)).toBe(0);
  expect(second.getShareFor(share.id, recipient, address)).toBeDefined();
  first.transact(deliver);
  expect(second.ownerForEmail(address)).toBe(recipient);
  expect(second.countInbox(recipient, address)).toBe(0);
});

// Model an extra result field without adding one to the production importer.
declare const unrelatedImportField: unique symbol;
declare module '../src/orchestrator/transfer/template.js' {
  interface ImportTemplateResult {
    [unrelatedImportField]?: Store;
  }
}

interface InboxOperations {
  insertShare(share: {
    id: string; fromOwner: string; fromEmail?: string; toEmail: string; toOwner?: string;
    agentName: string; message?: string; blob: Buffer; createdAt: string; sourceAgentId?: string;
    parameters?: TemplateParam[];
  }): void;
  setShareParameters(id: string, parameters: TemplateParam[]): void;
  listInbox(ownerId: string, email?: string, page?: { limit: number; after?: { createdAt: string; id: string } }): Array<{
    id: string; fromEmail?: string; agentName: string; message?: string; createdAt: string; parameters?: TemplateParam[];
  }>;
  countInbox(ownerId: string, email?: string): number;
  setShareStatus(id: string, status: 'pending' | 'accepted' | 'dismissed', ownerId: string, email?: string, claim?: string): boolean;
  reopenShare(id: string, claim: string): boolean;
}

it('the inbox takes only its delivery operations, shared lookups, lineage write and import callbacks', () => {
  expectTypeOf<InboxStore['clearDraftContent']>().toEqualTypeOf<(id: string) => void>();
  expectTypeOf<InboxStore['legacyImportOutcomes']>().toEqualTypeOf<(ownerId: string, limit: number) => Array<{ at: string; label: string }>>();
  // Which copy and from whom, for the words of an older release's undone import (HB-1714 review 1 #4).
  expectTypeOf<InboxStore['shareOrigin']>().toEqualTypeOf<(id: string) => { agentName: string; fromEmail?: string } | undefined>();
  expectTypeOf<keyof InboxStore>().toEqualTypeOf<keyof InboxOperations | 'clearDraftContent' | 'legacyImportOutcomes' | 'shareOrigin'>();
  expectTypeOf<Pick<Store, keyof InboxOperations>>().toEqualTypeOf<InboxOperations>();
  expectTypeOf<Parameters<typeof createInbox>[0]>().toEqualTypeOf<{
    store: Omit<InboxOperations, 'reopenShare'>;
    beginShareImport: (agent: Agent, shareId: string, claim: string) => OpHandle;
    support: {
      transact<T>(fn: () => T, mode?: 'deferred' | 'immediate'): T;
      ownerForEmail(email: string): string | undefined;
      getShareFor(id: string, ownerId: string, email?: string): { blob: Buffer; agentName: string; sourceAgentId?: string } | undefined;
      getAgent(id: string): Agent | undefined;
      setAgentParent(id: string, parentAgentId: string | null): void;
      listHosts(ownerId: string): Host[];
    };
    importTemplate: (manifest: TemplateManifest, opts: {
      ownerId: string; hostId?: string; aiProfileId?: string; name?: string; values?: Record<string, string>; share?: boolean;
    }) => {
      agent: Agent;
      needs: { dataSources: TemplateManifest['dataNeeds']; envVars: string[] };
      envValues: Array<{ name: string; value: string }>;
      dataSourceValues: Array<{ key: string; sshUrl: string; repoName: string }>;
    };
    copies: {
      template(agent: Agent, includeMemory: boolean): Promise<{
        filename: string; data: Buffer; personal: PersonalScan; edited: string[]; filesNotCopied?: string[]; originalHashes: NonNullable<Agent['templateFileHashes']>;
      }>;
      materializeImportEffects(agent: Agent, envValues: Array<{ name: string; value: string }>,
        dataSourceValues: Array<{ key: string; sshUrl: string; repoName: string }>, opts?: { shareImport?: OpHandle; childOf?: string }): Promise<void>;
    };
  }>();
});
