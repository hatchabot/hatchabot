import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A stand-in for the `tailscale` command, for tests: a script in a temp
 * directory that keeps its "configuration" in files beside it and logs every
 * call. Tests name it with HATCHABOT_TAILSCALE_BIN, which makes it the ONLY
 * binary src/ops/tailnet.ts will run, so no test can reach this machine's
 * real Tailscale.
 */
export interface Shim {
  dir: string;
  bin: string;
  /** Every invocation, as its argument list. */
  calls(): string[][];
  /** Tailscale's serve/funnel configuration as the shim holds it. */
  config(): { AllowFunnel?: Record<string, boolean>; Web?: Record<string, { Handlers: Record<string, { Proxy: string }> }>; TCP?: Record<string, unknown> };
  setConfig(cfg: unknown): void;
  setStatus(patch: Record<string, unknown>): void;
  /** Make `funnel --bg …` fail with this output (Tailscale's own refusal, with its link). */
  failFunnel(message: string | null): void;
  /** Make `funnel … off` fail: every one, or only the one for this HTTPS port. */
  failOff(on: boolean | number): void;
  /** Make `funnel --bg …` change the configuration and then fail with this output (a command that timed out after tailscaled applied it). */
  failFunnelAfterApplying(message: string | null): void;
  /** Make `serve --bg …` fail with this output (a Linux user who is not Tailscale's operator: access denied). */
  /** `once`: the next one only, as when another program is changing the configuration. */
  failServe(message: string | null, once?: boolean): void;
  cleanup(): void;
}

export const SHIM_DNS = 'box.example.com';

/**
 * What only reads (its version, its status, Funnel's and serve's status) is
 * answered by the shell from the files beside it: src/ops/tailnet.ts gives
 * those calls 2.5 to 4 seconds, which a Node start on a machine at load 40 to
 * 80 can take, and "turn on" then answers 409, "Tailscale is not installed on
 * this machine" (HB-0855: a stand-in whose Node part starts 3 seconds late
 * gives that failure with a Node-only stand-in, and passes with this one).
 * What changes the configuration goes to Node (20 seconds).
 * An argument with a quote or a backslash goes to Node too, which logs it as
 * JSON; the shell's log line is the same JSON for the plain words it takes.
 */
const shellPart = (node: string) => `#!/bin/sh
d="\${0%/*}"
case "$*" in *'"'*|*'\\'*) exec '${node}' "$d/tailscale.cjs" "$@" ;; esac
log() { j=; for a in "$@"; do j="$j\${j:+,}\\"$a\\""; done; printf '[%s]\\n' "$j" >> "$d/calls.log"; }
case "$1" in
  --version) [ "$#" = 1 ] && { log "$@"; cat "$d/version" 2>/dev/null || echo 1.80.0; exit 0; } ;;
  status) log "$@"; cat "$d/status.json" 2>/dev/null || echo '{}'; exit 0 ;;
  serve) [ "$2" = status ] && [ "$3" = --json ] && { log "$@"; cat "$d/serve.json" 2>/dev/null || echo '{}'; exit 0; }
         [ "$2" = status ] && ! grep -q '"Web"' "$d/serve.json" 2>/dev/null && { log "$@"; echo 'No serve config'; exit 0; } ;;
  funnel) [ "$2" = status ] && { log "$@"; cat "$d/serve.json" 2>/dev/null || echo '{}'; exit 0; } ;;
esac
exec '${node}' "$d/tailscale.cjs" "$@"
`;

