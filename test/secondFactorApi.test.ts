import { afterEach, describe, expect, it } from 'vitest';
import { fullDisk } from './helpers/fullDisk.js';
import { Jar, PUBLIC_HOST, PUBLIC_URL, publicApp, type PublicApp } from './helpers/publicApp.js';
import { backupCodeHash, base32Decode, totp } from '../src/api/signIn/totp.js';
import { SoftAuthenticator } from './helpers/softAuthenticator.js';
import { seal, unseal } from '../src/api/signIn/secondFactor.js';
import { createInvite } from '../src/orchestrator/members/invite.js';

let h: PublicApp | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

const priv = async (h: PublicApp, username: string, password: string) => {
  const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username, password } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  return (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    h.app.inject({ method: method as 'GET', url, headers: { cookie, ...headers }, ...(payload !== undefined ? { payload: payload as object } : {}) });
};

describe('second factors: enrolment', () => {
  it('an authenticator app: the secret counts only once a code from it is confirmed; backup codes come with the first factor', async () => {
    h = await publicApp({ off: true });
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const call = await priv(h, 'owner', o.password);
    // Proof beyond the session: the current password.
    expect((await call('POST', '/v1/second-factor/totp', {})).statusCode).toBe(401);
    expect((await call('POST', '/v1/second-factor/totp', { current: 'wrong' })).statusCode).toBe(401);
    const start = (await call('POST', '/v1/second-factor/totp', { current: o.password })).json();
    expect(start.uri).toMatch(/^otpauth:\/\/totp\/Hatchabot%3Aowner\?secret=/);
    expect(start.qr).toContain('<svg');
    expect(h.sessions.publicAccess.secondFactorNeed(o.id)).toBe('missing'); // not confirmed: counts for nothing
    expect((await call('POST', '/v1/second-factor/totp/confirm', { id: start.id, code: '000000' })).statusCode).toBe(401);
    expect((await call('POST', '/v1/second-factor/totp/confirm', { id: start.id, code: { toString: 1, valueOf: 1 } })).statusCode).toBe(401); // was a server error, not counted (HB-2182)
    const secret = base32Decode(start.secret);
    const done = (await call('POST', '/v1/second-factor/totp/confirm', { id: start.id, code: totp(secret) })).json();
    expect(done.backupCodes).toHaveLength(10);
    // Whose they are (the account's id, as /v1/account names the person): the page keeps them for that person alone across a sign-in (HB-0500).
    expect(done.ownerId).toBe(o.id);
    expect(h.sessions.publicAccess.secondFactorNeed(o.id)).toBe('yes');
    const st = (await call('GET', '/v1/second-factor')).json();
    expect(st.factors.map((f: any) => f.kind)).toEqual(['totp']);
    expect(st.backupCodes).toBe(10);
    // The secret is not readable from the database.
    const row = h.store.listSecondFactors(o.id, { kind: 'totp' })[0]!;
    expect(row.data).not.toContain(start.secret);
    expect(Buffer.from(row.data).includes(secret)).toBe(false);
  });

  it('a passkey: made at the https address it will be used at, refused anywhere else', async () => {
    h = await publicApp({ off: true, env: { HATCHABOT_PUBLIC_URL: `https://${PUBLIC_HOST}` } }); // the private https address (tailscale serve)
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const call = await priv(h, 'owner', o.password);
    const at = { origin: `https://${PUBLIC_HOST}`, host: PUBLIC_HOST };
    // From localhost: a passkey made there would be for "localhost".
    const wrong = await call('POST', '/v1/second-factor/passkey/options', { current: o.password }, { origin: 'http://localhost:8080', host: 'localhost:8080' });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().error).toContain(`https://${PUBLIC_HOST}`);
    expect((await call('POST', '/v1/second-factor/passkey/options', {}, at)).statusCode).toBe(401); // the password
    const opts = (await call('POST', '/v1/second-factor/passkey/options', { current: o.password }, at)).json();
    expect(opts.rp.id).toBe(PUBLIC_HOST);
    expect(opts.attestation).toBe('none');
    expect(opts.pubKeyCredParams.map((p: any) => p.alg)).toEqual([-7, -8, -257]);
    const key = new SoftAuthenticator('ES256');
    // An answer made for another origin is refused, and its challenge is spent.
    const bad = await call('POST', '/v1/second-factor/passkey', key.create({ challenge: opts.challenge, origin: 'https://evil.example', rpId: PUBLIC_HOST }), at);
    expect(bad.statusCode).toBe(400);
    expect((await call('POST', '/v1/second-factor/passkey', key.create({ challenge: opts.challenge, origin: at.origin, rpId: PUBLIC_HOST }), at)).statusCode).toBe(409);
    const opts2 = (await call('POST', '/v1/second-factor/passkey/options', { current: o.password }, at)).json();
    const added = await call('POST', '/v1/second-factor/passkey', { label: 'Laptop', ...key.create({ challenge: opts2.challenge, origin: at.origin, rpId: PUBLIC_HOST }) }, at);
    expect(added.statusCode).toBe(200);
    expect(added.json().backupCodes).toHaveLength(10);
    expect(added.json().ownerId).toBe(o.id);
    // The same passkey twice: refused.
    const opts3 = (await call('POST', '/v1/second-factor/passkey/options', { current: o.password }, at)).json();
    expect(opts3.excludeCredentials).toHaveLength(1);
    expect((await call('POST', '/v1/second-factor/passkey', key.create({ challenge: opts3.challenge, origin: at.origin, rpId: PUBLIC_HOST }), at)).statusCode).toBe(409);
    expect(h.sessions.publicAccess.secondFactorNeed(o.id)).toBe('yes');
    return { o, key };
  });
});

