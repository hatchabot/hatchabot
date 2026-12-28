import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { resolve } from 'node:path';
import { Store } from '../src/store/store.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { createProblemReports, type ProblemReports, type ReportCaller } from '../src/orchestrator/diagnostics/problemReports.js';
import { MemSecrets } from './support/world.js';
import { cpuMs } from './helpers/cpuTime.js';

/**
 * The Report a problem service (HB-0808, docs/field-reports.md), driven as
 * its routes drive it but with no HTTP server: the facts a report carries,
 * a draft masked before it is kept and again as it leaves, a member's view
 * of the machine, the known problems and the installed source. A real store
 * on an in-memory database and the repository as the installed release.
 * Every name is made up; the credential is built at run time.
 */
const OWNER = 'user-owner';
const MEMBER = 'user-member';
const APP_DIR = resolve(import.meta.dirname, '..');
/** Shaped like nothing real: made here so no scanner sees a key in the file. */
const KEY = ['made', 'up', 'credential', 'x'.repeat(8), String(4242)].join('-');

interface World {
  store: Store; secrets: MemSecrets; svc: ProblemReports; logs: string;
  /** Run while doctor's lines are being gathered (a step of the facts that takes a while). */
  onDoctor?: () => Promise<void>;
}

function world(): World {
  const store = new Store(new Database(':memory:'));
  const secrets = new MemSecrets();
  const w = { store, secrets, logs: '' } as World;
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'pantry-box', settings: {}, createdAt: 'now' });
  const provider = {
    currentImageInfo: async () => ({ openclawVersion: '2026.9.8' }),
    logs: async () => w.logs,
  } as unknown as RuntimeProvider;
  w.svc = createProblemReports({
    store, secrets,
    providerFor: () => provider,
    appDir: APP_DIR,
    version: 'v9.9.9',
    reportDoctor: async () => { await w.onDoctor?.(); return [{ ok: true, label: 'Doctor ran', detail: 'on pantry-box' }] as never; },
    addressHosts: () => ['hatch.example.test'],
  });
  return w;
}
const caller = (ownerId: string, ownsMachine: boolean, store: Store): ReportCaller => ({
  ownerId, ownsMachine: () => ownsMachine,
  owned: (id) => { const a = store.getAgent(id); return a && a.ownerId === ownerId ? a : undefined; },
});
function agent(w: World, id: string, ownerId: string, name: string): void {
  w.store.insertAIProfile({ id: `p-${id}`, ownerId, name: 'key', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: `ai/${id}`, createdAt: 'now' } as never);
  w.store.insertAgent({
    id, ownerId, name, slug: name.toLowerCase(), state: 'RUNNING', aiProfileId: `p-${id}`, hostId: 'h1',
    persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now', runtimeRef: `rt-${id}`,
  } as never);
}

