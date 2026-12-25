import * as ts from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';
import { resolve } from 'node:path';
import { sourceFiles } from './helpers/importCycles.js';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { SECRET_REF_TABLES, holdChatSecret, rowNamesChatSecret, stageChatSecret } from '../src/store/chatSecrets.js';
import { Store } from '../src/store/store.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { dropAppPending } from '../src/orchestrator/apps/appPending.js';
import { parkDiscordBot } from '../src/orchestrator/channels/discordPool.js';
import { pathEntry, scriptEnv } from './helpers/scriptEnv.js';
import { SecretNotFoundError } from '../src/secrets/secretStore.js';
import { LocalSecretStore } from '../src/secrets/localSecretStore.js';

function house() {
  const dir = mkdtempSync(join(tmpdir(), 'spare-recovery-'));
  const file = join(dir, 'rows');
  const db = new Database(file);
  const secrets = new LocalSecretStore(db, Buffer.alloc(32, 7));
  const store = new Store(db);
  const pool = new TelegramPoolProvisioner(db, secrets);
  onTestFinished(() => { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { db, store, secrets, pool, file, env: scriptEnv(dir, pathEntry(dir), { NODE_V8_COVERAGE: '' }) };
}

it('checks every secret reference column in the live schema, including both chat apps in discord_bots', async () => {
  const h = house();
  // Include the encrypted values table present on a shipped install as well.
  new LocalSecretStore(h.db, Buffer.alloc(32, 7));
  const columns = h.db.prepare(`SELECT t.name || '.' || c.name FROM sqlite_schema t, pragma_table_info(t.name) c
    WHERE t.type = 'table' AND (c.name = 'ref' OR c.name GLOB '*_ref' OR c.name GLOB '*_refs') ORDER BY 1`).pluck().all();
  expect(columns).toEqual([...SECRET_REF_TABLES.map(t => t + '.secret_ref'),
    // App package revisions, a runtime locator, the cleanup intent and the value itself.
    'agent_app_pending.ref', 'agent_apps.ref', 'agents.runtime_ref', 'secrets.ref',
  ].sort());
  await h.pool.addToPool('gardenbot', 'made up');
  const ref = h.pool.list()[0]!.secretRef;
  h.db.prepare("INSERT INTO peers (id, owner_id, name, url, secret_ref, created_at) VALUES ('peer','owner','Box','x',?,'now')").run(ref);
  await h.pool.removeFromPool('gardenbot');
  expect(rowNamesChatSecret(h.db, ref)).toBe(true);
  expect(await h.secrets.get(ref)).toBe('made up');
});

it('a local park leaves a legacy peer on its original canonical credential', async () => {
  const h = house();
  const local = new LocalSecretStore(h.db, Buffer.alloc(32, 7));
  const ref = 'telegram/bot/gardenbot';
  h.db.prepare("INSERT INTO peers (id, owner_id, name, url, secret_ref, created_at) VALUES ('p','other','Box','x',?,'now')").run(ref);
  await local.put(ref, 'peer value');
  const pool = new TelegramPoolProvisioner(h.db, local);
  await pool.addToPool('GardenBot', 'parked value');
  expect(await local.get(ref)).toBe('peer value');
  expect(await local.get(pool.list()[0]!.secretRef)).toBe('parked value');
});

it('a farewell holds its key through overlapping reads, and a restart sweeps abandoned attempts', async () => {
  const h = house();
  const a = await stageChatSecret(h.db, h.secrets, 'telegram/bot/gardenbot', 'first');
  const b = holdChatSecret(h.db, h.secrets, a.ref);
  await a.finish();
  expect(h.store.sweepOrphanBotSecrets()).toEqual([]);
  expect(await h.secrets.get(a.ref)).toBe('first');
  await b.finish();
  await expect(h.secrets.get(a.ref)).rejects.toBeInstanceOf(SecretNotFoundError);
  const abandoned = await stageChatSecret(h.db, h.secrets, 'telegram/bot/gardenbot', 'second');
  h.db.close();
  const reopened = new Database(h.file);
  try { expect(new Store(reopened).sweepOrphanBotSecrets()).toEqual([abandoned.ref]); }
  finally { reopened.close(); }
});

it('validates pending app markers and probes the lookup for every schema owner', async () => {
  const h = house();
  const ref = 'app-pending/garden/password';
  h.store.appPending.setAppPending('garden', { source: 'fixture', ref: 'HEAD', values: { password: { $secretRef: ref } } });
  await h.secrets.put(ref, 'app value');
  h.db.prepare('INSERT INTO telegram_pool (username, secret_ref) VALUES (?, ?)').run('gardenbot', ref);
  await h.pool.removeFromPool('gardenbot');
  expect(await h.secrets.get(ref)).toBe('app value');
  h.store.appPending.setAppPending('garden', { source: 'fixture', ref: 'HEAD', values: { forged: { $secretRef: ref } } });
  expect(rowNamesChatSecret(h.db, ref)).toBe(false);
  // Each table is the sole owner of a separate value. Exercise the production
  // query, independently of which column names the schema inventory enumerates.
  for (const table of SECRET_REF_TABLES) {
    const fields = h.db.pragma('table_info(' + table + ')') as { name: string; notnull: number; dflt_value: unknown; pk: number }[];
    const required = fields.filter(c => c.name === 'secret_ref' || c.pk || (c.notnull && c.dflt_value === null));
    const names = required.map(c => c.name);
    const key = 'fixture/' + table;
    h.db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
      .run(...names.map(name => name === 'secret_ref' ? key : 'fixture'));
    expect(rowNamesChatSecret(h.db, key), table).toBe(true);
  }
});

it('the pool CLI identifies a failed input without printing any of its credential', () => {
  const h = house();
  const marker = 'garden-private-marker';
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/pool-add.ts', marker], {
    encoding: 'utf8', env: { ...h.env, HATCHABOT_DB: h.file, HATCHABOT_SECRET_KEY: 'made-up passphrase' },
  });
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(1);
  expect(child.stderr).toContain('Bot 1');
  expect(child.stdout + child.stderr).not.toContain(marker.slice(0, 6));
});