describe('second factors: at the public address', () => {
  it('a passkey signs in; its challenge is single use; someone else\'s passkey does not', async () => {
    h = await publicApp({ env: { HATCHABOT_PUBLIC_URL: `https://${PUBLIC_HOST}` } });
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const m = await h.addAccount('member');
    const call = await priv(h, 'owner', o.password);
    const at = { origin: `https://${PUBLIC_HOST}`, host: PUBLIC_HOST };
    const opts = (await call('POST', '/v1/second-factor/passkey/options', { current: o.password }, at)).json();
    const key = new SoftAuthenticator('ES256');
    await call('POST', '/v1/second-factor/passkey', key.create({ challenge: opts.challenge, origin: at.origin, rpId: PUBLIC_HOST }), at);
    await h.sessions.publicAccess.evaluate();
    expect(h.sessions.publicAccess.status().serving).toBe(true);

    const jar = new Jar();
    await h.pub('/v1/login', { body: { username: 'owner', password: o.password }, jar });
    const ch = (await h.pub('/v1/second-factor/challenge', { jar, body: {} })).json;
    expect(ch.allowCredentials).toHaveLength(1);
    const answer = key.get({ challenge: ch.challenge, origin: PUBLIC_URL, rpId: PUBLIC_HOST });
    expect((await h.pub('/v1/second-factor/verify', { jar, body: { passkey: answer } })).status).toBe(200);
    expect((await h.pub('/v1/agents', { jar })).status).toBe(200);
    // The same answer again (a replay): its challenge is gone.
    const jar2 = new Jar();
    await h.pub('/v1/login', { body: { username: 'owner', password: o.password }, jar: jar2 });
    expect((await h.pub('/v1/second-factor/verify', { jar: jar2, body: { passkey: answer } })).status).toBe(401);
    expect((await h.pub('/v1/agents', { jar: jar2 })).status).toBe(401);
    // A member with a passkey of their own gets a challenge of their own; the OWNER's passkey answering it is not theirs.
    const mcall = await priv(h, 'member', m.password);
    const mopts = (await mcall('POST', '/v1/second-factor/passkey/options', { current: m.password }, at)).json();
    const mkey = new SoftAuthenticator('ES256');
    expect((await mcall('POST', '/v1/second-factor/passkey', mkey.create({ challenge: mopts.challenge, origin: at.origin, rpId: PUBLIC_HOST }), at)).statusCode).toBe(200);
    const mj = new Jar();
    await h.pub('/v1/login', { body: { username: 'member', password: m.password }, jar: mj });
    const mch = (await h.pub('/v1/second-factor/challenge', { jar: mj, body: {} })).json;
    expect(mch.allowCredentials.map((c: any) => c.id)).toEqual([mkey.credentialId.toString('base64url')]);
    expect((await h.pub('/v1/second-factor/verify', { jar: mj, body: { passkey: key.get({ challenge: mch.challenge, origin: PUBLIC_URL, rpId: PUBLIC_HOST }) } })).status).toBe(401);
    expect((await h.pub('/v1/agents', { jar: mj })).status).toBe(401);
    // Their own passkey, on a fresh challenge: yes.
    const mch2 = (await h.pub('/v1/second-factor/challenge', { jar: mj, body: {} })).json;
    expect((await h.pub('/v1/second-factor/verify', { jar: mj, body: { passkey: mkey.get({ challenge: mch2.challenge, origin: PUBLIC_URL, rpId: PUBLIC_HOST }) } })).status).toBe(200);
  });

  it('an authenticator code is good once; a backup code is good once', async () => {
    h = await publicApp();
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const call = await priv(h, 'owner', o.password);
    const start = (await call('POST', '/v1/second-factor/totp', { current: o.password })).json();
    const secret = base32Decode(start.secret);
    const { backupCodes } = (await call('POST', '/v1/second-factor/totp/confirm', { id: start.id, code: totp(secret) })).json();
    await h.sessions.publicAccess.evaluate();
    const fresh = async () => { const jar = new Jar(); await h!.pub('/v1/login', { body: { username: 'owner', password: o.password }, jar }); return jar; };
    const code = totp(secret, Date.now() + 30_000);
    const j1 = await fresh();
    expect((await h.pub('/v1/second-factor/verify', { jar: j1, body: { code } })).status).toBe(200);
    const j2 = await fresh();
    expect((await h.pub('/v1/second-factor/verify', { jar: j2, body: { code } })).status).toBe(401); // the same code, a second time
    expect((await h.pub('/v1/second-factor/verify', { jar: j2, body: { code: totp(secret) } })).status).toBe(401); // and an earlier step
    const used = await h.pub('/v1/second-factor/verify', { jar: j2, body: { code: backupCodes[0].toLowerCase() } });
    expect(used.status).toBe(200);
    expect(used.json).toMatchObject({ method: 'backup', backupCodes: 9 });
    const j3 = await fresh();
    expect((await h.pub('/v1/second-factor/verify', { jar: j3, body: { code: backupCodes[0] } })).status).toBe(401);
    expect((await h.pub('/v1/second-factor/verify', { jar: j3, body: { code: backupCodes[1] } })).status).toBe(200);
    expect(h.store.listSecurityLog().filter((e) => e.kind === 'public.second_factor').map((e) => e.detail.method)).toEqual(['backup', 'backup', 'totp']);
  });

  it('a factor that cannot be marked as used on a full disk is not accepted, and is good once there is room (HB-2167)', async () => {
    h = await publicApp({ env: { HATCHABOT_PUBLIC_URL: `https://${PUBLIC_HOST}` } });
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const call = await priv(h, 'owner', o.password);
    const at = { origin: `https://${PUBLIC_HOST}`, host: PUBLIC_HOST };
    const opts = (await call('POST', '/v1/second-factor/passkey/options', { current: o.password }, at)).json();
    const key = new SoftAuthenticator('ES256');
    const { backupCodes } = (await call('POST', '/v1/second-factor/passkey', key.create({ challenge: opts.challenge, origin: at.origin, rpId: PUBLIC_HOST }), at)).json();
    const start = (await call('POST', '/v1/second-factor/totp', { current: o.password })).json();
    const secret = base32Decode(start.secret);
    expect((await call('POST', '/v1/second-factor/totp/confirm', { id: start.id, code: totp(secret) })).statusCode).toBe(200);
    await h.sessions.publicAccess.evaluate();
    const passkey = async (jar: Jar) => {
      const { challenge } = (await h!.pub('/v1/second-factor/challenge', { jar, body: {} })).json;
      return { passkey: key.get({ challenge, origin: PUBLIC_URL, rpId: PUBLIC_HOST }) };
    };
    const code = totp(secret, Date.now() + 30_000);
    const factors = { passkey, 'an authenticator code': async () => ({ code }), 'a backup code': async () => ({ code: backupCodes[0] }) };
    for (const [what, factor] of Object.entries(factors)) {
      const freeDisk = fullDisk(h.store.rawDb());
      const jar = new Jar();
      expect((await h.pub('/v1/login', { body: { username: 'owner', password: o.password }, jar })).status, what).toBe(200);
      expect((await h.pub('/v1/second-factor/verify', { jar, body: await factor(jar) })).status, what).toBe(500);
      expect((await h.pub('/v1/agents', { jar })).status, what).toBe(401);
      freeDisk();
      expect((await h.pub('/v1/second-factor/verify', { jar, body: await factor(jar) })).status, what).toBe(200);
      const roomAgain = fullDisk(h.store.rawDb());
      expect((await h.pub('/v1/agents', { jar })).status, what).toBe(200); // someone who is in goes on
      roomAgain();
    }
  });

  it('a password reset does not get around the second factor', async () => {
    h = await publicApp();
    await h.addAccount('owner', { owner: true });
    const o = await h.addAccount('member', { totp: true });
    await h.sessions.publicAccess.evaluate();
    // A reset link (as Telegram recovery would send), used at the public address.
    h.store.setLocalAccountClaim(o.id, 'reset-code-123', new Date(Date.now() + 600_000).toISOString());
    const jar = new Jar();
    expect((await h.pub('/v1/local-accounts/claim', { body: { code: 'reset-code-123', password: 'a-brand-new-password' }, jar })).status).toBe(200);
    expect((await h.pub('/v1/agents', { jar })).json.secondFactor).toBe('required');
  });

  it('removing or replacing a factor there needs the second factor again; adding the first needs a link as well as the password', async () => {
    h = await publicApp({ env: { HATCHABOT_PUBLIC_STEPUP_MINUTES: '1' } });
    const o = await h.addAccount('owner', { owner: true });
    const m = await h.addAccount('member');
    await h.sessions.publicAccess.evaluate();
    const jar = await h.signIn('owner', o.password, { totpSecret: o.totpSecret });
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 2 * 60_000;
      const r = await h.pub('/v1/second-factor/backup-codes', { jar, body: {} });
      expect(r.status).toBe(401);
      expect(r.json.secondFactor).toBe('step-up');
      const id = h.store.listSecondFactors(o.id, { kind: 'totp' })[0]!.id;
      expect((await h.pub(`/v1/second-factor/${id}`, { jar, method: 'DELETE' })).json.secondFactor).toBe('step-up');
    } finally { Date.now = realNow; }
    // A member with no factor, signed in with the password alone, cannot add one there:
    // whoever had the password would enrol their own phone.
    const pw = await h.signIn('member', m.password);
    const refused = await h.pub('/v1/second-factor/totp', { jar: pw, body: { current: m.password } });
    expect(refused.status).toBe(403);
    expect(refused.json.secondFactor).toBe('enrol-link');
    expect((await h.pub('/v1/second-factor/passkey/options', { jar: pw, body: { current: m.password } })).status).toBe(403);
    // Signed in by a link the owner sent (an invitation, a reset link): they may, for half an hour, with their password.
    h.store.setLocalAccountClaim(m.id, 'a-link-from-the-owner', new Date(Date.now() + 60_000).toISOString());
    const mj = new Jar();
    expect((await h.pub('/v1/local-accounts/claim', { jar: mj, body: { code: 'a-link-from-the-owner', password: m.password } })).status).toBe(200);
    expect((await h.pub('/v1/second-factor/totp', { jar: mj, body: {} })).status).toBe(401);
    const realNow2 = Date.now;
    try {
      Date.now = () => realNow2() + 31 * 60_000;
      expect((await h.pub('/v1/second-factor/totp', { headers: { cookie: mj.header() }, body: { current: m.password } })).json.secondFactor).toBe('enrol-link');
    } finally { Date.now = realNow2; }
    const start = await h.pub('/v1/second-factor/totp', { jar: mj, body: { current: m.password } });
    expect(start.status).toBe(200);
    const done = await h.pub('/v1/second-factor/totp/confirm', { jar: mj, body: { id: start.json.id, code: totp(base32Decode(start.json.secret)) } });
    expect(done.status).toBe(200);
    // …and from then on they are asked for it.
    const again = await h.signIn('member', m.password);
    expect((await h.pub('/v1/agents', { jar: again })).json.secondFactor).toBe('required');
  });

  it('the owner\'s last factor cannot be removed while public access is on; a reset by the owner pauses public access at once', async () => {
    h = await publicApp();
    const o = await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const call = await priv(h, 'owner', o.password);
    const id = h.store.listSecondFactors(o.id, { kind: 'totp' })[0]!.id;
    const no = await call('DELETE', `/v1/second-factor/${id}`, { current: o.password });
    expect(no.statusCode).toBe(409);
    expect(h.store.listSecondFactors(o.id)).not.toHaveLength(0);
    // The reset (a lost phone) is the private address's, and public access stops serving in the same breath.
    const jar = await h.signIn('owner', o.password, { totpSecret: o.totpSecret });
    expect((await h.pub('/v1/second-factor/reset/me', { jar, body: {} })).status).toBe(403);
    // Clearing your own factors is changing them: the session alone is not enough, by name or as "me".
    for (const who of ['owner', 'me', o.id]) {
      const bare = await call('POST', `/v1/second-factor/reset/${who}`, {});
      expect(bare.statusCode, who).toBe(401);
      expect(bare.json().needsPassword, who).toBe(true);
      expect((await call('POST', `/v1/second-factor/reset/${who}`, { current: 'not-the-password' })).statusCode, who).toBe(401);
    }
    expect(h.store.listSecondFactors(o.id)).not.toHaveLength(0);
    expect(h.sessions.publicAccess.status().serving).toBe(true);
    const reset = await call('POST', '/v1/second-factor/reset/owner', { current: o.password });
    expect(reset.json()).toMatchObject({ ok: true, publicAccess: 'paused' });
    expect((await h.pub('/')).status).toBe(503);
    // A member cannot reset anyone.
    const m = await h.addAccount('member');
    const mcall = await priv(h, 'member', m.password);
    expect((await mcall('POST', '/v1/second-factor/reset/owner', {})).statusCode).toBe(403);
  });

  it('two removals sent at once cannot take away the last factor between them (#198)', async () => {
    h = await publicApp();
    const o = await h.addAccount('owner', { owner: true });
    // A second authenticator row, so each removal on its own sees another factor left.
    const other = h.store.listSecondFactors(o.id, { kind: 'totp' })[0]!;
    h.store.accounts.insertSecondFactor({ id: 'sf-second', ownerId: o.id, kind: 'totp', label: 'Authenticator app', data: other.data, confirmed: true });
    await h.sessions.publicAccess.evaluate();
    expect(h.sessions.publicAccess.config().on).toBe(true);
    const call = await priv(h, 'owner', o.password);
    const ids = h.store.listSecondFactors(o.id, { kind: 'totp' }).map((f) => f.id);
    expect(ids).toHaveLength(2);
    // Both pass the first look before either password check finishes.
    const codes = (await Promise.all(ids.map((id) => call('DELETE', `/v1/second-factor/${id}`, { current: o.password })))).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409]);
    expect(h.store.listSecondFactors(o.id, { kind: 'totp' })).toHaveLength(1);
    expect(h.sessions.publicAccess.secondFactorNeed(o.id)).toBe('yes');
  });
});

