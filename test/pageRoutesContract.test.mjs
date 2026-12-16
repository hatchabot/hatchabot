import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { readPageScripts } from '../scripts/page-source.mjs';
import { transformSync } from 'esbuild';
import { markupRequests, pageRequests, unregistered } from '../scripts/page-requests.mjs';

// publicRoutes.test.ts collects registrations across all sign-in modes with Fastify's
// onRoute and requires this fixture to contain exactly their methods and templates.
const routes = readFileSync('test/fixtures/public-route-classes.txt', 'utf8').trim().split('\n')
  .filter(line => !line.startsWith('#')).map(line => line.slice(line.indexOf(' ') + 1));

it('every page request has a registered method and path', () => {
  const files = readdirSync('web/app').filter(f => f.endsWith('.js'))
    .map(name => ({ name, code: readFileSync('web/app/' + name, 'utf8') }));
  for (const { src, code, line } of readPageScripts('web/index.html')) {
    if (!src) files.push({ name: 'web/index.html line ' + line, code });
  }
  files.push({ name: 'recommendations.ts', code: transformSync(readFileSync('src/orchestrator/usage/recommendations.ts', 'utf8'), { loader: 'ts' }).code });
  const requests = [...pageRequests(files), ...markupRequests(readFileSync('web/index.html', 'utf8'), 'web/index.html')];
  expect(requests.length).toBeGreaterThan(300);
  expect(unregistered(requests, routes)).toEqual([]);
});

it('checks both choices and the whole suffix, and catches a changed method or an unresolved URL', () => {
  const files = [{ name: 'page.js', code: [
    'const base = `/v1/agents/${agent.id}`;',
    "api(base + (ready ? '/start' : '/retry'), { method: 'POST' });",
    "fetch('/v1/agents', { method: 'DELETE' });",
    'api(unknownUrl);',
  ].join('\n') }];
  const misses = unregistered(pageRequests(files), ['GET /v1/agents', 'POST /v1/agents/:id/start']);
  expect(misses.join('\n')).toContain('/retry');
  expect(misses.join('\n')).toContain('DELETE /v1/agents');
  expect(misses.join('\n')).toContain('unknownUrl');
  expect(misses).toHaveLength(3);
});

it('refuses an unresolved path fragment even in a parameter position', () => {
  const code = "api('/v1/agents/' + [id, 'typo'].join('/'))";
  expect(unregistered(pageRequests([{ name: 'page.js', code }]), ['GET /v1/agents/:id'])).toHaveLength(1);
});

it('checks arguments passed to a path-building helper', () => {
  const helper = "function load(id) { api('/v1/agents/' + id); }";
  const bad = helper + " load([agent.id, 'typo'].join('/'));";
  expect(unregistered(pageRequests([{ name: 'page.js', code: bad }]), ['GET /v1/agents/:id'])).toHaveLength(1);
  const unknown = helper + " function forward(id) { load(id); } forward(input());";
  expect(unregistered(pageRequests([{ name: 'page.js', code: unknown }]), ['GET /v1/agents/:id'])).toHaveLength(1);
  const good = helper + " load(encodeURIComponent(input));";
  expect(unregistered(pageRequests([{ name: 'page.js', code: good }]), ['GET /v1/agents/:id'])).toEqual([]);
});

it('reads single-quoted media attributes with spaces around the equals sign', () => {
  const code = "const src = '/unregistered-media'; html`<img src = '${src}'>`;";
  expect(unregistered(pageRequests([{ name: 'sheet.js', code }]), []).join()).toContain('GET /unregistered-media');
});

it('reads double-quoted media attributes', () => {
  const code = 'const src = "/unregistered-media"; html`<img src="${src}">`;';
  expect(unregistered(pageRequests([{ name: 'sheet.js', code }]), []).join()).toContain('GET /unregistered-media');
});

it('catches a wrapper dropping request options', () => {
  const signin = { name: 'signin.js', code: 'function sfFetch(url, init) { return fetch(url); }' };
  expect(() => pageRequests([signin])).toThrow(/forward.*method/);
});

it('rejects a retry overriding the caller method with a quoted key', () => {
  const core = readFileSync('web/app/core.js', 'utf8');
  const code = core.replace('() => api(path, { ...opts,', "$& 'method': 'GET',");
  expect(code).not.toBe(core);
  expect(() => pageRequests([{ name: 'core.js', code }])).toThrow(/forward.*method/);
});

it('checks the path and verb of session reads, save handles and the client shared with standalone views', () => {
  const code = [
    'session.request("/v1/session");',
    'save.request("/v1/save", { method: "PATCH" });',
    'const request = session ? session.request.bind(session) : api;',
    'request("/v1/shared", { method: "POST" });',
  ].join('\n');
  expect(pageRequests([{ name: 'page.js', code }]).map(r => [r.method, r.path])).toEqual([
    ['GET', '/v1/session'], ['PATCH', '/v1/save'], ['POST', '/v1/shared'],
  ]);
});

it.each([
  ['sheetstate.js', 'class AgentSheetSession { request(path, opts) { return api(path, { ...opts, method: "GET" }); } }'],
  ['sheetstate.js', 'function forAgent() { return { request: (path, opts) => session.request(path) }; }'],
  ['templates.js', 'function saveFromServer(url) { return sfFetch(url, { method: "POST" }); }'],
])('checks the forwarded HTTP method in %s', (name, code) => {
  expect(() => pageRequests([{ name, code }])).toThrow(/forward.*method|download with GET/);
});
