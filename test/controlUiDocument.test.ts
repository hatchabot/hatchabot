import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { consoleAssetRepresentation } from '../src/api/console/controlUiAsset.js';
import { buildConsoleDocument, consoleImageFile, imageAssetFile } from '../src/api/console/controlUiDocument.js';
import { cpuMs } from './helpers/cpuTime.js';

const id = 'sha256:' + 'a'.repeat(64);
const assets = 'assets/__hatchabot_image__/' + id.slice(7);

it('builds the bootstrap, deep-linked assets and CSP from the portable image template', () => {
  const source = '<html data-openclaw-control-ui-build-id="build-1"><head><link href="./favicon.svg">' +
    '<link rel="manifest" href="./manifest.webmanifest">' +
    '<script>/* theme */</script><script type="module" src="./assets/app.js"></script></head></html>';
  const state = { terminalEnabled: false, environment: { label: '<Desk & "Lamp">', color: 'blue' } };
  const { body, policy } = buildConsoleDocument(source, '/v1/agents/a/ui', id, false, state);
  const html = body.toString();
  expect(html).toContain('data-openclaw-control-ui-base-path="/v1/agents/a/ui"');
  expect(html).toContain('data-openclaw-terminal-enabled="false"');
  expect(html).toContain('data-openclaw-control-ui-build-id="build-1"');
  expect(html).toContain('data-openclaw-environment="{&quot;label&quot;:');
  expect(html).not.toContain('<Desk');
  expect(html).toContain(`href="/v1/agents/a/ui/${assets}/favicon.svg?v=build-1"`);
  expect(html).toContain(`href="/v1/agents/a/ui/manifest.webmanifest?image=${id.slice(7)}"`);
  expect(html).toContain(`src="/v1/agents/a/ui/${assets}/assets/app.js"`);
  expect(policy).toContain(`'sha256-${createHash('sha256').update('/* theme */').digest('base64')}'`);
  expect(policy.split(';').find(p => p.includes('script-src'))).not.toMatch(/unsafe/);
  expect(buildConsoleDocument(source, '/p', id, true, { terminalEnabled: true }).policy).toContain("'wasm-unsafe-eval'");
});

it('selects image routes by method and namespace, including index.html and deep links', () => {
  for (const p of ['/', '/index.html', '/chat', '/chat/nested', '/sessions', '/settings/plugins', '/plugins', '/focus/terminal', '/focus/desktop/control/source/gateway', '/focus/dashboard/main', '/approve/request.json', '/ask/question.json']) {
    expect(consoleImageFile('HEAD', p)).toBe('index.html');
  }
  for (const p of ['/__openclaw__/canvas/', '/plugins/sample/page', '/api/chat/media/outgoing/id', '/control-ui-config.json', '/sessions/fixture/history']) {
    expect(consoleImageFile('GET', p)).toBeUndefined();
  }
  expect(consoleImageFile('GET', '/approve/one/two.json', '/approve/one%2Ftwo.json')).toBe('index.html');
  expect(consoleImageFile('GET', '/approve/one/two.json')).toBeUndefined();
  expect(consoleImageFile('GET', '/terminal/one/two.json', '/terminal/one%2Ftwo.json')).toBe('index.html');
  for (const method of ['GET', 'HEAD']) {
    expect(consoleImageFile(method, '/settings/plugins/desk.notes', '/settings/plugins/desk%2Enotes')).toBe('index.html');
    expect(consoleImageFile(method, '/settings/plugins/desk.notes/app.js', '/settings/plugins/desk%2Enotes/app.js')).toBeUndefined();
  }
  expect(consoleImageFile('POST', '/settings/plugins/desk.notes', '/settings/plugins/desk%2Enotes')).toBeUndefined();
  expect(consoleImageFile('GET', '/chat/desk/one/two', '/chat/desk/one%2Ftwo')).toBe('index.html');
  expect(consoleImageFile('GET', '/focus/dashboard/main/views/today')).toBe('index.html');
  expect(consoleImageFile('POST', '/chat')).toBeUndefined();
  expect(consoleImageFile('GET', '/assets/extra.js')).toBe('assets/extra.js');
});