const SCRIPT = String.raw`const fs = require('fs'), path = require('path');
const dir = __dirname;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(args) + '\n');
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return d; } };
const write = (f, v) => fs.writeFileSync(path.join(dir, f), JSON.stringify(v));
if (args[0] === '--version') { console.log('1.80.0'); process.exit(0); }
if (args[0] === 'status') { console.log(JSON.stringify(read('status.json', {}))); process.exit(0); }
if (args[0] === 'serve' && args[1] === 'status' && args[2] === '--json') { console.log(JSON.stringify(read('serve.json', {}))); process.exit(0); }
// The text form, as Tailscale prints it: each address, then each path and where it goes.
if (args[0] === 'serve' && args[1] === 'status') {
  const cfg = read('serve.json', {});
  const lines = [];
  for (const [hp, web] of Object.entries(cfg.Web || {})) {
    const port = hp.split(':').pop();
    const tls = !(cfg.TCP && cfg.TCP[port] && cfg.TCP[port].HTTP);
    lines.push((tls ? 'https://' : 'http://') + hp.replace(/:443$/, '') + ((cfg.AllowFunnel || {})[hp] ? ' (Funnel on)' : ' (tailnet only)'));
    for (const [mount, h] of Object.entries((web || {}).Handlers || {})) lines.push('|-- ' + mount + ' proxy ' + h.Proxy);
    lines.push('');
  }
  console.log(lines.length ? lines.join('\n') : 'No serve config'); process.exit(0);
}
// serve --bg [--https=N | --http=N] [--set-path=P] <target>: one handler set, Funnel off on that port (as the CLI's applyFunnel(false)).
if (args[0] === 'serve' && args.includes('--bg')) {
  for (const f of ['fail-serve', 'fail-serve-once'].map((n) => path.join(dir, n))) if (fs.existsSync(f)) { console.error(fs.readFileSync(f, 'utf8')); if (f.endsWith('once')) fs.rmSync(f); process.exit(1); }
  const flag = (n) => (args.find((a) => a.startsWith('--' + n + '=')) || '').split('=')[1];
  const http = flag('http'), port = flag('https') || http || '443';
  const mount = flag('set-path') || '/';
  const dns = (read('status.json', {}).Self || {}).DNSName.replace(/\.$/, '');
  const hp = dns + ':' + port;
  const target = args[args.length - 1];
  const cfg = read('serve.json', {});
  cfg.TCP = { ...(cfg.TCP || {}), [port]: http ? { HTTP: true } : { HTTPS: true } };
  cfg.Web = { ...(cfg.Web || {}), [hp]: { Handlers: { ...(((cfg.Web || {})[hp] || {}).Handlers || {}), [mount]: target.startsWith('text:') ? { Text: target.slice(5) } : target.startsWith('/') ? { Path: target } : { Proxy: /^\d+$/.test(target) ? 'http://127.0.0.1:' + target : target } } } };
  if (cfg.AllowFunnel) delete cfg.AllowFunnel[hp];
  write('serve.json', cfg);
  console.log('Available within your tailnet:\nhttps://' + hp + mount);
  process.exit(0);
}
if (args[0] === 'funnel' && args[1] === 'status') { console.log(JSON.stringify(read('serve.json', {}))); process.exit(0); }
if (args[0] === 'funnel') {
  const https = (args.find((a) => a.startsWith('--https=') || a.startsWith('--tcp=')) || '--https=443').split('=')[1];
  const dns = (read('status.json', {}).Self || {}).DNSName.replace(/\.$/, '');
  const hp = dns + ':' + https;
  const cfg = read('serve.json', {});
  if (args.includes('off')) {
    if (fs.existsSync(path.join(dir, 'fail-off')) && ['1', https].includes(fs.readFileSync(path.join(dir, 'fail-off'), 'utf8'))) { fs.writeSync(2, 'error: access denied: serve config denied\n'); process.exit(1); }
    const mount = args.find(a => a.startsWith('--set-path='))?.slice('--set-path='.length);
    if (mount !== undefined) {
      if (cfg.TCP?.[https]?.HTTP && args.some(a => a.startsWith('--https='))) { console.error('wrong web mode'); process.exit(1); }
      const handlers = cfg.Web?.[hp]?.Handlers;
      if (!handlers?.[mount]) { console.error('handler does not exist'); process.exit(1); }
      delete handlers[mount];
      if (Object.keys(handlers).length) {
        if (fs.existsSync(path.join(dir, 'replace-sibling'))) handlers['/other'] = { Text: 'replacement' };
        if (fs.existsSync(path.join(dir, 'drop-tcp'))) delete cfg.TCP[https];
        if (fs.existsSync(path.join(dir, 'drop-publication'))) delete cfg.AllowFunnel[hp];
        write('serve.json', cfg); process.exit(0);
      }
    }
    if (cfg.AllowFunnel) delete cfg.AllowFunnel[hp];
    if (cfg.Web) delete cfg.Web[hp];
    if (cfg.TCP) delete cfg.TCP[https];
    write('serve.json', cfg); process.exit(0);
  }
  if (fs.existsSync(path.join(dir, 'fail-funnel'))) { console.error(fs.readFileSync(path.join(dir, 'fail-funnel'), 'utf8')); process.exit(1); }
  const target = args[args.length - 1];
  cfg.TCP = { ...(cfg.TCP || {}), [https]: { HTTPS: true } };
  // The port's other paths stay (as the CLI's SetWebHandler), and are on the internet with it: Funnel is let in per host:port.
  cfg.Web = { ...(cfg.Web || {}), [hp]: { Handlers: { ...(((cfg.Web || {})[hp] || {}).Handlers || {}), '/': { Proxy: target } } } };
  cfg.AllowFunnel = { ...(cfg.AllowFunnel || {}), [hp]: true };
  write('serve.json', cfg);
  if (fs.existsSync(path.join(dir, 'fail-funnel-after'))) { console.error(fs.readFileSync(path.join(dir, 'fail-funnel-after'), 'utf8')); process.exit(1); }
  console.log('Available on the internet:\nhttps://' + hp + '/');
  process.exit(0);
}
console.error('shim: unexpected ' + args.join(' ')); process.exit(2);
`;

