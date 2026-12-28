/**
 * Settings → Connections: a Google account connected again (HB-2113). Google's new sign-in has the services
 * that were asked for, and takes the old one's place. Connect asks for those ticked beside it, which after a
 * page load are Gmail, Calendar and Drive again, so an account that had Sheets, Docs and Contacts lost them,
 * in every agent it is attached to, and nothing said so.
 * The page's own code (web/app/connections.js) against the app's own routes; Google is stood in for,
 * granting what its page was asked for, but for what is unticked there. Made-up account.
 */
import { afterEach, describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { pageMarkup } from './helpers/pageMarkup.js';
import { urlIs } from './helpers/urlHost.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { readPageScripts } from '../scripts/page-source.mjs';

const js = readPageScripts(new URL('../web/index.html', import.meta.url).pathname).map((s) => s.code).join('\n');
const pick = (re: RegExp, what: string) => { const m = re.exec(js); if (!m) throw new Error(`no ${what} in the page`); return m[0]; };
const fn = (name: string) => pick(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm'), name);

let w: World | undefined;
afterEach(async () => { await w?.f.close(); w = undefined; });

/** Google's consent screen, everything asked for allowed: its token covers the scopes of the address the page opened. */
function google() {
  const g = { scope: '', unticked: [] as string[], n: 0, fetch: (async (url: unknown) => {
    const u = String(url);
    const body = urlIs(u, 'oauth2.googleapis.com', '/token')
      ? { access_token: `at-${++g.n}`, refresh_token: `rt-made-up-${g.n}`, scope: g.scope }
      : u.includes('userinfo') ? { email: 'grandma@example.org' } : {};
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch };
  return g;
}

/** The Connections page as it is after a page load, and Connect pressed there, then Google's screen allowed. */
function connectionsPage(world: World, g: ReturnType<typeof google>) {
  const boxes = new Map<string, boolean>();
  let drawn = '';
  const box = {
    get childElementCount() { return boxes.size; },
    get innerHTML() { return drawn; },
    set innerHTML(v: string) { drawn = String(v); boxes.clear(); for (const m of drawn.matchAll(/<input type="checkbox" data-svc="(\w+)"([^>]*)>/g)) boxes.set(m[1]!, /\bchecked\b/.test(m[2]!)); },
    querySelectorAll: () => [...boxes].filter(([, on]) => on).map(([svc]) => ({ dataset: { svc } })),
  };
  const said: string[] = [], opened: string[] = [], vault = { innerHTML: '' as unknown };
  let cookies: Record<string, string> = {};
  const c: any = vm.createContext({
    ...pageMarkup(), console, String, encodeURIComponent, $: (id: string) => (id === 'connServices' ? box : id === 'connVault' ? vault : {}),
    openingRequest: () => ({ ok: () => true }), ago: () => 'a week ago', renderConnEnding: () => {}, platformConnections: [],
    toast: (t: string) => said.push(t), window: { open: (u: string) => opened.push(u) },
    api: async (url: string, o: { method?: string; body?: object } = {}) => {
      const r = await world.f.inject({ method: (o.method ?? 'GET') as 'GET', url, headers: as(), payload: o.body as object });
      if (r.statusCode >= 400) throw new Error(r.json().error);
      cookies = Object.fromEntries(r.cookies.map((k) => [k.name, k.value]));
      return r.json();
    },
  });
  vm.runInContext(pick(/^const CONN_SERVICES = \[[\s\S]*?^\];/m, 'CONN_SERVICES'), c);
  vm.runInContext(pick(/^function onAction\([^\n]*\) \{\n[\s\S]*?^\}/m, 'onAction'), c);
  vm.runInContext(pick(/^const localDay = [^\n]*$/m, 'localDay'), c);
  for (const n of ['renderConnServices', 'startGoogleConnect', 'loadConnections']) vm.runInContext(fn(n), c);
  c.renderConnServices();
  /** Google's page: the account picked and what it lists allowed, but for what is unticked. The page Google comes back to. */
  const atGoogle = async () => {
      const u = new URL(opened.at(-1)!);
      g.scope = u.searchParams.get('scope')!.split(' ').filter((x) => !g.unticked.some((s) => x.includes(s))).join(' ');
      const back = await world.f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${u.searchParams.get('state')}`, cookies });
      expect(back.statusCode).toBe(200);
      return back.body.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
  };
  return {
    tick: (...svcs: string[]) => { for (const s of svcs) boxes.set(s, true); },
    /** Connect pressed. */
    async connect() { await c.startGoogleConnect(); return atGoogle(); },
    /** "Connect again" pressed on the account's row, as it is drawn. */
    async connectAgain() {
      await c.loadConnections();
      const button = /<button data-on-click="startGoogleConnect" data-on-click-args="([^"]*)">Connect again<\/button>/.exec(String(vault.innerHTML))!;
      await c.startGoogleConnect(...JSON.parse(button[1]!.replace(/&quot;/g, '"')));
      return atGoogle();
    },
    said,
  };
}

const ALL = ['gmail', 'calendar', 'drive', 'sheets', 'docs', 'contacts'];

/** An account connected with every service, and a page loaded a week later. */
async function connectedWithAll() {
  const g = google();
  w = await makeWorld(undefined, 0, { oauthFetch: g.fetch });
  await seedRunningAgent(w);
  await w.f.inject({ method: 'PUT', url: '/v1/google-oauth/client', headers: as(), payload: { clientId: 'made-up-client-id', clientSecret: 'made-up-client-secret' } });
  const services = async () => (await w!.f.inject({ method: 'GET', url: '/v1/connections', headers: as() })).json().connections.map((c: any) => [c.email, c.services]);
  const first = connectionsPage(w, g);
  first.tick('sheets', 'docs', 'contacts');
  const said = await first.connect();
  expect(await services()).toEqual([['grandma@example.org', ALL]]);
  return { g, services, said, later: connectionsPage(w, g) };
}

describe('Settings → Connections: a Google account connected again', () => {
  it('from its row ("Connect again") keeps the services it had', async () => {
    const { later, services, said } = await connectedWithAll();
    const again = await later.connectAgain();
    expect(await services()).toEqual([['grandma@example.org', ALL]]);
    expect(again).toBe(said); // and nothing is said to be missing
    expect(again).not.toMatch(/no longer has|not granted/);
  });

  it('with Connect and other services ticked: the page after Google\'s names those it no longer has, and the way back works', async () => {
    const { later, services } = await connectedWithAll();
    const page = await later.connect(); // Gmail, Calendar and Drive ticked, as after every page load
    expect(await services()).toEqual([['grandma@example.org', ['gmail', 'calendar', 'drive']]]);
    expect(page).toContain('It no longer has Sheets, Docs, Contacts, which it had before. The agents that use it lose them too once they have the new sign-in: within about ten minutes while they run, else at their next start. ' +
      "To add them, tick everything this account should have under ⚙ Settings → Connections, press Connect Google account… and leave it all ticked on Google's page.");
    later.tick('sheets', 'docs', 'contacts');
    expect(await later.connect()).not.toContain('no longer has');
    expect(await services()).toEqual([['grandma@example.org', ALL]]);
  });

  it('with one of its services unticked at Google: said once, as not granted', async () => {
    const { g, later, services } = await connectedWithAll();
    g.unticked = ['auth/drive'];
    const page = await later.connectAgain();
    expect(await services()).toEqual([['grandma@example.org', ALL.filter((s) => s !== 'drive')]]);
    expect(page).toContain('Connected for Gmail, Calendar, Sheets, Docs, Contacts only: Drive was not granted. To add it, tick everything');
    expect(page).not.toContain('no longer has');
  });
});
