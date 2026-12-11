import type { IncomingHttpHeaders } from 'node:http';
import { createHash } from 'node:crypto';
import { escapeHtml } from '../../util/escapeHtml.js';
import { isControlUiAsset, withGuestView, type ConsoleBootstrap } from './consoleProxy.js';
import { controlUiHtmlAttributes, controlUiHtmlTags } from './controlUiHtml.js';
import { withControlUiMath } from './controlUiMath.js';
import { isControlUiDocument, rebaseControlUi, withTalkProxy } from './controlUiRebase.js';

// Control UI routes and aliases in OpenClaw's app-route-paths. Do not treat
// arbitrary extensionless plugin, canvas, media or API endpoints as SPA routes.
const UI_ROUTES = new Set([
  'chat', 'sessions', 'settings', 'terminal', 'dashboard', 'dashboards', 'custodian', 'new', 'activity',
  'meetings', 'apps', 'portals', 'agents', 'channels', 'config', 'profile', 'communications', 'appearance',
  'lobsterdex', 'automation', 'infrastructure', 'ai-agents', 'model-setup', 'model-providers', 'memory-import',
  'workboard', 'worktrees', 'systems', 'usage', 'debug', 'logs', 'skills', 'automations', 'cron', 'nodes',
  'plugin',
]);

// OpenClaw's root gateway reserves these paths even on a browser navigation.
// Its native plugin tabs select the actual tab from gateway metadata in the UI.
const GATEWAY_ROOTS = new Set(['api', 'j', 'v1', 'ui', 'health', 'healthz', 'ready', 'readyz', 'startup', 'startupz']);

function browserNavigation(headers: IncomingHttpHeaders): boolean {
  const mode = headers['sec-fetch-mode'];
  if (mode) return mode === 'navigate';
  if (!headers.accept) return true;
  const quality = new Map<string, number>();
  for (const range of headers.accept.toLowerCase().split(',')) {
    const [media = '', ...params] = range.trim().split(/\s*;\s*/);
    const q = params.find(param => param.startsWith('q='));
    quality.set(media, q ? Number(q.slice(2)) : 1);
  }
  return (quality.get('text/html') ?? quality.get('text/*') ?? quality.get('*/*') ?? 0) > 0 ||
    (quality.get('application/xhtml+xml') ?? 0) > 0;
}

/** A read served exclusively from the verified image. The existing guest
 * path check runs before this decision. Bootstrap JSON is live gateway data. */
export function consoleImageFile(method: string, path: string, encodedPath = path, headers: IncomingHttpHeaders = {}): string | undefined {
  if (method !== 'GET' && method !== 'HEAD') return undefined;
  if (path === '/control-ui-config.json') return undefined;
  if (path !== '/index.html' && isControlUiAsset(path)) return path.slice(1);
  const [section = '', child] = path.slice(1).toLowerCase().split('/');
  // Approval IDs and desktop selectors are single URL segments even when
  // the identifier itself contains a slash. Fastify decodes its wildcard.
  if (/^\/(?:approve|ask)(?:\/[^/]+)?\/?$/.test(encodedPath) ||
      /^\/focus\/(?:terminal|browser|dashboard\/.+|desktop(?:\/control)?(?:\/(?:source|session)\/[^/]+)?)\/?$/.test(encodedPath)) return 'index.html';
  // OpenClaw's terminal and activity selectors take a single encoded ID.
  // Session routes also accept literal keys split over multiple URL segments.
  if (/^\/(?:terminal|activity)\/[^/]+\/?$/.test(encodedPath) ||
      /^\/(?:chat|dashboard)\/[^/]+(?:\/[^/]+)*\/?$/.test(encodedPath)) return 'index.html';
  // The plugin ID is one encoded segment, including any dots in its name.
  if (/^\/settings\/plugins\/[^/]+\/?$/i.test(encodedPath)) return 'index.html';
  if (/%2f/i.test(encodedPath)) return undefined;
  const catalog = /^\/plugins\/(?:ch_|local_)([A-Za-z0-9_-]+)$/.exec(path);
  const catalogId = catalog && Buffer.from(catalog[1]!, 'base64url').toString('utf8').trim();
  if (path === '/' || path === '/index.html' || /^\/plugins\/?$/i.test(path) ||
      (catalogId && Buffer.from(catalogId).toString('base64url') === catalog![1]) ||
      (UI_ROUTES.has(section) && (section !== 'sessions' || !child) && isControlUiDocument(path))) return 'index.html';
  if (GATEWAY_ROOTS.has(section) || !browserNavigation(headers)) return undefined;
  if (/^\/mcp\/?$/i.test(path)) return 'index.html';
  const slug = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/.exec(encodedPath)?.[1];
  if (slug && slug.length <= 64) return 'index.html';
  // session-url-contract's catalog share grammar. Built-in document and
  // plugin namespaces keep their own handling (including plugin HTTP routes).
  if (!UI_ROUTES.has(section) && !['plugins', 'approve', 'ask', 'focus', 'share', 'mcp'].includes(section) &&
      /^\/[a-z][a-z0-9-]*\/(?:[a-z0-9]+-)*[A-Za-z0-9]{12,}$/.test(encodedPath)) return 'index.html';
  return undefined;
}