export function tailscaleShim(): Shim {
  const dir = mkdtempSync(join(tmpdir(), 'hb-tailscale-shim-'));
  const bin = join(dir, 'tailscale');
  writeFileSync(bin, shellPart(process.execPath));
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, 'tailscale.cjs'), SCRIPT);
  const status = {
    BackendState: 'Running',
    Self: { DNSName: `${SHIM_DNS}.`, TailscaleIPs: ['100.64.0.1'], CapMap: { funnel: null, 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000': null } },
    CurrentTailnet: { MagicDNSEnabled: true, MagicDNSSuffix: 'example.com' },
    CertDomains: [SHIM_DNS],
  };
  writeFileSync(join(dir, 'status.json'), JSON.stringify(status));
  writeFileSync(join(dir, 'serve.json'), '{}');
  const read = <T>(f: string, d: T): T => { try { return JSON.parse(readFileSync(join(dir, f), 'utf8')) as T; } catch { return d; } };
  return {
    dir, bin,
    calls: () => (existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []),
    config: () => read('serve.json', {}),
    setConfig: (cfg) => writeFileSync(join(dir, 'serve.json'), JSON.stringify(cfg)),
    setStatus: (patch) => writeFileSync(join(dir, 'status.json'), JSON.stringify({ ...read('status.json', {}), ...patch })),
    failFunnel: (message) => { if (message === null) rmSync(join(dir, 'fail-funnel'), { force: true }); else writeFileSync(join(dir, 'fail-funnel'), message); },
    failOff: (on) => { if (on !== false) writeFileSync(join(dir, 'fail-off'), on === true ? '1' : String(on)); else rmSync(join(dir, 'fail-off'), { force: true }); },
    failFunnelAfterApplying: (message) => { if (message === null) rmSync(join(dir, 'fail-funnel-after'), { force: true }); else writeFileSync(join(dir, 'fail-funnel-after'), message); },
    failServe: (message, once) => { if (message === null) rmSync(join(dir, 'fail-serve'), { force: true }); else writeFileSync(join(dir, once ? 'fail-serve-once' : 'fail-serve'), message); },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