describe('a draft', () => {
  it('is made from what was written and the facts, masked before it is kept', async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    await w.secrets.put('ai/a1', KEY);
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'u-x', role: 'member', displayName: 'Ottoline Fernsby', status: 'active' } as never);
    w.store.recordEvent('a1', 'provision.failed', { error: `Bramblewick could not start with ${KEY}`, by: 'Ottoline Fernsby' });
    w.logs = `Bramblewick saw ${KEY} on pantry-box`;
    const me = caller(OWNER, true, w.store);
    const view = await w.svc.create(me, { title: 'Bramblewick will not start', whatHappened: 'Ottoline Fernsby asked and nothing came back.', by: 'person' }, 'a1');
    const kept = w.store.getProblemReport(OWNER, view.id)!;
    for (const text of [kept.title, kept.body, view.title, view.body, view.issueUrl]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain('Bramblewick');
      expect(text).not.toContain('Ottoline');
      expect(text).not.toContain('pantry-box');
    }
    expect(kept.body).toContain('v9.9.9');
    expect(view).toMatchObject({ agentId: 'a1', by: 'person', reviewPath: `/#report=${view.id}` });
    expect(view.fileName).toMatch(/^hatchabot-report-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}\.md$/);
    expect(w.svc.list(OWNER)).toEqual([expect.not.objectContaining({ body: expect.anything() })]);
    expect(await w.svc.get(me, view.id)).toMatchObject({ id: view.id, title: kept.title });
  });

  it('a credential changed while the facts are gathered is masked under both values, in the kept draft and its link (HB-0920)', async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    const OLD = `${KEY}-old`, NEW = `${KEY}-new`;
    w.store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'PANTRY_TOKEN', secretRef: 'env/a1/e1', createdAt: 'now' } as never);
    await w.secrets.put('env/a1/e1', OLD);
    w.store.recordEvent('a1', 'tool.failed', { error: `refused ${OLD}` });
    // Changed after the masking first read it, and a failure naming the new one recorded while doctor runs.
    w.onDoctor = async () => {
      await w.secrets.put('env/a1/e1', NEW);
      w.store.recordEvent('a1', 'tool.failed', { error: `refused ${NEW}` });
    };
    const view = await w.svc.create(caller(OWNER, true, w.store), { title: 'A tool keeps failing', whatHappened: 'It keeps failing.', by: 'person' }, 'a1');
    const kept = w.store.getProblemReport(OWNER, view.id)!;
    expect(kept.body).toMatch(/tool\.failed/);
    for (const text of [kept.body, view.body, view.issueUrl, decodeURIComponent(view.issueUrl)]) {
      expect(text).not.toContain(NEW);
      expect(text).not.toContain(OLD);
    }
  });

  it("a credential's path in the agent's log or a failure's details goes whole, in the kept draft, as it leaves and in its link (HB-0497)", async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    // The first masking (the facts) ran redactSecrets alone, and left "token: *** Fernsby/x.pdf" with no path's start.
    w.logs = 'mount failed: token: /srv/Fernsby Family/x.pdf could not be read';
    w.store.recordEvent('a1', 'tool.failed', { error: 'password: /srv/Ottoline Fernsby/taxes 2026/y.pdf' });
    const me = caller(OWNER, true, w.store);
    const view = await w.svc.create(me, { title: 'A mount failed', whatHappened: 'It failed.', by: 'person' }, 'a1');
    const kept = w.store.getProblemReport(OWNER, view.id)!;
    const again = (await w.svc.get(me, view.id))!;
    expect(kept.body).toContain('token: *** could not be read');
    for (const text of [kept.body, view.body, decodeURIComponent(view.issueUrl), again.body, decodeURIComponent(again.issueUrl)]) {
      expect(text).not.toMatch(/Family|Fernsby|Ottoline|taxes|x\.pdf|y\.pdf/);
    }
  });

  it("a draft kept before the fix, with the rest of a credential's path after its mask, loses it as it leaves (HB-0497)", async () => {
    const w = world();
    const me = caller(OWNER, true, w.store);
    w.store.addProblemReport({ id: 'old1', ownerId: OWNER, createdAt: new Date().toISOString(), by: 'person', title: 'A mount failed',
      body: 'The log said token: *** Family/x.pdf and stopped.' });
    const view = (await w.svc.get(me, 'old1'))!;
    for (const text of [view.body, decodeURIComponent(view.issueUrl)]) expect(text).not.toContain('Family/x.pdf');
    expect(view.body).toContain('token: *** and stopped.');
  });

  it("a credential in the layouts the rules read one way goes, from what was written, a failure's details and the log, as it leaves, in its link and in the list (HB-1996)", async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    w.logs = 'start failed: PASSWORD= tartlet MODE=dev';
    w.store.recordEvent('a1', 'provision.failed', { error: 'config read:\npassword: |\n  pebble-orchard\nMODE=dev' });
    const me = caller(OWNER, true, w.store);
    const view = await w.svc.create(me, { title: 'PASSWORD= tartlet', whatHappened: "I ran it with --password 'quince''medlar' and then {\"cmd\":\"--password \\\"sloe damson\\\"\"}", by: 'person' }, 'a1');
    const again = (await w.svc.get(me, view.id))!;
    for (const text of [view.title, view.body, decodeURIComponent(view.issueUrl), again.title, again.body, decodeURIComponent(again.issueUrl), w.svc.list(OWNER)[0]!.title]) {
      expect(text).not.toMatch(/tartlet|pebble|orchard|quince|medlar|sloe|damson/);
    }
    expect(again.body).toContain('MODE=dev');
    // Kept as the rules give it: the last pass runs only as it leaves, so their passes never read what it wrote.
    const kept = w.store.getProblemReport(OWNER, view.id)!;
    expect(kept.title).toBe('PASSWORD= tartlet');
    expect(kept.body).toContain('PASSWORD= tartlet MODE=dev');
  });

  it('a run of stars before a letter in a title or a log takes no longer for twice the stars, as it leaves and in the list (release review C of wave 11)', async () => {
    const stars = (k: number) => '*'.repeat(k);
    for (const title of [(k: number) => `PASSWORD="${stars(k)}x`, (k: number) => `PASSWORD= ${stars(k)}x`]) {
      const time = async (k: number) => {
        const w = world();
        agent(w, 'a1', OWNER, 'Bramblewick');
        w.logs = `fetched page: token: '${stars(k)}x`;
        const me = caller(OWNER, true, w.store);
        const view = await w.svc.create(me, { title: title(k), whatHappened: `run;--password ${stars(k)}x`, by: 'agent' }, 'a1');
        // get reads the draft out after an await: its CPU time is taken around the whole call, the best of three.
        let get = Infinity;
        for (let i = 0; i < 3; i++) { const t = process.cpuUsage(); await w.svc.get(me, view.id); const d = process.cpuUsage(t); get = Math.min(get, (d.user + d.system) / 1000); }
        return { get, list: cpuMs(() => w.svc.list(OWNER)) };
      };
      const a = await time(12), b = await time(24);
      expect(b.get, `get: ${title(3)}`).toBeLessThan(4 * Math.max(a.get, 1) + 20);
      expect(b.list, `list: ${title(3)}`).toBeLessThan(4 * Math.max(a.list, 1) + 20);
    }
  });

  it('a credential learned after the draft was kept is masked whole as it leaves, as the rules read the kept text then (HB-1996)', async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    const me = caller(OWNER, true, w.store);
    const view = await w.svc.create(me, { title: 'The wifi', whatHappened: 'I set WIFI_PASS= plum pie garden and it cannot join', by: 'person' }, 'a1');
    expect(view.body).toContain('WIFI_PASS= *** *** garden and it cannot join');
    // Set since as the agent's own setting: the rules now know the whole value.
    w.store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'WIFI_PASS', secretRef: 'agent-env/e1', createdAt: 'now' });
    await w.secrets.put('agent-env/e1', 'plum pie garden');
    const again = (await w.svc.get(me, view.id))!;
    for (const text of [again.body, decodeURIComponent(again.issueUrl)]) expect(text).not.toMatch(/plum|pie|garden/);
    expect(again.body).toContain('WIFI_PASS= *** and it cannot join');
  });

  it('a draft kept before the fix, in the forms the rules left, loses the rest of each value as it leaves (HB-1996)', async () => {
    const w = world();
    const me = caller(OWNER, true, w.store);
    w.store.addProblemReport({ id: 'old2', ownerId: OWNER, createdAt: new Date().toISOString(), by: 'person', title: 'PASSWORD= tartlet',
      body: "--password ***'medlar' MODE=dev\n{\"cmd\":\"--password ***\"sloe damson\\\"\"}\npassword: ***\n  pebble\nMODE=dev\n--password *** orchard" });
    const view = (await w.svc.get(me, 'old2'))!;
    for (const text of [view.title, view.body, decodeURIComponent(view.issueUrl)]) expect(text).not.toMatch(/tartlet|pebble|orchard|medlar|sloe|damson/);
    expect(view.body).toContain('MODE=dev');
  });

  it("a second path joined to a first, a lead inside a kept path and an escaped address go, from what was written, a failure's details and the log, as it leaves, in its link, after an edit and in the list (HB-2036, HB-2037, HB-2059)", async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    const FOLDERS = /Rivergate|rivergate|tax returns|Family/;
    w.logs = 'mount failed: /srv/quillon (C:/Rivergate Family) and ~/.npm/x(c:/rivergate)';
    w.store.recordEvent('a1', 'provision.failed', { error: 'copy to /v1/x(smb://nas/Rivergate) failed; token = /srv/x(C:/Rivergate Family)' });
    const me = caller(OWNER, true, w.store);
    const view = await w.svc.create(me, { title: 'It broke at /srv/quillon (C:/Rivergate Family)', by: 'person',
      whatHappened: "see sftp:\\/\\/[fe80::1]:22\\/Rivergate\\/x and path='file:\\/\\/\\/C:\\/Users\\/jane\\/tax returns' and \"/srv/x'C:/Rivergate family\"\nconfig:\npath: >-\n  /srv/quillon\n  Rivergate Family/x.pdf\nnext: 1" }, 'a1');
    const again = (await w.svc.get(me, view.id))!;
    // Kept as the rules give it (redactForPublic, through buildReport): the last pass runs only as it leaves.
    const kept = w.store.getProblemReport(OWNER, view.id)!;
    expect(kept.title).toBe('It broke at {path}:/Rivergate Family)');
    expect(kept.body).toContain('{path}:/Rivergate Family)');
    expect(again.title).toBe('It broke at {path}:{path})');
    expect(again.body).toContain('sftp:\\/\\/{path}');
    expect(kept.body).toContain('path: >-\n  {path}\n  Rivergate Family/x.pdf\nnext: 1');
    expect(again.body).toContain('path: >-\n  {path}\n  {path}\nnext: 1');
    // An edit keeps what the person saw, {path} included, and is shown the same way.
    const edited = (await w.svc.edit(me, view.id, { body: `${again.body}\nAlso /tmp/x(smb://nas/Rivergate).` }))!;
    expect(w.store.getProblemReport(OWNER, view.id)!.body).toContain('{path}:{path})');
    for (const text of [view.title, view.body, decodeURIComponent(view.issueUrl), again.title, again.body, decodeURIComponent(again.issueUrl),
      edited.title, edited.body, decodeURIComponent(edited.issueUrl), w.svc.list(OWNER)[0]!.title]) expect(text).not.toMatch(FOLDERS);
  });

  it('a draft the last release kept, with what its rules left of these paths, loses them as it leaves (HB-2036, HB-2037, HB-2059)', async () => {
    const w = world();
    const me = caller(OWNER, true, w.store);
    // What v2.210.0's redactForPublic (git show 60f254169) kept for these lines, written out.
    w.store.addProblemReport({ id: 'old3', ownerId: OWNER, createdAt: new Date().toISOString(), by: 'person', title: 'It broke at {path}:/Rivergate Family) today',
      body: "see /v1/x(C:/Rivergate Family) and ~/.npm/x(c:/rivergate)\nopen file:\\/\\/\\/C:\\/Rivergate Family\\/x.pdf failed\npath='file:\\/\\/\\/C:\\/Users\\/jane\\/tax returns'\nsee sftp:\\/\\/[{private-ip}]:22\\/Rivergate\\/x ok\ntoken = ***}://nas/Rivergate)\npath: >-\n  {path}\n  Rivergate Family/x.pdf\nnext: 1\ndest: \"/tmp/rivergate\n  Family Photos/x.jpg\"\nmount:\n  smb://{path}\n  Rivergate\nnext: 1" });
    const view = (await w.svc.get(me, 'old3'))!;
    for (const text of [view.title, view.body, decodeURIComponent(view.issueUrl), w.svc.list(OWNER)[0]!.title]) expect(text).not.toMatch(/Rivergate|rivergate|tax returns/);
    expect(view.body).toContain('token = ***}:{path})');
  });

  it('an edit is masked like the rest before it is kept; a field left out is kept', async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    const me = caller(OWNER, true, w.store);
    const view = await w.svc.create(me, { title: 'It stopped', whatHappened: 'It stopped answering.', by: 'agent' }, undefined);
    const edited = await w.svc.edit(me, view.id, { body: 'Bramblewick stopped again.' });
    expect(edited?.title).toBe(view.title);
    expect(w.store.getProblemReport(OWNER, view.id)!.body).not.toContain('Bramblewick');
    expect(await w.svc.edit(me, 'no-such', { title: 'x' })).toBeUndefined();
  });

  it('an edit longer than a report holds loses its end, and says so there, however often it is saved (HB-2164)', async () => {
    const w = world();
    const me = caller(OWNER, true, w.store);
    const view = await w.svc.create(me, { title: 'It stopped', whatHappened: 'It stopped answering.', by: 'person' }, undefined);
    const said = '\n\n(The rest is left out: a report holds 60,000 characters.)';
    const once = await w.svc.edit(me, view.id, { body: `${'a line of the log\n'.repeat(4000)}and then it stopped` });
    expect(once!.body.endsWith(said)).toBe(true);
    expect(once!.body.length).toBeGreaterThan(59_900);
    const twice = await w.svc.edit(me, view.id, { body: `Again. ${once!.body}` });
    expect(twice!.body.endsWith(said)).toBe(true);
    expect(twice!.body.split(said)).toHaveLength(2);
    expect((await w.svc.edit(me, view.id, { body: 'a line of the log\n'.repeat(3000) }))!.body).not.toContain('left out');
  });

  it('is only its writer\'s: another account cannot read, mark, edit or delete it', async () => {
    const w = world();
    const me = caller(OWNER, true, w.store);
    const them = caller(MEMBER, false, w.store);
    const view = await w.svc.create(me, { title: 'It stopped', whatHappened: 'It stopped answering.', by: 'person' }, undefined);
    expect(await w.svc.get(them, view.id)).toBeUndefined();
    expect(await w.svc.edit(them, view.id, { title: 'mine now' })).toBeUndefined();
    expect(w.svc.markSent(MEMBER, view.id)).toBe(false);
    expect(w.svc.remove(MEMBER, view.id)).toBe(false);
    expect(w.svc.markSent(OWNER, view.id)).toBe(true);
    expect(w.store.getProblemReport(OWNER, view.id)!.sentAt).toBeTruthy();
    expect(w.svc.remove(OWNER, view.id)).toBe(true);
    expect(w.svc.list(OWNER)).toEqual([]);
  });
});

