import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { materializeConnections } from '../src/orchestrator/google/googleConnections.js';
import { createNoSendPass } from '../src/orchestrator/google/noSendPass.js';
import { LOCAL_OWNER } from '../src/api/principal.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { pathEntry } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';
import { urlIs } from './helpers/urlHost.js';

/**
 * A Google account attached with "no send" (HB-2116): the agent's mail tool
 * refuses to send from it, and the app says so only once that is in place.
 *
 * The routes, the pass and their scripts are the real ones, run by a real
 * bash. gog is the runtime image's own version, in a box with no network, no
 * real home and a made-up token, skipped by itself where this machine has no
 * gog of that version or no bwrap; and, everywhere, a stand-in that does as
 * that one was seen to do.
 */
const GOG = '/usr/local/bin/gog', BOX = '/usr/bin/bwrap', NODE_HOME = '/home/node', ROSE = 'rose@example.com';
let dir: string, home: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hb-no-send-')); home = join(dir, 'home'); mkdirSync(home); });
afterEach(() => { chmodGuard(0o700); rmSync(dir, { recursive: true, force: true }); });

const STAND_IN = `#!/bin/bash
# --gmail-no-send holds for this run only; 'config no-send set' is what stays, and outlives 'auth remove'.
d="$HOME/.openclaw/connections/gog"; mkdir -p "$d/held" "$d/config"
flag=; args=(); for a in "$@"; do if [ "$a" = --gmail-no-send ]; then flag=1; else args+=("$a"); fi; done; set -- "\${args[@]}"
of() { local want=$1; shift; while [ $# -gt 0 ]; do [ "$1" = "$want" ] && { echo "$2"; return; }; shift; done; }
case "$1 $2" in
  "auth keyring"|"auth credentials") ;;
  "auth import") cat >/dev/null; who=$(of --email "$@"); [ -e "$d/config/$who" ] || echo "$who" >> "$d/landed-able-to-send"; touch "$d/held/$who"; echo "imported	true" ;;
  "auth remove") rm -f "$d/held/\${!#}" ;;
  "auth list") printf '{"accounts":['; s=; for f in "$d"/held/*; do [ -e "$f" ] || continue; printf '%s{"email":"%s"}' "$s" "\${f##*/}"; s=,; done; echo ']}' ;;
  "config no-send") case "$3" in set) touch "$d/config/$4" && echo "No-send enabled for $4" ;; remove) rm -f "$d/config/$4" && echo "No-send removed for $4" ;;
    list) printf '{"accounts":['; s=; for f in "$d"/config/*; do [ -e "$f" ] || continue; printf '%s"%s"' "$s" "\${f##*/}"; s=,; done; echo ']}' ;; esac ;;
  "gmail send") who=$(of --account "$@")
    [ -z "$flag" ] || { echo "Gmail sending is blocked by --gmail-no-send" >&2; exit 2; }
    [ ! -e "$d/config/$who" ] || { echo "Gmail sending is blocked for $who (config no-send)" >&2; exit 2; }
    [ -e "$d/held/$who" ] || { echo "No auth for gmail $who." >&2; exit 4; }
    echo "sent" ;;
  *) echo "stand-in gog: $*" >&2; exit 64 ;;
esac
`;

type Shell = (script: string) => { code: number; stdout: string; stderr: string };
const ran = (r: ReturnType<typeof spawnSync>) => ({ code: r.status ?? 1, stdout: String(r.stdout), stderr: String(r.stderr) });
/** The script as it is, with the real gog: its own /home/node, no network, nothing of this machine's but /usr to read. */
const boxed: Shell = (script) => ran(spawnSync(BOX, [
  '--unshare-all', '--die-with-parent', '--clearenv', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', NODE_HOME, '--bind', home, NODE_HOME,
  '--setenv', 'HOME', NODE_HOME, '--setenv', 'PATH', `${NODE_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`, '--setenv', 'GOG_HOME', `${NODE_HOME}/.openclaw/connections/gog`, '--chdir', NODE_HOME,
  'bash', '-s'], { input: script, encoding: 'utf8', timeout: 30_000 }));