describe('new backup codes', () => {
  it('a failure part-way keeps the old set whole (B094)', async () => {
    h = await publicApp({ off: true });
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const call = await priv(h, 'owner', o.password);
    const start = (await call('POST', '/v1/second-factor/totp', { current: o.password })).json();
    const { backupCodes } = (await call('POST', '/v1/second-factor/totp/confirm', { id: start.id, code: totp(base32Decode(start.secret)) })).json();
    expect(backupCodes).toHaveLength(10);
    const before = h.store.listSecondFactors(o.id, { kind: 'backup' }).map((f) => f.data).sort();
    // The disk fills (say) on the fourth new code.
    const insert = h.store.accounts.insertSecondFactor.bind(h.store.accounts);
    let n = 0;
    h.store.accounts.insertSecondFactor = (row) => { if (++n === 4) throw new Error('SQLITE_FULL: database or disk is full'); return insert(row); };
    expect((await call('POST', '/v1/second-factor/backup-codes', { current: o.password })).statusCode).toBe(500);
    h.store.accounts.insertSecondFactor = insert;
    expect(h.store.listSecondFactors(o.id, { kind: 'backup' }).map((f) => f.data).sort()).toEqual(before);
    // And a saved code still works.
    expect(h.store.spendBackupCode(o.id, backupCodeHash(h.secret, o.id, backupCodes[0]))).toBe(true);
    // A new set that works says whose it is (HB-0500).
    const remade = (await call('POST', '/v1/second-factor/backup-codes', { current: o.password })).json();
    expect(remade.backupCodes).toHaveLength(10);
    expect(remade.ownerId).toBe(o.id);
  });
});

