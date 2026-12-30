import Database from 'better-sqlite3';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { Store } from '../src/store/store.js';
import type { createClientSecretDelivery } from '../src/orchestrator/google/clientSecretDelivery.js';
import type { createConnectionVault } from '../src/orchestrator/google/connectionVault.js';
import type { createGoogleClient } from '../src/orchestrator/google/googleClient.js';

const connection = {
  id: 'connection-one', ownerId: 'owner', kind: 'google', email: 'first-mailbox',
  services: ['calendar'], secretRef: 'connection/first',
};

function withConnection(run: (store: Store) => void) {
  const db = new Database(':memory:');
  try {
    const store = new Store(db);
    store.insertConnection(connection);
    store.attachConnection('agent', connection.id, true);
    run(store);
  } finally {
    db.close();
  }
}

describe('connection storage', () => {
  it('keeps the connection and attachment when retirement cannot queue cleanup', () => {
    withConnection(store => {
      store.rawDb().exec(`CREATE TEMP TRIGGER block_cleanup BEFORE INSERT ON connection_cleanups
        BEGIN SELECT RAISE(ABORT, 'block cleanup'); END`);
      expect(() => store.connections.retireConnection(connection.id)).toThrow('block cleanup');
      expect(store.getConnection(connection.id)).toMatchObject(connection);
      expect(store.listAgentsForConnection(connection.id)).toEqual(['agent']);
      expect(store.connectionCleanupsOf(connection.ownerId)).toEqual([]);
    });
  });

  it('restores the attachment and cleanup queue if deleting the connection fails inside a caller transaction', () => {
    withConnection(store => {
      store.rawDb().exec(`CREATE TEMP TRIGGER keep_connection BEFORE DELETE ON connections
        BEGIN SELECT RAISE(ABORT, 'keep connection'); END`);
      store.transact(() => {
        expect(() => store.retireConnection(connection.id)).toThrow('keep connection');
        store.setAgentHold('agent', 'docs-sync', 'owed');
      });
      expect(store.getConnection(connection.id)).toMatchObject(connection);
      expect(store.listAgentsForConnection(connection.id)).toEqual(['agent']);
      expect(store.connectionCleanups()).toEqual([]);
      expect(store.agentHold('agent', 'docs-sync')).toBe('owed');
    });
  });

  it('sending allowed again: "no send" is no longer known to be in place, chosen again later or not (HB-2116)', () => {
    withConnection(store => {
      const known = () => store.listAgentConnections('agent').map(({ gmailNoSend, noSendInPlace }) => [gmailNoSend, noSendInPlace]);
      store.markNoSend('agent', connection.id, '2026-12-01T10:00:00.000Z');
      store.attachConnection('agent', connection.id, true);
      expect(known()).toEqual([[true, true]]);
      store.attachConnection('agent', connection.id, false);
      expect(known()).toEqual([[false, false]]);
      store.attachConnection('agent', connection.id, true);
      expect(known()).toEqual([[true, false]]);
    });
  });

  it('rolls back retirement together with a write from another feature', () => {
    withConnection(store => {
      expect(() => store.transact(() => {
        expect(store.connections.retireConnection(connection.id)?.secretRef).toBe(connection.secretRef);
        expect(store.getConnection(connection.id)).toBeUndefined();
        store.setAgentHold('agent', 'docs-sync', 'owed');
        throw new Error('cancel retirement');
      })).toThrow('cancel retirement');
      expect(store.getConnection(connection.id)).toMatchObject(connection);
      expect(store.listAgentsForConnection(connection.id)).toEqual(['agent']);
      expect(store.connectionCleanups()).toEqual([]);
      expect(store.agentHold('agent', 'docs-sync')).toBeUndefined();
    });
  });

  it('retires once before return and only the owner can dismiss a given-up cleanup', () => {
    withConnection(store => {
      const pending = store.connections.retireConnection(connection.id);
      expect(pending).toMatchObject({ secretRef: connection.secretRef, ownerId: connection.ownerId, tries: 0 });
      expect(store.retireConnection(connection.id)).toBeUndefined();
      expect(store.listAgentsForConnection(connection.id)).toEqual([]);
      expect(store.connectionCleanups()).toEqual([pending]);
      expect(store.dismissGivenUpCleanup(connection.ownerId, connection.secretRef)).toBe(false);
      store.giveUpConnectionCleanup(connection.secretRef, 'revoke failed');
      const otherRef = 'connection/second';
      store.recordConnectionCleanup({ ...connection, secretRef: otherRef, clientId: null });
      store.giveUpConnectionCleanup(otherRef, 'revoke failed');
      expect(store.dismissGivenUpCleanup('other', connection.secretRef)).toBe(false);
      expect(store.dismissGivenUpCleanup(connection.ownerId, connection.secretRef)).toBe(true);
      expect(store.connectionCleanupsOf(connection.ownerId)).toEqual([
        expect.objectContaining({ secretRef: otherRef, givenUpAt: expect.any(String) }),
      ]);
      expect(store.dismissGivenUpCleanup(connection.ownerId, connection.secretRef)).toBe(false);
    });
  });

  it('the OAuth client, delivery and vault have feature-scoped dependencies', () => {
    type ClientArgs = Parameters<typeof createGoogleClient>;
    type ClientMethod = 'adoptConnectionClient' | 'countConnectionsFromOtherClient' | 'findConnection'
      | 'getConnection' | 'recordConnectionCleanup' | 'settleConnectionCleanup' | 'insertConnection'
      | 'connectionCleanupFailed' | 'connectionClientsOf';
    expectTypeOf<keyof ClientArgs[0]['store']>().toEqualTypeOf<ClientMethod>();
    expectTypeOf<keyof ClientArgs[1]>().toEqualTypeOf<'getOAuthClient'>();
    type Delivery = Parameters<typeof createClientSecretDelivery>[0];
    expectTypeOf<keyof Delivery['store']>().toEqualTypeOf<
      'markClientSecretChanged' | 'connectionsOwedClientSecret' | 'connectionOwedClientSecret' | 'getConnection'
    >();
    expectTypeOf<Delivery['getAgent']>().toEqualTypeOf<Store['getAgent']>();

    type Vault = Parameters<typeof createConnectionVault>[0];
    expectTypeOf<keyof Vault['store']>().toEqualTypeOf<
      'connectionCleanupFailed' | 'giveUpConnectionCleanup' | 'settleConnectionCleanup' | 'connectionClientsOf'
      | 'connectionCleanups' | 'connectionCleanup' | 'getConnection' | 'addConnectionRemoval' | 'detachConnection'
      | 'connectionsOwedClientSecret' | 'connectionCleanupsOf' | 'dismissGivenUpCleanup' | 'listAgentsForConnection'
      | 'retireConnection' | 'attachConnection' | 'clearConnectionRemoval'
    >();
    expectTypeOf<keyof Vault['reads']>().toEqualTypeOf<
      'listAgentConnections' | 'connectionRemovals' | 'getAgent' | 'listConnections' | 'listConnectionAttachments' | 'getAgentApp'
    >();
  });
});
