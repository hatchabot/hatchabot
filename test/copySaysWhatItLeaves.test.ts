/**
 * What a copy leaves out is named, and an agent's own keys go along (HB-2133).
 * A Download copy, and a move to another Hatchabot (the same export), left out
 * the two files where OpenClaw says to keep keys (its dot-env files), any
 * variable called like a chat app's token, and, of a household member's agent
 * on the shared bot, all of its OpenClaw settings, and said none of it. Now the
 * key files come along less the lines that are a chat app's, and the rest is
 * named: in the file, the download's answer (which the page and the CLI say),
 * and the outcome of a move.
 *
 * Everything goes through the routes, the archive made by the real helper
 * (src/providers/portableArchive.cjs, as the mock provider runs it).
 */
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { migrateAgent } from '../src/orchestrator/transfer/migrate.js';
import { as, makeWorld, OWNER, seedRunningAgent, type World } from './support/world.js';
import { quietOperations } from './helpers/quietOperations.js';
import { until } from './helpers/until.js';

const KEYS = '.' + 'env'; // the name OpenClaw reads its extra keys from
const IN_STATE = '.openclaw/' + KEYS;
const worlds: World[] = [];
afterEach(async () => { for (const w of worlds.splice(0)) { await w.routes?.stop(); await w.f.close(); } });

const SETTINGS = {
  mcp: { servers: { greenhouse: { url: 'https://greenhouse.example.test/mcp' } } },
  skills: { entries: { weather: { apiKey: 'made-up-weather-key' } } },
};

