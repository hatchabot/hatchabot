// Launched by the Chrome pilot with an empty PATH and a private working directory.
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

import { installFixtureHostname } from './environment.mjs';
import { restrictListeners } from './listener.js';

const home = process.cwd();
if (!process.send || process.env.HOME !== home || process.env.HATCHABOT_DB !== join(home, 'fleet.sqlite')) {
  throw new Error('Run this fixture through the page/server pilot');
}
// Install before importing services: some transports capture fetch when constructed.
installFixtureHostname();
const checkListeners = restrictListeners();
globalThis.fetch = async () => { throw new Error('The fixture has no outside transport'); };
const { default: Database } = await import('better-sqlite3');
const { Store } = await import('../../../src/store/store.js');
const { seedPageFleet } = await import('./fleet.js');
const { MockProvider } = await import('../../../src/providers/mockProvider.js');
const { start } = await import('../../../src/index.js');
const { beginOperation, createOperationRecorder } = await import('../../../src/orchestrator/coordination/operations.js');
const mock = new MockProvider();
const db = new Database(process.env.HATCHABOT_DB);
try {
  const store = new Store(db);
  await seedPageFleet(store, mock);
  const server = await start({ port: 0, env: process.env, signals: new EventEmitter(),
    createProviders: () => new Map([['mock', mock], ['local-docker', mock]]) });
  try {
    checkListeners();
    const addr = server.app.server.address();
    if (!addr || typeof addr === 'string' || addr.address !== '127.0.0.1') throw new Error('Expected a private listener');
    const disconnected = new Promise<void>(resolve => process.once('disconnect', resolve));
    if (process.connected) {
      let operation: ReturnType<typeof beginOperation> | undefined;
      process.on('message', change => {
        if (typeof change === 'object' && change && 'persona' in change && typeof change.persona === 'string') {
          store.setAgentPersona('a1', change.persona);
        } else if (change === 'start-restore') {
          operation = beginOperation(createOperationRecorder(store, () => {}), 'restore-snapshot', 'a1', {});
        } else if (change === 'finish-restore' && operation) {
          operation.done('Restored.');
        } else throw new Error('Unexpected fixture change');
      });
      process.send({ port: addr.port });
      await disconnected;
    }
  } finally {
    await server.stop();
    checkListeners();
  }
} finally {
  db.close();
}