describe('a new authenticator app in place of the old (HB-1089)', () => {
  it('a write that fails while it is confirmed leaves the old app working, and the new one can be confirmed again', async () => {
    h = await publicApp({ off: true });
    const o = await h.addAccount('owner', { owner: true, totp: true });
    const call = await priv(h, 'owner', o.password);
    const old = h.store.listSecondFactors(o.id, { kind: 'totp' })[0]!;
    const gen = h.store.secondFactorGeneration(o.id);
    const start = (await call('POST', '/v1/second-factor/totp', { current: o.password })).json();
    // The disk fills (say) as the new app is marked confirmed, after the old one was deleted.
    const confirm = h.store.accounts.confirmSecondFactor.bind(h.store.accounts);
    h.store.accounts.confirmSecondFactor = () => { throw new Error('SQLITE_FULL: database or disk is full'); };
    expect((await call('POST', '/v1/second-factor/totp/confirm', { id: start.id, code: totp(base32Decode(start.secret)) })).statusCode).toBe(500);
    h.store.accounts.confirmSecondFactor = confirm;
    expect(h.store.listSecondFactors(o.id, { kind: 'totp' }).map((f) => f.id)).toEqual([old.id]);
    expect(h.store.secondFactorGeneration(o.id)).toBe(gen); // nothing proved with the old app stopped counting
    expect(h.sessions.publicAccess.secondFactorNeed(o.id)).toBe('yes');
    // The new app is still waiting, and confirming it again works.
    const next = totp(base32Decode(start.secret), Date.now() + 30_000);
    expect((await call('POST', '/v1/second-factor/totp/confirm', { id: start.id, code: next })).statusCode).toBe(200);
    expect(h.store.listSecondFactors(o.id, { kind: 'totp' }).map((f) => f.id)).toEqual([start.id]);
    expect(h.store.secondFactorGeneration(o.id)).toBeGreaterThan(gen);
  });
});

