import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
// @ts-expect-error a script with no types of its own
import { privateValues } from '../scripts/privacy-check.mjs';

/**
 * Which columns of the real database the privacy check takes a private name
 * from (HB-2122). A bot whose token was pasted into its agent was in a column
 * it never read, so notes, docs and commits that named it passed every gate.
 * Every column whose name says it may hold a name gets a made-up value of its
 * own here: it comes back from the check, or it is listed below with why not.
 */
const NOT_READ: Record<string, string> = {
  // Not the household's words, or in another column too, which is read.
  'agent_proposals.child_name': 'an agent, named in agents', 'agent_seed.name': 'a file', 'managed_crons.name': 'a task', 'cron_notes.once_name': 'a task', 'member_access_intents.bot_account': 'channels.account_id',
  'discord_bots.add_to_server_url': 'made from the bot id', 'store_migrations.name': 'a step of this code', 'derived_images.machine': 'a host id', 'local_accounts.host_owner': 'yes or no',
  'data_sources.mount_at_host_path': 'yes or no', 'pairing_window.expect': 'a table kept empty', 'pairing_window.opened_for': 'an id of Hatchabot\'s', 'pairing_windows.opened_for': 'an id of Hatchabot\'s',
  // Hatchabot's own ids, not a person's.
  'member_access_intents.user_id': 'an id', 'member_access_intents.source_user_id': 'an id', 'member_identities.user_id': 'an id', 'member_identities.source_user_id': 'an id',
  'memberships.user_id': 'an id', 'member_unlink_epochs.user_id': 'an id', 'agents.host_id': 'an id', 'embed_tokens.host_id': 'an id', 'operations.host_id': 'an id',
  // What the household typed that is an ordinary word, or a sentence: checked as words it would refuse ordinary text.
  'agents.group_name': 'Family, Work', 'agent_group_order.group_name': 'Family, Work', 'agent_classes.name': 'a class', 'agent_env.name': 'a variable',
  'agent_todos.name': 'a to-do', 'ai_profiles.name': 'an AI source', 'ai_profile_tombstones.name': 'an AI source', 'derived_images.name': 'an image',
  'agents.persona': 'text', 'agents.member_persona': 'text', 'agents.migrated_to': 'text', 'snapshots.label': 'text', 'problem_reports.title': 'text',
  'cli_tokens.label': 'a device', 'known_devices.label': 'a browser', 'second_factors.label': 'a device', 'discord_bots.servers': 'the servers it is in',
  // Paths and repos the check does not promise (docs/releasing.md, "The privacy check"); a folder shared as a source is read.
  'adopt_pending.path': 'a path', 'agents.shared_paths': 'paths', 'data_sources.mount_name': 'a folder name', 'data_source_removals.mount_name': 'a folder name', 'data_source_removed.mount_name': 'a folder name',
  'data_sources.repo_url': 'a repo', 'data_source_removals.repo_url': 'a repo', 'data_source_removed.repo_url': 'a repo',
};
/** How a column of ids is written: the pool's capture at a release and its farewell (src/channels/telegramPool.ts), a pairing window (src/store/memberStore.ts). */
const KEPT_IDS: Record<string, (ids: string[]) => unknown> = {
  prior_chat_ids: (ids) => ids,
  farewell_told: (ids) => ({ agent: 'a1', reason: 'deleted', ids }),
  exclude_ids: (ids) => ({ generation: 'g1', ids }),
};
/** A column that may hold the name, address or id of a person, a bot or a machine, by what it is called. */
const MAY_HOLD_A_NAME = /^(?!rename).*(name|handle|email|account_id|bot_account|slug|title|label|persona|url|path|user_id|host_id|host_owner|chat_ids|exclude_ids|farewell_told|sender_id|opened_for|expect$|machine$|migrated_to|rp_id|servers)/;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function made(fill: (d: Database.Database) => void): Map<string, { cat: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'hb-privacy-names-')); dirs.push(dir);
  const file = join(dir, 'hatchabot.sqlite');
  const d = new Database(file);
  new Store(d);
  new TelegramPoolProvisioner(d, {} as never); // its table is the pool's own to make
  fill(d);
  d.close();
  const gaps: string[] = [];
  const values = privateValues({ db: file, envFiles: [], machine: false, gaps }) as Map<string, { cat: string }>;
  expect(gaps).toEqual([]);
  return values;
}

