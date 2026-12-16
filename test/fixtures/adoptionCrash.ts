import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { PassThrough } from 'node:stream';
import { registerAdoptionAdmission } from '../../src/api/appShutdown.js';
import { firstAccountAdoption } from '../../src/api/signIn/firstAccount.js';
import { Store } from '../../src/store/store.js';

const db = new Database(process.argv[2]!);
const store = new Store(db);
const app = Fastify();
registerAdoptionAdmission(app, store);
const body = new PassThrough();
app.get('/held', () => {
  body.write('before handover\n');
  return body;
});
await app.listen({ host: '127.0.0.1', port: 0 });
process.on('message', () => {
  const pending = firstAccountAdoption(store, { warn() {}, error() {} })({ ownerId: 'user-garden' });
  process.send!({ draining: store.adoption.busy });
  void Promise.resolve(pending).then(() => { body.end(store.getAgent('a1')?.ownerId); }).catch(() => {});
});
process.send!(app.server.address());