describe('passkey ceremonies', () => {
  const at = { origin: `https://${PUBLIC_HOST}`, host: PUBLIC_HOST };

  it('two tabs: each has its own ceremony, and finishing one does not spoil the other (A083)', async () => {
    h = await publicApp({ env: { HATCHABOT_PUBLIC_URL: `https://${PUBLIC_HOST}` } });
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const call = await priv(h, 'owner', o.password);
    const tab1 = (await call('POST', '/v1/second-factor/passkey/options', { current: o.password }, at)).json();
    const tab2 = (await call('POST', '/v1/second-factor/passkey/options', { current: o.password }, at)).json();
    const k1 = new SoftAuthenticator('ES256');
    const k2 = new SoftAuthenticator('ES256');
    // The first tab answers after the second asked: still its own challenge.
    expect((await call('POST', '/v1/second-factor/passkey', { label: 'Laptop', ...k1.create({ challenge: tab1.challenge, origin: at.origin, rpId: PUBLIC_HOST }) }, at)).statusCode).toBe(200);
    expect((await call('POST', '/v1/second-factor/passkey', { label: 'Phone', ...k2.create({ challenge: tab2.challenge, origin: at.origin, rpId: PUBLIC_HOST }) }, at)).statusCode).toBe(200);
    // Each one is still single use.
    expect((await call('POST', '/v1/second-factor/passkey', k2.create({ challenge: tab2.challenge, origin: at.origin, rpId: PUBLIC_HOST }), at)).statusCode).toBe(409);
    await h.sessions.publicAccess.evaluate();

    // Signing in: two tabs ask; the first answers.
    const jar = new Jar();
    await h.pub('/v1/login', { body: { username: 'owner', password: o.password }, jar });
    const ch1 = (await h.pub('/v1/second-factor/challenge', { jar, body: {} })).json;
    const ch2 = (await h.pub('/v1/second-factor/challenge', { jar, body: {} })).json;
    expect(ch1.challenge).not.toBe(ch2.challenge);
    expect((await h.pub('/v1/second-factor/verify', { jar, body: { passkey: k1.get({ challenge: ch1.challenge, origin: PUBLIC_URL, rpId: PUBLIC_HOST }) } })).status).toBe(200);
    // A challenge the browser made up is no ceremony of ours.
    const jar2 = new Jar();
    await h.pub('/v1/login', { body: { username: 'owner', password: o.password }, jar: jar2 });
    const forged = Buffer.alloc(32, 7).toString('base64url');
    expect((await h.pub('/v1/second-factor/verify', { jar: jar2, body: { passkey: k1.get({ challenge: forged, origin: PUBLIC_URL, rpId: PUBLIC_HOST }) } })).status).toBe(401);
  });

  it('a passkey enrolment begun before a second-factor reset cannot finish after it (C074)', async () => {
    h = await publicApp({ off: true, env: { HATCHABOT_PUBLIC_URL: `https://${PUBLIC_HOST}` } });
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const m = await h.addAccount('member', { totp: true });
    const call = await priv(h, 'owner', o.password);
    const mcall = await priv(h, 'member', m.password);
    const begun = (await mcall('POST', '/v1/second-factor/passkey/options', { current: m.password }, at)).json();
    expect(begun.challenge).toBeTruthy();
    // The owner clears the member's factors (a lost phone, or a suspicion).
    expect((await call('POST', '/v1/second-factor/reset/member', {})).statusCode).toBe(200);
    expect(h.store.listSecondFactors(m.id)).toHaveLength(0);
    const key = new SoftAuthenticator('ES256');
    const late = await mcall('POST', '/v1/second-factor/passkey', key.create({ challenge: begun.challenge, origin: at.origin, rpId: PUBLIC_HOST }), at);
    expect(late.statusCode).toBe(409);
    expect(h.store.listSecondFactors(m.id)).toHaveLength(0);
    // Starting again after the reset works.
    const again = (await mcall('POST', '/v1/second-factor/passkey/options', { current: m.password }, at)).json();
    expect((await mcall('POST', '/v1/second-factor/passkey', key.create({ challenge: again.challenge, origin: at.origin, rpId: PUBLIC_HOST }), at)).statusCode).toBe(200);
  });
});

