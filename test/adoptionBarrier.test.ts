import { expect, it } from 'vitest';
import { firstAccountAdoption } from '../src/api/signIn/firstAccount.js';
import { createSignIn } from '../src/orchestrator/accounts/signInChanges.js';
import { AdoptionBarrier, AdoptionBusyError } from '../src/util/adoptionBarrier.js';
import { AppShutdown, trackedWork } from '../src/util/appShutdown.js';
import { testWorld } from './helpers/testWorld.js';

function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

it('identity adoption waits for accepted work after its HTTP response and closes admission during the wait', async () => {
  const w = testWorld({ localOwner: 'dev-owner' });
  const routes = await w.register();
  const finish = latch();
  let publishedFor: string | undefined;
  w.f.post('/example', async (_req, reply) => {
    void trackedWork(async () => {
      await finish.wait;
      publishedFor = w.store.localHostOwnerId();
    });
    return reply.code(202).send({});
  });
  try {
    expect((await w.f.inject({ method: 'POST', url: '/example' })).statusCode).toBe(202);
    const adopt = firstAccountAdoption(w.store, { warn() {}, error() {} });
    const handover = adopt({ ownerId: 'account-garden' });
    expect(w.store.localHostOwnerId()).toBe('dev-owner');
    expect((await w.f.inject('/v1/agents')).statusCode).toBe(503);
    finish.open();
    await handover;
    expect(publishedFor).toBe('dev-owner');
    expect(w.store.localHostOwnerId()).toBe('account-garden');
  } finally { finish.open(); await routes.stop(); await w.f.close(); w.db.close(); }
});

it('a long request refuses adoption at the deadline and reopens admission without moving anything', async () => {
  const barrier = new AdoptionBarrier();
  const work = new AppShutdown(() => {});
  work.adoption = barrier;
  const release = latch();
  const active = work.request(() => release.wait);
  let changes = 0;
  const write = () => ++changes;
  try {
    await expect(barrier.exclusive(write, 5)).rejects.toThrow(AdoptionBusyError);
    expect(changes).toBe(0);
    await expect(work.request(async () => 'available')).resolves.toBe('available');
    expect(() => barrier.assertWritable()).toThrow(AdoptionBusyError);
  } finally { release.open(); await active; }
  expect(await barrier.exclusive(write)).toBe(1);
});

it('the adopting request drains its own detached work and rejects a second writer', async () => {
  const barrier = new AdoptionBarrier();
  const work = new AppShutdown(() => {});
  work.adoption = barrier;
  const release = latch(), order: string[] = [];
  await work.request(async () => {
    const child = trackedWork(async () => { await release.wait; order.push('published'); });
    const move = barrier.exclusive(() => order.push('adopted'));
    try {
      expect(order).toEqual([]);
      await expect(trackedWork(async () => 'late child')).rejects.toThrow(AdoptionBusyError);
      expect(() => barrier.exclusive(() => {})).toThrow(AdoptionBusyError);
      expect(() => barrier.assertWritable()).toThrow(AdoptionBusyError);
    } finally { release.open(); await child; await move; }
    expect(order).toEqual(['published', 'adopted']);
  });
});

it('bootstrap drains before making the first account and rechecks an existing account in its transaction', async () => {
  const w = testWorld({ localOwner: 'dev-owner' });
  const signIn = createSignIn({ store: w.store, warn() {} })!;
  const done = latch(), reached = latch();
  const routes = await w.register();
  w.f.get('/current', async () => { reached.open(); await done.wait; return w.store.localHostOwnerId(); });
  const req = Promise.resolve(w.f.inject('/current'));
  const credentials = { username: 'garden', pwHash: 'example', pwSalt: 'example' };
  const recovery = { hash: 'example', salt: 'example' };
  try {
    await reached.wait;
    const creation = signIn.localAccounts.createFirst(credentials, recovery);
    expect(w.store.countLocalAccounts()).toBe(0);
    done.open();
    const result = await creation;
    expect((await req).body).toBe('dev-owner');
    expect(result?.id).toBe(w.store.localHostOwnerId());
    expect(await signIn.localAccounts.createFirst({ ...credentials, username: 'second' }, recovery)).toBeUndefined();
  } finally { done.open(); await req; await routes.stop(); w.db.close(); }
});