const standIn: Shell = (script) => {
  const bin = join(dir, 'bin'), gog = join(bin, 'gog'), own = join(home, '.local/bin');
  if (!existsSync(gog)) { mkdirSync(bin); writeFileSync(gog, STAND_IN, { mode: 0o755 }); mkdirSync(own, { recursive: true }); }
  return ran(spawnSync('bash', ['-s'], { input: script.replaceAll(GOG, gog).replaceAll(NODE_HOME, home), encoding: 'utf8', timeout: 30_000, env: { HOME: home, PATH: `${pathEntry(own)}:${pathEntry(bin)}:/usr/bin:/bin` } }));
};
/** gog's settings, where "no send" is kept, made unwritable (or writable again). */
function chmodGuard(mode: number) { const at = join(home, '.openclaw/connections/gog/config'); if (existsSync(at)) chmodSync(at, mode); }

const google = (async (url: unknown) => {
  const u = String(url), json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
  if (urlIs(u, 'oauth2.googleapis.com', '/token')) return json({ access_token: 'at-1', refresh_token: 'made-up-refresh-token' });
  if (u.includes('userinfo')) return json({ email: ROSE });
  return json({});
}) as unknown as typeof fetch;
const ask = async (w: World, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => w.f.inject({ method, url, headers: as(LOCAL_OWNER), ...(payload ? { payload } : {}) });
const saveClient = (w: World, clientId: string, confirm = false) => ask(w, 'PUT', '/v1/google-oauth/client', { clientId, clientSecret: 'FAKE-FIXTURE-VALUE', confirm });

/** One running agent whose gog scripts are run for real, and one connected Google account. */
async function world(shell: Shell) {
  const w = await makeWorld(LOCAL_OWNER, 0, { oauthFetch: google });
  await seedRunningAgent(w);
  await saveClient(w, 'made-up-one.apps.googleusercontent.com');
  const start = await ask(w, 'POST', '/v1/connections/google/start', {});
  const state = new URL(start.json().url).searchParams.get('state')!;
  await w.f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${state}`, headers: as(LOCAL_OWNER), cookies: { hb_oauth: start.cookies.find((c) => c.name === 'hb_oauth')!.value } });
  const others = w.provider.execShell.bind(w.provider);
  w.provider.execShell = async (ref, script, opts) => (/\bgog (?:auth|config)\b/.test(script) ? shell(script) : others(ref, script, opts));
  const connId = w.store.listConnections(LOCAL_OWNER)[0]!.id;
  const warned: unknown[] = [];
  const noSend = createNoSendPass({ store: w.store.connections, getAgent: (id) => w.store.getAgent(id), warn: (d) => { warned.push(d.error); }, sweepEveryMs: 0 },
    { connSyncDeps: () => ({ store: w.store, secrets: w.secrets, provider: w.provider }) });
  return {
    w, connId, warned,
    /** With nothing given, as an App's install attaches the account it needs (web/app/sheet.js `appGo`). */
    attach: async (gmailNoSend?: boolean) => (await ask(w, 'POST', '/v1/agents/a1/connections/attach', { connectionId: connId, gmailNoSend })).json() as { attached: boolean; live: boolean; error?: string },
    /** What the agent types to send a mail (its gog skill: "Gmail send"). */
    send: () => { const r = shell(`gog gmail send --account ${ROSE} --to outsider@example.com --subject "Hi" --body "Hello" --no-input`); return `${r.stdout}${r.stderr}`.trim(); },
    /** The account's line on the agent's Access card. */
    access: async () => ((await ask(w, 'GET', '/v1/agents/a1/access')).json().groups as Array<{ rows: Array<{ kind: string; label: string; note?: string }> }>)
      .flatMap((g) => g.rows).find((r) => r.kind === 'google' && r.label === ROSE)?.note,
    /** What Settings → Security says the agent can do. */
    can: async () => ((await ask(w, 'GET', '/v1/security/posture')).json().report.agents as Array<{ id: string; capabilities: string[] }>).find((a) => a.id === 'a1')!.capabilities,
    /** As v2.211.1 left it: attached with "no send", the account there, and nothing in the agent that keeps it from sending. */
    fromBefore: async () => {
      await ask(w, 'POST', '/v1/agents/a1/connections/attach', { connectionId: connId, gmailNoSend: false });
      w.db!.prepare(`UPDATE agent_connections SET gmail_no_send = 1, no_send_at = NULL`).run();
    },
    /** The agent switches it on again itself, as someone in its chat may have asked it to. */
    switchOn: () => expect(shell(`gog config no-send remove ${ROSE}`).code).toBe(0),
    verify: async () => (await ask(w, 'POST', '/v1/agents/a1/access/verify')).json().result as { status: string },
    /** The pass, as the service makes it, run on demand. */
    pass: () => noSend.run(),
  };
}
const BLOCKED = /sending is blocked/, OFF = /sending is switched off in its mail tool$/, OWED = /“no send” is not in place yet, so it can still send mail/, COMES = / · comes with sending switched off$/;

const haveReal = existsSync(GOG) && existsSync(BOX) && /v0\.22\.0/.test(String(spawnSync(BOX, ['--unshare-all', '--clearenv', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/home', '--setenv', 'HOME', '/home', GOG, '--version'], { encoding: 'utf8' }).stdout));
for (const [name, shell, there] of [['gog 0.22.0 itself, with no network', boxed, haveReal], ['a stand-in for it', standIn, true]] as const) {
  describe.skipIf(!there)(`a Google account attached with "no send" (${name})`, () => {
    it('cannot send mail from the agent, and the app says so', async () => {
      const { w, attach, send, access, can } = await world(shell);
      try {
        expect(await attach(true)).toMatchObject({ attached: true, live: true });
        expect(send()).toMatch(BLOCKED);
        expect(await access()).toMatch(OFF);
        expect(await can()).not.toContain(`send email as ${ROSE}`);
        // The stand-in notes an account that lands before its "no send": at no moment is one there without it.
        expect(existsSync(join(home, '.openclaw/connections/gog/landed-able-to-send'))).toBe(false);
      } finally { await w.f.close(); }
    });

    it('changed on an attached account, it follows both ways, and a detach leaves nothing that blocks the next attach', async () => {
      const { w, attach, send, access } = await world(shell);
      try {
        await attach(false);
        expect(send()).not.toMatch(BLOCKED);
        await attach(true);
        expect(send()).toMatch(BLOCKED);
        await attach(false);
        expect(send()).not.toMatch(BLOCKED);
        expect(await access()).not.toMatch(/send/);
        await attach(true);
        expect((await ask(w, 'DELETE', `/v1/agents/a1/connections/${encodeURIComponent(ROSE)}`)).json()).toMatchObject({ removed: true });
        expect(await attach(false)).toMatchObject({ live: true });
        expect(send()).not.toMatch(BLOCKED);
      } finally { await w.f.close(); }
    });

    it('still cannot once an App was installed in the agent, which attaches the account again and says nothing of it (HB-2205)', async () => {
      const { w, attach, send, access } = await world(shell);
      try {
        await attach(true);
        expect(await attach()).toMatchObject({ attached: true, live: true });
        expect(send()).toMatch(BLOCKED);
        expect(await access()).toMatch(OFF);
      } finally { await w.f.close(); }
    });

    it('attached before it was put in place at all: the app says it can still send, and the pass closes it while the agent runs', async () => {
      const { w, fromBefore, send, access, can, pass } = await world(shell);
      try {
        await fromBefore();
        expect(send()).not.toMatch(BLOCKED);
        expect(await access()).toMatch(OWED);
        expect(await can()).toContain(`send email as ${ROSE}`);
        await pass();
        expect(send()).toMatch(BLOCKED);
        expect(await access()).toMatch(OFF);
        expect(await can()).not.toContain(`send email as ${ROSE}`);
      } finally { await w.f.close(); }
    });

    it.each(['not in place', 'in place'])('a stopped agent has it from its next start, an account no import reaches any more included, when it is recorded as %s', async (recorded) => {
      const { w, connId, fromBefore, send, access } = await world(shell);
      try {
        await fromBefore();
        // Another OAuth client since: the account is still there and still works, and cannot be imported again.
        expect((await saveClient(w, 'made-up-two.apps.googleusercontent.com', true)).statusCode).toBe(200);
        expect((await ask(w, 'POST', '/v1/agents/a1/stop')).statusCode).toBe(200);
        // As with a volume put back by hand from a copy made before it was there.
        if (recorded === 'in place') w.store.markNoSend('a1', connId, new Date().toISOString());
        expect(await access()).toMatch(recorded === 'in place' ? OFF : OWED);
        expect(send()).not.toMatch(BLOCKED);
        expect((await ask(w, 'POST', '/v1/agents/a1/start')).statusCode).toBe(200);
        await until('the start\'s sync', () => BLOCKED.test(send()));
        await until('its record', () => w.store.listAgentConnections('a1')[0]!.noSendInPlace);
        expect(await access()).toMatch(OFF);
      } finally { await w.f.close(); }
    });

    it('switched on again inside the agent: Verify now says so, and the pass switches it off again, looked at or not', async () => {
      const { w, attach, switchOn, send, access, can, verify, pass } = await world(shell);
      try {
        await attach(true);
        expect((await verify()).status).toBe('checked');
        expect(await access()).toMatch(OFF); // still there: nothing changes
        switchOn();
        expect(send()).not.toMatch(BLOCKED);
        expect((await verify()).status).toBe('checked');
        expect(await access()).toMatch(OWED);
        expect(await can()).toContain(`send email as ${ROSE}`);
        await pass();
        expect(send()).toMatch(BLOCKED);
        expect(await access()).toMatch(OFF);
        switchOn();
        await pass();
        expect(send()).toMatch(BLOCKED);
      } finally { await w.f.close(); }
    });

    it('the live check of the image\'s gog (scripts/google-scenarios.mjs) passes on it, and fails on an import that puts none in place', async () => {
      // @ts-expect-error plain JS scenario
      const { noSendHolds } = await import('../scripts/google-scenarios.mjs');
      const run = async (script: string) => { const r = shell(script); return { code: r.code, out: r.stdout + r.stderr }; };
      expect((await noSendHolds(materializeConnections, run)).slice(1)).toEqual([true, expect.stringMatching(/^import: taken; send: .*sending is blocked/i)]);
      rmSync(join(home, '.openclaw'), { recursive: true, force: true });
      // As every release before did it: `--gmail-no-send` on the import, and nothing kept.
      const before = async (script: string) => run(script.replace(/\{ why=[^\n]*?false; \}; \} && /, '').replace('--no-input --force', '--no-input --force --gmail-no-send'));
      expect((await noSendHolds(materializeConnections, before))[1]).toBe(false);
    });

    it.skipIf(process.getuid?.() === 0)('that cannot be put in place imports nothing and says why; once it can, the pass has it', async () => {
      const { w, attach, switchOn, send, access, pass, warned } = await world(shell);
      try {
        shell('gog config no-send set someone-else@example.com'); // gog's settings folder, there before
        chmodGuard(0o500);
        expect(await attach(true)).toMatchObject({ attached: true, live: false, error: expect.stringMatching(/'no send' could not be put in place, so the account was not imported: .*permission denied/i) });
        expect(shell('gog auth list --json').stdout).not.toContain(ROSE);
        expect(await access()).toMatch(COMES);
        await pass();
        expect(await access()).toMatch(COMES);
        // Its reason is logged once while it lasts, not at every pass.
        await pass();
        expect(warned).toEqual([expect.stringMatching(/permission denied/i)]);
        chmodGuard(0o700);
        await pass();
        expect(await access()).toMatch(OFF);
        expect(await attach(true)).toMatchObject({ live: true });
        expect(send()).toMatch(BLOCKED);
        // Recorded as in place, and refused: no longer said to be, and logged as it begins again.
        switchOn();
        chmodGuard(0o500);
        await pass();
        expect(await access()).toMatch(OWED);
        expect(warned).toHaveLength(2);
      } finally { await w.f.close(); }
    });
  });
}

describe('what is known of "no send"', () => {
  it.each([
    ['a calendar alone sends no mail', { services: '["calendar"]', materialized_at: '2026-11-01T00:00:00.000Z' }, /^calendar$/, false],
    ['one not in the agent yet comes with it', { services: '["gmail"]', materialized_at: null }, COMES, false],
    ['one whose services nobody recorded may send', { services: '[]', materialized_at: '2026-11-01T00:00:00.000Z' }, OWED, true],
  ])('%s: what the app says before it is in place', async (_what, row, says, sends) => {
    const { w, attach, access, can } = await world(standIn);
    try {
      await attach(true);
      w.db!.prepare(`UPDATE connections SET services = ?`).run(row.services);
      w.db!.prepare(`UPDATE agent_connections SET no_send_at = NULL, materialized_at = ?`).run(row.materialized_at);
      expect(await access()).toMatch(says);
      expect((await can()).includes(`send email as ${ROSE}`)).toBe(sends);
      expect((await ask(w, 'GET', '/v1/agents/a1/access')).json().notChecked.join(' ')).toMatch(/Whether sending is still switched off between two looks/);
    } finally { await w.f.close(); }
  });

  it('one gog says it took and does not list is no longer said to be in place, after a start', async () => {
    const { w, attach, switchOn, access } = await world(standIn);
    try {
      await attach(true);
      switchOn();
      const sets = 'set) touch "$d/config/$4" && echo';
      expect(STAND_IN).toContain(sets);
      writeFileSync(join(dir, 'bin', 'gog'), STAND_IN.replace(sets, 'set) echo'), { mode: 0o755 });
      expect((await ask(w, 'POST', '/v1/agents/a1/stop')).statusCode).toBe(200);
      expect(await access()).toMatch(OFF);
      expect((await ask(w, 'POST', '/v1/agents/a1/start')).statusCode).toBe(200);
      await until('the start\'s sync', () => !w.store.listAgentConnections('a1')[0]!.noSendInPlace);
      expect(await access()).toMatch(OWED);
    } finally { await w.f.close(); }
  });

  it('an import by the release before, after a rollback, puts none in place: it is owed again', async () => {
    const { w, attach } = await world(standIn);
    try {
      await attach(true);
      expect(w.store.attachmentsWithNoSend()).toMatchObject([{ inPlace: true }]);
      const { connectionId, materializedAt } = w.store.listAgentConnections('a1')[0]!;
      // All v2.211.1 records of an import.
      w.db!.prepare(`UPDATE agent_connections SET materialized_at = ?`).run(new Date(Date.parse(materializedAt!) + 1000).toISOString());
      expect(w.store.listAgentConnections('a1')[0]).toMatchObject({ gmailNoSend: true, noSendInPlace: false });
      expect(w.store.attachmentsWithNoSend('a1')).toMatchObject([{ agentId: 'a1', connectionId, email: ROSE, inPlace: false, state: 'RUNNING' }]);
      // Put in place now, by a clock set back since: in place all the same.
      w.store.markNoSend('a1', connectionId, '2026-01-01T00:00:00.000Z');
      expect(w.store.attachmentsWithNoSend()).toMatchObject([{ inPlace: true }]);
    } finally { await w.f.close(); }
  });
});