describe('authenticator app enrolment and changes made meanwhile', () => {
  it('an app shown before a factor was removed cannot be confirmed after it (HB-0297)', async () => {
    h = await publicApp({ off: true });
    const o = await h.addAccount('owner', { owner: true, totp: true });
    const call = await priv(h, 'owner', o.password);
    const old = h.store.listSecondFactors(o.id, { kind: 'totp' })[0]!;
    const start = (await call('POST', '/v1/second-factor/totp', { current: o.password })).json();
    expect((await call('DELETE', `/v1/second-factor/${old.id}`, { current: o.password })).statusCode).toBe(200);
    const late = await call('POST', '/v1/second-factor/totp/confirm', { id: start.id, code: totp(base32Decode(start.secret)) });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toMatch(/setup was cancelled/); // not "that code is not right"
    expect(late.json().error).not.toMatch(/close it/i); // the box has no close button, and the page closes it itself (HB-0375)
    expect(h.store.listSecondFactors(o.id, { unconfirmed: true })).toHaveLength(0);
    // Starting again after the change works.
    const again = (await call('POST', '/v1/second-factor/totp', { current: o.password })).json();
    expect((await call('POST', '/v1/second-factor/totp/confirm', { id: again.id, code: totp(base32Decode(again.secret)) })).statusCode).toBe(200);
    expect(h.store.listSecondFactors(o.id, { kind: 'totp' }).map((f) => f.id)).toEqual([again.id]);
  });

  it('a password reset, or a factor reset, while the password is checked voids that proof (HB-0314)', async () => {
    h = await publicApp({ off: true });
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const call = await priv(h, 'owner', o.password);
    const throttle = h.sessions.publicAccess.throttle;
    const reserve = throttle.reserve!;
    // What happens during the check: the account's password is reset (its old hash goes).
    let during: (() => void) | undefined = () => { h!.store.setLocalAccountPassword(o.id, 'reset-hash', 'reset-salt'); };
    throttle.reserve = (req, who) => { during?.(); during = undefined; return reserve(req, who); };
    const r = await call('POST', '/v1/second-factor/totp', { current: o.password });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/changed while this was being checked/);
    expect(h.store.listSecondFactors(o.id, { unconfirmed: true })).toHaveLength(0);

    // The same for the person's factors reset while it is checked.
    h.store.setLocalAccountPassword(o.id, h.store.localAccount(o.id)!.pwHash, h.store.localAccount(o.id)!.pwSalt);
    const p = await h.addAccount('second', { totp: false });
    const pcall = await priv(h, 'second', p.password);
    during = () => { h!.store.bumpSecondFactorGeneration(p.id); };
    expect((await pcall('POST', '/v1/second-factor/totp', { current: p.password })).statusCode).toBe(409);
    expect(h.store.listSecondFactors(p.id, { unconfirmed: true })).toHaveLength(0);
    // Nothing changing meanwhile: allowed as before.
    expect((await pcall('POST', '/v1/second-factor/totp', { current: p.password })).statusCode).toBe(200);
    throttle.reserve = reserve;
  });
});

