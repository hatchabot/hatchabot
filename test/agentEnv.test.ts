import { describe, expect, it } from 'vitest';
import { testWorld } from './helpers/testWorld.js';

/**
 * Per-agent environment variables. Values are secrets: they go to the
 * SecretStore, are never returned by the API, and a reserved set is refused so a
 * var can't shadow the agent's managed AI auth or runtime PATH/PYTHONPATH.
 */

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };

async function world() {
  const { store, secrets, f, register } = testWorld({ localOwner: OWNER });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });

  await register();
  return { store, secrets, f };
}

const addEnv = (f: any, body: unknown) => f.inject({ method: 'POST', url: '/v1/agents/a1/env', headers: as, payload: body });

describe('POST /v1/agents/:id/env', () => {
  it('adds a var: the value goes to the SecretStore, only the name is returned', async () => {
    const { store, secrets, f } = await world();
    const res = await addEnv(f, { name: 'MARKETDATA_API_KEY', value: 'super-secret' });
    expect(res.statusCode).toBe(200);
    const vars = store.listAgentEnv('a1');
    expect(vars).toHaveLength(1);
    expect(vars[0]!.name).toBe('MARKETDATA_API_KEY');
    expect(secrets.map.get(vars[0]!.secretRef)).toBe('super-secret');
    // The response carries the name but never the value or the secret ref.
    const inList = res.json().envVars.find((v: any) => v.name === 'MARKETDATA_API_KEY');
    expect(inList).toBeTruthy();
    expect(inList.secretRef).toBeUndefined();
    expect(JSON.stringify(res.json())).not.toContain('super-secret');
  });

  it('refuses a reserved name', async () => {
    const { store, f } = await world();
    const res = await addEnv(f, { name: 'ANTHROPIC_API_KEY', value: 'x' });
    expect(res.statusCode).toBe(400);
    expect(store.listAgentEnv('a1')).toHaveLength(0);
  });

  it('refuses credential-redirect / loader vars by shape (not just exact names)', async () => {
    const { store, f } = await world();
    // The exfil vector: redirect where a (possibly shared) key is sent, or alter
    // code/cert loading. None of these are in an exact deny-list.
    for (const name of [
      'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY',
      'HTTPS_PROXY', 'http_proxy', 'ALL_PROXY', 'LD_PRELOAD', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
    ]) {
      const res = await addEnv(f, { name, value: 'x' });
      expect(res.statusCode, name).toBe(400);
    }
    expect(store.listAgentEnv('a1')).toHaveLength(0);
  });

  it('takes the docker client\'s names on one line, and refuses one with a line break, saying what to do (HB-1727)', async () => {
    const { store, f } = await world();
    for (const [name, value] of [['DOCKER_PASSWORD', 'fixture-registry-secret'], ['DOCKER_HOST', 'tcp://fixture.invalid:2375'], ['DOCKER_CONFIG', '/fixture/docker-config'], ['GOMAXPROCS', '2']] as const) {
      expect((await addEnv(f, { name, value })).statusCode, name).toBe(200);
    }
    for (const [name, value, rename] of [['DOCKER_CONTEXT', 'fixture-engine\n', 'does not start with DOCKER_'], ['GOMEMLIMIT', '1GiB\r', 'is not GOMEMLIMIT'], ['DISPLAY', ':0\n', 'is not DISPLAY']] as const) {
      const res = await addEnv(f, { name, value });
      expect(res.statusCode, name).toBe(400);
      expect(res.json().error, name).toBe(`The value of "${name}" can't have a line break: under that name the docker client that builds the agent would take it as its own setting. Put it on one line, or give it a name that ${rename}.`);
    }
    expect(store.listAgentEnv('a1').map((e) => e.name).sort()).toEqual(['DOCKER_CONFIG', 'DOCKER_HOST', 'DOCKER_PASSWORD', 'GOMAXPROCS']);
    // The Go runtime's own names only: another name that starts with GO is the agent's.
    expect((await addEnv(f, { name: 'GOOD_NOTES', value: 'line one\nline two' })).statusCode).toBe(200);
  });

  it('refuses the names a value with a line break rides under to the container, which are Hatchabot\'s (HB-1729)', async () => {
    const { store, f } = await world();
    for (const name of ['HATCHABOT_ENV_B64', 'HATCHABOT_ENV_B64_SERVICE_KEY_JSON', 'HATCHABOT_ENV_B64N']) {
      const res = await addEnv(f, { name, value: 'x' });
      expect(res.statusCode, name).toBe(400);
      expect(res.json().error, name).toBe(`"${name}" is managed by Hatchabot and can't be set here.`);
    }
    expect(store.listAgentEnv('a1')).toHaveLength(0);
    // A name that only begins alike is the agent's.
    expect((await addEnv(f, { name: 'HATCHABOT_ENV_NOTES', value: 'x' })).statusCode).toBe(200);
  });

  it('still allows a benign, non-credential variable', async () => {
    const { store, f } = await world();
    expect((await addEnv(f, { name: 'MARKETDATA_API_KEY', value: 'ok' })).statusCode).toBe(200);
    expect((await addEnv(f, { name: 'TZ', value: 'Europe/Lisbon' })).statusCode).toBe(200);
    expect(store.listAgentEnv('a1').map((e) => e.name).sort()).toEqual(['MARKETDATA_API_KEY', 'TZ']);
  });

  it('refuses an invalid variable name', async () => {
    const { f } = await world();
    expect((await addEnv(f, { name: '2bad', value: 'x' })).statusCode).toBe(400);
    expect((await addEnv(f, { name: 'has space', value: 'x' })).statusCode).toBe(400);
  });

  it('refuses an empty value', async () => {
    const { f } = await world();
    expect((await addEnv(f, { name: 'OK_NAME', value: '' })).statusCode).toBe(400);
  });

  it('409s on a duplicate name', async () => {
    const { f } = await world();
    await addEnv(f, { name: 'DUP', value: 'a' });
    expect((await addEnv(f, { name: 'DUP', value: 'b' })).statusCode).toBe(409);
  });

  it('404s for an agent the caller does not own', async () => {
    const { f } = await world();
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/env', headers: { 'x-hatchabot-owner': 'someone-else' }, payload: { name: 'X', value: 'y' } });
    expect(res.statusCode).toBe(404);
  });
});

