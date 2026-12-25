// A made-up Hatchabot for the real CLI under test (node --import this-file).
// globalThis.fetch answers from HB_CLI_FIXTURE, a JSON list of
// { path, method?, status?, reply } — or { path, method?, replies: [...] },
// answered in turn, the last one again once they run out; an answer
// { reject: 'ECONNRESET' } is a connection that failed, as Node's fetch
// rejects then (TypeError "fetch failed", the code on its cause); an answer
// { refusePin: '<file>' } is the CLI refusing its own request, nothing sent,
// as installFetch refuses one to its install's own https address when the
// certificate set for it cannot be read (UnusablePinError, HB-1974) — prints every
// request as "FIXTURE_REQUEST {...}" (its query, if any, as `search`; routes
// are matched by path alone) for the test to read, and refuses
// anything else: nothing the CLI does reaches a network or a real install.
//
// HB_CLI_FIXTURE_CLOCK=virtual: a virtual clock, so a test of a long wait
// (the hand-over's, HB-1427) costs no real time. A timer of a second or more
// fires at once and moves Date.now() on by its delay; shorter ones run as
// they are. Each request then carries `at`, the virtual ms since the start,
// and the process's last line is "FIXTURE_CLOCK {"at": ms}", the virtual ms
// it ran: on the real clock its time was bounded by the test's timeout, and
// this lets the test bound it still, a wait after the last request too.
import { writeSync } from 'node:fs';
const virtual = process.env.HB_CLI_FIXTURE_CLOCK === 'virtual';
const realNow = Date.now.bind(Date);
const started = realNow();
let ahead = 0;
if (virtual) {
  Date.now = () => realNow() + ahead;
  process.on('exit', () => { writeSync(1, 'FIXTURE_CLOCK ' + JSON.stringify({ at: Date.now() - started }) + '\n'); });
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const wait = Number(ms) || 0;
    if (wait < 1000) return realSetTimeout(fn, wait, ...args);
    ahead += wait;
    return realSetTimeout(fn, 0, ...args);
  };
}
const routes = JSON.parse(process.env.HB_CLI_FIXTURE || '[]');
globalThis.fetch = async (url, init = {}) => {
  const { origin, pathname: path, search } = new URL(String(url));
  const method = init.method || 'GET';
  let body;
  if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
  const authorization = init.headers?.authorization;
  console.log('FIXTURE_REQUEST ' + JSON.stringify({ path, method, body, origin, ...(search ? { search } : {}), ...(authorization ? { authorization } : {}), ...(virtual ? { at: Date.now() - started } : {}) }));
  const hit = routes.find((r) => r.path === path && r.method === method) ?? routes.find((r) => r.path === path && !r.method);
  if (!hit) throw new Error('Unexpected fixture request: ' + method + ' ' + path);
  const answer = hit.replies ? (hit.replies.length > 1 ? hit.replies.shift() : hit.replies[0]) : hit;
  if (answer.reject) throw new TypeError('fetch failed', { cause: Object.assign(new Error(`made-up ${answer.reject}`), { code: answer.reject }) });
  if (answer.refusePin) {
    // The CLI's own refusal, made by its own class (loaded by tsx, registered by now).
    const { UnusablePinError } = await import(new URL('../../src/config/installTls.ts', import.meta.url).href);
    throw new UnusablePinError(answer.refusePin, Object.assign(new Error('made-up EACCES'), { code: 'EACCES' }));
  }
  return new Response(answer.base64 ? Buffer.from(answer.base64, 'base64') : JSON.stringify(answer.reply ?? {}), { status: answer.status ?? 200, headers: { 'content-type': 'application/json', ...answer.headers } });
};