describe('second factors: the seal on a stored secret', () => {
  it('round-trips, and refuses a truncated auth tag (fixed at 16 bytes)', () => {
    // Without authTagLength, Node accepts any tag of 4 to 16 bytes, so a sealed value whose tag
    // was cut short would still open (opengrep gcm-no-tag-length, kit checks 2026-10-24).
    const secret = Buffer.alloc(32, 7);
    const sealed = seal(secret, Buffer.from('totp-key'));
    expect(unseal(secret, sealed)?.toString()).toBe('totp-key');
    const [iv, ct, tag] = sealed.split('.');
    expect(Buffer.from(tag!, 'base64url')).toHaveLength(16);
    for (const n of [12, 8, 4])
      expect(unseal(secret, [iv, ct, Buffer.from(tag!, 'base64url').subarray(0, n).toString('base64url')].join('.')), `${n}-byte tag`).toBeUndefined();
    expect(unseal(Buffer.alloc(32, 8), sealed)).toBeUndefined(); // another secret
  });
});

describe('what a signed-in public session cannot read without the second factor again', () => {
  it('an agent\'s Files tab (its home holds its tokens), and pending invitation codes', async () => {
    h = await publicApp({ fullRoutes: true, env: { HATCHABOT_PUBLIC_STEPUP_MINUTES: '1' } });
    const owner = await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const jar = await h.signIn('owner', owner.password, { totpSecret: owner.totpSecret });
    const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'owner', password: owner.password } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const made = (await h.app.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'invited' } })).json();
    expect(made.claimPath).toMatch(/^\/\?claim=/);
    // The roster at the private address shows the invitation link; at the public one it does not.
    const privRoster = (await h.app.inject({ url: '/v1/local-accounts', headers: { cookie } })).json();
    expect(privRoster.find((a: any) => a.username === 'invited').claimPath).toBe(made.claimPath);
    const pubRoster = (await h.pub('/v1/local-accounts', { jar })).json;
    const row = pubRoster.find((a: any) => a.username === 'invited');
    expect(row.pending).toBe(true);
    expect(row.claimPath).toBeUndefined();
    expect(JSON.stringify(pubRoster)).not.toContain(made.claimCode);
    // Files: step-up, for reading as for writing.
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 2 * 60_000;
      // The Files tab's check (check=1) too: the page asks for the factor on this answer.
      for (const [method, path] of [['GET', '/v1/agents/a1/fs'], ['GET', '/v1/agents/a1/fs/file?path=.openclaw/openclaw.json'], ['GET', '/v1/agents/a1/fs/file?path=out/report.pdf&inline=1&check=1'], ['PUT', '/v1/agents/a1/fs/file?path=x']] as const) {
        const r = await h.pub(path, { jar, method, ...(method === 'PUT' ? { body: {} } : {}) });
        expect(r.status, path).toBe(401);
        expect(r.json.secondFactor, path).toBe('step-up');
      }
      expect((await h.pub('/v1/agents', { jar })).status).toBe(200);
    } finally { Date.now = realNow; }
  });

  it('an invitation to an agent cannot be accepted by a session the gate has not passed', async () => {
    h = await publicApp({ fullRoutes: true });
    const owner = await h.addAccount('owner', { owner: true });
    const bob = await h.addAccount('bob', { totp: true });
    const carol = await h.addAccount('carol', { totp: true });
    await h.sessions.publicAccess.evaluate();
    h.store.insertAgent({ id: 'a1', ownerId: owner.id, name: 'Kitchen', slug: 'kitchen', state: 'STOPPED', aiProfileId: 'p1', hostId: 'host-local', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    const invite = () => createInvite(h!.store, 'a1', owner.id, undefined, { webChat: true }).code;
    // Bob has the password right and has NOT given his second factor.
    const half = new Jar();
    await h.pub('/v1/login', { body: { username: 'bob', password: bob.password }, jar: half });
    const j1 = await h.pub('/v1/join', { body: { code: invite(), name: 'B' }, jar: half });
    expect(j1.status).toBe(401);
    // Carol's session is from the private address: no public pass.
    const priv = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'carol', password: carol.password }, headers: { 'x-forwarded-proto': 'https' } });
    const j2 = await h.pub('/v1/join', { body: { code: invite(), name: 'C' }, headers: { cookie: String(priv.headers['set-cookie']).split(';')[0]! } });
    expect(j2.status).toBe(401);
    expect(h.store.rawDb().prepare(`SELECT COUNT(*) AS n FROM memberships WHERE agent_id = 'a1'`).get()).toEqual({ n: 0 });
    // Signed in properly at the public address: accepted.
    const full = await h.signIn('carol', carol.password, { totpSecret: carol.totpSecret });
    const j3 = await h.pub('/v1/join', { body: { code: invite(), name: 'C' }, jar: full });
    expect(j3.status, JSON.stringify(j3.json)).toBe(201);
  });
});