function folder() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-left-out-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function pack(files: Record<string, string>): Buffer {
  const dir = folder();
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return execFileSync('tar', ['czf', '-', '-C', dir, '.']);
}
/** Every plain file of an archive of an agent's home. */
function files(archive: Buffer): Record<string, string> {
  const file = join(folder(), 'home.tgz');
  writeFileSync(file, archive);
  const names = execFileSync('tar', ['tzf', file]).toString().split('\n').filter(n => n && !n.endsWith('/'));
  return Object.fromEntries(names.map(n => [n.replace(/^\.\//, ''), execFileSync('tar', ['xOzf', file, n]).toString()]));
}

/** An agent with these files in its home and, with `house`, the shared bot of a machine that is not its owner's. */
async function agent(home: Record<string, string>, { house = false } = {}) {
  const w = await makeWorld();
  worlds.push(w);
  const owner = house ? 'user-member' : OWNER;
  const id = await seedRunningAgent(w, { owner, accountId: 'housepantrybot' });
  await w.secrets.put(`chan/${id}`, 'made-up-telegram-token');
  if (house) {
    new TelegramPoolProvisioner(w.store.rawDb(), w.secrets);
    w.store.rawDb().prepare('INSERT INTO telegram_pool (username, secret_ref, leased_to) VALUES (?, ?, ?)').run('housepantrybot', `chan/${id}`, id);
  }
  w.provider.stateStore.set(w.store.getAgent(id)!.runtimeRef!, pack({ '.openclaw/openclaw.json': JSON.stringify(SETTINGS), 'MEMORY.md': 'The greenhouse sensor is called Fern.\n', ...home }));
  return { w, id, owner };
}
/** Its Slack app: a pair of tokens in one secret, as Hatchabot keeps them. */
async function withSlack({ w, id }: Awaited<ReturnType<typeof agent>>) {
  await w.secrets.put('chan/slack', JSON.stringify({ botToken: 'made-up-slack-bot-token', appToken: 'made-up-slack-app-token' }));
  w.store.insertChannel({ id: 'slack', agentId: id, kind: 'slack', accountId: 'pantryapp', secretRef: 'chan/slack', deepLink: '', createdAt: 'now' });
}
async function copyOf({ w, id, owner }: Awaited<ReturnType<typeof agent>>, purpose = 'keep') {
  const res = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/backup?purpose=${purpose}`, headers: as(owner) });
  expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
  const manifest = JSON.parse(gunzipSync(res.rawPayload).toString());
  return {
    res, manifest, home: files(Buffer.from(manifest.state, 'base64')),
    /** What its owner is told of it: by the page and the CLI from the answer, and by the file. */
    told: decodeURIComponent(res.headers['x-hatchabot-left-out']?.toString() ?? ''),
  };
}

describe('what an agent has is in its copy, or named as left out (HB-2133)', () => {
  it('its key files go along as they are when nothing in them is a chat app\'s, also into the agent restored from the copy', async () => {
    const keys = { [IN_STATE]: '# for the greenhouse\r\nexport GREENHOUSE_KEY="made up, with a # in it" # Fern\r\nEMPTY=\n\nPORT: 8080\n', [KEYS]: "PANTRY_KEY='made-up-pantry-key'" };
    const a = await agent(keys);
    const copy = await copyOf(a);
    expect(copy.home).toMatchObject(keys);
    expect(copy.told).toBe('');
    expect(copy.manifest.omitted).toEqual(['This backup restores without its Telegram bot.']);
    expect((await a.w.f.inject({ method: 'DELETE', url: `/v1/agents/${a.id}`, headers: as(OWNER) })).statusCode).toBeLessThan(300);
    await until('the original to be gone', () => a.w.store.getAgent(a.id)?.state === 'DELETED' || !a.w.store.getAgent(a.id));
    const back = await a.w.f.inject({ method: 'POST', url: '/v1/agents/import?wait=1', headers: { ...as(OWNER), 'content-type': 'application/octet-stream' }, payload: copy.res.rawPayload });
    expect(back.statusCode, back.body.slice(0, 400)).toBe(201);
    expect(files(a.w.provider.stateStore.get(a.w.store.getAgent(back.json().id)!.runtimeRef!)!)).toMatchObject(keys);
  });

  it.each(['keep', 'run-elsewhere'])('less every line of a chat app that stays, by its name or by its token, in a copy to %s; one for another use is named', async purpose => {
    const a = await agent({
      [IN_STATE]: ['GREENHOUSE_KEY=made-up-greenhouse-key', 'TELEGRAM_BOT_TOKEN=made-up-telegram-token', ' export SLACK_APP_TOKEN = "made-up-slack-app-token"',
        'ALIAS: made-up-slack-bot-token', '# was SLACK_BOT_TOKEN=made-up-older-token', "DISCORD_BOT_TOKEN='made-up-for-its-own-script'", 'LAST=made-up-last-key'].join('\n'),
      '.openclaw/openclaw.json': JSON.stringify({ ...SETTINGS, env: { vars: { SLACK_BOT_TOKEN: 'made-up-slack-bot-token', TELEGRAM_BOT_TOKEN: 'made-up-for-another-bot', GARDEN_STYLE: 'plain' } } }),
    });
    await withSlack(a);
    const copy = await copyOf(a, purpose);
    expect(copy.home[IN_STATE]).toBe('GREENHOUSE_KEY=made-up-greenhouse-key\nLAST=made-up-last-key');
    expect(JSON.parse(copy.home['.openclaw/openclaw.json']!).env.vars).toEqual({ GARDEN_STYLE: 'plain' });
    // Its own apps' tokens go unsaid: the apps are named as left out.
    expect(copy.told).toBe('its variables TELEGRAM_BOT_TOKEN, DISCORD_BOT_TOKEN, which have a chat app\'s name or token');
    expect(copy.res.headers['x-hatchabot-dropped']).toBe(purpose === 'keep' ? 'slack,telegram' : 'slack');
    expect(copy.manifest.omitted).toContain('Not in this copy: its variables TELEGRAM_BOT_TOKEN, DISCORD_BOT_TOKEN, which have a chat app\'s name or token.');
  });

  /** The look of a bot's token, put together here: no text of this file has it. */
  const look = (between: string, ...parts: Array<[string, number]>) => parts.map(([c, times]) => c.repeat(times)).join(between);
  const TELEGRAMS = look(':', ['1', 9], ['A', 35]), DISCORDS = look('.', ['M', 24], ['G', 6], ['x', 38]);

  it('nor one of a chat app\'s tokens inside something longer, under another name, or of a bot of the agent\'s own', async () => {
    const lines = ['KEEP=made-up-greenhouse-key', 'NOTIFY_URL=https://api.telegram.org/botmade-up-telegram-token/sendMessage', '# it was made-up-telegram-token.',
      'TELEGRAM_BOT_TOKEN: made-up-for-another-bot', `GARDEN_BOT=${TELEGRAMS}`, `HOOK=https://api.telegram.org/bot${TELEGRAMS}/getMe`, `HOUSE_BOT="${DISCORDS}"`, 'MATRIX_ACCESS_TOKEN=made-up-matrix-value',
      'SLACK_USER_TOKEN=made-up-user-value', 'LINE_COUNT=3'];
    const copy = await copyOf(await agent({ [IN_STATE]: lines.join('\n') + '\n', '.config/openclaw/gateway.env': 'ALIAS=made-up-telegram-token\nGATEWAY_KEY=made-up-gateway-key\n',
      '.openclaw/openclaw.json': JSON.stringify({ ...SETTINGS, channels: { matrix: { homeserver: 'https://matrix.example.test' } }, env: { vars: { SPARE: 'made-up-telegram-token', GARDEN_STYLE: 'plain' } } }) }));
    expect(copy.home[IN_STATE]).toBe('KEEP=made-up-greenhouse-key\nLINE_COUNT=3\n');
    expect(copy.home['.config/openclaw/gateway.env']).toBe('GATEWAY_KEY=made-up-gateway-key\n');
    expect(JSON.parse(copy.home['.openclaw/openclaw.json']!)).toMatchObject({ channels: {}, env: { vars: { GARDEN_STYLE: 'plain' } } });
    expect(JSON.stringify(copy.home)).not.toContain('made-up-telegram-token');
    expect(copy.told).toBe('its chat app matrix, set up in its OpenClaw settings; its variables NOTIFY_URL, TELEGRAM_BOT_TOKEN, GARDEN_BOT, HOOK, HOUSE_BOT, MATRIX_ACCESS_TOKEN, SLACK_USER_TOKEN, which have a chat app\'s name or token');
  });

  it('a chat app set up in its settings goes along to run elsewhere, with its token', async () => {
    const copy = await copyOf(await agent({ [IN_STATE]: 'MATRIX_ACCESS_TOKEN=made-up-matrix-value\n', '.openclaw/openclaw.json': JSON.stringify({ channels: { matrix: { homeserver: 'https://matrix.example.test' } } }) }), 'run-elsewhere');
    expect(copy.home[IN_STATE]).toBe('MATRIX_ACCESS_TOKEN=made-up-matrix-value\n');
    expect(copy.told).toBe('');
  });

  it('many names left out are counted: a move\'s outcome has other things to say', async () => {
    const copy = await copyOf(await agent({ [IN_STATE]: Array.from({ length: 9 }, (_, i) => `SLACK_MADE_UP_LONG_NAME_${i}_TOKEN=made-up`).join('\n') }));
    expect(copy.told).toMatch(/^its variables SLACK_MADE_UP_LONG_NAME_0_TOKEN, \S+, \S+ and 6 more, which have/);
  });

  it.each([['UTF-16, as another editor saves it', Buffer.from('\uFEFFTELEGRAM_BOT_TOKEN=made-up-telegram-token\n', 'utf16le')], ['a value on the line after its name', 'TELEGRAM_BOT_TOKEN=\n"made-up-for-another-bot"\n']])('a key file in %s is left out whole and named', async (_, text) => {
    const copy = await copyOf(await agent({ [IN_STATE]: text as string }));
    expect(copy.home[IN_STATE]).toBeUndefined();
    expect(copy.told).toBe(`its key file ~/${IN_STATE}, which could not be read line by line`);
  });

  it('a key file with a value over several lines, or that is a link, is left out whole and named', async () => {
    const copy = await copyOf(await agent({ [IN_STATE]: 'GREENHOUSE_CERT="-----BEGIN\nTELEGRAM_BOT_TOKEN=made-up\n-----END"\n', [KEYS]: 'PANTRY_KEY=made-up-pantry-key\n' }));
    expect(copy.home[IN_STATE]).toBeUndefined();
    expect(copy.home[KEYS]).toBe('PANTRY_KEY=made-up-pantry-key\n');
    expect(copy.told).toBe(`its key file ~/${IN_STATE}, which could not be read line by line`);
  });

  it('a variable its owner added under a chat app\'s name, for a script of its own', async () => {
    const a = await agent({});
    for (const [name, value] of [['SLACK_BOT_TOKEN', 'made-up-for-its-own-script'], ['GARDEN_STYLE', 'plain']]) {
      const added = await a.w.f.inject({ method: 'POST', url: `/v1/agents/${a.id}/env`, headers: as(OWNER), payload: { name, value } });
      expect(added.statusCode, added.body).toBeLessThan(300);
    }
    const copy = await copyOf(a);
    expect(copy.manifest.envVars).toEqual([{ name: 'GARDEN_STYLE', value: 'plain' }]);
    expect(copy.told).toBe('its variable SLACK_BOT_TOKEN, which has a chat app\'s name or token');
  });

  it('the settings of a household member\'s agent on the shared bot, whose token is in none of its files', async () => {
    const a = await agent({ [IN_STATE]: 'GREENHOUSE_KEY=made-up-greenhouse-key\nBOT="made-up-telegram-token"\n' }, { house: true });
    const copy = await copyOf(a, 'run-elsewhere');
    expect(copy.home[IN_STATE]).toBe('GREENHOUSE_KEY=made-up-greenhouse-key\n');
    expect(JSON.stringify(copy.home)).not.toContain('made-up-telegram-token');
    expect(JSON.parse(copy.home['.openclaw/openclaw.json']!).mcp).toBeUndefined();
    expect(copy.told).toBe('its OpenClaw settings (its MCP servers, the keys of its skills), which stay here with the shared Telegram bot');
    expect(copy.manifest.omitted).toEqual(['The shared Telegram bot and its token stayed on the source machine.', `Not in this copy: ${copy.told}.`]);
  });

  it('and a move says it on the machine the agent left, also when a restart comes before its answer', async () => {
    const { w, id } = await agent({ [IN_STATE]: 'SLACK_BOT_TOKEN=made-up-for-its-own-script\n' });
    await w.secrets.put('peer/tok', 'made-up-peer-value');
    const moved = await migrateAgent({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, provider: w.provider, channel: w.channel, sleep: async () => {},
      peerFetch: async (url: string) => {
        if (url.endsWith('/preflight')) return Response.json({ ok: true, reasons: [], ownerId: 'office-owner' });
        if (url.includes('/moves/')) return Response.json({ state: 'unknown' });
        return Response.json({ id: 'there', name: 'Kitchen', state: 'RUNNING', googleToAttach: [] }, { status: 201 });
      } } as never, id, { id: 'peer1', name: 'Office', url: 'http://office:8080', secretRef: 'peer/tok' });
    const op = w.store.getOperation(moved.operation!)!;
    expect(op.outcome).toContain(' Not sent with it: its variable SLACK_BOT_TOKEN, which has a chat app\'s name or token.');
    expect(op.params.leftOut).toEqual(['its variable SLACK_BOT_TOKEN, which has a chat app\'s name or token']); // what a resume says it from
  });
});
