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