describe('smaller things', () => {

  it('passkey origins are only addresses this Hatchabot is configured at', async () => {
    h = await publicApp({ off: true, env: { HATCHABOT_PUBLIC_URL: `https://${PUBLIC_HOST}`, HATCHABOT_PUBLIC_ACCESS_URL: `https://${PUBLIC_HOST}:8443` } });
    expect(h.sessions.publicAccess.origins().sort()).toEqual([`https://${PUBLIC_HOST}`, `https://${PUBLIC_HOST}:8443`]);
  });

  it('a member whose only passkey is for another address adds a factor here as a first one: a link, and the password', async () => {
    h = await publicApp();
    await h.addAccount('owner', { owner: true });
    const m = await h.addAccount('member');
    h.store.accounts.insertSecondFactor({ id: 'pk-elsewhere', ownerId: m.id, kind: 'passkey', credentialId: 'cred-x', rpId: 'localhost', data: '{}' });
    await h.sessions.publicAccess.evaluate();
    const jar = await h.signIn('member', m.password); // not asked for the passkey: it does not work here, so they have none that counts
    expect((await h.pub('/v1/agents', { jar })).json.secondFactor).toBe('enrol-link');
    // A passkey made elsewhere was never asked for here, so it proves nothing: this is a first factor (second review).
    expect((await h.pub('/v1/second-factor/totp', { jar, body: { current: m.password } })).json.secondFactor).toBe('enrol-link');
    h.store.setLocalAccountClaim(m.id, 'a-reset-link', new Date(Date.now() + 60_000).toISOString());
    const linked = new Jar();
    expect((await h.pub('/v1/local-accounts/claim', { jar: linked, body: { code: 'a-reset-link', password: m.password } })).status).toBe(200);
    expect((await h.pub('/v1/second-factor/totp', { jar: linked, body: {} })).status).toBe(401); // a session alone is not enough
    expect((await h.pub('/v1/second-factor/totp', { jar: linked, body: { current: m.password } })).status).toBe(200);
  });
});