/**
 * OpenClaw takes some names out of the environment of the commands an agent
 * runs, without a word (HB-2202). They are saved all the same, for a scheduled
 * shell-command task gets them, and the answer says so.
 */
describe('a name OpenClaw keeps from the agent’s commands (HB-2202)', () => {
  const KEPT = ['DATABASE_URL', 'REDIS_URL', 'MONGODB_URI', 'AMQP_URL', 'GITLAB_TOKEN', 'NPM_TOKEN', 'ENV',
    'PIP_INDEX_URL', 'UV_INDEX_URL', 'GOPRIVATE', 'EDITOR', 'database_url'];
  const noteOf = (res: any, name: string) => res.json().envVars.find((v: any) => v.name === name)?.note;

  it.each(KEPT)('%s is saved, says who gets it, and offers a name that gets through', async (name) => {
    const { store, f } = await world();
    const res = await addEnv(f, { name, value: 'made-up' });
    expect(res.statusCode).toBe(200);
    expect(store.listAgentEnv('a1').map((v) => v.name)).toEqual([name]);
    const note = noteOf(res, name);
    expect(note).toContain(`OpenClaw keeps ${name} from the commands the agent runs (a scheduled shell-command task does get it).`);
    const other = /such as (\w+),/.exec(note)![1]!;
    expect(other).not.toBe(name);
    const again = await addEnv(f, { name: other, value: 'made-up' });
    expect(again.statusCode).toBe(200);
    expect(noteOf(again, other)).toBeUndefined();
  });

  it.each(['GITHUB_TOKEN', 'GH_TOKEN'])('%s is said to be kept back at times: one of the ways an agent runs commands gives it', async (name) => {
    const { f } = await world();
    expect(noteOf(await addEnv(f, { name, value: 'made-up' }), name)).toBe(
      `OpenClaw can keep ${name} from the commands the agent runs (a scheduled shell-command task does get it). `
      + `If its scripts find it empty, save it under another name, such as MY_${name}, and have them read that.`);
  });

  it('says nothing of a name that gets through', async () => {
    const { f } = await world();
    for (const name of ['MARKETDATA_API_KEY', 'MY_DATABASE_URL', 'DATABASE_URL_GARDEN', 'BRAVE_API_KEY']) {
      const res = await addEnv(f, { name, value: 'made-up' });
      expect(res.statusCode, name).toBe(200);
      expect(noteOf(res, name), name).toBeUndefined();
    }
  });

  it('says it of a variable saved before Hatchabot knew the name, wherever the agent is shown', async () => {
    const { store, f } = await world();
    store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'DATABASE_URL', secretRef: 'env/e1', createdAt: '2026-12-01T08:00:00.000Z' });
    for (const url of ['/v1/agents/a1', '/v1/agents']) {
      const body = (await f.inject({ url, headers: as })).json();
      const agent = Array.isArray(body) ? body.find((a: any) => a.id === 'a1') : body;
      expect(agent.envVars, url).toEqual([expect.objectContaining({ id: 'e1', name: 'DATABASE_URL', note: expect.stringContaining('MY_DATABASE_URL') })]);
    }
  });

  it('says it of a template’s field for such a variable, and keeps the note out of what is stored', async () => {
    const { store, f } = await world();
    const field = (key: string, target: string) => ({ key, label: 'The garden’s database', required: true, type: 'text', target });
    const patch = (parameters: unknown) => f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { parameters } });
    const saved = await patch([field('database_url', 'env'), field('garden_key', 'env'), field('redis_url', 'soul')]);
    expect(saved.statusCode).toBe(200);
    const fields = saved.json().parameters;
    expect(fields.map((p: any) => p.note && /such as (\w+),/.exec(p.note)![1])).toEqual(['MY_DATABASE_URL', undefined, undefined]);
    // The page sends the fields back as it was given them.
    expect((await patch(fields)).statusCode).toBe(200);
    expect(store.getAgent('a1')!.parameters).toEqual([field('database_url', 'env'), field('garden_key', 'env'), field('redis_url', 'soul')]);
  });
});

describe('DELETE /v1/agents/:id/env/:envId', () => {
  it('removes the var and scrubs its secret', async () => {
    const { store, secrets, f } = await world();
    const added = (await addEnv(f, { name: 'GONE', value: 'v' })).json();
    const ref = store.listAgentEnv('a1')[0]!.secretRef;
    expect(secrets.map.has(ref)).toBe(true);
    const id = added.envVars[0].id;
    const res = await f.inject({ method: 'DELETE', url: `/v1/agents/a1/env/${id}`, headers: as });
    expect(res.statusCode).toBe(200);
    expect(store.listAgentEnv('a1')).toHaveLength(0);
    expect(secrets.map.has(ref)).toBe(false);
  });

  it('404s an unknown id', async () => {
    const { f } = await world();
    const res = await f.inject({ method: 'DELETE', url: '/v1/agents/a1/env/nope', headers: as });
    expect(res.statusCode).toBe(404);
  });
});