describe('the names the privacy check reads from the database', () => {
  it('a Telegram bot whose token was pasted, a Slack and a Discord one set by hand, and the Hatchabot agent\'s own bot (HB-2122)', () => {
    const values = made((d) => {
      const channel = d.prepare(`INSERT INTO channels (id, agent_id, kind, account_id, secret_ref, deep_link, created_at, settings) VALUES (?, 'the agent of ' || ?, ?, ?, 'x', 'x', '2026-12-28', ?)`);
      channel.run('c1', 'c1', 'telegram', 'PlumTartKitchenBot', null);
      channel.run('c2', 'c2', 'slack', 'U0PLUMTART9', JSON.stringify({ botName: 'plum-tart-helper' }));
      channel.run('c3', 'c3', 'discord', '900000000000000001', JSON.stringify({ botName: 'Quince Porter', botUserId: '900000000000000002' }));
      channel.run('c4', 'c4', 'telegram', 'MedlarPantryBot', '{ not json');
      d.prepare(`INSERT INTO mgmt_heartbeat (owner_id, bot_username, mode, allowlisted, seen_at) VALUES ('u1', 'QuinceDeskBot', 'x', 1, 'x')`).run();
    });
    // Not a finding: the name Hatchabot gives a spare, and OpenClaw's, which the docs are full of.
    const plain = made((d) => {
      d.prepare(`INSERT INTO channels (id, agent_id, kind, account_id, secret_ref, deep_link, created_at, settings) VALUES ('c1', 'a1', 'telegram', 'PlumTartKitchenBot', 'x', 'x', 'x', ?)`).run(JSON.stringify({ botName: TelegramPoolProvisioner.IDLE_NAME }));
      d.prepare(`INSERT INTO channels (id, agent_id, kind, account_id, secret_ref, deep_link, created_at, settings) VALUES ('c2', 'a1', 'slack', 'U0PLUMTART9', 'x', 'x', 'x', '{"botName":"OpenClaw"}')`).run();
    });
    expect([...plain.keys()].sort()).toEqual(['PlumTartKitchenBot', 'U0PLUMTART9']);
    for (const name of ['PlumTartKitchenBot', 'plum-tart-helper', 'Quince Porter', 'U0PLUMTART9', '900000000000000001', '900000000000000002', 'MedlarPantryBot', 'QuinceDeskBot']) {
      expect(values.get(name), name).toMatchObject({ cat: 'bot' });
    }
  });

  it('the machine in the address of another Hatchabot or a model server; not this machine by a common name, nor a public service', () => {
    const values = made((d) => {
      const ai = d.prepare(`INSERT INTO ai_profiles (id, owner_id, name, vendor, kind, model, secret_ref, created_at, base_url) VALUES (?, 'u1', 'x', 'x', 'x', 'x', 'x', 'x', ?)`);
      ['http://192.168.7.23:11434/v1', 'http://plum-attic.local:11434', 'http://127.0.0.1:11434', 'http://localhost:11434', 'http://host.docker.internal:11434', 'http://172.17.0.1:11434', 'https://api.example.com/v1', 'not an address']
        .forEach((url, i) => ai.run(`p${i}`, url));
    });
    expect([...values.keys()].sort()).toEqual(['192.168.7.23', 'plum-attic.local']);
  });

  it('every column that may hold a name is read, or listed here with why it is not', () => {
    const put = new Map<string, string>();
    const values = made((d) => {
      d.pragma('foreign_keys = OFF'); d.pragma('ignore_check_constraints = ON');
      const tables = (d.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_steps'`).all() as Array<{ name: string }>).map((t) => t.name);
      for (const t of tables) {
        const columns = d.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; type: string }>;
        const row = columns.map((c) => {
          if (t === 'channels' && c.name === 'kind') return 'telegram';
          if (!MAY_HOLD_A_NAME.test(c.name)) return c.type === 'INTEGER' ? 1 : `other-${t}-${c.name}`;
          const n = put.size, column = `${t}.${c.name}`;
          // As that column keeps it: ids in a list, or with what they are kept for; an address with the machine in it; or the value alone.
          const [name, value] = c.name in KEPT_IDS ? [`90000000${n}`, JSON.stringify(KEPT_IDS[c.name]!([`90000000${n}`]))]
            : /url$/.test(c.name) ? [`zq${n}.plum-tart.ts.net`, `https://zq${n}.plum-tart.ts.net:8443/v1`]
              : [`zq${n} ${column}`, `zq${n} ${column}`];
          put.set(name, column);
          return value;
        });
        if (columns.length) d.prepare(`INSERT INTO ${t} (${columns.map((c) => c.name).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...row);
      }
    });
    expect(put.size).toBeGreaterThan(50);
    const unread = [...put].filter(([value]) => !values.has(value)).map(([, column]) => column).sort();
    expect(unread, 'a column that may hold a private name: read it in privateValues (scripts/privacy-check.mjs), or list it in NOT_READ with why not').toEqual(Object.keys(NOT_READ).sort());
  });
});