it('an authenticated data handler starts after first-account adoption finishes draining', async () => {
  const w = testWorld({ localOwner: 'dev-owner' });
  const queued = latch(), finish = latch(), requested = latch();
  const adopt = firstAccountAdoption(w.store, { warn() {}, error() {} });
  const { registerInstallSignIn } = await import('../src/api/routes.js');
  const auth = await registerInstallSignIn(w.f, {
    mode: 'identity', store: w.store, secret: Buffer.alloc(32, 1),
    verifier: { verify: async () => ({ sub: 'garden', email: 'garden@example.com', emailVerified: true }) } as never,
    onAuthenticated: p => { requested.open(); return adopt(p); },
  });
  const routes = await w.register({ ...auth, authMode: 'identity' });
  w.f.get('/join/admission-test', async () => { queued.open(); await finish.wait; return {}; });
  w.f.get('/check-owner', async () => w.store.localHostOwnerId());
  const old = Promise.resolve(w.f.inject('/join/admission-test'));
  try {
    await queued.wait;
    const signed = Promise.resolve(w.f.inject({ url: '/check-owner', headers: { authorization: 'Bearer made-up' } }));
    await requested.wait;
    expect(w.store.localHostOwnerId()).toBe('dev-owner');
    // Let the request's handler run if its auth hook failed to await adoption.
    await new Promise(resolve => setImmediate(resolve));
    finish.open();
    expect((await signed).body).toBe('user-garden');
  } finally { finish.open(); await old; await routes.stop(); w.db.close(); }
});

it.each(['child', 'handler'])('completed request callbacks cannot start a %s under an obsolete admission', async kind => {
  const barrier = new AdoptionBarrier(), work = new AppShutdown(() => {});
  work.adoption = barrier;
  const late = latch();
  let callback!: Promise<unknown>;
  await work.request(async () => {
    callback = late.wait.then(() => kind === 'child' ? trackedWork(async () => 'obsolete') : work.during(() => 'obsolete'));
  });
  await barrier.exclusive(() => {});
  late.open();
  await expect(callback).rejects.toThrow(AdoptionBusyError);
});

it('local sign-in waits for handover before returning its session', async () => {
  const w = testWorld({ localOwner: 'dev-owner' });
  const reached = latch(), finish = latch();
  const { registerInstallSignIn } = await import('../src/api/routes.js');
  const { hashPassword } = await import('../src/api/signIn/accountsAuth.js');
  const pw = await hashPassword('made-up-password');
  w.store.insertLocalAccount({ id: 'acct-garden', username: 'garden', pwHash: pw.hash, pwSalt: pw.salt,
    hostOwner: true, disabled: false, createdAt: 'now' });
  try {
    await registerInstallSignIn(w.f, { mode: 'accounts', store: w.store, secret: Buffer.alloc(32, 7),
      onAuthenticated: () => { reached.open(); return finish.wait; } });
    let answered = false;
    const login = Promise.resolve(w.f.inject({ method: 'POST', url: '/v1/login', payload: { username: 'garden', password: 'made-up-password' } }))
      .then(r => { answered = true; return r; });
    await reached.wait;
    await new Promise(resolve => setImmediate(resolve));
    expect(answered).toBe(false);
    finish.open();
    expect((await login).statusCode).toBe(200);
  } finally { finish.open(); await w.f.close(); w.db.close(); }
});