it('dropping a pending app and running the startup sweep keep a shared pool credential', async () => {
  const h = house(), ref = 'app-pending/garden/password';
  const local = new LocalSecretStore(h.db, Buffer.alloc(32, 7));
  const pool = new TelegramPoolProvisioner(h.db, local);
  h.store.appPending.setAppPending('garden', { source: 'fixture', ref: 'HEAD', values: { password: { $secretRef: ref } } });
  h.db.prepare('INSERT INTO telegram_pool (username, secret_ref) VALUES (?, ?)').run('gardenbot', ref);
  await local.put(ref, 'pool value');
  expect(await dropAppPending(h.store, local, 'garden')).toBe(true);
  expect(h.store.sweepOrphanAgentSecrets()).not.toContain(ref);
  expect(await local.get(ref)).toBe('pool value');
  await pool.removeFromPool('gardenbot');
  await expect(local.get(ref)).rejects.toBeInstanceOf(SecretNotFoundError);
});

it('HB-1809 and HB-1815 require a durable cleanup record before adding another SecretStore backend', async () => {
  const files = sourceFiles(resolve('src'));
  const api = new API();
  const implementations: string[] = [];
  try {
    const snapshot = api.updateSnapshot({ openFiles: files });
    const project = snapshot.getDefaultProjectForFile(resolve('src/secrets/secretStore.ts'))!;
    const contract = project.program.getSourceFile(resolve('src/secrets/secretStore.ts'))!.statements
      .find(n => ts.isInterfaceDeclaration(n) && n.name.text === 'SecretStore')!;
    const checker = project.checker;
    const target = checker.getTypeAtLocation(contract)!;
    for (const file of files) {
      const source = project.program.getSourceFile(file);
      if (!source) continue;
      const candidates: ts.Node[] = [];
      function visit(node: ts.Node) {
        if (ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isObjectLiteralExpression(node)) candidates.push(node);
        node.forEachChild(visit);
      }
      visit(source);
      for (const type of checker.getTypeAtLocation(candidates)) {
        if (type && checker.isTypeAssignableTo(type, target) && checker.getPropertyOfType(type, 'put')) implementations.push(file);
      }
    }
  } finally { api.close(); }
  expect(implementations, 'HB-1809 / HB-1815: a second backend needs durable cleanup').toEqual([resolve('src/secrets/localSecretStore.ts')]);
  expect(readFileSync('src/secrets/secretStore.ts', 'utf8')).toMatch(/durable cleanup record/);
});