it('resolves mixed-case native routes and navigations to native plugin tab slugs', () => {
  const nav = { 'sec-fetch-mode': 'navigate', accept: 'text/html' };
  for (const path of ['/Usage', '/Settings/About', '/Plugins', '/reports', '/weekly-reports/', '/garden/thread-0123456789ab', '/terminal/meeting.json', '/' + 'a'.repeat(64)]) {
    expect(consoleImageFile('GET', path, path, nav), path).toBe('index.html');
  }
  for (const path of ['/api', '/healthz', '/ready', '/j', '/v1', '/ui', '/api/0123456789ab', '/plugins/0123456789ab', '/garden/too-short', '/reports/data', '/report--list', '/Report-List', '/' + 'a'.repeat(65)]) {
    expect(consoleImageFile('GET', path, path, nav), path).toBeUndefined();
  }
  expect(consoleImageFile('GET', '/reports', '/reports', { accept: 'application/xhtml+xml' })).toBe('index.html');
  expect(consoleImageFile('GET', '/reports', '/reports', { accept: 'application/json' })).toBeUndefined();
  expect(consoleImageFile('GET', '/reports', '/reports', { 'sec-fetch-mode': 'cors', accept: '*/*' })).toBeUndefined();
  expect(consoleImageFile('GET', '/reports', '/reports', { accept: 'text/html;q=0,*/*' })).toBeUndefined();
});

it('resolves an image-stamped asset only for that image and the static namespace', () => {
  expect(imageAssetFile(assets + '/assets/app.js', id)).toBe('assets/app.js');
  expect(imageAssetFile(assets + '/fonts/desk.woff2', id)).toBe('fonts/desk.woff2');
  for (const p of ['/api/chat', '/sw.js', '/index.html']) expect(imageAssetFile(assets + p, id)).toBeUndefined();
  expect(imageAssetFile(assets + '/assets/app.js', 'sha256:' + 'b'.repeat(64))).toBeUndefined();
});

it('negotiates only available verified representations and respects exclusions', () => {
  const digests: Record<string, string> = { 'app.js': 'plain', 'app.js.br': 'brotli', 'app.js.gz': 'gzip' };
  const copy = { digest: (name: string) => digests[name] };
  const select = (header?: string) => consoleAssetRepresentation(copy, 'app.js', header);
  expect(select()?.encoding).toBe('identity');
  expect(select('gzip, br')?.encoding).toBe('br');
  expect(select('br;q=0.2, gzip;q=0.8')?.encoding).toBe('gzip');
  expect(select('br;q=0, *')?.encoding).toBe('gzip');
  expect(select('br;q=0.3, identity;q=1')?.encoding).toBe('identity');
  expect(select('br;q=0.4')?.encoding).toBe('br');
  expect(select(', ,\t,')?.encoding).toBe('identity');
  expect(select(' , BR \t;\t Q=0.800 , gzip;q=0.8, ')?.encoding).toBe('br');
  expect(select('br ; q=, gzip; q=0.1')?.encoding).toBe('gzip');
  expect(select('br;q=1; , gzip; ;q=1')?.encoding).toBe('identity');
  expect(select('gzip;q=1, GZIP ; q=0')?.encoding).toBe('identity');
  delete digests['app.js.br'];
  expect(select('br')?.encoding).toBe('identity');
  expect(select('br, identity;q=0')).toBeUndefined();
});

it('negotiates a 16 KiB list of encodings in under 50 ms of CPU time', () => {
  const field = 'gzip;q=0.5,';
  const header = field.repeat(Math.floor((16 * 1024 - 2) / field.length)).padEnd(16 * 1024 - 2) + 'br';
  const copy = { digest: (name: string) => name };
  expect(consoleAssetRepresentation(copy, 'app.js', header)?.encoding).toBe('br');
  expect(cpuMs(() => consoleAssetRepresentation(copy, 'app.js', header), 50)).toBeLessThan(50);
  // One field with a run of inner spaces and no ';': quadratic for split(/\s*;\s*/) (about 280 ms here).
  const worst = 'a' + ' '.repeat(16 * 1024) + 'x';
  expect(cpuMs(() => consoleAssetRepresentation(copy, 'app.js', worst), 50)).toBeLessThan(50);
});