it('sign-in registered first shares the shutdown owner supplied when mounting the routes', async () => {
  const w = testWorld({ localOwner: 'dev-owner' });
  const work = new AppShutdown(() => {});
  const { registerInstallSignIn } = await import('../src/api/routes.js');
  try {
    const auth = await registerInstallSignIn(w.f, { mode: 'accounts', store: w.store, secret: Buffer.alloc(32, 8) });
    await w.register({ ...auth, shutdown: work });
    expect((await w.f.inject('/v1/config')).statusCode).toBe(200);
    await work.stop();
    expect((await w.f.inject('/v1/config')).statusCode).toBe(503);
  } finally { await work.stop(); await w.f.close(); w.db.close(); }
});

it('direct store adoption also refuses an active request', async () => {
  const w = testWorld({ localOwner: 'dev-owner' });
  const work = new AppShutdown(() => {});
  work.adoption = w.store.adoption;
  try {
    await work.request(async () => {
      expect(() => w.store.adoptLocalOwnerData('user-garden')).toThrow(AdoptionBusyError);
      expect(w.store.localHostOwnerId()).toBe('dev-owner');
    });
    expect(w.store.adoptLocalOwnerData('user-garden').adopted).toBeGreaterThan(0);
  } finally { await w.f.close(); w.db.close(); }
});

it('checks elapsed drain time even when the final reader finishes before the timer callback', async () => {
  const work = new AppShutdown(() => {});
  const barrier = work.adoption = new AdoptionBarrier();
  const hold = latch(), active = work.request(() => hold.wait);
  let changed = false;
  const move = barrier.exclusive(() => { changed = true; }, 5);
  const until = performance.now() + 10;
  while (performance.now() < until) { /* the event loop cannot deliver the timer */ }
  hold.open();
  await active;
  await expect(move).rejects.toThrow(AdoptionBusyError);
  expect(changed).toBe(false);
});

it('a trusted inject from a draining handler finishes its follow-up before the writer', async () => {
  const w = testWorld();
  const routes = await w.register();
  const began = latch(), merging = latch(), order: string[] = [];
  w.f.post('/nested-push', async () => { order.push('push'); return {}; });
  w.f.post('/merge', async () => {
    began.open(); await merging.wait;
    return (await w.f.inject({ method: 'POST', url: '/nested-push' })).statusCode;
  });
  const merge = Promise.resolve(w.f.inject({ method: 'POST', url: '/merge' }));
  try {
    await began.wait;
    const move = w.store.adoption.exclusive(() => order.push('adopt'));
    expect((await w.f.inject({ method: 'POST', url: '/nested-push' })).statusCode).toBe(503);
    merging.open();
    expect((await merge).body).toBe('200');
    await move;
    expect(order).toEqual(['push', 'adopt']);
  } finally { merging.open(); await routes.stop(); w.db.close(); }
});

it.each(['during', 'after'])('an unfinished sign-in body releases admission and must regain it %s handover', async timing => {
  const w = testWorld();
  const routes = await w.register(), reading = latch(), body = latch(), committed = latch();
  w.f.addHook('preParsing', async (_req, _reply, payload) => {
    reading.open(); await body.wait; return payload;
  });
  let calls = 0;
  w.f.post('/v1/login', async () => ++calls);
  const req = Promise.resolve(w.f.inject({ method: 'POST', url: '/v1/login', payload: {} }));
  try {
    await reading.wait;
    let writing = false;
    const move = w.store.adoption.exclusive(async () => { writing = true; await committed.wait; });
    await new Promise(resolve => setImmediate(resolve));
    expect(writing).toBe(true);
    if (timing === 'after') { committed.open(); await move; }
    body.open();
    expect((await req).statusCode).toBe(503);
    committed.open(); await move;
    expect(calls).toBe(0);
  } finally { body.open(); committed.open(); await req; await routes.stop(); w.db.close(); }
});