it.each(['agent-env/garden/x', 'app-pending/garden/x', 'telegram/bot/garden', 'channel/garden/old'])(
  'both startup sweeps preserve a legacy pool owner and a live holder for %s', async ref => {
    const h = house();
    await h.secrets.put(ref, 'garden value');
    h.db.prepare('INSERT INTO telegram_pool (username, secret_ref) VALUES (?, ?)').run('gardenbot', ref);
    const sweep = () => [...h.store.sweepOrphanBotSecrets(), ...h.store.sweepOrphanAgentSecrets()];
    expect(sweep()).not.toContain(ref);
    const hold = holdChatSecret(h.db, h.secrets, ref);
    await h.pool.removeFromPool('gardenbot');
    expect(sweep()).not.toContain(ref);
    expect(await h.secrets.get(ref)).toBe('garden value');
    await hold.finish();
    await expect(h.secrets.get(ref)).rejects.toBeInstanceOf(SecretNotFoundError);
  });

it.each(['remove', 'replace'])('pool %s rolls back its row when SQLite refuses the displaced credential deletion', async action => {
  const h = house();
  await h.pool.addToPool('gardenbot', 'previous');
  const before = h.pool.list();
  h.db.exec("CREATE TEMP TRIGGER refuse BEFORE DELETE ON secrets BEGIN SELECT RAISE(ABORT, 'refused'); END");
  await expect(action === 'remove' ? h.pool.removeFromPool('gardenbot') : h.pool.addToPool('gardenbot', 'next')).rejects.toThrow('refused');
  expect(h.pool.list()).toEqual(before);
  expect(await h.secrets.get(before[0]!.secretRef)).toBe('previous');
  expect(h.store.listSecretRefs('telegram/%')).toEqual([before[0]!.secretRef]);
});

it.each(['discord', 'slack'] as const)('a refused %s re-park leaves both its source and its previous spare readable', async kind => {
  const h = house();
  const row = { id: 'channel', agentId: 'garden', kind, accountId: 'garden-app', secretRef: 'channel/garden/app', deepLink: 'x', createdAt: 'now' };
  h.store.insertChannel(row);
  await h.secrets.put(row.secretRef, 'on the agent');
  const previous = kind + '-pool/garden-app';
  await h.secrets.put(previous, 'previous spare');
  h.store.upsertDiscordBot({ kind, applicationId: row.accountId, secretRef: previous, ownerId: 'owner', addedAt: 'now', servers: [], warnings: [] });
  h.db.exec("CREATE TEMP TRIGGER refuse BEFORE DELETE ON secrets BEGIN SELECT RAISE(ABORT, 'refused'); END");
  await expect(parkDiscordBot(h, 'owner', row)).rejects.toThrow('refused');
  expect(h.store.getChannelForAgent('garden', kind)?.secretRef).toBe(row.secretRef);
  expect(h.store.getDiscordBot(row.accountId)?.secretRef).toBe(previous);
  expect(await h.secrets.get(row.secretRef)).toBe('on the agent');
  expect(await h.secrets.get(previous)).toBe('previous spare');
  expect(h.store.listSecretRefs(kind + '-pool/%')).toEqual([previous]);
});

it('startup retries a refused last-holder deletion when the registry is reopened', async () => {
  const h = house();
  const attempt = await stageChatSecret(h.db, h.secrets, 'telegram/bot/gardenbot', 'unclaimed');
  h.db.exec("CREATE TEMP TRIGGER refuse BEFORE DELETE ON secrets BEGIN SELECT RAISE(ABORT, 'refused'); END");
  await expect(attempt.finish()).rejects.toThrow('refused');
  expect(await h.secrets.get(attempt.ref)).toBe('unclaimed');
  h.db.close();
  const db = new Database(h.file);
  try {
    expect(new Store(db).sweepOrphanBotSecrets()).toEqual([attempt.ref]);
    await expect(new LocalSecretStore(db, Buffer.alloc(32, 7)).get(attempt.ref)).rejects.toBeInstanceOf(SecretNotFoundError);
  } finally { db.close(); }
});

it('a pending-app reader keeps its value when an install removes the waiting row', async () => {
  const h = house(), ref = 'app-pending/garden/password';
  h.store.appPending.setAppPending('garden', { source: 'fixture', ref: 'HEAD', values: { password: { $secretRef: ref } } });
  await h.secrets.put(ref, 'waiting value');
  await h.store.withAppSecretRead(h.secrets, [ref], async () => {
    expect(await dropAppPending(h.store, h.secrets, 'garden')).toBe(true);
    expect(h.store.appPending.getAppPending('garden')).toBeUndefined();
    expect(await h.secrets.get(ref)).toBe('waiting value');
  });
  await expect(h.secrets.get(ref)).rejects.toBeInstanceOf(SecretNotFoundError);
});