describe('the facts and the masking', () => {
  it('the machine\'s owner gets doctor\'s lines and every agent\'s failures; a member only their own, and no doctor', async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    agent(w, 'a2', MEMBER, 'Quillfeather');
    w.store.recordEvent('a1', 'provision.failed', { error: 'one' });
    w.store.recordEvent('a2', 'provision.failed', { error: 'two' });
    const owner = await w.svc.reportFacts(caller(OWNER, true, w.store));
    expect(owner).toMatchObject({ version: 'v9.9.9', openclaw: '2026.9.8', doctor: [expect.objectContaining({ label: 'Doctor ran' })] });
    expect(owner.failures?.map((f) => f.agent).sort()).toEqual(['Bramblewick', 'Quillfeather']);
    const member = await w.svc.reportFacts(caller(MEMBER, false, w.store));
    expect(member.doctor).toBeUndefined();
    expect(member.failures?.map((f) => f.agent)).toEqual(['Quillfeather']);
    // A member cannot name another person's agent for its facts.
    expect((await w.svc.reportFacts(caller(MEMBER, false, w.store), 'a1')).agent).toBeUndefined();
  });

  it('masks gateway connection identities before including historical log lines in report facts', async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Garden');
    w.store.setAgentRuntimeRef('a1', 'rt-a1');
    w.logs = 'old connection ' + ['guest-' + 'a'.repeat(24), 'hatchabot.invalid'].join('@');
    const facts = await w.svc.reportFacts(caller(OWNER, true, w.store), 'a1');
    expect(facts.agent?.logs).toBe('old connection <redacted>');
  });

  it("an agent's log of megabytes is held to a size before it is masked, by whole lines (HB-2007)", async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    await w.secrets.put('ai/a1', KEY);
    const long = `${KEY} ` + 'saved the shopping list for the week '.repeat(60_000);
    // What stands under a line left out goes with it: nothing else says that this is a password.
    w.logs = ['starting', `${long}\npassword: |${' '.repeat(40_000)}`, '  plum tart seven', `using ${KEY}`, long, 'ready'].join('\n');
    const before = process.cpuUsage();
    const view = await w.svc.create(caller(OWNER, true, w.store), { title: 'It stopped', whatHappened: 'Nothing came back.', by: 'person' }, 'a1');
    const spent = process.cpuUsage(before);
    const left = `(a line of ${long.length} characters left out)`;
    expect(view.body).toContain(['starting', left, '(a line of 40011 characters left out)', 'using ***', left, 'ready'].join('\n'));
    expect(view.body).not.toContain('plum tart');
    expect(view.body).not.toContain(KEY);
    // The server answers nobody while it masks: these four million characters took seconds.
    expect((spent.user + spent.system) / 1000).toBeLessThan(1000);
  }, 60_000);

  it('a recent failure is in the facts though other agents logged hundreds of ordinary lines since (HB-1100)', async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    w.store.recordEvent('a1', 'runtime.failed', { error: 'the gateway stopped' });
    for (const [id, name] of [['a2', 'Quillfeather'], ['a3', 'Marrowdale'], ['a4', 'Thistlecombe']] as const) {
      agent(w, id, OWNER, name);
      for (let i = 0; i < 150; i++) w.store.recordEvent(id, 'agent.started');
    }
    const facts = await w.svc.reportFacts(caller(OWNER, true, w.store));
    expect(facts.failures?.map((f) => [f.agent, f.event])).toEqual([['Bramblewick', 'runtime.failed']]);
  });

  it("a failure's detail leaves its agent's id out, and those past the newest fifteen are counted (HB-2164)", async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    for (let i = 0; i < 18; i++) w.store.recordEvent('a1', 'rebuild.failed', { agentId: 'a1', reason: 'The agent could not start. Try again?', error: `try ${i}` });
    // The oldest again: it is one of the three, not a fourth.
    w.store.recordEvent('a1', 'rebuild.failed', { agentId: 'a1', reason: 'The agent could not start. Try again?', error: 'try 17' });
    const facts = await w.svc.reportFacts(caller(OWNER, true, w.store), undefined);
    expect(facts.failures).toHaveLength(15);
    expect(facts.moreFailures).toBe(3);
    expect(facts.failures![0]).toMatchObject({ agent: 'Bramblewick', event: 'rebuild.failed ×2', detail: '{"reason":"The agent could not start. Try again?","error":"try 17"}' });
    expect((await w.svc.create(caller(OWNER, true, w.store), { title: 'It stopped', whatHappened: 'It stopped.', by: 'person' }, undefined)).body).toContain('(3 more left out)');
  });

  it('the masking knows the agents\' names, the machines and the install\'s address, and a member\'s only their own', async () => {
    const w = world();
    agent(w, 'a1', OWNER, 'Bramblewick');
    agent(w, 'a2', MEMBER, 'Quillfeather');
    const all = await w.svc.reportRedaction(caller(OWNER, true, w.store));
    expect(all.names).toEqual(expect.arrayContaining(['Bramblewick', 'Quillfeather']));
    expect(all.hosts).toEqual(expect.arrayContaining(['pantry-box', 'hatch.example.test']));
    const mine = await w.svc.reportRedaction(caller(MEMBER, false, w.store));
    expect(mine.names).toEqual(['Quillfeather', 'quillfeather']);
  });
});

describe('known problems and the installed source', () => {
  it('finds the playbook entry a symptom is, against this release', () => {
    const got = w0().svc.knownFor('Your Hatchabot agent did not answer: busy');
    expect(got.installed).toBe('v9.9.9');
    expect(got.matches[0]?.title).toContain('Your Hatchabot agent did not answer');
  });

  it('reads a file of the source, and refuses a path out of it', () => {
    const svc = w0().svc;
    expect(svc.read('src/orchestrator/diagnostics/problemReports.ts', 1, 3)).toMatchObject({ from: 1, to: 3 });
    expect(() => svc.read('../outside.txt', 1, undefined)).toThrow();
  });

  it('searches the source for plain text', async () => {
    const got = await w0().svc.search('createProblemReports', 'src/orchestrator/diagnostics', false, OWNER);
    expect(JSON.stringify(got)).toContain('problemReports.ts');
  });
});

function w0(): World { return world(); }