// An upgraded browser may already have immutable responses for the gateway's
// old module URLs. Keep relative module imports and CSS URLs in a fresh tree.
const IMAGE_ASSETS = 'assets/__hatchabot_image__/';
export function imageAssetFile(file: string, imageId: string): string | undefined {
  if (!file.startsWith(IMAGE_ASSETS)) return file;
  const root = IMAGE_ASSETS + imageId.slice(7) + '/';
  if (!file.startsWith(root)) return undefined;
  const relative = file.slice(root.length);
  return isControlUiAsset('/' + relative) && !['sw.js', 'index.html', 'control-ui-config.json'].includes(relative) ? relative : undefined;
}

export function consoleImagePolicy(html = '', allowWasm = false): string {
  const scripts = ["'self'"];
  let begin: number | undefined;
  for (const tag of controlUiHtmlTags(html)) {
    if (tag.inert || tag.name !== 'script') continue;
    if (!tag.closing) {
      begin = [...controlUiHtmlAttributes(html, tag)].some(a => a.name === 'src') ? undefined : tag.end;
    } else if (begin !== undefined && tag.at > begin) {
      const content = html.slice(begin, tag.at).replace(/\r\n?/g, '\n');
      scripts.push(`'sha256-${createHash('sha256').update(content).digest('base64')}'`);
      begin = undefined;
    }
  }
  if (allowWasm) scripts.push("'wasm-unsafe-eval'");
  return [
    "default-src 'self'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'self'",
    "frame-src 'self' blob: http: https:", 'script-src ' + scripts.join(' '),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob:", "font-src 'self' https://fonts.gstatic.com", "worker-src 'self'",
    "connect-src 'self' ws: wss: data: blob: https://api.openai.com https://tweakcn.com",
  ].join('; ');
}

const PUBLIC_ICON = /^(?:\.\/|\/)(apple-touch-icon\.png|favicon-32\.png|favicon\.ico|favicon\.svg|manifest\.webmanifest)$/;

/** Reproduce the gateway's serveResolvedIndexHtml from the image template:
 * its baked build stamp, versioned icons, portable asset links, and typed
 * bootstrap attributes. Only trusted template bytes supply inline scripts. */
export function buildConsoleDocument(template: string, prefix: string, imageId: string, guest: boolean, state: Pick<ConsoleBootstrap, 'terminalEnabled' | 'environment'>) {
  const terminal = state.terminalEnabled;
  const edits: Array<{ at: number; end: number; text: string }> = [];
  let build: string | undefined;
  for (const tag of controlUiHtmlTags(template)) {
    if (tag.closing || tag.inert) continue;
    const attrs = [...controlUiHtmlAttributes(template, tag)];
    if (tag.name === 'html') {
      build = attrs.find(a => a.name === 'data-openclaw-control-ui-build-id')?.value;
      let bootstrap = ` data-openclaw-control-ui-base-path="" data-openclaw-terminal-enabled="${terminal}"`;
      if (state.environment) bootstrap += ` data-openclaw-environment="${escapeHtml(JSON.stringify(state.environment))}"`;
      edits.push({ at: tag.attributesStart, end: tag.attributesStart, text: bootstrap });
      for (const attr of attrs) {
        if (['data-openclaw-control-ui-base-path', 'data-openclaw-terminal-enabled', 'data-openclaw-environment'].includes(attr.name)) {
          edits.push({ at: attr.at, end: attr.until, text: '' });
        }
      }
    }
    for (const a of attrs) {
      if ((a.name !== 'href' && a.name !== 'src') || !a.value) continue;
      const local = a.value.replace(/^\.\//, '/');
      const file = local.split(/[?#]/)[0]!;
      if (!local.startsWith('/') || local.startsWith('//') || !isControlUiAsset(file)) continue;
      const icon = a.name === 'href' && PUBLIC_ICON.exec(a.value);
      const version = icon && build ? '?v=' + encodeURIComponent(build) : '';
      // The manifest resolves its start_url and icons relative to its own directory.
      const rooted = file === '/manifest.webmanifest'
        ? file + '?image=' + imageId.slice(7)
        : '/' + IMAGE_ASSETS + imageId.slice(7) + local + version;
      edits.push({ at: a.start, end: a.end, text: rooted });
    }
  }
  let cursor = 0, page = '';
  for (const edit of edits) { page += template.slice(cursor, edit.at) + edit.text; cursor = edit.end; }
  page = withControlUiMath(rebaseControlUi(page + template.slice(cursor), prefix), prefix);
  const html = guest ? withGuestView(page, prefix) : withTalkProxy(page, prefix);
  return { body: Buffer.from(html), policy: consoleImagePolicy(html, terminal) };
}

const TYPES: Record<string, string> = {
  js: 'text/javascript', css: 'text/css', json: 'application/json', webmanifest: 'application/manifest+json',
  svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', woff: 'font/woff', woff2: 'font/woff2', wasm: 'application/wasm', txt: 'text/plain',
};
export function consoleAssetType(path: string): string {
  const ext = path.split('.').pop()!;
  return Object.hasOwn(TYPES, ext) ? TYPES[ext]! : 'application/octet-stream';
}