it('an unfinished sign-in that finishes parsing holds admission during validation', async () => {
  const w = testWorld({ localOwner: 'dev-owner' });
  const routes = await w.register(), validating = latch(), resume = latch();
  w.f.post('/v1/login', {
    preValidation: async () => { validating.open(); await resume.wait; },
  }, async () => w.store.localHostOwnerId());
  const response = Promise.resolve(w.f.inject({ method: 'POST', url: '/v1/login', payload: {} }));
  try {
    await Promise.race([validating.wait, response.then(r => { throw Error(r.body); })]);
    const move = w.store.adoption.exclusive(() => w.store.adoptLocalOwnerData('user-garden'));
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(w.store.localHostOwnerId()).toBe('dev-owner');
    } finally { resume.open(); await move; }
    const answer = await response;
    expect([answer.statusCode, answer.body]).toEqual([200, 'dev-owner']);
    expect(w.store.localHostOwnerId()).toBe('user-garden');
  } finally { resume.open(); await response; await routes.stop(); w.db.close(); }
});

it('a second verification for the designated identity retries after the first writer', async () => {
  const w = testWorld({ localOwner: 'dev-owner' });
  const { registerInstallSignIn } = await import('../src/api/routes.js');
  const first = latch(), second = latch(), both = latch(), writer = latch();
  let verifications = 0, calls = 0;
  const adopt = firstAccountAdoption(w.store, { warn() {}, error() {} });
  await registerInstallSignIn(w.f, { mode: 'identity', store: w.store, secret: Buffer.alloc(32, 3),
    verifier: { verify: async () => {
      const hold = ++verifications === 1 ? first : second;
      if (verifications === 2) both.open();
      await hold.wait;
      return { sub: 'garden', email: 'garden@example.com', emailVerified: true };
    } } as never,
    onAuthenticated: p => { const move = adopt(p); writer.open(); return move; },
  });
  w.f.get('/check', async () => { calls++; return w.store.localHostOwnerId(); });
  const ask = () => Promise.resolve(w.f.inject({ url: '/check', headers: { authorization: 'Bearer made-up' } }));
  const a = ask(), b = ask();
  try {
    await both.wait; first.open(); await writer.wait; second.open();
    const answers = await Promise.all([a, b]);
    expect(answers.map(r => r.statusCode).sort()).toEqual([200, 503]);
    expect(answers.find(r => r.statusCode === 200)?.body).toBe('user-garden');
    expect(calls).toBe(1);
  } finally { first.open(); second.open(); await w.f.close(); w.db.close(); }
});

it.each(['exchange', 'identity cookie', 'local cookie'])('%s in identity mode waits for a pending reader', async path => {
  const { adoptionWait } = await import('./helpers/adoptionWait.js');
  const { registerInstallSignIn } = await import('../src/api/routes.js');
  const { hashPassword } = await import('../src/api/signIn/accountsAuth.js');
  const { vi } = await import('vitest');
  vi.stubEnv('HATCHABOT_LOCAL_ACCOUNTS', '1');
  const w = testWorld(), wait = adoptionWait(w.store);
  try {
    await registerInstallSignIn(w.f, { store: w.store, mode: 'identity', secret: Buffer.alloc(32, 4),
      verifier: { verify: async () => ({ sub: 'garden', email: 'garden@example.com', emailVerified: true }) } as never,
      onAuthenticated: wait.authenticated });
    w.f.get('/check', async () => 'ok');
    const exchange = () => w.f.inject({ method: 'POST', url: '/v1/session', payload: { idToken: 'made-up' } });
    const check = async () => {
      if (path === 'exchange') return wait.check(exchange);
      const pw = await hashPassword('made-up-password');
      w.store.insertLocalAccount({ id: 'acct-robin', username: 'robin', pwHash: pw.hash, pwSalt: pw.salt,
        hostOwner: false, disabled: false, createdAt: 'now' });
      const session = path === 'identity cookie' ? await exchange() : await w.f.inject({ method: 'POST', url: '/v1/login', payload: { username: 'robin', password: 'made-up-password' } });
      expect(session.statusCode, session.body).toBe(200);
      const cookie = session.cookies.map(c => c.name + '=' + c.value).join('; ');
      return wait.check(() => w.f.inject({ url: '/check', headers: { cookie } }));
    };
    expect((await check()).statusCode).toBe(200);
  } finally { await w.f.close(); w.db.close(); vi.unstubAllEnvs(); }
});
