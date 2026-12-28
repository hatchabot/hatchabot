import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { hostname, homedir, userInfo } from 'node:os';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { CRED_KEY, looksLikeCode, maskKeyMaterial, OTHER_QUOTED, maskKnownValues, quotedFieldMasker, redactSecrets } from '../../domain/redact.js';
import { regexpEscape } from '../../domain/regexpEscape.js';
import { underWay } from '../../util/queues.js';
import { ARCHITECTURE_MAP, PLAYBOOK, mapAreas, playbookAreas, playbookParts, playbookStamp } from './playbook.js';
import { entryChunks, headingLevels } from './headings.mjs';

export { PLAYBOOK };

/**
 * "Report a problem" (docs/field-reports.md): the manager agent — or the
 * person, from ⚙ — writes what happened and, when it can, a diagnosis and a
 * patch against the release installed here; Hatchabot adds the facts (version,
 * doctor, recent failures, an agent's log tail), strips what must not be
 * public, and keeps it as a private draft. Only the person sends it: a GitHub
 * issue they open themselves, pre-filled, or a file. Nothing here posts.
 */

export const REPORT_SLUG = 'hatchabot/hatchabot';
export const REPORT_FORMAT = 'hatchabot-report v1';

/**
 * What makes a home machine identifiable, for a PUBLIC issue: on top of redactSecrets.
 * `names` (agents' names and slugs), `people`, `ids`, `users`, `hosts` (machine names,
 * the addresses it is reached at), `paths` (folders outside home, as the backup one)
 * and `secrets` (known credential values) are what the app knows is private: the
 * patterns alone let an agent's name in a log line through (security audit,
 * 2026-10-09). Held for one call, never stored or logged.
 */
export interface PublicRedactContext {
  home?: string; user?: string; host?: string;
  names?: Iterable<string>; hosts?: Iterable<string>; paths?: Iterable<string>; secrets?: Iterable<string>;
  /** User names other than this machine's: the ones in the runners' addresses, and account usernames. */
  users?: Iterable<string>;
  /** People's names (members, accounts): each part of one is masked too, not only the whole. */
  people?: Iterable<string>;
  /** A chat app's user ids: a number means nothing to a pattern, so only this list can catch one. */
  ids?: Iterable<string>;
}

/**
 * What a runner's address gives away: `ssh://someone@studio-laptop:22` has a
 * user and a host; the first label of a longer name is how people often write
 * it; and a literal IP is masked as one anyway.
 */
export function endpointIdentity(dockerHost: unknown): { user?: string; hosts: string[] } {
  const raw = String(dockerHost ?? '').trim();
  let user: string | undefined, host = '';
  try { const u = new URL(raw); user = u.username || undefined; host = u.hostname; } catch { /* read below */ }
  // Not an address the URL parser takes, or one with no host for it (mybox:2375): still masked, by its shape.
  // After the scheme, or none: tcp://:2375 has no host, and "tcp" is not one.
  if (!host) {
    const m = /^(?:([^@/\s]+)@)?([^:/\s[\]@]+)/.exec(raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''));
    if (m && !/^unix(?::|$)/i.test(raw)) { user ??= m[1]; host = m[2]!; }
  }
  // A malformed %-escape in the user threw here, and every report route answered 500 until the row went (HB-0405).
  if (user) { try { user = decodeURIComponent(user); } catch { /* masked as written */ } }
  const named = user ? { user } : {};
  if (!host || host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) return { hosts: [], ...named };
  return { hosts: [...new Set([host, host.split('.')[0]!])], ...named };
}

export function localContext(): PublicRedactContext {
  let user: string | undefined;
  try { user = userInfo().username; } catch { /* no passwd entry */ }
  return { home: homedir(), user, host: hostname() };
}

const isPrivateV4 = (a: number, b: number) =>
  a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
/**
 * A private IPv6 address: unique local (fc00::/7, a tailnet's fd7a:…), link-
 * or site-local (fe80::/9), loopback, or a private IPv4 mapped (::ffff:10.0.0.7).
 * Only IPv4 was masked, so a runner's fd00:… address went public (#211).
 * Judged on its eight groups, not its spelling: 0:0::ffff:c0a8:102 is
 * ::ffff:192.168.1.2 too, and went public (HB-0365).
 */
const isPrivateV6 = (addr: string) => {
  const ip = addr.replace(/%.*$/, '');
  if (!isIPv6(ip)) return false;
  const g = v6Groups(ip);
  if (!g) return false;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPrivateV4(g[6]! >> 8, g[6]! & 0xff);
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;
  return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xff80) === 0xfe80;
};
/** A valid IPv6 address (isIPv6) as its eight 16-bit groups: `::` filled in, a dotted IPv4 tail as two groups. */
function v6Groups(ip: string): number[] | undefined {
  let s = ip.toLowerCase();
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    s = `${s.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split('::');
  const part = (h: string) => (h ? h.split(':').map((x) => parseInt(x, 16)) : []);
  const head = part(halves[0]!);
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const tail = part(halves[1]!);
  const fill = 8 - head.length - tail.length;
  return halves.length === 2 && fill >= 0 ? [...head, ...Array<number>(fill).fill(0), ...tail] : undefined;
}
/**
 * The masks are {path}, not <path>: outside a code fence GitHub's markdown takes
 * <path> for an HTML tag and drops it, so "open <path> failed" read "open failed".
 * A draft kept before this, masked again as it leaves, moves to the new form.
 */
const OLD_MASK = /<(path|user|host|email|name|ip|private-ip|tailnet-host|bot)>/g;
// Never masked as a private name: the manager's own names, and the words the masks and headings are made of.
const NOT_PRIVATE = /^(hatchabot([ -](agent|manager))?|private-ip|tailnet-host)$/i;
/**
 * Words that say nothing about whose machine it is, and are all over a report.
 * A runner reached as user docker at a host named runner made every "docker" and
 * "runner" a masked word, and "rebuild on ubuntu fails" came out as "{user}
 * rebuild on {user} fails"; the person's edit couldn't bring them back.
 */
const GENERIC_WORDS = new Set(`
  root admin administrator sudo docker dockerd podman containerd ubuntu debian centos fedora alpine rocky alma arch amazon suse
  linux unix macos mac macbook windows raspberrypi raspberry pi git github gitlab server servers node nodes runner runners
  host hosts hostname localhost local user users username name names email path ip id code phone bot agent agents hatchabot openclaw
  manager machine computer laptop desktop workstation vm box nas gateway router default guest test tester demo example owner member
  ops dev deploy deployer ansible vagrant core opc ec2-user www-data nobody daemon system service services worker build ci runtime
  app apps web api private public tailnet the and van von der den del della dos das mrs miss family team group home house household key
  telegram whatsapp discord slack imessage gmail google icloud outlook hotmail yahoo ssh tcp http https
`.trim().split(/\s+/));
const isGeneric = (w: string) => NOT_PRIVATE.test(w) || GENERIC_WORDS.has(w.toLowerCase());
/**
 * A part of a person's name that is really an everyday word is masked only as it is
 * written in the name: "Will", never "it will fail". Words a log or a sentence uses in
 * lowercase with no person meant. A first or last name that only happens to be a word
 * as well (bob, taylor, reed) is not here: alone it goes in any case.
 */
const EVERYDAY_NAMES = new Set(`
  will mark bill rose grace may june april august hope faith joy dawn art max jack frank chase hunter page penny
  summer autumn winter spring sky rain star sunny young white black brown green gray grey king long short hill wood woods stone rice
  baker cook hall bell fox wolf bird river rivers lake field fields park parks price rich love day best good bright moon sun snow
  west east north south case cash rock lane major guy clay amber ruby olive crystal justice little small pool book link list note garden
`.trim().split(/\s+/));
/**
 * Words that name a room, a device or a kind of thing, never a first or last name.
 * Used with the words a sentence is made of (below) for a part alone, and on their own
 * to tell a default name (Living Room, Kitchen Laptop) from a person's: the only kind of
 * whole name that goes only as written.
 */
const EVERYDAY_WORDS = new Set(`
  living room rooms kitchen bedroom bathroom dining lounge garage basement attic office school work study yard lab main new old big
  first last next back front side top bottom left right up down one two three mom mum dad grandma grandpa nana papa baby sister brother
  son daughter wife husband friend friends neighbor neighbour chat account accounts pages books notes shared everyone do
`.trim().split(/\s+/));
const isEveryday = (w: string) => {
  const x = w.toLowerCase();
  return EVERYDAY_NAMES.has(x) || EVERYDAY_WORDS.has(x) || SENTENCE_WORDS.has(x) || LOG_WORDS.has(x) || NAME_JOINS.has(x) || TITLE_JOINS.has(x);
};
// In the list of generic words because of what else they are (a distro, a brand, a particle), but someone can be called them.
const GENERIC_BUT_A_NAME = new Set('alma rocky arch amazon mac box van von der den del della dos das miss mrs'.split(' '));
/** No part of this says it is a person: "Telegram User", "Chat Group", "To Do", "Living Room". */
const isDefaultName = (parts: readonly string[]) => parts.every((p) => {
  const x = p.toLowerCase();
  return EVERYDAY_WORDS.has(x) || NAME_JOINS.has(x) || TITLE_JOINS.has(x) || (isGeneric(p) && !GENERIC_BUT_A_NAME.has(x));
});
// Scripts written without spaces between words: no word boundary to look for, so a name there is found inside the text.
const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

// What a name is made of, in any script. \w is ASCII: a path was cut at its first "ü" or "И", and the rest went public.
const LETTERS = String.raw`\p{L}\p{M}\p{N}`;

/** Words that make a path look like someone's life, in the folders below where they are not expected. In code, "private" and "personal" say nothing. */
const LIFE_WORDS = 'family|tax|taxes|photos?|pictures|documents|medical|bank|banking|finances?|passports?|wedding|kids';
const LIFE_WORD = new RegExp(`(?:^|[/._-])(?:${LIFE_WORDS}|personal|private)(?:$|[/._-])`, 'i');
const LIFE_WORD_IN_CODE = new RegExp(`(?:^|[/._-])(?:${LIFE_WORDS})(?:$|[/._-])`, 'i');
const PERSONAL_FILE = /\.(?:pdf|jpe?g|heic|docx?|xlsx?|pptx?|odt|ods|mov|mp[34])$/i;
// Capitals say a folder is someone's, except in a name every project has, or a source file in a folder of code.
const WELL_KNOWN_FILE = /(?:^|\/)(?:README|LICEN[CS]E|NOTICE|CHANGELOG|CONTRIBUTING|AUTHORS|COPYING|INSTALL|SECURITY|Dockerfile|Makefile|Procfile|Gemfile|Rakefile|Jenkinsfile|Vagrantfile)(?:\.[a-z]+)?$/;
const CODE_FILE = /(?:^|\/)[\w.-]+\.(?:[cm]?[jt]sx?|json|map|py|rb|go|rs|java|cc|cpp|hpp|[ch]|sh|wasm|node|lock|ya?ml|toml|css|html?|sql)$/;
/** `code`: a folder that holds code (this app, /app/), where a package's own folders and a source file's capitals mean nothing. */
function looksPersonal(p: string, code = false): boolean {
  // Not a JSON string's \n read as U+0012 (maskJsonStrings): /bin/sh\ntrap stays as it did.
  if (/[^\x11-\x15\x21-\x7e]|'/.test(p)) return true;
  const own = code ? p.split(/(?:^|\/)node_modules\//)[0]! : p;
  if ((code ? LIFE_WORD_IN_CODE : LIFE_WORD).test(own) || PERSONAL_FILE.test(p)) return true;
  const named = own.replace(WELL_KNOWN_FILE, '');
  return /[A-Z]/.test(code ? named.replace(CODE_FILE, '') : named);
}

/**
 * Absolute paths that say nothing about whose machine it is, and are what a fix
 * needs: programs and libraries (a stack trace's /usr/lib/…), a device a patch
 * names, /var/run/docker.sock, Docker's own folders, API routes. Named folder by
 * folder, not by top level: /etc/letsencrypt/live/<their domain>/…,
 * /dev/disk/by-label/<their label> and /var/lib/docker/volumes/<their volume>/…
 * say who it is. Every other path is masked whole: /srv/family-name/…, another
 * user's /home/someone/… (HB-0405).
 *
 * Only the folder is known, so what follows it is judged too: /etc/ssl/certs/<their
 * domain>.pem shows as /etc/ssl/certs/{path}. By what the folder holds:
 *  - `code`: programs and libraries, stays unless it is plainly no code: another
 *    script, a word of someone's life, a PDF or a photo, a capital in a folder's name
 *    or in a file's that is no source file, except inside a package's own folder;
 *  - `mixed`: the same, where capitals are usual (a Mac's frameworks, fonts);
 *  - `route`: an API route, whose ids can have capitals: only the first name below it is held to that;
 *  - `plain`: the system's own files, which are in lowercase;
 *  - `app`: an app's own folder, as /app/ below;
 *  - a pattern: what the folder is known to hold, and nothing else. A person names
 *    things here (/etc/sudoers.d/<them>, a registry's address), and no word tells it.
 * Where a mask starts is stable: the mask itself is never a known name.
 */
type SystemTail = 'code' | 'mixed' | 'route' | 'plain' | 'app' | RegExp;
const NOTHING = /(?!)/;
const SYSTEM_UNIT = String.raw`(?:hatchabot|agentclaw|docker|containerd|ssh|sshd|ollama|tailscaled|nvidia|getty|multi-user|default|network|systemd|snap|cloud|apt|unattended)[\w@.:-]*`;
const MAC_PLIST = /^\/(?:com\.(?:apple|docker|hatchabot|agentclaw|openclaw|tailscale|ollama|github|google)|org\.nix|homebrew|hatchabot|io\.tailscale)[\w.-]*$/;
const MAC_LOGS = /^\/(?:DiagnosticReports|CrashReporter|Homebrew|Docker[\w.-]*|com\.(?:apple|docker)[\w.-]*|hatchabot[\w.-]*|openclaw[\w.-]*)(?:\/[^\s']*)?$/;
const SYSTEM_FOLDERS = ([
  // A container's or another process's view of the whole machine: nothing below it says what it holds.
  [String.raw`proc/(?:\d+|self|thread-self)/(?:root|cwd)`, NOTHING],
  [String.raw`var/lib/docker/overlay2/[^/]+/(?:merged|diff|work)`, NOTHING],
  [String.raw`etc/docker/certs\.d`, NOTHING],
  [String.raw`etc/ssl/certs`, /^\/(?:ca-certificates\.crt|ca-bundle(?:\.trust)?\.crt|ssl-cert-snakeoil\.pem)$/],
  [String.raw`etc/ssl/private`, /^\/ssl-cert-snakeoil\.key$/],
  [String.raw`etc/ssl`, /^\/(?:openssl\.cnf|cert\.pem)$/],
  [String.raw`etc/docker`, /^\/(?:daemon\.json|key\.json|seccomp[\w.-]*\.json)$/],
  [String.raw`etc/ssh`, /^\/(?:sshd?_config(?:\.d(?:\/\d\d-[a-z0-9-]+\.conf)?)?|ssh_host_(?:rsa|ecdsa|ed25519|dsa)_key(?:\.pub)?|moduli|ssh_known_hosts)$/],
  [String.raw`etc/systemd/system`, new RegExp(String.raw`^/${SYSTEM_UNIT}(?:/(?:${SYSTEM_UNIT}|override\.conf|\d\d-[\w.-]+\.conf))?$`)],
  [String.raw`etc/systemd`, /^\/(?:user|network|[a-z]+\.conf)$/],
  [String.raw`etc/default`, /^\/(?:docker|grub|locale|keyboard|ssh|useradd|cron|ufw|motd-news|apport|nvidia[\w-]*)$/],
  [String.raw`etc/sudoers\.d`, /^\/(?:README|\d\d-[a-z0-9-]+|hatchabot|docker)$/],
  [String.raw`etc/(?:apt|ca-certificates|cron\.\w+|containerd|logrotate\.d|pam\.d|profile\.d|security|sysctl\.d|udev|alternatives)`, 'plain'],
  [String.raw`etc/(?:hosts|hostname|passwd|group|shadow|gshadow|sudoers|fstab|mtab|os-release|lsb-release|resolv\.conf|nsswitch\.conf|timezone|localtime|environment|crontab|profile|machine-id|subuid|subgid)$`, NOTHING],
  [String.raw`usr/share/(?:zoneinfo|locale|i18n|icons|fonts|perl5?|python3?|git-core|bash-completion|zsh|dbus-1|applications|mime|terminfo|X11|misc|java|vim)`, 'mixed'],
  [String.raw`usr/share/(?:doc|man|info|ca-certificates|nginx|nodejs|node|npm|openclaw|hatchabot|docker|containerd|nvidia|tailscale|ollama)`, 'code'],
  [String.raw`usr/share`, NOTHING],
  [String.raw`usr/src/app`, 'app'],
  [String.raw`run/user/\d+`, /^\/(?:docker(?:\.sock|\.pid)?|bus|(?:containerd|systemd|podman|gnupg|pulse|keyring)(?:\/[\w.-]+)*)$/],
  [String.raw`run/systemd`, /^\/(?!(?:users|sessions?)\/\D)[a-z0-9_.@:/-]+$/],
  [String.raw`run/(?:docker|containerd)`, 'plain'],
  [String.raw`var/run`, /^\/(?:docker(?:\.sock|\.pid)?|(?:docker|containerd|systemd|secrets\/kubernetes\.io)\/[\w./-]+|containerd|sshd\.pid|crond?\.pid|utmp|nvidia[\w./-]*)$/],
  [String.raw`var/lib/docker/(?:overlay2|containers|image|network|plugins|tmp|buildkit|runtimes|swarm)`, 'plain'],
  [String.raw`dev/(?:null|zero|full|random|urandom|tty\w*|console|ptmx|stdin|stdout|stderr|shm|pts|fd|net|kvm|fuse|dri|loop\d+|sd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|nvme\w*|mmcblk\w*|nvidia\w*)`, 'plain'],
  [String.raw`Library/(?:LaunchDaemons|LaunchAgents|Preferences)`, MAC_PLIST],
  [String.raw`Library/(?:Logs|Caches)`, MAC_LOGS],
  [String.raw`Library/(?:Frameworks|Developer|Apple)|Applications/[^/\s]+\.app|opt/homebrew`, 'mixed'],
  [String.raw`v\d+(?:\.\d+)*|api`, 'route'],
  [String.raw`bin|sbin|lib|lib64|nix/store|usr/(?:bin|sbin|lib|lib64|libexec|include)|usr/local/(?:bin|sbin|lib|lib64|libexec|include)`, 'code'],
  [String.raw`proc|sys`, 'plain'],
  [String.raw`join/\{code\}$`, NOTHING],
] as ReadonlyArray<readonly [string, SystemTail]>).map(([folder, tail]) => [new RegExp(`^/(?:${folder})(?=/|$)`), tail] as const);

// In a package's own folder its capitals are its own: /usr/lib/python3/dist-packages/PIL/x.
const PACKAGE_FOLDER = /^(?:node_modules|dist-packages|site-packages|vendor|gems)$/;
const LIBRARY_NAME = /\.(?:so(?:\.\d+)*|a|o|ko|dylib|jar|class|pyc|pm)$/;
/** How much of a path in a system folder stays: all of it, or up to where its tail stops being known. */
function systemKeep(p: string, rootLen: number, tail: SystemTail): number {
  let keep = p.length;
  const rest = p.slice(rootLen);
  if (rest.length > 1) {
    if (tail instanceof RegExp) { if (!tail.test(rest)) keep = rootLen + 1; }
    else if (tail === 'app') { if (looksPersonal(rest, true)) keep = rootLen + 1; }
    else {
      let at = rootLen + 1, first = true, inPackage = false;
      const names = rest.slice(1).split('/');
      for (const [i, name] of names.entries()) {
        const asCode = tail === 'code' && !inPackage && /[A-Z]/.test(name) && (i < names.length - 1 || !(CODE_FILE.test(name) || LIBRARY_NAME.test(name) || WELL_KNOWN_FILE.test(name)));
        const bad = name.includes('{path}') || /[^\x11-\x15\x21-\x7e]|'/.test(name) || PERSONAL_FILE.test(name)
          || (tail === 'plain' ? /[A-Z]/.test(name) || LIFE_WORD.test(name) : LIFE_WORD_IN_CODE.test(name) || asCode || (tail === 'route' && first && /^[A-Z]/.test(name)));
        if (bad) { keep = at; break; }
        at += name.length + 1;
        first = false;
        inPackage ||= PACKAGE_FOLDER.test(name);
      }
    }
  }
  // Someone's home inside a system folder, however it got there: /proc/1/root/home/…, a layer's merged/home/….
  const home = p.search(/\/(?:home|Users)\//);
  return home >= 0 ? Math.min(keep, home + 1) : keep;
}

const APP_FOLDER = /^~\/(?:hatchabot|agentclaw)(?:-(?:(data|backups?)|prod|wt|bundle|logs))?(?=\/|$)/;
// The real data of the app's data and backup folders: what a report can name there is one plain name, or a file of the app's own.
const DATA_TAIL = /^\/(?:[a-z0-9_-]+|[a-z0-9_.-]+\.(?:sqlite3?|db|log|json|sock|pid|lock))$/;
// In ~/.ssh a key's name is often the person's or the machine's (~/.ssh/pat-at-work.pem, id_pat_smith): only ssh's own names stay.
const SSH_FILE = /^~\/\.ssh(?:\/(?:config|known_hosts(?:\.old)?|authorized_keys|environment|rc|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?))?\/?$/;

/**
 * What of a path stays, and how sure that is: `kept` "system" names nothing of
 * the person's; "soft" is a folder that holds code or scratch files, which stays
 * only while nothing in it looks personal. A word after a space is taken into a
 * soft path when it reads as more of one. Not kept: masked, after `folder` when
 * the start of it is a folder that names nothing, or whole.
 */
/**
 * Where a path's trailing glob starts (`*`, `**`, `.*`), or its length: a glob that ends its word goes with the path
 * (HB-2004), but the path is judged without it, as PERSONAL_FILE and the kept folders read a name's end
 * (`/tmp/scan.pdf*` is a personal file's), and the glob is shown after the mask (`{path}*`). An index walk.
 */
function globStart(p: string): number {
  let globAt = p.length;
  while (globAt > 0 && p[globAt - 1] === '*') globAt--;
  if (globAt < p.length && globAt > 0 && p[globAt - 1] === '.') globAt--;
  return globAt;
}
function judgePath(path: string): { kept?: 'system' | 'soft'; folder?: string } {
  const p = path.slice(0, globStart(path));
  if (/(?:^|\/)(?:\.|%2e){2}(?:\/|$)/i.test(p)) return {}; // /usr/lib/../../srv/Smith and /usr/lib/.%2e/srv/Smith are not in /usr/lib
  if (p.startsWith('~/')) {
    const app = APP_FOLDER.exec(p);
    if (app) {
      const tail = p.slice(app[0].length);
      const fine = tail.length <= 1 || (app[1] ? DATA_TAIL.test(tail) : !looksPersonal(tail, true));
      return fine ? { kept: 'soft' } : { folder: `${app[0]}/` };
    }
    if (p.startsWith('~/.ssh') && !SSH_FILE.test(p)) return {};
    return p.startsWith('~/.') && !looksPersonal(p) ? { kept: 'soft' } : {};
  }
  for (const [folder, tail] of SYSTEM_FOLDERS) {
    const m = folder.exec(p);
    if (!m) continue;
    const keep = systemKeep(p, m[0].length, tail);
    return keep >= p.length ? { kept: 'system' } : { folder: p.slice(0, keep) };
  }
  if (p.startsWith('/app/')) return looksPersonal(p.slice(5), true) ? {} : { kept: 'soft' };
  return (p.startsWith('/tmp/') || p.startsWith('/home/node/')) && !looksPersonal(p) ? { kept: 'soft' } : {};
}

// Where a path starts: a scheme that introduces one, a home folder however it is written, a setting that holds a
// folder ($PWD/…, %APPDATA%\…), a Windows drive, share or device, //nas/…, or one slash and a name. Not inside a word,
// a relative path or a URL (the // of https://). After a machine's mask it can start, with or without a port or the rest of its
// name: https://{host}.example.org:8443/Family/Taxes and http://{name}:8080/Family/Taxes were a machine of theirs, and so is what is on it.
// And right after a one-letter option (-v/srv/x, -v$PWD/x, -v~/x, -vD:\x, -I\\nas\x, -I\\a\share: a host of one character
// with a share after it), and in an editor's link (vscode://file/…).
// A file URL's drive is its lead, so the path is read past its colon (file:///C:/Smith Family, HB-1997), with one slash
// (file:/C:/…) or a host before it too (file://localhost/C:/…, whose drive stayed after the mask). A scheme is one in
// any case (RFC 3986): File:///C:/Smith and SMB://nas/Smith were no paths, and the names after them stayed (HB-2021).
// A JSON writer's escaped slash starts one too, before a name and where a string or a word starts: "\/srv\/Smith\/x.pdf",
// "\\\/srv…" a level down (HB-0499). Not where a regex has one, after ^ ( : = ' or a slash: /^\/dev\/x/, (?:\/x), /\/+$/.
const SLASH_NAME = String.raw`/(?=[${LETTERS}_.@%+~-]|[^\x00-\x7f])`;
/** A scheme's letters in either case: `smb|s3` is `[Ss][Mm][Bb]|[Ss]3`. */
const anyCase = (schemes: string) => schemes.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
const FILE_SCHEME = anyCase('file');
const REMOTE_SCHEMES = anyCase('file|smb|nfs|afp|cifs|sftp|ftps?|s3|gs|az|abfss?|wasbs?|hdfs|scp|rsync|davs?|webdavs?');
// What is between a file URL's scheme and its drive: one slash, two or three, or two and a host (file://localhost/C:).
const FILE_DRIVE = String.raw`:(?:\/\/[^\s/\\:"'\x60<>]+\/|\/{1,3})`;
const DRIVE_LEAD = new RegExp(String.raw`^(?:file${FILE_DRIVE})?[A-Za-z]:$`, 'i');
const FILE_DRIVE_LEAD = new RegExp(String.raw`^file${FILE_DRIVE}[A-Za-z]:$`, 'i');
const SETTING_LEAD = String.raw`\$[A-Z_][A-Z0-9_]*(?=/)|\$\{[A-Z_][A-Z0-9_]*\}(?=/)|\$HOME(?=\\)|\$\{HOME\}(?=\\)|~(?=[/\\])`;
const PATH_START = new RegExp(String.raw`(?<![${LETTERS}_.~/\\-])(?:${FILE_SCHEME}${FILE_DRIVE}[A-Za-z]:(?=[\\/])|(?:${FILE_SCHEME}|${anyCase('unix')})://(?=/)|(?:${REMOTE_SCHEMES})://(?=[^\s/])|~[${LETTERS}_.-]*(?=/)|${SETTING_LEAD}|\$env:[A-Za-z_][A-Za-z0-9_]*(?=[\\/])|%[A-Za-z_][A-Za-z0-9_]*%(?=[\\/])|[A-Za-z]:(?=[\\/])|\\\\[?.]\\(?:[A-Za-z]:)?(?=\S)|\\\\(?=[${LETTERS}_]{2})|\\(?:[Uu]sers|[Hh]ome|Documents and Settings|Device)(?=\\)|(?<!:)//(?=[${LETTERS}_])|${SLASH_NAME})|(?<=^|[\s"])\\+\/(?=[${LETTERS}_~]|\.[${LETTERS}_]|[^\x00-\x7f])|(?=\/)(?<=\{(?:host|tailnet-host|ip|private-ip|name|user)\}(?:\.[\w.-]+)?\]?(?::\d{1,5})?|(?:vscode|vscode-insiders|cursor)://file|(?<![\w-])-[A-Za-z])${SLASH_NAME}|(?<=(?<![\w-])-[A-Za-z])(?:${SETTING_LEAD}|[A-Za-z]:(?=[\\/])|\\\\(?=[${LETTERS}_]{2}|[${LETTERS}_0-9]\\[${LETTERS}_]))`, 'gu');
// Where PATH_START would start a path at exactly this place, for the value after a credential's name.
const PATH_START_AT = new RegExp(PATH_START.source, 'uy');
// An escaped-slash path's separator (\/srv\/x): a slash, as a POSIX path's, but its run cannot read a shell's escaped
// ; | < >, so no escaped separator joins it (escapeJoins).
const ESCAPED_SEP = /\//;
// A path runs on until something that can't be in one: naming what may be in it missed a ’ or an emoji, and the rest
// went public. What ends one in a sentence is cut off after (trimEnd). A : goes on only before a letter or a port and a folder, not :12:3 or :/mnt.
// A , is more of a path, whatever follows it (/srv/archive,owner=Roe/x.pdf): a mount's list is read as one (maskMountSources).
const POSIX_RUN = /(?:\\ |[^\s"`<>|;*:\\]+|\\|:(?=[\p{L}_]|\d+\/))+/uy;
const WINDOWS_RUN = /[^\s"`<>|;*:]+/uy;
// An escaped path: its slashes are \/ (\\\/ a level down), and a \u escape is a letter of a name; any other backslash
// ends it (\", \n), and so does a plain slash, which a writer that escapes them never leaves (a regex's /\/x\/y/).
const ESCAPED_RUN = /(?:\\+\/|\\u[0-9A-Fa-f]{4}|[^\s"`<>|;*:\\/]+|:(?=[\p{L}_]|\d+\\*\/))+/uy;
const ESCAPED_SLASH = /\\+\//g;
const ESCAPED_LEAD = /^\\+\/$/;
const FILE_END = new RegExp(String.raw`\.(?=[${LETTERS}]*\p{L})[${LETTERS}]{2,8}$`, 'u');
// Kept folders that hold libraries and data, where a folder can have a space in it and a word after one can be more of it:
// /opt/homebrew/Cellar/Jane Roe/x. Not bin or a route: `/usr/bin/docker pull a/b` and `POST /v1/x from y/z` are a command and a route.
const FOLDER_WITH_SPACES = /^\/(?:usr\/(?:local\/)?(?:lib|lib64|libexec|include|share)|lib|lib64|opt\/homebrew|Library|Applications|nix\/store)\/./;
const LIBRARY_FILE = /\.(?:[a-z][a-z0-9]{0,7}|so(?:\.\d+)*)$/;
const NAME_LIKE = new RegExp(String.raw`^(?:\(?\p{Lu}|\(?\p{Lo}|\(?\d+\)?$|[^\s]*[^\x00-\x7f])`, 'u');
const FOLDER_ABBREVIATION = /(?:^|[/\\\s])(?:St|Mt|Ft|Mr|Mrs|Ms|Dr|Jr|Sr|Inc|Ltd|Co)\.$/;
/** Where a run of path characters really ends: what ends a sentence or closes a bracket opened before the path stays outside the mask. */
function trimEnd(text: string, start: number, end: number): number {
  const open: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  const depth: Record<string, number> = {};
  for (let i = start; i < end; i++) {
    const c = text[i]!;
    if (c === '(' || c === '[' || c === '{') depth[c] = (depth[c] ?? 0) + 1;
    else if (open[c]) depth[open[c]!] = (depth[open[c]!] ?? 0) - 1;
  }
  let e = end;
  while (e > start) {
    const c = text[e - 1]!;
    if (".,'&=?#!:+~-".includes(c) || (c > '\x7f' && /[\p{P}\p{S}]/u.test(c))) { e--; continue; }
    if (!open[c] || (depth[open[c]!] ?? 0) >= 0) break;
    depth[open[c]!]!++;
    e--;
  }
  return e;
}
/** Words of a sentence, not of a folder: a path ends before one written in lowercase, and a run of capitalized ones stops growing at one. */
const SENTENCE_WORDS = new Set(`
  is are was were be been being am do does did done has have had having can cannot could would should shall must might may will wont
  not no nor but if then than else when while where which who whom whose what why how because since until unless although though so as
  this that these those it its there here they them their we our you your he she his her him i
  with without from by into onto over under after before during about against between through to in on at for or a an
  see try tried retry check checked read reading reads write writing writes wrote open opening opened opens close closing closed
  run running ran runs start starting started stop stopping stopped load loading loaded loads exit exited exits exist exists found missing
  refused invalid unable went wrong something nothing anything everything please again still also only just now more most some any all
  each every both other others another got get gets getting set sets use used uses using need needs needed want wants make makes made
  take takes took give gives gave go goes going come comes came ok okay yes file files folder directory path line lines status code
  message reason result response output input
`.trim().split(/\s+/));
/** A log's own words end a path in any case: /srv/app/x.log ERROR …. */
const LOG_WORDS = new Set('error errors err warn warning warnings info debug trace fatal critical notice fail failed failure panic severe exception denied'.split(' '));
/** Small words inside a folder's name (Smith and Jones, Lord of the Rings): they neither end a run of names nor make one. */
const NAME_JOINS = new Set('and of the de del van von'.split(' '));
const TITLE_JOINS = new Set('for in on at to or a an'.split(' '));
/** `Status: 500` after a path: a label, not the end of the folder's name, which `Jones: denied` can be. */
const LABEL_WORDS = new Set('status error code message reason cause details detail path file line result response exit warning hint note info type name time host port stack output input expected actual got version'.split(' '));
const ENDS_IN_FILE = /\.[a-z][a-z0-9]{0,7}$/;
/**
 * How a log's message after a file's name starts (HB-2004): a known error phrase, not any word a sentence uses. When
 * any common word started one, a folder named in lowercase words after the colon (`/srv/x.zip: the roe family
 * photos.zip`) read as a message and stayed. A word that says what went wrong on its own, or one that does with the
 * word after it (`no such`, `not found`, `line 3:`), or a whole phrase after an article (`is a directory`, `not a
 * regular file`): `is a` alone is how a folder's name can go on (`x.zip: is a family album.pdf`).
 *
 * Only words main started a message with before wave 6 (HB-2021): wave 6's `expected`, `undefined`, `killed`, `stale`,
 * `access denied` and the rest showed a folder main masked (`/srv/Archive.zip: expected smith photos.zip`), and so did
 * an extension in capitals (`/srv/Archive.ZIP: failed smith photos.zip`): the file's name before a message ends in
 * lowercase (ENDS_IN_FILE), everywhere. A field named for a message has no rule of its own (review of stream S81).
 */
const ERROR_WORDS = new Set([...LOG_WORDS, ...`
  permission cannot can't couldn't unable invalid unexpected unknown unsupported corrupt corrupted truncated timeout
  refused missing broken bad empty locked busy doesn't isn't wasn't won't syntax`.trim().split(/\s+/)]);
const ERROR_PAIRS = new Map(Object.entries({
  no: 'such space permission access route match matching valid longer data file directory entry',
  not: 'found a an permitted allowed supported readable writable executable empty enough recognized valid open',
  is: 'a an not missing empty locked busy invalid too already read-only', are: 'not missing',
  does: 'not', did: 'not', could: 'not', can: 'not', was: 'not', has: 'no', will: 'not',
  file: 'exists not too is has', directory: 'not is', too: 'many large long big old',
  operation: 'not timed canceled cancelled', connection: 'refused reset timed closed lost', device: 'or not busy',
  disk: 'quota full', resource: 'busy temporarily', timed: 'out', out: 'of',
}).map(([w, next]) => [w, new Set(next.split(' '))]));
/** After `is a`, `not a`, `is not an`: what the article is of in an error message (`is a directory`). */
const ARTICLE_ENDS = new Set('directory file regular socket symlink link symbolic tty terminal git repository number valid block character device mount mountpoint'.split(' '));
// The trailing punctuation off a word, by an index walk from its end: a pattern anchored at the end started again at
// every stop of a long run of them (HB-1998, review point 10).
const bareWord = (word: string) => word.slice(0, trailingAt(word, '.,:;!?)'));
/**
 * A log's message from `from` on: it starts with a known error phrase, and every word up to twelve on is in
 * lowercase, with no separator in it. A capital or a separator may be a folder's name going on, and the path takes
 * it as before.
 */
/** A word of a log's message: lowercase, no separator, as it is written after `file.ext: `. */
const PROSE_WORD = /^\(?[a-z0-9][a-z0-9'._,:;()-]*$/;
/** Whether every word of `s` is one of a message's (PROSE_WORD): one pass. */
function allProse(s: string): boolean {
  for (const word of s.split(/\s+/)) if (word && !PROSE_WORD.test(word)) return false;
  return true;
}
function proseAfter(text: string, from: number): boolean {
  let i = from, words = 0, first = '', second = '', article = false;
  for (; words < 12; words++) {
    let w = i;
    while (text[w] === ' ' || text[w] === '\t') w++;
    if (w >= text.length || /\s/.test(text[w]!) || (words > 0 && w === i)) break;
    let e = w;
    while (e < text.length && !/\s/.test(text[e]!)) e++;
    const word = text.slice(w, e);
    if (!PROSE_WORD.test(word)) return false;
    const bare = bareWord(word);
    if (article) {
      // `is a` and `not an` say nothing alone: what they are of must be an error's (`is a directory`).
      if (!ARTICLE_ENDS.has(bare)) return false;
      article = false;
    } else if (words === 0) {
      first = bare;
      if (!ERROR_WORDS.has(first) && !ERROR_PAIRS.has(first) && first !== 'line') return false;
    } else if (words === 1 && !ERROR_WORDS.has(first)) {
      second = bare;
      if (first === 'line' ? !/^\d+$/.test(second) : !ERROR_PAIRS.get(first)!.has(second)) return false;
      article = second === 'a' || second === 'an';
    } else if (words === 2 && first === 'is' && second === 'not') {
      article = bare === 'a' || bare === 'an';
    }
    i = e;
  }
  return !article && (words > 1 || (words === 1 && ERROR_WORDS.has(first)));
}
/**
 * Where a log's message starts in a quoted text that starts like a path (HB-1998): the first `: ` after a file's name
 * with a message after it, or -1. `"/srv/x.conf: permission denied while saving backup.tar"` kept nothing of its
 * message when the quotes made the whole of it the path. Each colon reads at most twelve words on (linear).
 */
function messageColon(p: string): number {
  for (let i = p.indexOf(':'); i > 0; i = p.indexOf(':', i + 1)) {
    if ((p[i + 1] === ' ' || p[i + 1] === '\t') && ENDS_IN_FILE.test(p.slice(Math.max(0, i - 9), i)) && proseAfter(p, i + 1)) return i;
  }
  return -1;
}
/** Words with a slash in them that say nothing of a folder: `/srv/x: Input/output error`. */
const SLASH_WORD = /^(?:i\/o|input\/output|read\/write|and\/or|n\/a|tcp\/ip|udp\/ip|http\/\d(?:\.\d)?)$/i;
/** Another path, an option or a setting begins at this word, so nothing from here on is more of the one before it. */
function beginsAnother(word: string): boolean {
  // Not any $, ' or { : /srv/Cost $5/x.pdf, /srv/Rock 'n Roll/x.pdf and /srv/Foo {2025}/x.pdf are one folder.
  if (/^(?:[/"`<]|~[\w.-]*\/|\$[A-Za-z_{]|'[/~$]|\{[a-z-]+\})/.test(word) || word.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(word) || /:\/\//.test(word)) return true;
  // An option, unless it is a word and a folder: -Jones/x.pdf. -v/srv/x is an option, and so is --out=a/b.
  if (/^--?\p{L}/u.test(word) && !/^-\p{L}{2,}[^=]*\//u.test(word)) return true;
  // HOME=/x starts a path; B=C/x.pdf can be one. pat@mybox and pat@mybox:/x are an address; Smith@Home/x.pdf can be a folder.
  if (/=(?:[/~$"'`\\]|[A-Za-z]:[\\/])/.test(word)) return true;
  const at = word.indexOf('@');
  if (at <= 0 || !/^[\p{L}\p{N}]$/u.test(word[at - 1]!) || !/^[\p{L}\p{N}]$/u.test(word[at + 1] ?? '')) return false;
  const slash = word.indexOf('/', at);
  return slash < 0 || word[slash - 1] === ':';
}
/**
 * A * ends a run of a path, but a folder's name can hold one (HB-0497): the path goes on through it when it stands
 * between names, or at a folder's start or end, and what follows in the same word holds a separator or ends like a
 * file name (/srv/Smith*Family/x.pdf, /srv/logs/*.log), or nothing more of the word does (/srv/x/*, /srv/Smith* Family/,
 * HB-2004). Not before more of the word that is no path (*bold, a*b), and not in a regex (.*, \s*, [^/]*). A | ; < >
 * still ends a path, unless a backslash escapes it: in a log or a patch it is a pipe, a separator, a redirect, a tag or
 * a regex's alternation far more often (/a|b/, </key><true/>, 2>/dev/null), and docs/field-reports.md names them.
 * Each word is read once.
 */
// A name's character, a combining mark of one (a decomposed é), a separator or another *.
const STAR_BEFORE = /^[\p{L}\p{M}\p{N}_/*-]$/u;
const STAR_AFTER = /^[\p{L}\p{M}\p{N}_./*-]$/u;
// What ends the word a * is in, as far as a path goes: a space, a quote, | ; < >.
const STAR_WORD_END = /[\s"`<>|;]/;
/** The whole character before `at` and at `at`: an astral letter is two code units. */
const charBefore = (text: string, at: number) => (at >= 2 && /[\uDC00-\uDFFF]/.test(text[at - 1]!) && /[\uD800-\uDBFF]/.test(text[at - 2]!) ? text.slice(at - 2, at) : text[at - 1] ?? ' ');
const charAt = (text: string, at: number) => (at < text.length ? String.fromCodePoint(text.codePointAt(at)!) : ' ');
/** Whether a backslash escapes the character at `at`: an odd run of them before it (`\\\;` is an escaped \ and ;). */
function escapedAt(text: string, at: number): boolean {
  let n = 0;
  while (at - 1 - n >= 0 && text[at - 1 - n] === '\\') n++;
  return n % 2 === 1;
}
/** Where a run's last look past an escaped character went (escapeJoins), and whether it found a separator. */
interface JoinLook { from: number; to: number; sep: boolean }
/**
 * A | ; < or > a backslash escapes, in a POSIX path, is a shell's way to write it in a name (HB-1997): the path goes on
 * through it when more of the path follows in its word (a separator, or a file's ending), as through a *. Not at a
 * word's end, where `\|` and `\>` are a regex's far more often (grep 'a\|b', \<word\>). However far on: a word of
 * 90 escaped separators or more was shown whole while the look stopped at 256 characters (HB-2024).
 * The word is the shell's: an escaped character, a space too (`a\;b\ c/x`), is in it, and an odd run of backslashes
 * escapes what follows.
 *
 * `look`: what this run's last look found, from where to where. An escaped character inside it would read the same
 * characters to the same end (each escape is paired as it was), so it is not read again: one read of the word however
 * many escapes are in it (linear). Whether the rest ends like a file is judged on its last 256 characters at most, the
 * whole of it whenever the look ended that near, as before.
 */
function escapeJoins(text: string, at: number, sep: RegExp, look: JoinLook): boolean {
  if (!';|<>'.includes(text[at] ?? ' ') || sep.test('\\') || sep === ESCAPED_SEP || !escapedAt(text, at)) return false;
  // The look stops at a colon the run cannot read (colonRead): another path's lead after the separator (C:/, smb://)
  // is its own, and masked on its own; read through, the path would stop at its colon and show the rest (review of
  // the wave, blocker 2). A slash after it is more of this path (/srv/a\<b\>/x).
  if (at <= look.from || at >= look.to) {
    let k = at + 1, found = false;
    for (; k < text.length && !STAR_WORD_END.test(text[k]!); k++) {
      if (text[k] === '\\' && k + 1 < text.length && text[k + 1] !== '\n') { k++; continue; }
      if (text[k] === ':' && !colonRead(text, k)) break;
      if (sep.test(text[k]!)) { found = true; break; }
    }
    look.from = at; look.to = k; look.sep = found;
  }
  if (look.sep) return true;
  const end = trimEnd(text, Math.max(at + 1, look.to - 256), look.to);
  return FILE_END.test(text.slice(Math.max(at + 1, end - 32), end));
}
/** Whether a POSIX path's run reads on past the colon at `k` (POSIX_RUN's `:(?=[\p{L}_]|\d+\/)`): a drive's or a scheme's does not. */
function colonRead(text: string, k: number): boolean {
  if (/[\p{L}_]/u.test(charAt(text, k + 1))) return true;
  let j = k + 1;
  while (j < text.length && j - k <= 256 && text[j]! >= '0' && text[j]! <= '9') j++;
  return j > k + 1 && text[j] === '/';
}
/** Whether a separator is in the word that ends before `at`, at most 256 characters back. */
function sepInWord(text: string, at: number, sep: RegExp): boolean {
  for (let k = at - 1; k >= 0 && k >= at - 256 && !STAR_WORD_END.test(text[k]!); k--) if (sep.test(text[k]!)) return true;
  return false;
}
function starJoiner(text: string, sep: RegExp): (at: number) => boolean {
  const look: JoinLook = { from: -1, to: -1, sep: false };
  return (at) => {
    if (text[at] !== '*') return escapeJoins(text, at, sep, look);
    // A shell's \* is the star itself, judged by what is before the backslash.
    const shell = escapedAt(text, at);
    const before = charBefore(text, shell ? at - 1 : at);
    // An extension's glob, x.*, when the * ends its word and a separator is in the word before it: the path's
    // (HB-2004, review point 18). Not a regex's .*, which a $ or more of the pattern follows, or which ends a word of
    // prose in a pattern (/rebuild it.* or delete/). The look back goes 256 characters at most.
    const extension = !shell && before === '.' && /^[\p{L}\p{N}_]$/u.test(charBefore(text, at - 1)) && sepInWord(text, at - 1, sep);
    if (!STAR_BEFORE.test(before) && !extension) return false;
    if (!shell && /\p{L}/u.test(before) && text[at - 1 - before.length] === '\\') return false; // a regex's \s* \w*
    // More of the path follows: a separator before the word ends, or the rest of the word ends like a file. A name
    // is at most 255 characters, so the look goes no further, and each * costs as much whatever the text (linear).
    // Or nothing does: a * that ends its word (more stars, or what ends a sentence or closes a bracket, after it) is
    // the path's last name, and the path reads on past a space after it as any other does (HB-2004).
    const limit = Math.min(text.length, at + 256);
    const after = STAR_AFTER.test(charAt(text, at + 1));
    let k = at + 1;
    for (; k < limit && !STAR_WORD_END.test(text[k]!); k++) {
      // A POSIX path's run stops at a colon it cannot read (a drive's, a scheme's): the look goes no further.
      if (text[k] === ':' && !sep.test('\\') && !colonRead(text, k)) break;
      if (after && !extension && sep.test(text[k]!)) return true;
    }
    if (k >= limit && k < text.length) return false;
    const rest = text.slice(at + 1, trimEnd(text, at + 1, k));
    return /^\**$/.test(rest) || (after && !extension && FILE_END.test(rest));
  };
}
/**
 * Where a word after a path's space stops being more of it, or -1 for all of it: at a character no run of a path takes
 * (a quote, | ; < >, a * that no more of the path follows).
 */
function pieceEnd(word: string, sep: RegExp): number {
  const joins = starJoiner(word, sep);
  for (let i = 0; i < word.length; i++) {
    const c = word[i]!;
    if (c === '"' || c === '`' || ('<>|;*'.includes(c) && !joins(i))) return i;
  }
  return -1;
}
/**
 * A piece cut at a double quote, without the backslashes that escape that quote when `quoteEscapes` (the last pass,
 * which reads JSON as written): `denied\"` is a word and a quote, not a word with a separator (release review C of
 * wave 13, F4). The rules pass false, and read as before.
 */
function escapesCut(piece: string, cutAt: string | undefined, quoteEscapes: boolean): string {
  if (!quoteEscapes || cutAt !== '"') return piece;
  let e = piece.length;
  while (e > 0 && piece[e - 1] === '\\') e--;
  return piece.slice(0, e);
}
/**
 * A space in a path can't be told from the end of it, and a leak is worse than a
 * lost word. So what comes after is judged on the same line, in two steps:
 *
 * 1. Up to twelve words on, a word that holds a separator or ends like a file name
 *    means everything up to it was the path, whatever the words between: "Insurance
 *    Denied Claims/x.pdf", "Letters to Jane/a.pdf". Only another path, an option, a
 *    setting's path or a character no path run takes ends the look (beginsAnother).
 *    A sentence that names a second path goes with it: the price of the rule.
 * 2. With nothing like that later on the line, up to six capitalized or foreign words
 *    right after a path that is masked anyway (`names`) are its name (/srv/Smith Family).
 *    A log's word, a label or a common word in lowercase ends it there, so the sentence
 *    after a path stays.
 *
 * Answers where the path goes on from (`at`, with a run to read there) or ends.
 */
function afterSpace(text: string, end: number, sep: RegExp, names: boolean, quoteEscapes = false): { at?: number; end: number } {
  const before = text.slice(Math.max(0, end - 9), end);
  const fileBefore = ENDS_IN_FILE.test(before);
  // `/srv/Project: Roe Family/x.pdf`: a colon ends the run, but only a word after it can say it ended the path.
  const colon = text[end] === ':' && (text[end + 1] === ' ' || text[end + 1] === '\t');
  // A file's name, a colon and a log's message after it end the path, whatever file the message names: `/srv/x.conf:
  // permission denied while saving backup.tar` lost its message (HB-0499). Only prose: `/srv/Archive.zip: Roe/x.pdf`
  // is a folder ending like a file, and goes whole. The extension in lowercase, as main had it (HB-2021).
  if (colon && fileBefore && proseAfter(text, end + 1)) return { end };
  const from = colon ? end + 1 : end;
  let i = from;
  for (let n = 0; n < 12; n++) {
    let w = i;
    while (text[w] === ' ' || text[w] === '\t') w++;
    if (w === i || w >= text.length) break;
    let e = w;
    while (e < text.length && !/\s/.test(text[e]!)) e++;
    const word = text.slice(w, e);
    // A character no run of a path takes: what is before it can still be the end of the path.
    const cut = pieceEnd(word, sep);
    const piece = escapesCut(cut < 0 ? word : word.slice(0, cut), word[cut], quoteEscapes);
    if (beginsAnother(piece)) break;
    const core = piece.slice(0, trimEnd(piece, 0, piece.length));
    if (!SLASH_WORD.test(core)) {
      if (sep.test(core)) return { at: w, end: w };
      if (FILE_END.test(core)) return { end: w + core.length };
    }
    if (cut >= 0) break;
    i = e;
  }
  if (colon || !names || fileBefore) return { end };
  // Nothing later reads as a path: only capitalized words go with it.
  let best = end, taken = 0;
  i = end;
  for (let n = 0; n < 12; n++) {
    let w = i;
    while (text[w] === ' ' || text[w] === '\t') w++;
    if (w === i || w >= text.length) break;
    let e = w;
    while (e < text.length && !/\s/.test(text[e]!)) e++;
    const word = text.slice(w, e);
    const cut = pieceEnd(word, sep);
    const piece = escapesCut(cut < 0 ? word : word.slice(0, cut), word[cut], quoteEscapes);
    if (/^(?:[/~"'`<{$]|--?\p{L})/u.test(word) || /:\/\/|[=@]/.test(piece) || word.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(word)) break;
    const core = piece.slice(0, trimEnd(piece, 0, piece.length));
    const bare = core.toLowerCase();
    if (sep.test(core) || LOG_WORDS.has(bare) || (/^\p{Lu}[\p{L}-]*:$/u.test(word) && LABEL_WORDS.has(bare))) break;
    if (core === bare && SENTENCE_WORDS.has(bare)) break;
    // Small words and numbers are taken only when a name comes after them.
    if (core && !NAME_JOINS.has(bare) && !TITLE_JOINS.has(bare) && !/^\(?\d+\)?$/.test(core)) {
      if (SENTENCE_WORDS.has(bare) || taken >= 6 || !NAME_LIKE.test(core)) break;
      best = w + core.length;
      taken++;
    }
    if (cut >= 0 || (/[.;:!?]$/.test(word) && !FOLDER_ABBREVIATION.test(word))) break;
    i = e;
  }
  return { end: best };
}

// A mount's unit is its path with - for /: home-samdoe-Smith\x20Family.mount, mnt-Smith.mount. Any other unit only with an escape in it.
const SYSTEMD_ESCAPED = /(?<![\w\\.:@-])(?:(?:home|mnt|media|srv|Users|Volumes|run-media)-[\w.:@\\-]*(\.(?:mount|automount))|[\w.:@-]*(?:\\x[0-9a-f]{2}[\w.:@-]*)+(\.(?:mount|automount|service|path|scope|slice|socket|target|timer|device|swap)))\b/g;
const QUERY_START = /\?[\w.%-]{1,40}=/;
const QUERY_VALUE = /([?&][\w.%-]{1,40}=)(?![{*])([^\s&#"'<>)]+)/g;
/**
 * A query's value that looks like a path or a file goes, whatever the route: ?path=Taxes%2FJane%20Roe.pdf,
 * ?file=x.pdf, ?next=/login. One that starts like a whole path is left to maskPaths, which reads
 * past a space in it (/srv/…, ~\Smith Family\…), and so is any other ~ or $ (a template's ${…} is code). But not
 * where the separator after a home or a setting is encoded, ~%2FSmith or $HOME%2FSmith, which maskPaths cannot read
 * (HB-0499). The value is judged as it reads decoded too, twice at most: ~%252FSmith is ~%2FSmith encoded again,
 * and an address so encoded (%2540) goes as one.
 */
function maskQueryValue(m: string, lead: string, value: string): string {
  let plain = value;
  for (let k = 0; k < 2 && /%[0-9A-Fa-f]{2}/.test(plain); k++) { try { plain = decodeURIComponent(plain); } catch { break; } }
  if (/@|%40/i.test(value)) return m;
  if (plain.includes('@')) return `${lead}{email}`;
  if (/^\/[^/]*\//.test(value)) return m;
  if (/^(?:~[\w.-]*|\$\{?[A-Za-z_]\w*\}?)[/\\]/.test(plain) && !/^(?:~[\w.-]*|\$\{?[A-Za-z_]\w*\}?)[/\\]/.test(value)) return `${lead}{path}`;
  if (/^[~$]/.test(value)) return m;
  return /[/\\]|%2F|%5C/i.test(value) || /[/\\]/.test(plain) || FILE_END.test(value) || FILE_END.test(plain) ? `${lead}{path}` : m;
}

const ROUTE_PATTERN = /^(?:\/(?:[a-z0-9._-]+|:[A-Za-z_][\w-]*\??|\$\{[\w.]+\}))+\/?$/;
/** app.get('/join/:code') and `/join/${code}`: between quotes, code rather than a folder. */
const isRoutePattern = (p: string, quote: string) => ROUTE_PATTERN.test(p) && /\/(?::|\$\{)/.test(p) && (quote === '`' || !p.includes('${'));

const HOME_LEADS = new Set(['~', '$HOME', '${HOME}']);
const pathView = (lead: string, body: string) => (lead === '/' || /^(?:file|unix):\/\/$/i.test(lead) ? judgePath(body) : HOME_LEADS.has(lead) ? judgePath(`~${body}`) : {});

/** What a path shows in the report, given how it was written. */
function maskedPath(lead: string, body: string, showGlob = true): string {
  const view = pathView(lead, body);
  if (view.kept) return lead === '/' ? body : lead + body;
  // A trailing glob after the mask, where the path ended at it before (HB-2004); between quotes it was the path's.
  return maskedCore(lead, body, view) + (showGlob ? body.slice(globStart(body)) : '');
}
function maskedCore(lead: string, body: string, view: { folder?: string }): string {
  if (view.folder) return `${lead === '/' ? '' : lead}${HOME_LEADS.has(lead) ? view.folder.slice(1) : view.folder}{path}`;
  if (lead === '/' || lead === '//') return '{path}';
  if (lead === '~' || lead.startsWith('$')) return `${lead}${body.startsWith('\\') ? '\\' : '/'}{path}`;
  if (lead.startsWith('%')) return `${lead}\\{path}`;
  if (/^file:/i.test(lead)) return 'file://{path}'; // file:///C:/…, File:///…
  return lead.endsWith('://') ? `${lead}{path}` : '{path}'; // smb://…, or ~other/…, a drive, a share
}

/**
 * The path PATH_START found at `start` with `lead`: where it ends, read past spaces and the punctuation a name can
 * hold (afterSpace, starJoiner), and whether it names enough to be one. An escaped one (\/srv\/x) is judged as
 * the path it stands for (`flat`). `end`: where its last run stopped, before any punctuation was cut from it (a colon
 * it could not read is there: maskSkippedPaths reads the lead that colon is part of).
 */
function readPath(text: string, start: number, lead: string, prose = false, quoteEscapes = false): { bodyAt: number; stop: number; end: number; body: string; flat: string; named: boolean; escaped: boolean; joinedTo?: number } {
  const escaped = ESCAPED_LEAD.test(lead);
  const slashLead = lead === '/' || lead === '//' || escaped;
  const viewLead = escaped ? '/' : lead;
  const flatten = (s: string) => (escaped ? s.replace(ESCAPED_SLASH, '/') : s);
  const windows = !escaped && (lead.startsWith('\\') || DRIVE_LEAD.test(lead) || lead.startsWith('%') || text[start + lead.length] === '\\');
  const run = escaped ? ESCAPED_RUN : windows ? WINDOWS_RUN : POSIX_RUN;
  const sep = windows ? /[\\/]/ : escaped ? ESCAPED_SEP : /\//;
  const joins = starJoiner(text, sep);
  const bodyAt = slashLead ? start : start + lead.length;
  let end = bodyAt, stop = bodyAt, first = true, joinedTo: number | undefined;
  for (;;) {
    run.lastIndex = end;
    const runAt = end;
    end += run.exec(text)?.[0].length ?? 0;
    // On through a * that more of the path follows in its word (HB-0497).
    while (joins(end)) { run.lastIndex = ++end; end += run.exec(text)?.[0].length ?? 0; }
    if (text[end] === ':') {
      const joined = joinedLead(text, runAt, end);
      if (joined < end) joinedTo = end;
      end = joined;
    }
    stop = trimEnd(text, runAt, end);
    // Judged once, before any space is taken in: what is kept takes nothing from a sentence but more path.
    const seen = text.slice(bodyAt, stop);
    // A query on a kept route is its own: the route stays, and each value is judged where it starts (below).
    const query = first ? seen.search(QUERY_START) : -1;
    if (query >= 0 && pathView(viewLead, flatten(seen.slice(0, query))).kept) { end = stop = bodyAt + query; break; }
    const kept = first ? pathView(viewLead, flatten(seen)).kept : undefined;
    first = false;
    if (kept === 'system' && (!FOLDER_WITH_SPACES.test(flatten(seen)) || LIBRARY_FILE.test(seen) || text[end] !== ' ')) break;
    // `prose`: a file's name and a log's message after it end the path (a credential's value: maskCredentialPaths).
    if (prose && ENDS_IN_FILE.test(text.slice(Math.max(runAt, stop - 9), stop)) && proseAfter(text, end)) break;
    // A stop at the end of a name ends the sentence, unless the name is "St." or "Jr.", or a later word holds a separator.
    const sentence = /[.!?]/.test(text.slice(stop, end)) && !FOLDER_ABBREVIATION.test(text.slice(Math.max(bodyAt, end - 6), end));
    const next = afterSpace(text, end, sep, !kept && !sentence, quoteEscapes);
    if (next.at === undefined) { if (next.end > end) stop = next.end; break; }
    end = next.at;
  }
  const body = text.slice(bodyAt, stop), flat = flatten(body);
  // \\NAS-SMITH alone is a machine; \\nas could be an escape, so only with capitals. An escaped one that a plain slash
  // or an escape JSON never writes (\. \d \s) ends is a regex: /"\/home\/x\.md"/, /rm -r \/srv\/x$/.
  const regex = escaped && (text[end] === '/' || (text[end] === '\\' && !/["\\/bfnrtu]/.test(text[end + 1] ?? '')));
  const named = !regex && /[^\\/]/.test(body) && (!slashLead || flat.slice(escaped ? 1 : lead.length).includes('/')) && (lead !== '\\\\' || sep.test(body) || /[A-Z]/.test(body));
  return { bodyAt, stop, end, body, flat, named, escaped, joinedTo };
}

// What can join a second path to a first with no space between: `/srv/x,C:/y`, `file:/C:/a,smb://nas/y` (HB-2024).
// Not an apostrophe: inside quotes it parted what main read as one quoted path, masked to its closing quote.
const PATH_JOINERS = '),]}&=+';
/**
 * Where a path's run that stopped at a colon it cannot read ends (HB-2024): before a second path's lead stuck to it by
 * one of PATH_JOINERS when the colon is that lead's (a drive's, a scheme's, as PATH_START reads one at the joiner), so
 * the second is found and masked on its own; read as one, the first stopped at the colon and the rest of the second
 * showed (`{path}:/Rivergate`). Else where it stopped. The nearest joiner, at most 16 characters before the colon.
 */
function joinedLead(text: string, runAt: number, end: number): number {
  for (let j = end - 1; j > runAt && j >= end - 17; j--) {
    if (!PATH_JOINERS.includes(text[j]!)) continue;
    PATH_START_AT.lastIndex = j + 1;
    const lead = PATH_START_AT.exec(text)?.[0];
    return lead && j + 1 + lead.length > end ? j + 1 : end;
  }
  return end;
}

/** Every path in the text masked, as a scan: one pass, however the text is made. */
function maskPaths(text: string): string {
  let out = '', last = 0, passedTo = 0, m: RegExpExecArray | null;
  PATH_START.lastIndex = 0;
  while ((m = PATH_START.exec(text))) {
    const start = m.index, lead = m[0];
    // Another escaped one in a run passed over (a regex's, below) reads on to the same end, and is judged the same:
    // read again from each, a line of them took time by the square of its length (HB-2163).
    if (start < passedTo && ESCAPED_LEAD.test(lead)) { PATH_START.lastIndex = start + lead.length; continue; }
    const quote = text[start - 1] ?? '';
    if (lead === '/' && (quote === "'" || quote === '"' || quote === '`')) {
      const close = text.indexOf(quote, start);
      if (close > 0 && isRoutePattern(text.slice(start, close), quote)) { PATH_START.lastIndex = close; continue; }
    }
    const path = readPath(text, start, lead);
    // A file URL's drive with no name after it (file:///C:/) is masked as the drive: main showed it as {path} too.
    if (!path.named && FILE_DRIVE_LEAD.test(lead)) {
      out += text.slice(last, start) + 'file://{path}';
      last = PATH_START.lastIndex = start + lead.length;
      continue;
    }
    // Two names at least from a bare slash: a lone "/login" is more often a chat command than a folder.
    if (!path.named) {
      if (path.escaped) passedTo = path.end;
      PATH_START.lastIndex = start + lead.length;
      continue;
    }
    // An escaped one shows as it was written, its kept folders' slashes escaped the same way.
    let shown = path.escaped ? escapedMask(lead, path.body, maskedPath('/', path.flat)) : maskedPath(lead, path.body);
    // One kept whole that a joiner parts from a second path (joinedLead) is kept only when what main read, on to that
    // path's colon, is kept too: `/tmp/x,C:/y` was {path}:/y, and is {path},{path}; `/usr/lib/x.so,smb://…` stays.
    if (path.joinedTo !== undefined) {
      const viewLead = path.escaped ? '/' : lead;
      const flat = (s: string) => (path.escaped ? s.replace(ESCAPED_SLASH, '/') : s);
      if (pathView(viewLead, path.flat).kept && !pathView(viewLead, flat(text.slice(path.bodyAt, path.joinedTo))).kept) shown = maskedCore(viewLead, path.flat, {});
    }
    out += text.slice(last, start) + shown;
    last = path.stop;
    PATH_START.lastIndex = path.stop;
  }
  return out + text.slice(last);
}
const escapedMask = (lead: string, body: string, masked: string) => (masked === body.replace(ESCAPED_SLASH, '/') ? body : masked.replace(/\//g, lead));

/**
 * A mount's source in docker's --mount list (HB-0499): `--mount "type=bind,source=/srv/Quincy Family/x,target=/data"`
 * kept " Family/x", as the path ended at its space with nothing later like a path. The list is read as docker reads
 * it: a field runs to the next `,name=` or `,flag` or the end of the argument (its closing quote; a space in an unquoted one,
 * unless words with no , or = in them and then the list's next field follow on the line). A source or src that
 * starts like a path is masked whole, as a quoted path is. A , in any other path is more of it.
 */
const MOUNT_OPTION = /(?<![\w-])--mount(?:=|[ \t]+)(["']?)/g;
const MOUNT_SOURCE = /(?:^|,)(?:source|src)=/g;
const MOUNT_NEXT_FIELD = /,[A-Za-z][\w-]*(?:=|(?=,|$))/g; // the next field: name=value, or a flag (readonly)
const MOUNT_SPACED = /(?:[ \t]+[^\s,=-][^\s,=]*){1,12}(?=,[A-Za-z][\w-]*=)/y;
const MOUNT_PATH = /^(?:\/|~|\$HOME\/|\$\{HOME\}\/|[A-Za-z]:[\\/]|\\\\)/;
function maskMountSources(text: string): string {
  let out = '', last = 0, m: RegExpExecArray | null;
  MOUNT_OPTION.lastIndex = 0;
  while ((m = MOUNT_OPTION.exec(text))) {
    const q = m[1]!, from = m.index + m[0].length;
    // The argument, read once: to its closing quote on the line, or to a space; at most 4,096 characters.
    let end = from;
    while (end < text.length && end - from < 4096 && (q ? text[end] !== q && text[end] !== '\n' : !/\s/.test(text[end]!))) end++;
    if (!q) { MOUNT_SPACED.lastIndex = end; end += MOUNT_SPACED.exec(text)?.[0].length ?? 0; }
    const arg = text.slice(from, end);
    let shown = '', taken = 0, f: RegExpExecArray | null;
    MOUNT_SOURCE.lastIndex = 0;
    while ((f = MOUNT_SOURCE.exec(arg))) {
      const at = f.index + f[0].length;
      MOUNT_NEXT_FIELD.lastIndex = at;
      const stop = MOUNT_NEXT_FIELD.exec(arg)?.index ?? arg.length;
      const value = arg.slice(at, stop);
      const masked = MOUNT_PATH.test(value) ? quotedPathShown('"', value) : undefined;
      if (masked !== undefined) { shown += arg.slice(taken, at) + masked; taken = stop; }
      MOUNT_SOURCE.lastIndex = stop;
    }
    if (taken) { out += text.slice(last, from) + shown + arg.slice(taken); last = end; }
    MOUNT_OPTION.lastIndex = Math.max(MOUNT_OPTION.lastIndex, end);
  }
  return out + text.slice(last);
}

// Between quotes the whole of it is the path, whatever is in it ('/srv/Family Name.txt').
// A field named for a path (`"path": "…"`, `file=`, `\"dir\":\"…`, escaped a level down too) holds a path and nothing
// else, whatever follows a colon: the end of its name, as a 40-character window before the value read it.
const PATH_FIELD = /(?<![A-Za-z0-9])[A-Za-z_-]*(?:path|file|filename|dir|dirname|directory|folder|cwd|source|src|dest|destination|target|location|mount|mountpoint)$/i;
// Space between a field's name and its value: a decoded JSON string's \t and \n too, read as U+0011 to U+0015 (LINE_ESCAPES).
const FIELD_SPACE = /[\s\x11-\x15]/;
/**
 * Whether the quote at `at` opens the value of a field named for a path (HB-2024): its name, the name's quote and the
 * separator, read back across spaces and newlines however many, and a JSON writer's backslashes before either quote
 * (`"path":    "…"`, `"path":\n  "…"`, `\"dir\":\"…`). An index walk back over what is between this quote and its
 * separator, and at most 64 characters of the name: no two quotes share what they walk over (linear). The name is read
 * from no further back than the 40 characters before the quote that main read, so a name main took is taken.
 */
function pathFieldBefore(text: string, at: number): boolean {
  let k = at - 1;
  while (k >= 0 && text[k] === '\\') k--;
  while (k >= 0 && FIELD_SPACE.test(text[k]!)) k--;
  if (text[k] !== ':' && text[k] !== '=') return false;
  k--;
  while (k >= 0 && FIELD_SPACE.test(text[k]!)) k--;
  if (text[k] === '"' || text[k] === "'") k--;
  while (k >= 0 && text[k] === '\\') k--;
  return PATH_FIELD.test(text.slice(Math.max(0, k - 63, at - 40 <= k ? at - 40 : 0), k + 1));
}
// Where a path field's quoted value starts like a path (maskPathFields): as QUOTED_PATH's do, after a JSON writer's
// escaped slash too, or a file URL or another scheme's in any case (`FILE:///C:/…`, `smb://…`).
const FIELD_PATH_START = new RegExp(String.raw`(?:\\*\/[^"'\x60\n/\\$*^|(){}[\]+?]|~[^\s"'\x60/]*\/|\$HOME\/|\$\{HOME\}\/|[A-Za-z]:[\\/]|\\\\|${FILE_SCHEME}:\/|(?:${anyCase('unix')}|${REMOTE_SCHEMES}):\/\/)`, 'y');
// Escape levels a JSON writer makes before a quote: none, a string in a string, and two levels down.
const JSON_ESCAPES = new Set([0, 1, 3, 7]);
/**
 * A field named for a path whose quoted value starts like one (HB-2024): the value is read to its matching quote, as
 * the field's own writer closes it (quotedValueEnd: past a quote a backslash escapes or one doubled, the other kinds
 * of quote inside it too, `"/srv/Team's x"`; in escaped JSON to the quote with its own backslashes), and masked whole
 * (pathValueShown). QUOTED_PATH, which ends at any quote, then finds it masked. A value with no closing quote on its
 * line is left to the other rules. Linear: a value is read to the next quote of its kind and level at the furthest (a
 * later one's opener closes it), and the next look starts after its close; on a line, one value of each kind and level
 * at most reads to the line's end unclosed.
 */
function maskPathFields(text: string): string {
  let out = '', last = 0;
  for (let i = 0; i < text.length; i++) {
    const q = text[i]!;
    if (q !== '"' && q !== "'" && q !== '`') continue;
    let esc = 0;
    while (i - esc > 0 && text[i - esc - 1] === '\\') esc++;
    FIELD_PATH_START.lastIndex = i + 1;
    if (!JSON_ESCAPES.has(esc) || !FIELD_PATH_START.test(text) || !pathFieldBefore(text, i)) continue;
    const close = quotedValueEnd(text, i + 1, q, esc, Infinity);
    if (close < 0) continue;
    const value = text.slice(i + 1, close);
    // A template literal is code (`/v1/bots${live ? '?live=1' : ''}`): its quotes are the code's, read as main read them.
    if (q === '`' && value.includes('${')) continue;
    const shown = pathValueShown(q, value);
    if (shown !== undefined) { out += text.slice(last, i + 1) + shown; last = close; }
    i = close + esc;
  }
  return out + text.slice(last);
}
/** What a JSON string in a path field shows, read as the string reads: only one that starts like a path, as maskPathFields takes. */
function fieldValueShown(plain: string): string | undefined {
  FIELD_PATH_START.lastIndex = 0;
  return FIELD_PATH_START.test(plain) ? pathValueShown('"', plain) : undefined;
}
/**
 * What a path field's value shows (HB-2024), or undefined when it stays as it is: a scheme's URL as maskPaths shows
 * one, but whole (`file://{path}`, `smb://{path}`; a kept system path's stays), one with escaped slashes as the path
 * it stands for, escaped again, and any other as a quoted path is (quotedPathShown).
 */
function pathValueShown(q: string, value: string): string | undefined {
  const esc = /^\\+\//.exec(value)?.[0];
  if (esc) {
    const shown = pathValueShown(q, value.replace(ESCAPED_SLASH, '/'));
    return shown === undefined ? undefined : shown.replace(/\//g, esc);
  }
  PATH_START_AT.lastIndex = 0;
  const lead = PATH_START_AT.exec(value)?.[0];
  if (lead && /^[A-Za-z][A-Za-z0-9+.-]+:/.test(lead)) {
    const shown = maskedPath(lead, value.slice(lead.length), false);
    return shown === value ? undefined : shown;
  }
  return quotedPathShown(q, value);
}
const QUOTED_PATH = /(["'`])((?:\/[^"'`\n/\\$*^|(){}[\]+?]|~[^\s"'`/]*\/|\$HOME\/|\$\{HOME\}\/|[A-Za-z]:[\\/]|\\\\)[^"'`\n]*)\1/g;
function maskQuotedPath(m: string, q: string, raw: string, at: number, whole: string): string {
  // In a string inside a string (\"…\"), the backslashes before the closing quote are the quote's, not the path's.
  let n = 0;
  if (whole[at - 1] === '\\') while (n < raw.length && raw[raw.length - 1 - n] === '\\') n++;
  const tail = raw.slice(raw.length - n);
  const p = tail.length < raw.length ? raw.slice(0, raw.length - tail.length) : raw;
  // A file's name, a colon and a log's message: the path is up to the colon, and the message is read as text (HB-1998).
  // Not in a field named for a path: there it is all the path's. And only when all of it to the quote is a message's
  // words (the start is read by twelve): a capital or a separator later is a folder's (review of the wave, finding 2).
  const colon = pathFieldBefore(whole, at) ? -1 : messageColon(p);
  const message = colon > 0 && allProse(p.slice(colon + 1)) ? colon : -1;
  if (message > 0) {
    const path = p.slice(0, message);
    return `${q}${quotedPathShown(q, path) ?? path}${p.slice(message)}${p === raw ? '' : tail}${q}`;
  }
  const shown = quotedPathShown(q, p);
  return shown === undefined ? m : `${q}${shown}${p === raw ? '' : tail}${q}`;
}
/** What a quoted path shows, or undefined when it stays as it is. */
function quotedPathShown(q: string, p: string): string | undefined {
  const esc = /^\\+\//.exec(p)?.[0];
  if (esc) {
    // Escaped a level down ("\\\/srv\\\/x", which the share rule's \\ takes): judged as the path it stands for, and
    // shown escaped the same way (HB-0499). One level ("\/srv\/x") is maskPaths'.
    const flat = p.replace(ESCAPED_SLASH, '/');
    const shown = quotedPathShown(q, flat);
    // One name (a command or a route, unescaped) goes as the share rule had it: "\\\/Roe Family" stays no more.
    if (shown === undefined) return '{path}';
    return shown === flat ? undefined : shown.replace(/\//g, esc);
  }
  if (p.startsWith('/')) {
    if (!/^\/[^/]+\/./.test(p)) return undefined;                  // one name: a command, a route
    if (isRoutePattern(p, q)) return undefined;
    const query = p.search(QUERY_START);
    if (query >= 0 && pathView('/', p.slice(0, query)).kept) return undefined; // the query's values are judged after, by maskPaths
    return maskedPath('/', p, false);
  }
  if (/^[A-Za-z]:|^\\\\/.test(p)) return '{path}';
  const home = /^(~|\$HOME|\$\{HOME\})\//.exec(p);
  if (!home) return '{path}';                                      // ~other/…
  if (p.length === home[0].length) return undefined;
  return maskedPath(home[1]!, p.slice(home[1]!.length), false);
}

// The rest of the masks go a whole run of a name's characters at a time, judged once. Regexes that started
// again at every "." or "-" of a run took 17 s on 60,000 characters of "a.a.a…", on the server's one thread.
const trailingAt = (s: string, chars: string) => { let e = s.length; while (e > 0 && chars.includes(s[e - 1]!)) e--; return e; };

/** A package's or image's version after an @ is not an address: openclaw@2026.9.8, runtime@sha256:…. Four numbers are one (pat@10.0.0.5). */
const VERSION_SIDE = /^(?:v?\d+(?:\.\d+){0,2}(?:[-+][\p{L}\p{N}.+-]*)?|latest|next|beta|alpha|canary|stable|rc|lts|edge|nightly|sha\d+)$/iu;
const ADDRESS_RUN = new RegExp(String.raw`[${LETTERS}_.+%@-]+`, 'gu');
function maskAddress(run: string): string {
  const at = /@|%40/i.exec(run);
  if (!at) return run;
  const left = run.slice(0, at.index);
  const end = trailingAt(run, '._+%-');
  const right = run.slice(at.index + at[0].length, end);
  // No name before the @ (@types/node), or none after it.
  if (!/[\p{L}\p{N}]/u.test(left) || !right) return run;
  if (VERSION_SIDE.test(right)) return run;
  let lead = 0;
  while (lead < left.length && '._+%-'.includes(left[lead]!)) lead++;
  return `${left.slice(0, lead)}${right.includes('.') || right.includes('@') ? '{email}' : '{user}@{host}'}${run.slice(end)}`;
}

const NAME_RUN = new RegExp(String.raw`[${LETTERS}_.-]+`, 'gu');
const LAN_SUFFIX = ['.local', '.lan', '.localdomain', '.internal', '.intranet', '.home.arpa', '.corp'];
// The numbers of an address inside a name: c-73-1-2-3.isp.example.net, 203.0.113.5.nip.io.
// One separator all through, as a real one is written: 1.1.1-8 is a version.
const OCTETS = /(?:^|[-.])(\d{1,3})([-.])(\d{1,3})\2(\d{1,3})\2(\d{1,3})(?=[-.]|$)/;
// What ends a package's or a file's name, not a machine's: openssl-1.2.3.4.el8.noarch, img-1-2-3-4.example.png.
const FILE_LABEL = /^(?:noarch|rpm|deb|apk|tgz|gz|xz|zip|whl|jar|gem|png|jpe?g|gif|svg|js|ts|json|log|txt|md|html?|css|ya?ml|toml|conf|pem)$/;
// A settings file next to the real one (config.local), not a machine.
const FILE_BEFORE_LAN_SUFFIX = /^(?:configs?|settings|env|environment|compose|docker-compose|values|vars|overrides?|secrets|credentials|application|appsettings|tsconfig|package)\.[a-z.]+$/;
function maskName(run: string): string {
  if (run.startsWith('.')) return run;                                           // .env.local, ~/.local: a file
  const end = trailingAt(run, '.-_');
  const name = run.slice(0, end).toLowerCase();
  if (!name.includes('.')) return /^ip(?:-\d{1,3}){4}$/.test(name) ? `{host}${run.slice(end)}` : run;
  if (name.endsWith('.docker.internal') || name === 'localhost.localdomain') return run;
  if (name.endsWith('.ts.net')) return `{tailnet-host}${run.slice(end)}`;
  if (LAN_SUFFIX.some((x) => name.endsWith(x))) return FILE_BEFORE_LAN_SUFFIX.test(name) ? run : `{host}${run.slice(end)}`;
  const m = OCTETS.exec(name);
  if (m && [m[1], m[3], m[4], m[5]].every((x) => +x! <= 255) && !name.endsWith('.tar.gz') && !name.endsWith('.tar.xz')) {
    // Two labels after the numbers at least, the last of them a word: not file-1-2-3-4.js, nor a version.
    const after = name.slice(m.index + m[0].length).split('.').filter(Boolean);
    if (after.length >= 2 && /^[a-z]{2,}$/.test(after.at(-1)!) && !FILE_LABEL.test(after.at(-1)!)) return `{host}${run.slice(end)}`;
  }
  return run;
}

const SSH_HOST = String.raw`(\[[^\]\s]+\](?::\d+)?|[^\s'"(),:;{}]+)`;
const SSH_USER = String.raw`(?: (?:(?:authenticating|invalid) )?user [^\s]+)?`;
/** The hosts in ssh's own errors, for a machine this app may have no record of. A phrase with no host in it stays ("closed by remote host"). */
function maskSshWords(text: string): string {
  return text
    .replace(new RegExp(String.raw`\b(connect to host|resolve hostname) (?!\{)${SSH_HOST}`, 'gi'), '$1 {host}')
    .replace(new RegExp(String.raw`\b(Connection to|Connection (?:closed|reset|refused) by|Unable to negotiate with|Received disconnect from|Disconnected from)(${SSH_USER}) (?!\{)${SSH_HOST}(?= port \d| \d+ port| closed\b)`, 'gi'),
      (_m, lead: string, user: string) => `${lead}${user ? user.replace(/[^\s]+$/, '{user}') : ''} {host}`)
    .replace(new RegExp(String.raw`\b(Host key for|Timeout, server) (?!\{)${SSH_HOST}(?= has changed| not responding)`, 'gi'), '$1 {host}')
    .replace(/\b(Permanently added|authenticity of host|IP address for|host key for) '[^'\n]*'/gi, "$1 '{host}'")
    .replace(new RegExp(String.raw`\b(debug\d: Connecting to|Connecting to(?= \S+ \[)) (?!\{)${SSH_HOST}`, 'gi'), '$1 {host}')
    .replace(new RegExp(String.raw`\b(Authenticating to) (?!\{)${SSH_HOST}((?::\d+)? as )'[^'\n]*'`, 'gi'), "$1 {host}$3'{user}'");
}

const WORD_RUN = new RegExp(String.raw`[${LETTERS}]+`, 'gu');
const wordPattern = (w: string) => w.split(/[\s_.+-]+/).filter(Boolean).map(regexpEscape).join(String.raw`(?:[\s_.+-]|%20)+`);

/** Where a word may start: not inside a word, but after a URL's escape (Hello%20Alice), whose digits are no part of the name. */
const WORD_START = String.raw`(?:(?<![${LETTERS}])|(?<=%[0-9A-Fa-f]{2}))`;
/**
 * Private words masked as whole words, longest first. In any case from 6
 * characters, or always with "any"; a shorter name ("To Do") only as written, or
 * every "to do" in the prose would go too, and always only as written with
 * "exact". A name matches however its words are joined (Family Recipes,
 * family-recipes, Family%20Recipes). Under 3 characters, or only digits (a date's
 * 2026), it is not looked for. Only the names whose words are all in the text go
 * into the pattern, so it stays small however many the install has.
 */
function maskWords(text: string, words: Iterable<string> | undefined, as: string, rule: 'any' | 'long' | 'exact' = 'long'): string {
  const all = [...new Set([...(words ?? [])].map((w) => String(w ?? '').trim()).filter((w) => w.length >= 2 && !isGeneric(w) && !/^\p{N}+$/u.test(w)))];
  if (!all.length) return text;
  let out = text;
  for (const w of all) if (UNSPACED_SCRIPT.test(w) && out.includes(w)) out = out.split(w).join(as);
  const seen = new Set([...(out.toLowerCase().match(WORD_RUN) ?? []), ...(out.replace(/%[0-9a-f]{2}/gi, ' ').toLowerCase().match(WORD_RUN) ?? [])]);
  const list = all.filter((w) => w.length >= 3 && !UNSPACED_SCRIPT.test(w) && /[\p{L}\p{N}]/u.test(w) && (w.toLowerCase().match(WORD_RUN) ?? []).every((x) => seen.has(x)))
    .sort((a, b) => b.length - a.length).slice(0, 2000);
  const loose = (w: string) => rule === 'any' || (rule === 'long' && w.length >= 6);
  for (const [group, flags] of [[list.filter(loose), 'giu'], [list.filter((w) => !loose(w)), 'gu']] as const) {
    // A few hundred at a time: V8 stops optimizing a pattern this size, and 2,000 names in one took 4 s where 300 take 15 ms.
    for (let i = 0; i < group.length; i += 200) {
      out = out.replace(new RegExp(String.raw`${WORD_START}(?:${group.slice(i, i + 200).map(wordPattern).join('|')})(?![${LETTERS}])`, flags), as);
    }
  }
  return out;
}

/** Usernames that are words a sentence uses all the time, and nothing else: only these can't be masked wherever they turn up. */
const COMMON_WORD_USERS = new Set('will may might max min page mark bill rose jack grace hope joy art dawn frank june april august'.split(' '));
/**
 * Usernames, in any case: Samdoe is samdoe. Only one of COMMON_WORD_USERS can't be told
 * from the word: as written when it has a capital in it, and otherwise, in any case,
 * wherever the line says it is a user: `USER=WILL`, `User will`, `author=will`,
 * uid=1000(will), `-l will`, sshd's `for will from`, sudo's `will :`, ls -l's owner and
 * group, `chown will:will`, `su - will`, `whoami: will`, `id will`, `usermod -aG x will`,
 * `who`'s `will pts/0`. Its paths and addresses are masked by their shape.
 */
function maskUsers(text: string, users: readonly string[]): string {
  const clean = [...new Set(users.map((u) => String(u ?? '').trim()))];
  const common = clean.filter((u) => COMMON_WORD_USERS.has(u.toLowerCase()));
  let out = maskWords(maskWords(text, clean.filter((u) => !COMMON_WORD_USERS.has(u.toLowerCase())), '{user}', 'any'), common.filter((u) => /\p{Lu}/u.test(u)), '{user}', 'exact');
  const names = new Set(common.map((u) => u.toLowerCase()));
  if (!names.size) return out;
  const name = `(${[...names].map(regexpEscape).join('|')})(?![${LETTERS}_-])`;
  const isUser = (w: string) => names.has(w.toLowerCase());
  return out
    .replace(new RegExp(String.raw`(?<![A-Za-z0-9-])((?:user(?:name)?|login|logname|owner|author|committer|whoami)[ \t]*[:=][ \t]*["']?|user[ \t]+["']?|(?:-[a-z]*[lu]|--user|--login)[ =]?["']?|[ug]id=\d+\(|sudo(?:\[\d+\])?:[ \t]+|su(?:[ \t]+-\S*)*[ \t]+|id:[ \t]+['‘]|(?:usermod|useradd|userdel|adduser|deluser|passwd|groups|getent[ \t]+passwd)(?:[ \t]+\S+){0,3}?[ \t]+)${name}`, 'giu'), '$1{user}')
    // A command at the start of a line or after a shell's separator, not "the id will change".
    .replace(new RegExp(String.raw`((?:^|[;&|$#])[ \t]*(?:sudo[ \t]+)?id(?:[ \t]+-\S+)*[ \t]+)${name}`, 'gimu'), '$1{user}')
    .replace(new RegExp(String.raw`(?<![A-Za-z0-9-])(for[ \t]+)${name}(?=[ \t]+from\b)`, 'giu'), '$1{user}')
    .replace(new RegExp(String.raw`(?<![A-Za-z0-9-])${name}(?=\(uid=\d|[ \t]+:[ \t]+TTY=)`, 'giu'), '{user}')
    // id's list of groups, where a user's own group has its name (HB-0499): groups=1000(will),27(sudo). Each entry on
    // its own: one with no name (12345) or a name with a space in it (domain users) ends nothing.
    .replace(/(?<![\w-])(groups=)(\d+(?:\([^()\n]*\))?(?:,\d+(?:\([^()\n]*\))?)*)/gi, (_m, lead: string, list: string) => lead + list.replace(/\(([^()]*)\)/g, (g, n: string) => (isUser(n.trim()) ? '({user})' : g)))
    .replace(new RegExp(String.raw`^([ \t]*)${name}(?=[ \t]+(?:pts|tty)\b)`, 'gimu'), '$1{user}')
    // ls -l's owner and group.
    .replace(/(?<![\w-])([-dlcbps][-rwxsStT]{9}[.+@]?[ \t]+\d+[ \t]+)(\S+)([ \t]+)(\S+)/g, (_m, lead: string, a: string, gap: string, b: string) => `${lead}${isUser(a) ? '{user}' : a}${gap}${isUser(b) ? '{user}' : b}`)
    .replace(/(?<![\w-])((?:chown|chgrp)(?:[ \t]+-\S+)*[ \t]+)(\S+)/gi, (_m, lead: string, spec: string) => lead + spec.replace(/[^:.]+/g, (w) => (isUser(w) ? '{user}' : w)));
}

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/’/g, "'");
const APOSTROPHE_WORD = new RegExp(String.raw`[${LETTERS}]+['’]\p{L}+`, 'gu');
// In the text, a URL's escape comes off the front: %20Alice is Alice.
const TEXT_WORD = new RegExp(String.raw`((?<=%)[0-9A-Fa-f]{2})?([${LETTERS}]+(?:['’]\p{L}+)?)`, 'gu');
/**
 * People's names. The whole of a name of two words or more, in any case and whatever
 * its parts (will page, BOB FOX, Alma Rocky), unless no part of it says it is a person
 * (isDefaultName): Living Room goes only as written, and Telegram User, with nothing but
 * generic words in it, not at all. Then each part of 3 letters or more in any case, so
 * "Alice asked" goes for member Alice Example. O'Brien counts as one part too, for a
 * surname written alone. A part that is really an everyday word, and a one-word name of
 * 2 letters: only as written. A 2-letter part of a longer name alone stays. Generic
 * words alone (Slack, family, van) and digits (Alex 2026, a date's 2026) are not masked,
 * nor an email's domain (a display name can be an address: sam@example.org is only "sam").
 * Then the ids. One pass over the words, whatever the number of people.
 */
/**
 * A field named for a person's name (HB-1997): `surname=BROWN`, `"last_name": "WILL"`, `display-name: ROSE`. There a
 * part of a member's name that is an everyday word goes in any case: alone its capitals stay (code and logs write MAX,
 * NOTE:, CASE), not where the line says it is a name. Only these names: a plain `name` is a container's, a setting's
 * or a file's as often. The value is read by personValueEnd, or by blockBelow when it is on the lines below the key.
 * In escaped JSON (`{\"displayName\":\"BROWN, ROSE\"}`, a level down too) the quotes are read with their backslashes
 * (HB-2024): the groups are the name, what is between it and the value, the separator, the value quote's backslashes
 * and the quote.
 */
const PERSON_FIELD = /(?<![\p{L}\p{N}])((?:sur|(?:first|last|given|family|middle|maiden|full|display|real|nick|person|member|contact)(?:[_.-]|[ \t]+)?)name)((?:\\*["'])?[ \t]*([:=\uFF1A])[ \t]*)((?:\\+(?=["']))?)(["']?)/giu;
// Where an unquoted value of a person's name field ends: after `=`, at a quote, a separator or the line's end; after a
// colon (YAML's `displayName: BROWN, ROSE`), only at the line's end. Both before the next assignment (personValueEnd).
const PERSON_VALUE_END = /[\r\n"',;&}\])]/;
const LINE_END = /[\r\n]/;
const ASSIGNMENT_KEY = /[\p{L}\p{N}_.-]/u;
const PERSON_VALUE_MAX = 200;
/**
 * Where a quoted value that starts at `from` ends (HB-2019): at its closing quote, past the quotes a backslash escapes
 * (JSON's `"BROWN \"alias\", ROSE"`) and the doubled ones (YAML's `'O''BROWN, ROSE'`). -1 when the line ends first,
 * and the line's end when the bound (`max`) stops the read: what is past it is the value's still, as far as anyone can
 * tell. In escaped JSON (HB-2024) the opening quote had `esc` backslashes before it (1 in a string inside a string, 3 a
 * level down): the closing one has as many, a quote that level escapes has more (`\\\"` inside `\"…\"`), and the value
 * ends before the closing quote's backslashes. Each character is read once.
 */
function quotedValueEnd(text: string, from: number, q: string, esc = 0, max = PERSON_VALUE_MAX): number {
  const limit = from + max;
  let run = 0;
  for (let k = from; k < text.length && !LINE_END.test(text[k]!); k++) {
    if (k >= limit) {
      let e = k;
      while (e < text.length && !LINE_END.test(text[e]!)) e++;
      return e;
    }
    if (text[k] === '\\') { run++; continue; }
    if (text[k] === q && (esc ? run >= esc && (run - esc) % (2 * esc + 2) === 0 : run % 2 === 0)) {
      if (esc || text[k + 1] !== q) return k - esc;
      k++;
    }
    run = 0;
  }
  return -1;
}
/**
 * Whether an assignment starts at `at` (`status=WILL`, `"status": "WILL"`): a key, in quotes or not, and `=`, or a
 * colon with a space, a quote or the line's end after it (`https://`, `desk:443` and `12:30` are no assignments). Not
 * when a word of the key is a part of a member's name (`full_name=BROWN ROSE: admins`, `MAY BROWN-PAGE: guests`), nor
 * when the key ends in `name`: it may be the end of the next name field's (`given \t name:`), which goes on as main read it.
 */
function assignmentAt(text: string, at: number, limit: number, names: ReadonlySet<string>): boolean {
  let j = at;
  const kq = text[j] === '"' || text[j] === "'" ? text[j++] : '';
  if (!/[\p{L}_]/u.test(charAt(text, j))) return false;
  const key = j;
  while (j < limit && ASSIGNMENT_KEY.test(text[j]!)) j++;
  const name = text.slice(key, j);
  if (kq && text[j++] !== kq) return false;
  while (j < limit && (text[j] === ' ' || text[j] === '\t')) j++;
  const c = text[j], next = text[j + 1];
  const assigns = c === '=' || ((c === ':' || c === '\uFF1A') && (next === undefined || /[\s"']/.test(next)));
  return assigns && !fold(name).endsWith('name') && !(name.match(WORD_RUN) ?? []).some((w) => names.has(fold(w)));
}
/**
 * Where the value of a person's name field that starts at `from` ends (HB-2019). A quoted one at its closing quote
 * (quotedValueEnd); with none on the line, as an unquoted one is read: at most 200 characters, to PERSON_VALUE_END,
 * and before the next assignment, at the value's start too (`surname= status=WILL`: the status is no name's). One
 * pass: each space run and the word after it are read once.
 */
function personValueEnd(text: string, from: number, q: string, colon: boolean, names: ReadonlySet<string>, esc = 0): number {
  if (q) {
    const close = quotedValueEnd(text, from, q, esc);
    if (close >= 0) return close;
  }
  const limit = Math.min(text.length, from + PERSON_VALUE_MAX);
  const stop = colon ? LINE_END : PERSON_VALUE_END;
  if (!q && assignmentAt(text, from, limit, names)) return from;
  let k = from;
  for (; k < limit && !stop.test(text[k]!); k++) {
    if (q || (text[k] !== ' ' && text[k] !== '\t') || text[k - 1] === ' ' || text[k - 1] === '\t') continue;
    let j = k;
    while (j < limit && (text[j] === ' ' || text[j] === '\t')) j++;
    if (assignmentAt(text, j, limit, names)) return k;
  }
  return k;
}
// After a person's name field's colon, what leaves its value to the lines below (blockBelow): a YAML block's indicator
// (`|`, `>-`, `|2`), a comment of 256 characters at most, or nothing, to the line's end. A longer comment is read as
// main read the line: the value to its end (personValueEnd).
const BLOCK_REST = /[ \t]*(?:[|>](?:[1-9][+-]?|[+-][1-9]?)?)?[ \t]*(?:#[^\r\n]{0,256})?(?=\r?\n)/y;
/** The start of the line the last key looked at is on, and its indent (blockBelow): each line's start is looked for once. */
interface KeyLine { at: number; start: number; indent: number }
/**
 * The value of a person's name field on the lines below its key (HB-2024): `displayName: |` (a YAML block),
 * `displayName:` with the name on the next line, or a JSON key with its value there. The lines below indented more than
 * the key (its line's spaces and a list's `- `), blank ones between them too, at most 200 characters and then to the end
 * of the line the bound falls in. Undefined when no line below is indented more: the key holds nothing. The end only:
 * the value is masked from the key's colon on, so a comment on the key's own line goes with it (`displayName: # was ROSE`).
 * Linear: the rest of the key's line is read 256 characters at most, the walk back to its start stops where the last
 * key's did (`line`, keys come in order), and a line below is read past its indent only when it is the value's.
 */
function blockBelow(text: string, keyAt: number, from: number, line: KeyLine): number | undefined {
  BLOCK_REST.lastIndex = from;
  const rest = BLOCK_REST.exec(text);
  if (!rest) return undefined;
  let lineStart = keyAt;
  while (lineStart > line.at && !LINE_END.test(text[lineStart - 1]!)) lineStart--;
  if (lineStart === line.at && lineStart > 0 && !LINE_END.test(text[lineStart - 1]!)) lineStart = line.start;
  let indent = lineStart;
  if (lineStart === line.start && line.indent >= 0) indent = line.indent;
  else {
    for (;;) {
      while (indent < keyAt && (text[indent] === ' ' || text[indent] === '\t')) indent++;
      if (indent >= keyAt || text[indent] !== '-' || (text[indent + 1] !== ' ' && text[indent + 1] !== '\t')) break;
      indent++;
    }
  }
  line.at = keyAt; line.start = lineStart; line.indent = indent;
  const keyIndent = indent - lineStart;
  const nextLine = (k: number) => (text[k] === '\r' && text[k + 1] === '\n' ? k + 2 : k + 1);
  const at = nextLine(from + rest[0].length);
  let end = -1;
  for (let k = at; k < text.length;) {
    let s = k;
    while (s < text.length && s - k <= keyIndent && (text[s] === ' ' || text[s] === '\t')) s++;
    // A line not indented more than the key ends the value, read no further than its indent.
    if (s - k <= keyIndent && s < text.length && !LINE_END.test(text[s]!)) break;
    let e = s;
    while (e < text.length && !LINE_END.test(text[e]!)) e++;
    if (/[^ \t]/.test(text.slice(s, e))) end = e;
    if (e - at >= PERSON_VALUE_MAX || e >= text.length) break;
    k = nextLine(e);
  }
  return end < 0 ? undefined : end;
}
/** `parts`: the parts of members' names masked in any case in the field; `names`: every part, for personValueEnd. */
function maskPersonFields(text: string, parts: ReadonlySet<string>, names: ReadonlySet<string>): string {
  let out = '', last = 0, m: RegExpExecArray | null;
  const line: KeyLine = { at: 0, start: 0, indent: -1 };
  PERSON_FIELD.lastIndex = 0;
  while ((m = PERSON_FIELD.exec(text))) {
    const from = m.index + m[0].length;
    // A field whose name starts inside the value before it was read with it (below).
    if (from <= last) continue;
    const colon = m[3] !== '=';
    const below = colon && !m[5] ? blockBelow(text, m.index, from, line) : undefined;
    let end = below ?? personValueEnd(text, from, m[5]!, colon, names, m[4]!.length);
    // An escaped quote after a plain key's colon (`displayName: \"BROWN\" ROSE`): main read it as no quote, the value to
    // the line's end, and so does this; only a key escaped as its value is (`{\"displayName\":\"…\"}`), which main did
    // not read, ends at the value's own closing quote.
    if (below === undefined && colon && m[4] && !m[2]!.includes('\\')) end = Math.max(end, personValueEnd(text, from - m[4].length - m[5]!.length, '', true, names));
    if (end <= from) continue;
    out += text.slice(last, from) + text.slice(from, end).replace(WORD_RUN, (w) => (parts.has(fold(w)) ? '{name}' : w));
    last = end;
    // The look goes on from the value's last word: `surname=BROWN given  name: ROSE` ends before `name:`, and that
    // field's name starts a word before it, after any spaces.
    let back = end;
    while (back > from && /[ \t]/.test(text[back - 1]!)) back--;
    while (back > from && !/\s/.test(text[back - 1]!)) back--;
    PERSON_FIELD.lastIndex = back;
  }
  return out + text.slice(last);
}
const personName = (raw: unknown) => String(raw ?? '').replace(/<[^>]*>/g, ' ').replace(/(?:@|%40)[^\s>)]*/gi, '').trim();
const partsOf = (name: string) => (name.match(WORD_RUN) ?? []).filter((x) => !/^\p{N}+$/u.test(x));
function wholeNames(people: Iterable<string> | undefined): string[] {
  return [...(people ?? [])].map(personName).filter((name) => (name.match(WORD_RUN) ?? []).length > 1 && partsOf(name).length > 0 && !isDefaultName(partsOf(name)));
}
function maskPeople(text: string, people: Iterable<string> | undefined, ids: Iterable<string> | undefined): string {
  const asWritten = new Set<string>(), anyCase = new Set<string>(), phrases: string[] = [], exactPhrases: string[] = [], unspaced: string[] = [];
  for (const raw of people ?? []) {
    const name = personName(raw);
    const words = name.match(WORD_RUN) ?? [];
    const parts = partsOf(name);
    if (words.length > 1 && parts.length) {
      if (!isDefaultName(parts)) phrases.push(name);
      else if (parts.some((x) => !isGeneric(x))) exactPhrases.push(name);
    }
    for (const part of parts) {
      if (isGeneric(part)) continue;
      if (UNSPACED_SCRIPT.test(part)) { if (part.length >= 2) unspaced.push(part); continue; }
      const letters = [...part].length;
      if (letters >= 3 && !isEveryday(part)) anyCase.add(fold(part));
      else if (letters >= 3 || parts.length === 1 && letters === 2) asWritten.add(part);
    }
    for (const word of name.match(APOSTROPHE_WORD) ?? []) anyCase.add(fold(word));
  }
  const known = new Set([...(ids ?? [])].map((x) => String(x ?? '').trim()).filter((x) => x.length >= 5));
  let out = maskWords(maskWords(text, phrases, '{name}', 'any'), exactPhrases, '{name}', 'exact');
  for (const w of unspaced) if (out.includes(w)) out = out.split(w).join('{name}');
  if (!asWritten.size && !anyCase.size && !known.size) return out;
  // In a person's name field, a part kept only as written goes in any case (PERSON_FIELD).
  const inField = new Set([...asWritten].map(fold));
  if (inField.size) out = maskPersonFields(out, inField, new Set([...inField, ...anyCase]));
  const isName = (w: string) => asWritten.has(w) || anyCase.has(fold(w));
  const judged = (w: string) => {
    if (known.has(w)) return '{id}';
    if (isName(w)) return '{name}';
    // Pat's is Pat's; don't is not Don's.
    const stem = /^(.+)(['’]s)$/su.exec(w);
    return stem && isName(stem[1]!) ? `{name}${stem[2]}` : w;
  };
  return out.replace(TEXT_WORD, (m: string, escape: string | undefined, w: string) => {
    if (!escape) return judged(w);
    const whole = judged(m);
    return whole !== m ? whole : `${escape}${judged(w)}`;
  });
}

// A bare value: stops where redactCredentialFields' does. Keeps a reference to a setting, which is not a value.
// Curly, guillemet, CJK and fullwidth quotes as quotes: DB_PASS: “a b c” left "b c”".
const FIELD_VALUE = String.raw`\$\{[\w.?$()[\], ]*\}[^\s,;&"\x27}\])]*|"[^"\n]*"|'[^'\n]*'|${OTHER_QUOTED}|(?![\u201C\u2018\u00AB\u201E\u300C\uFF02])[^\s,;&"'}\])]+`;
const isSettingRef = (v: string) => /^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Za-z_]\w*\})$/.test(v);
const hasLetterAndDigit = (v: string) => /\p{L}/u.test(v) && /\d/.test(v);
const manyDigits = (v: string) => /^\d{4,}$/.test(v);
// Already masked: the whole value, quotes and a closing mark aside. A mask inside one is not the value masked:
// DB_PASS=hunter2?token=*** kept its hunter2 when any * or { in it counted (HB-0501 review).
// A template's reference is code too, as when any { counted: --token ${t.json.token}, data-key="${esc(key)}".
// Not one with a shell default in it (${PASS:-x}), and not one holding a quote.
const isMask = (v: string) => /^["'\u201C\u2018]?(?:\*+|\{[a-z-]+\})["'\u201D\u2019]?[.,;:!?)\]}>]*$/.test(v)
  || (/^["']?\$\{[\w.?$()[\], ]*\}["\x27]?$/.test(v) && !/:[-=?+]/.test(v));
const PLAIN_VALUE = /^(?:\d{1,3}|true|false|yes|no|ok|null|none|on|off)$/i;
const TEST_PASS = /^(?:tests?|num|total|n)[_.-]?pass$/i;
// camelCase, which needs no separator: dbPass, mqttPass, sshKey, appKey. Never bypass or monkey: the end has its capital.
const CAMEL = String.raw`[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)*`;
// A pass name may be PascalCase or end in capitals or Pw too: DbPass, WifiPass, adminPASS, routerPw. A key name may not
// (SortKey, PrimaryKey are code).
const CAMEL_PASS = String.raw`[A-Za-z][a-z0-9]*(?:[A-Z][a-z0-9]*)*(?:Pass|PASS|Pw)`;
// A pass or key name in any case after a separator (Db_Pass, garden_KEY, Garden_Key, db_pw), all capitals, or camelCase.
const PASS_OR_KEY = String.raw`(?:[\w.-]*[_.-])?(?:pass|PASS|Pass|pw|PW|Pw)|${CAMEL_PASS}|(?:[A-Z0-9_]*_)?KEY|[A-Za-z0-9_-]*[A-Za-z0-9][_-](?:key|Key|KEY)|${CAMEL}Key`;
/**
 * "DB_PASS": "x", {"pass":"x"}, \\"GARDEN_KEY\\":\\"x\\", {"pass":123456}, {"dbPass":"x"}: a quoted name and its value, as JSON or a
 * hash writes them, read the way quotedFieldMasker reads them (HB-0501: a quote inside the value cut it). Not "test_pass":"12" or "pass":"true".
 */
// A ternary's `? 'session-key' : rt?.source` is kept by quotedFieldMasker itself; any other unquoted value goes.
const maskQuotedPassAndKey = quotedFieldMasker(PASS_OR_KEY, 'g',
  (v, key) => isSettingRef(v) || /^\*+$|^\{[a-z-]+\}$/.test(v) || TEST_PASS.test(key) || PLAIN_VALUE.test(v));
// Docker stores both basic credentials and opaque identity tokens in a quoted auth field.
const maskAuthField = quotedFieldMasker('auths?', 'g', (v, key, quoted) => {
  if (!quoted || /^(?:oauth|disabled|enabled|none|basic|bearer)$/i.test(v) || isMask(v)) return true;
  if (key === 'auth') return false;
  // A plural auths field is usually an object. Keep its older check for a credential supplied as a string.
  return !/^[A-Za-z0-9+/]{4,}={0,2}$/.test(v) || !/^[^:\s]{1,256}:/.test(Buffer.from(v, 'base64').toString('latin1'));
});
// Inside Docker's auths object even a word that looks like an auth mode is a credential.
const maskRegistryAuth = quotedFieldMasker('auth', 'g', (v, _key, quoted) => !quoted || isMask(v));
function maskDockerAuth(text: string): string {
  const scopes = /(?<!\\)(\\*)"auths\1"\s*:\s*\{/g;
  let out = '', last = 0, m;
  while ((m = scopes.exec(text))) {
    const escapeDepth = m[1]!.length;
    let end = scopes.lastIndex, depth = 1, quoted = false, slashes = 0;
    while (depth && end < text.length) {
      const c = text[end++];
      if (c === '\\') { slashes++; continue; }
      if (c === '"' && slashes >= escapeDepth && (slashes - escapeDepth) % (2 * (escapeDepth + 1)) === 0) quoted = !quoted;
      else if (!quoted && c === '{') depth++;
      else if (!quoted && c === '}') depth--;
      slashes = 0;
    }
    out += text.slice(last, m.index) + maskRegistryAuth(text.slice(m.index, end));
    last = scopes.lastIndex = end;
  }
  return maskAuthField(out + text.slice(last));
}
// "credentials": "bob:x", "db_creds": "…". Not fetch's credentials: 'include', 'same-origin' or 'omit'.
const maskCredentialsField = quotedFieldMasker(String.raw`(?:[\w.-]*[_.-])?(?:credentials?|Credentials?|CREDENTIALS?|creds|Creds|CREDS)|${CAMEL}Credentials?`, 'g',
  (v, _key, quoted) => (!quoted && !v.includes(':')) || /^\*+$|^\{[a-z-]+\}$/.test(v) || isSettingRef(v) || PLAIN_VALUE.test(v) || /^(?:include|same-origin|omit)$/.test(v));
// Only a Docker command gets the numeric or same-name user/group exception. Read
// a bounded command prefix so many "-u" options on a long line stay cheap.
function dockerUserOption(text: string, at: number): boolean {
  const start = Math.max(0, at - 2048);
  const prefix = text.slice(start, at);
  const line = prefix.lastIndexOf('\n');
  if (start && line < 0) return false;
  let command = '';
  for (const [word] of prefix.slice(line + 1).matchAll(/[;&|()]|(?:\\.|'[^']*'?|"(?:\\.|[^"\\])*"?|[^\s'"\\;&|()])+/g)) {
    if (/^[;&|()]$/.test(word)) command = '';
    else if ((!command && word !== 'sudo') || word === 'curl') command = word;
  }
  return command === 'docker';
}

function maskUserOptions(text: string): string {
  // Find the option even inside a pasted or quoted command. Its argument is one
  // shell word, including adjacent quoted pieces and escaped spaces or separators.
  return text.replace(/(^|[\s;&|(`'"])(--user(?:=|(?:\s|\\\r?\n)+)|-u(?:\s|\\\r?\n)*)((?:\\[\s\S]|'(?:[^']*'|[^'\n]*)|"(?:(?:\\[\s\S]|[^"\\])*"|[^"\n]*)|[^\s'"\\;&|<>()])+)/gm,
    (m, before: string, option: string, arg: string, at: number) => {
      const colon = arg.indexOf(':');
      if (colon < 0) return m;
      const quote = /^['"]/.exec(arg)?.[0] ?? '';
      const user = arg.slice(quote.length, colon), pass = arg.slice(colon + 1, quote && arg.endsWith(quote) ? -1 : undefined);
      if ((/^\d+$/.test(user) && /^\d+$/.test(pass) || user === pass) && dockerUserOption(text, at + before.length)) return m;
      return before + option + quote + '***:***' + quote;
    });
}
/**
 * Credentials written the ways redactSecrets leaves alone, for a public report
 * only (redact.ts is shared with logs and errors, where "pass=12" and a word
 * after "password" matter more): options, plain words, curl's -u, cookies, and
 * the codes in an invite or reset link. A value in plain words can't be told
 * from a sentence, so one after a bare "password" goes only if it has a letter and a
 * digit in it, or is 4 digits or more. After a bare "token" digits alone stay (max token 4096).
 */
function maskCredentialForms(text: string): string {
  const first = maskUserOptions(text)
    // --password hunter2xyz, --token abc123def. Not --password-stdin, or the next option.
    .replace(/(^|[\s'"(])(--?[A-Za-z0-9_-]*(?:password|passwd|passphrase|pass|pwd|token|secret|api-?key))[ \t]+(?!-)("[^"\n]*"|'[^'\n]*'|[^\s'"]+)/gim,
      (m, at: string, flag: string, v: string) => (isSettingRef(v) || isMask(v) ? m : `${at}${flag} ***`))
    // password hunter2, the token is abc123.
    .replace(/(?<![\w-])(password|passwd|passphrase|token|secret|api[ _-]?key)((?:[ \t]+is)?[ \t]+)(\S+)/gi,
      (m, word: string, gap: string, v: string) => {
        const end = trailingAt(v, '.,;:!?)\'"');
        const value = v.slice(0, end);
        const secret = hasLetterAndDigit(value) || (manyDigits(value) && !/^(?:token|api)/i.test(word));
        return secret && !isMask(v) ? `${word}${gap}***${v.slice(end)}` : m;
      })
    // API key: abc123, Secret key = "abc 123": a name of two words, which the field rules take only joined (HB-2165).
    // One with a path in it is left to the path masks: this would end it at a space and leave its rest.
    .replace(new RegExp(String.raw`(?<![\w-])((?:api|access|private|secret|signing|client|encryption|master)[ _-]?key(?:[ \t]+is)?[ \t]*[:=\uFF1A][ \t]*)(${FIELD_VALUE})`, 'gi'),
      (m, name: string, v: string) => (hasLetterAndDigit(v) && !isMask(v) && !isSettingRef(v) && v.search(PATH_START) < 0 ? `${name}***` : m))
    // pass=hunter2, pass=123456, db_pass: x, PASS: x. Not a test run's pass=12, pass: ok or test_pass=12, nor pass: x in a sentence.
    // db_pw=x and pw=x the same way; a fullwidth colon is a colon.
    .replace(new RegExp(String.raw`(?<![\w.-])((?:[\w.-]*[_.-])?(?:pass|pw))(=(?![=>])|[:\uFF1A][ \t]*)(${FIELD_VALUE})`, 'gi'), (m, key: string, sep: string, v: string) => {
      if (isSettingRef(v) || isMask(v)) return m;
      const plain = /^(?:\d{1,3}|true|false|yes|no|ok|null|none|on|off)$/i.test(v);
      const named = key.length > 4 && !/^(?:tests?|num|total|n)[_.-]pass$/i.test(key);
      if (named) return `${key}${sep}***`;
      if (plain) return m;
      return sep === '=' || key === 'PASS' || hasLetterAndDigit(v) || manyDigits(v) ? `${key}${sep}***` : m;
    })
    // got bearer abc123def, basic dXNlcjpw: a value after the word, as a header writes it (HB-0499). Only a token's
    // characters (RFC 6750's), with a letter and a digit, base64's padding or a capital inside, or 20 not all
    // letters. Not "a bearer token", "basic read-only access", "basic v2.173.1", "Basic Information</i>" or "bearer (x)".
    .replace(/(?<![\w-])(bearer|basic)([ \t]+)([^\s'"`,;)\]}]+)/gi, (m, word: string, gap: string, v: string) => {
      const end = trailingAt(v, '.:!?');
      const value = v.slice(0, end);
      // A phrase is lowercase words (P-aZpirnuXNeavY is no phrase); digits alone are a token.
      const tokenLike = /^[A-Za-z0-9._~+/-]+=*$/.test(value) && !/^[A-Z]?[a-z]+(?:-[A-Z]?[a-z]+)+$/.test(value) && !/^v\d+$/.test(value) && !/^v?\d+(?:\.\d+)+(?:-[\w.]+)?$/.test(value);
      // Both cases and a - or _ (base64url: CDQh-rmc), unless it is words: Step-By-Step.
      const mixedUrl = /[A-Z]/.test(value) && /[a-z]/.test(value) && /[-_]/.test(value) && !/^[A-Z]?[a-z]+(?:[-_][A-Z]?[a-z]+)+$/.test(value);
      const secret = tokenLike && (/^\d+$/.test(value) || (/\d/.test(value) && /[A-Za-z]/.test(value)) || /=$/.test(value) || /[a-z][A-Z]/.test(value) || mixedUrl
        || (/^bearer$/i.test(word) && value.length >= 8 && /[a-z0-9][-_][a-z0-9]/i.test(value))
        || (value.length >= 20 && !/^[A-Za-z]+$/.test(value)));
      return secret && !isMask(value) && !isSettingRef(value) ? `${word}${gap}***${v.slice(end)}` : m;
    });
  return maskCredentialsField(maskDockerAuth(maskQuotedPassAndKey(first)))
    // GARDEN_KEY=x, ssh_key=x, Garden_Key=x. Not monkey=x, or a key: in code, which is most often a word.
    .replace(new RegExp(String.raw`(?<![\w.-])((?:[A-Z0-9_]*_)?KEY|[A-Za-z0-9_-]*[A-Za-z0-9][_-](?:key|Key|KEY))(=(?![=>])|[:\uFF1A][ \t]+(?=[^\s]*\d))(${FIELD_VALUE})`, 'g'),
      (m, key: string, sep: string, v: string) => (isSettingRef(v) || isMask(v) ? m : `${key}${sep}***`))
    // dbPass=x, mqttPass: x, DbPass=x, routerPw=x, sshKey=x. A camelCase key: in code only with a digit in the value, as above; code itself stays.
    .replace(new RegExp(String.raw`(?<![\w.-])(${CAMEL_PASS}|${CAMEL}Key)(=(?![=>])|[:\uFF1A][ \t]*)(${FIELD_VALUE})`, 'g'), (m, key: string, sep: string, v: string) => {
      if (isSettingRef(v) || isMask(v) || PLAIN_VALUE.test(v) || TEST_PASS.test(key) || looksLikeCode(v)) return m;
      return key.endsWith('Key') && sep !== '=' && !/\d/.test(v) ? m : `${key}${sep}***`;
    })
    .replace(/\b((?:Set-)?Cookie:)[ \t]*[^\n'"]+/gi, '$1 ***')
    .replace(/(?<![\w-])([\w-]*_session=)(?!\*)[^\s;,&'"]+/gi, '$1***')
    // A password stuck to -p. Not a port mapped in a docker line that happens to follow the word: -p3306:3306.
    // The whole shell word, its quoted and escaped pieces too: -p'made up' left "up'", -p'it'\''s-x' left "\''s-x'" (HB-0499).
    // A quote with no end goes to the end of the line.
    .replace(/\b((?:mysql|mysqldump|mariadb|mariadb-dump)(?:\s[^\n]{0,200}?)?\s-p)(?![\s*])(?!(?:\d{1,3}(?:\.\d{1,3}){3}:)?\d+:\d+(?:\/\w+)?(?:\s|$))(?:\\.|'[^'\n]*'?|"(?:\\.|[^"\\\n])*"?|[^\s'"\\]+)+/gm, '$1***')
    .replace(/\b(sshpass\s+-p\s*)(?![\s*])(?:\\.|'[^'\n]*'?|"(?:\\.|[^"\\\n])*"?|[^\s'"\\]+)+/g, '$1***')
    // The codes in a link, which sign someone in or take an account: /?claim=…, /join/…, /v1/invites/….
    .replace(/([?&#](?:claim|code|invite|reset|recovery|key|sig|signature)=)(?!\{)[^\s&#"'<>)]+/gi, '$1{code}')
    .replace(/(\/signin\/link\?t=)(?!\{)[^\s&#"'<>)]+/g, '$1{code}')
    .replace(/(\/(?:join|v1\/invites)\/)[A-Za-z0-9_-]{4,}(?![\w.-]*\.\w)/g, '$1{code}');
}

/**
 * A path as the value of a setting named like a credential (HB-0497): `token: /srv/Smith Family/x.pdf` kept
 * " Family/x.pdf", as the credential rules end a value at a space. Read as a path first, past its spaces, and
 * masked whole as the value it is. The names and separators are the ones those rules read (redactSecrets'
 * CRED_KEY and BARE_FIELD's separators, the value on the next line too; maskCredentialForms' pass, key and
 * camelCase names and options). A bracket around the value stays around its mask (`token: [***]`). The shell's
 * PWD and OLDPWD are folders, left to the path masks (isShellFolder), but in a connection string (Uid=sa;PWD=…).
 *
 * Only a value the credential rules would cut at a space: one they end anywhere else is theirs whole, and is not
 * read again (each value is read once, so a long query of them is linear). A file's whole path with a log's message
 * after it is theirs too: `token: /srv/x/key.pem failed while saving backup.tar` keeps its message. And a report
 * masked before this, which kept the rest of such a path after its `***` (`token: *** Family/x.pdf`), loses it now.
 */
const VALUE_SEP = String.raw`["']?(?:=(?![=>])|[:\uFF1A]\s*(?!\x60{3})|\s+=(?![=>])\s*|[ \t]*=>[ \t]*)[[(]?`;
const CREDENTIAL_PATH_LEADS = [
  new RegExp(String.raw`(?<![A-Za-z0-9_.-])(${CRED_KEY})${VALUE_SEP}`, 'gi'),
  new RegExp(String.raw`(?<![\w.-])((?:[\w.-]*[_.-])?(?:pass|pw))${VALUE_SEP}`, 'gi'),
  new RegExp(String.raw`(?<![\w.-])((?:[A-Z0-9_]*_)?KEY|[A-Za-z0-9_-]*[A-Za-z0-9][_-](?:key|Key|KEY)|${CAMEL_PASS}|${CAMEL}Key)${VALUE_SEP}`, 'g'),
  /(?<![^\s'"(])(--?[A-Za-z0-9_-]*(?:password|passwd|passphrase|pass|pwd|token|secret|api-?key))[ \t]+/gi,
];
// Where the credential rules end a bare value (redact.ts' BARE_VALUE).
const CREDENTIAL_VALUE = /[^\s,;&"'}\])]*/y;
/**
 * How many credential names inside one value are read (release review of wave 5): `pw=pw=pw=…` begins a name
 * inside the value before it, each value read again from there, the whole run read once per name (a log line of
 * a megabyte held the server for minutes). A value ends where the first read of it ended, from wherever in it a
 * name begins (CREDENTIAL_VALUE's characters do not depend on where it starts), and past this many names in one
 * value the rest of it is passed over: no log names a credential inside a credential's value eight times.
 */
const NAMES_IN_A_VALUE = 8;
function maskCredentialPaths(text: string): string {
  let out = text;
  for (const lead of CREDENTIAL_PATH_LEADS) {
    let done = '', last = 0, m: RegExpExecArray | null;
    // The value read last, and how many names in it were looked at.
    let runFrom = -1, runTo = -1, inRun = 0;
    lead.lastIndex = 0;
    while ((m = lead.exec(out))) {
      const at = m.index + m[0].length;
      if (/^(?:OLD)?PWD$/.test(m[1]!) && out[m.index - 1] !== ';') continue;
      let valueEnd: number;
      if (runFrom >= 0 && at >= runFrom && at <= runTo) {
        valueEnd = runTo;
        if (++inRun > NAMES_IN_A_VALUE) { lead.lastIndex = Math.max(lead.lastIndex, runTo); continue; }
      } else {
        CREDENTIAL_VALUE.lastIndex = at;
        valueEnd = at + CREDENTIAL_VALUE.exec(out)![0].length;
        runFrom = at; runTo = valueEnd; inRun = 1;
      }
      if (out[valueEnd] !== ' ' && out[valueEnd] !== '\t') continue;
      const value = out.slice(at, valueEnd);
      if ((value === '***' || ENDS_IN_FILE.test(value.slice(0, trailingAt(value, '.,:;!?')))) && proseAfter(out, valueEnd)) continue;
      let stop = valueEnd;
      if (value === '***') stop = fragmentEnd(out, valueEnd);
      else {
        PATH_START_AT.lastIndex = at;
        const start = PATH_START_AT.exec(out)?.[0];
        if (!start) continue;
        const path = readPath(out, at, start, true);
        if (path.named) stop = path.stop;
      }
      if (stop <= valueEnd) continue;
      done += `${out.slice(last, at)}***`;
      last = stop;
      lead.lastIndex = Math.max(lead.lastIndex, stop);
    }
    out = done + out.slice(last);
  }
  return out;
}
/**
 * Where the rest of a path an old mask cut short ends, or `from` when what follows is no such rest: up to six names
 * (capitalized, foreign, numbers), the last with a separator after its name, read on from there as a path is
 * (`*** Family/x.pdf`, `*** Fernsby Family/taxes 2026/x.pdf`), or a name ending like a file (`*** Family.pdf`). A
 * sentence after a mask stays: `PASSWORD=*** in .env`, `token: *** npx tsx scripts/x.ts`.
 */
function fragmentEnd(text: string, from: number): number {
  let i = from;
  for (let n = 0; n < 6; n++) {
    let w = i;
    while (text[w] === ' ' || text[w] === '\t') w++;
    if (w === i || w >= text.length) return from;
    let e = w;
    while (e < text.length && !/\s/.test(text[e]!)) e++;
    const word = text.slice(w, e);
    const core = word.slice(0, trimEnd(word, 0, word.length));
    if (beginsAnother(word) || SLASH_WORD.test(core) || !NAME_LIKE.test(core)) return from;
    if (/^[^\s=(){}[\]`"<>|;\\/]+[\\/]/.test(core)) {
      POSIX_RUN.lastIndex = w;
      let end = w + (POSIX_RUN.exec(text)?.[0].length ?? 0), stop = trimEnd(text, w, end);
      for (let k = 0; k < 12; k++) {
        const next = afterSpace(text, end, /[\\/]/, false);
        if (next.at === undefined) { if (next.end > end) stop = next.end; break; }
        POSIX_RUN.lastIndex = next.at;
        end = next.at + (POSIX_RUN.exec(text)?.[0].length ?? 0);
        stop = trimEnd(text, next.at, end);
      }
      return stop;
    }
    if (FILE_END.test(core)) return w + core.length;
    i = e;
  }
  return from;
}

/**
 * Credentials and paths masked as a log's first masking does it, before a report is made of it: the agent's log
 * and a failure's details are kept in the facts this way, and then masked for a public report (redactForPublic).
 * A path after a credential's name goes whole here too: redactSecrets alone left `token: *** Family/x.pdf`, and the
 * path's start was gone by the time the report's masks read it (HB-0497).
 */
export function redactReportSecrets(text: string): string {
  return redactSecrets(maskCredentialPaths(String(text ?? '')));
}

/**
 * The paths in JSON strings, judged as the strings read (HB-0499): `{"msg":"path=\/srv\/Quincy\/x.pdf"}`, a level
 * down (`"{\"p\":\"\\\/srv…\"}"`), with \u escapes or a mix of \/ and /. A string with an escape in it that parses as
 * JSON, where JSON puts a string (a line's start, after { [ , or :), is decoded, the strings inside it the same way (three levels at most), its paths masked (`mask`), and written
 * back as it was written: \/ for / and \u for what is not ASCII when it had them. One that does not parse is left
 * alone: a regex's "\/x\.md" has escapes JSON never writes. Each string is read once (one with no end on its line
 * ends the look for that line), so this is linear. `known`: the folders this install knows and its home, masked as
 * `mask` masks them first, for a path field's string, which is masked whole without `mask` (HB-2024).
 */
function maskJsonStrings(text: string, mask: (text: string) => string, known: (text: string) => string = (t) => t, depth = 0): string {
  if (depth >= 3 || !text.includes('\\')) return text;
  let out = '', last = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"' || text[i - 1] === '\\') continue;
    // Where JSON has a string: from a line's start or { [ , : to , : ] } or the line's end (a shell's
    // [ "$(awk '/^\/dev\/x/' "$f")" is not one).
    let b = i - 1;
    while (b >= 0 && b > i - 8 && (text[b] === ' ' || text[b] === '\t')) b--;
    let j = i + 1, escaped = false;
    for (; j < text.length && text[j] !== '"' && text[j] !== '\n'; j++) if (text[j] === '\\') { j++; escaped = true; }
    if (text[j] !== '"') { i = j; continue; }
    let a = j + 1;
    while (a < text.length && a < j + 8 && (text[a] === ' ' || text[a] === '\t')) a++;
    const json = (b < 0 || '{[,:\n\r'.includes(text[b]!)) && (a >= text.length || ',:]}\n\r'.includes(text[a]!));
    const raw = text.slice(i + 1, j);
    if (escaped && json) {
      let plain: string | undefined;
      try { plain = (JSON.parse(`"${raw}"`) as string).replace(/[\t\n\r\b\f]/g, (c) => LINE_ESCAPES[c]!); } catch { /* not JSON */ }
      // A field named for a path holds the path whole, as its key says, read as the string reads (HB-2024), once the
      // folders this install knows and its home are masked as everywhere: what then no longer starts like a path, or
      // has nothing more to mask, is read as any other string (`{path}/nightly.tar`, `~`). So is one kept whole: a
      // second path in it is read by `mask` (`\/usr\/lib\/python3:\/srv\/x` is `\/usr\/lib\/{path}`, as main had it).
      const kept = plain !== undefined && pathFieldBefore(text, i) ? known(plain) : undefined;
      const field = kept !== undefined ? fieldValueShown(kept) : undefined;
      if (field !== undefined && field !== kept) { out += text.slice(last, i + 1) + writtenAs(field, raw); last = j; }
      else if (plain !== undefined && /[/\\~%?]|mount/.test(plain)) {
        // Read between its quotes, as the string was: a quoted path is the whole of what is quoted.
        const quoted = mask(`"${maskJsonStrings(plain, mask, known, depth + 1)}"`);
        const masked = quoted.startsWith('"') && quoted.endsWith('"') && quoted.length > 1 ? quoted.slice(1, -1) : mask(plain);
        if (masked !== plain) { out += text.slice(last, i + 1) + writtenAs(masked, raw); last = j; }
      }
    }
    i = j;
  }
  return out + text.slice(last);
}
/**
 * A JSON string's \n, \t and the like, read as a control character of their own (U+0011 to U+0015): a path's run takes
 * it as it took the \ and the letter of the escape (`/opt/x.py\nfrom` read on as before), it is no space, no letter
 * and ASCII, and a path can start after it (`"saved\n/srv/x/y"`, where the n hid it).
 */
const LINE_ESCAPES: Record<string, string> = { '\t': '\x11', '\n': '\x12', '\r': '\x13', '\b': '\x14', '\f': '\x15' };
/** A string's text written back as JSON, its slashes, other scripts and line escapes as `raw` had them. */
function writtenAs(text: string, raw: string): string {
  let s = JSON.stringify(text).slice(1, -1).replace(/\\u001([1-5])/g, (_m, d: string) => `\\${'tnrbf'[Number(d) - 1]}`);
  if (raw.includes('\\/')) s = s.replace(/\//g, '\\/');
  if (/\\u[0-9A-Fa-f]{4}/.test(raw) && !/[^\x00-\x7f]/.test(raw)) s = s.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return s;
}

/**
 * A short password in three layouts main's passes leave (HB-1996), masked by one last pass over what they give that
 * only writes ***, so it can show nothing they do not. It runs only as text leaves (redactForView), on what the passes
 * give as they read the kept draft, so a draft any release kept is held to it too; what it writes is never kept, and
 * never read by the passes:
 * - an option's value is its whole shell word (`--password ***'second'`, `***"tart"`), and the word main leaves after
 *   it of an escaped space or quote goes too (`*** pie` from `plum\ pie`, and `*** ef gh"` from `"ab\"cd ef gh"` up to
 *   the lone closing quote), unless it is an option, a setting, an operator or a comment;
 * - a setting with spaces around its separator (`PASSWORD= plum`, `password : plum`): its value, one shell word, as
 *   the report's rules judge the same setting without them (`the token : expired` keeps its reason);
 * - a YAML block under a credential's name: the lines below `password: ***`, `password:` or `pass: |` indented more
 *   than the name; and in a JSON string main's form of one, `password: ***  plum\n  pie\n`, where `|\n` went with
 *   the mask (a failure's detail and the agent's log are kept so, redactReportSecrets).
 * After each mask it writes, the rest of a path an old mask cut short goes too (fragmentEnd), as after main's own.
 * Costs, all words main showed: the word after a masked option (`--password plum ok` shows `--password *** ***`),
 * in a JSON string the rest of a value's line after two spaces (`{"e":"token: abc  (expired)"}` loses `(expired)`),
 * where main's mask took part of a quote, the rest of the line (in compact JSON, as a failure's detail is kept, an
 * option's quoted value takes every later field on its line: `{"cmd":"x --password \"plum pie\" y","code":17}` gives
 * `{"cmd":"x --password ***`), and a value of a setting with spaces of more than 256 characters, all of it but where it
 * is an option, a comment or the next setting. A block indented by one space in a JSON
 * string is read as any other value (main's `***` and one space). Settings go first, so a block's rule reads the
 * name's line as they left it. A second read may mask a little more (a quote's extension took an option whose value
 * is then read alone), which no view meets: each reads the kept text afresh.
 * Then what the rules leave of a setting's value (maskSettingTails) and the options the option rule leaves
 * (maskMoreOptions), on what the steps above gave, so they read the text as before and what they mask stays masked;
 * the block rules read again after them, for a name's line left as a mask (`password: "***`).
 */
export function maskCredentialLayouts(text: string): string {
  return maskWrittenBlocksInString(maskCredentialBlocks(maskMoreOptions(maskSettingTails(maskIndentedWrittenSettings(layoutSteps(text))))));
}
/** The steps above, as stream S104 wrote them: what follows only adds masks to what they give. */
function layoutSteps(text: string): string {
  return maskOptionWords(maskWrittenBlocks(maskCredentialBlocks(maskSpacedSettings(text))));
}
type CredentialKind = 'cred' | 'pass' | 'key' | 'camel';
const CRED_NAME = new RegExp(String.raw`^(?:${CRED_KEY})$`, 'i');
const PASS_NAME = /^(?:[\w.-]*[_.-])?(?:pass|pw)$/i;
const KEY_NAME = /^(?:(?:[A-Z0-9_]*_)?KEY|[A-Za-z0-9_-]*[A-Za-z0-9][_-](?:key|Key|KEY))$/;
const CAMEL_NAME = new RegExp(String.raw`^(?:${CAMEL_PASS}|${CAMEL}Key)$`);
/** Which of the report's rules names a credential so: redactSecrets' CRED_KEY, or maskCredentialForms' pass, KEY or camelCase names. */
function credentialKind(name: string): CredentialKind | undefined {
  if (name.length > 128) return undefined;
  return CRED_NAME.test(name) ? 'cred' : PASS_NAME.test(name) ? 'pass' : KEY_NAME.test(name) ? 'key' : CAMEL_NAME.test(name) ? 'camel' : undefined;
}
/**
 * The masks the report's rules write (and older drafts' `<path>`, which they turn into `{path}`): only these are read
 * as masks here. A word in braces a person wrote (`PASSWORD= {plum}`, `{secret-plum}`) is a value like any other
 * (HB-2066); one shaped like a mask the rules write (`{path}`) cannot be told from theirs, as nothing marks theirs.
 */
const RULES_MASK = String.raw`\{(?:path|name|user|host|tailnet-host|email|ip|private-ip|mac|phone|id|bot)\}`;
/** Masks, references and quotes only: nothing of a value is left in it. */
// One star at a time: a run of them inside the repeated group (`\*+`) could be split every way before a letter that
// ends the match, which took seconds for 28 stars (release review C of wave 11); it matches the same strings.
const ONLY_MASKS = /^(?:\*|\{[a-z-]+\}|\$[A-Z_][A-Z0-9_]*|\$\{[A-Za-z_]\w*\}|["'])+$/;
/** A letter or a digit outside the masks: something of a value. */
const hasWord = (v: string) => /[\p{L}\p{N}]/u.test(v.replace(/\*\*\*|\{[a-z-]+\}/g, ''));
/** ONLY_MASKS and hasWord with only the rules' own masks for masks: what the steps after S104's read (HB-2066). */
const ONLY_RULES_MASKS = new RegExp(String.raw`^(?:\*|${RULES_MASK}|\$[A-Z_][A-Z0-9_]*|\$\{[A-Za-z_]\w*\}|["'])+$`);
const RULES_MASKS = new RegExp(String.raw`\*\*\*|${RULES_MASK}`, 'g');
const hasRulesWord = (v: string) => /[\p{L}\p{N}]/u.test(v.replace(RULES_MASKS, ''));
/** The rules' isMask, with only their own masks (RULES_MASK) for one in braces. */
const RULES_IS_MASK = new RegExp(String.raw`^["'\u201C\u2018]?(?:\*+|${RULES_MASK})["'\u201D\u2019]?[.,;:!?)\]}>]*$`);
const isRulesMask = (v: string) => RULES_IS_MASK.test(v) || (/^["']?\$\{[\w.?$()[\], ]*\}["\x27]?$/.test(v) && !/:[-=?+]/.test(v));
/**
 * No value: masks and references only, nothing but masks and marks (`~/{path}`, which main wrote whole and is left so),
 * or what the report's rules keep as one (a template's `${t.json.token}`).
 */
const noValue = (v: string) => ONLY_MASKS.test(v) || !hasWord(v) || isMask(v) || isSettingRef(v);
/** noValue with only the rules' own masks for masks (a person's `{plum}` is a value). */
const noRulesValue = (v: string) => ONLY_RULES_MASKS.test(v) || !hasRulesWord(v) || isRulesMask(v) || isSettingRef(v);
/** One of main's masks (`{path}`, `{name}`), read as one piece so a word that holds it is never cut inside it. */
const MASK_AT = /\{[a-z-]+\}/y;
const isLineEnd = (c: string | undefined) => c === undefined || c === '\n' || c === '\r';
/** Escape levels of a double quote a JSON string holds: written with 1, 3, 7 or 15 backslashes, at each depth. */
const ESCAPE_LEVELS = new Set([1, 3, 7, 15]);
/**
 * The close of a double quote written at escape level k that opened before `open`: the first " from `open` on its line
 * with k backslashes before it, or k + 2(k + 1)·n when backslashes end the value (quotedFieldMasker's reading), or -1.
 * Each level's search goes on from where its last one ended, so a line is read about once a level. The last pass's
 * reader only: what it finds is written over with ***, never handed to the report's other rules.
 */
function levelQuotes(text: string): (open: number, k: number) => number {
  const searched = new Map<number, { from: number; close: number; lineEnd: number }>();
  return (open, k) => {
    const had = searched.get(k);
    if (had && open >= had.from && (had.close >= 0 ? open <= had.close : open < had.lineEnd)) return had.close;
    let i = open;
    for (; i < text.length && text[i] !== '\n' && text[i] !== '\r'; i++) {
      if (text[i] !== '"') continue;
      let j = i;
      while (j > open && text[j - 1] === '\\') j--;
      const run = i - j;
      if (run >= k && (run - k) % (2 * (k + 1)) === 0) { searched.set(k, { from: open, close: i, lineEnd: i }); return i; }
    }
    searched.set(k, { from: open, close: -1, lineEnd: i });
    return -1;
  };
}
/** A quote written at a level below `k` at `at` (fewer backslashes, an escape level's count): the string around it ends. */
function closesOuter(text: string, at: number, k: number): boolean {
  let j = at;
  while (j < text.length && j - at < k && text[j] === '\\') j++;
  return j > at && j - at < k && ESCAPE_LEVELS.has(j - at) && text[j] === '"';
}
/**
 * Where the shell word that starts at `from` ends: pieces with nothing between them. A bare run goes to whitespace or
 * one of `; & | < > ( )` (a setting's to `, } ]` too); a backslash takes the next character; '…' goes to the next ' on
 * its line, "…" to the next " no backslash escapes. A quote with no close on its line takes the rest of the line when
 * it is the word's first piece, and otherwise ends the word, but a " that closes none opened before it on its line,
 * which is what main's mask leaves of an escaped one (`***"plum` from `\"plum`), is a character of the word. A double
 * quote written a level down (in a JSON string, `\"plum pie\"`) goes to the same quote written the same way.
 * `enclosing`: the quote an option sat right after
 * (`'--password ***', '--x'`), which ends the word after a piece where a separator or the line's end follows it.
 * A quote's search that found no close is not made again on its stretch of the line, and after a word's first piece
 * where it ends depends only on where the piece starts, so that is kept: a word read again from inside, as each name
 * in a run with no space starts one (`pw\t:pw\t:…`), is read on only to where the last read was, and each character
 * is read about once.
 */
function wordReader(text: string, quotes = lineQuotes(text)): (from: number, setting: boolean, enclosing?: string) => number {
  const ends = new Map<string, Map<number, number>>();
  const none: Record<string, [number, number]> = { '"': [-1, -1], "'": [-1, -1] };
  const found: Record<string, [number, number]> = { '"': [-1, -1], "'": [-1, -1] };
  const closeOf = (at: number, q: string): number => {
    if (at >= none[q]![0] && at < none[q]![1]) return -1;
    if (at >= found[q]![0] && at < found[q]![1]) return found[q]![1];
    for (let i = at + 1; i < text.length; i++) {
      const c = text[i]!;
      if (c === '\\' && q === '"') { if (isLineEnd(text[i + 1])) { none[q] = [at, i + 1]; return -1; } i++; continue; }
      if (c === '\n' || c === '\r') { none[q] = [at, i]; return -1; }
      if (c === q) { found[q] = [at, i]; return i; }
    }
    none[q] = [at, text.length];
    return -1;
  };
  const levelClose = levelQuotes(text);
  const stops = (c: string, setting: boolean, enclosing?: string) => /[\s;&|<>()\\"']/.test(c) || (setting && ',}]'.includes(c)) || c === enclosing;
  return (from, setting, enclosing) => {
    const key = `${setting ? 's' : 'o'}${enclosing ?? ''}`;
    const known = ends.get(key) ?? ends.set(key, new Map()).get(key)!, read: number[] = [];
    let i = from, pieces = 0;
    while (i < text.length) {
      if (pieces > 0) {
        const end = known.get(i);
        if (end !== undefined) { i = end; break; }
        read.push(i);
      }
      const c = text[i]!;
      if (/\s/.test(c) || ';&|<>()'.includes(c) || (setting && ',}]'.includes(c))) break;
      if (c === enclosing && pieces > 0 && (i + 1 >= text.length || /[\s,;:}\])]/.test(text[i + 1]!))) break;
      if (c === '\\') {
        // A run of backslashes at once: pairs, and an odd one's next character (a line's end ends the word).
        let j = i + 1;
        while (text[j] === '\\') j++;
        const close = text[j] === '"' && ESCAPE_LEVELS.has(j - i) ? levelClose(j + 1, j - i) : -1;
        if (close >= 0) {
          const k = j - i;
          i = close + 1; pieces++;
          // The string the value stands in closes right after it: the word ends there.
          if (closesOuter(text, i, k)) break;
          continue;
        }
        // An escaped quote closing nothing on its line, then what ends a string's value: the string the word stands in ends.
        if (pieces && text[j] === '"' && ESCAPE_LEVELS.has(j - i) && (j + 1 >= text.length || /[\s,;:}\])]/.test(text[j + 1]!))) break;
        if ((j - i) % 2 === 0) { i = j; pieces++; continue; }
        if (isLineEnd(text[j])) { i = j - 1; if (i > from) pieces++; break; }
        i = j + 1; pieces++; continue;
      }
      if (c === '"' || c === "'") {
        const close = closeOf(i, c);
        if (close >= 0) { i = close + 1; pieces++; continue; }
        if (pieces === 0) while (!isLineEnd(text[i])) i++;
        else if (c === '"' && quotes(i, i).before % 2 === 0) { i++; continue; }
        break;
      }
      while (i < text.length) {
        if (text[i] === '{') { MASK_AT.lastIndex = i; if (MASK_AT.test(text)) { i = MASK_AT.lastIndex; continue; } }
        if (stops(text[i]!, setting, enclosing)) break;
        i++;
      }
      pieces++;
    }
    for (const at of read) known.set(at, i);
    return i;
  };
}
/**
 * A word that ends in a backslash had the space after it escaped a level down (`plum\\ pie` in a JSON string, where the
 * shell's `\ ` is written so): the words after it are the same word, to one that does not. Where a chain from a word's
 * end ends is kept, as the word reader keeps a word's, so a chain read again from inside it is not read to its end again.
 */
function escapedSpaces(text: string, word: ReturnType<typeof wordReader>): (end: number, setting: boolean, enclosing?: string) => number {
  const ends = new Map<string, Map<number, number>>();
  return (end, setting, enclosing) => {
    const key = `${setting ? 's' : 'o'}${enclosing ?? ''}`;
    const known = ends.get(key) ?? ends.set(key, new Map()).get(key)!, read: number[] = [];
    let to = end;
    while (text[to - 1] === '\\' && (text[to] === ' ' || text[to] === '\t')) {
      const had = known.get(to);
      if (had !== undefined) { to = had; break; }
      read.push(to);
      let v = to;
      while (text[v] === ' ' || text[v] === '\t') v++;
      const e = isLineEnd(text[v]) ? v : word(v, setting, enclosing);
      if (e === v) break;
      to = e;
    }
    for (const at of read) known.set(at, to);
    return to;
  };
}
/**
 * Where a mask written at `[at, end)` ends once the rest of a path an old mask cut short goes with it, as after main's.
 * With no space after it there is none (fragmentEnd's answer), so neither is asked, as proseAfter reads a run to its end.
 */
const withFragment = (text: string, end: number) => (text[end] !== ' ' && text[end] !== '\t' ? end
  : proseAfter(text, end) ? end : Math.max(end, fragmentEnd(text, end)));

const OPTION_WORD = /(^|[\s'"(])(--?[A-Za-z0-9_-]*(?:password|passwd|passphrase|pass|pwd|token|secret|api-?key))(?:[ \t]+|=)/gim;
/** The unescaped double quotes of a line, counted once a line: how many from `at` on and before it, and the first from `from` on. */
function lineQuotes(text: string): (at: number, from: number) => { count: number; before: number; first: number } {
  let lineAt = -1, lineEnd = -1, quotes: number[] = [];
  const index = (p: number) => { let lo = 0, hi = quotes.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (quotes[mid]! < p) lo = mid + 1; else hi = mid; } return lo; };
  return (at, from) => {
    if (at < lineAt || at > lineEnd) {
      lineAt = text.lastIndexOf('\n', at - 1) + 1;
      lineEnd = text.indexOf('\n', at);
      if (lineEnd < 0) lineEnd = text.length;
      quotes = [];
      for (let i = lineAt; i < lineEnd; i++) {
        if (text[i] === '\\') i++;
        else if (text[i] === '"') quotes.push(i);
      }
    }
    const a = index(at), f = index(from);
    return { count: quotes.length - a, before: a, first: f < quotes.length ? quotes[f]! : -1 };
  };
}
/**
 * An option's value as its whole shell word, and what main leaves of one after its *** (HB-1996): the next word (a mask
 * too), unless it is an option, a setting, an operator or a comment, and on to a lone closing quote later on the line (an odd count
 * of them after the *** and an even one before it: the line's quotes do not pair, as main's mask took the opening one),
 * which closed a quoted value main read only to an escaped quote in it. A reference ($TOKEN)
 * is no value masked, and what follows it is another word. `--password=` too: main masks its value as a setting's.
 */
function maskOptionWords(text: string): string {
  if (!/pass|pwd|token|secret|api/i.test(text)) return text;
  const quotes = lineQuotes(text), word = wordReader(text, quotes), spaced = escapedSpaces(text, word);
  let out = '', last = 0, m: RegExpExecArray | null;
  OPTION_WORD.lastIndex = 0;
  while ((m = OPTION_WORD.exec(text))) {
    const at = m.index + m[0].length;
    if (at < last || isLineEnd(text[at]) || /[\s-]/.test(text[at]!)) continue;
    const enclosing = m[1] === '"' || m[1] === "'" ? m[1] : undefined;
    const end = word(at, false, enclosing);
    if (end === at) continue;
    const value = text.slice(at, end);
    const masked = !noValue(value);
    if (masked) { out += `${text.slice(last, at)}***`; last = end; }
    else if (!value.includes('***')) continue;
    let w = end;
    while (text[w] === ' ' || text[w] === '\t') w++;
    if (w > end && !isLineEnd(text[w])) {
      const next = word(w, false, enclosing);
      const residue = text.slice(w, next);
      // A mask there goes as *** too, so the rest of a path after it goes with it (`*** {name} Fernsby/x.pdf`).
      if (next > w && !/^-|^#|^[A-Za-z_][\w.-]*=/.test(residue)) {
        let to = spaced(next, false, enclosing);
        const q = quotes(end, to);
        if (q.count % 2 === 1 && q.before % 2 === 0 && q.first >= to) { const lone = to; to = q.first; while (to > lone && /\s/.test(text[to - 1]!)) to--; }
        // Masks and marks alone, with nothing after them to take, are left as they are.
        if (hasWord(text.slice(w, withFragment(text, to)))) { out += `${text.slice(last, w)}***`; last = to; }
      }
    }
    if (last > at) last = withFragment(text, last);
    OPTION_WORD.lastIndex = Math.max(OPTION_WORD.lastIndex, last);
  }
  return out + text.slice(last);
}

/**
 * A setting with spaces around its separator, which the report's rules read only without them: `PASSWORD= plum`,
 * `password : plum` (a JSON string's `\t` too), `Uid=garden;PWD= plum;`. Its value is one shell word (to `, } ]` too), masked as the rules judge
 * the setting written without the spaces, but where it is an option, a comment, the next setting, a mask, a reference or nothing.
 * After `= `, code stays (`getPass(`, `cfg.secret`), as after a spaced `=`; a quoted value is a value. The colon form
 * right after a lowercase word is a sentence, and goes as one after a bare `password` does: `the token : expired`
 * stays, `your password : hunter2` goes. The shell's PWD and OLDPWD are folders but in a connection string. A value
 * the rules masked part of goes whole, so a credential learned since a draft was kept takes the rest of its word.
 * A name starts after a written break's or tab's letter (`\npassword : plum`), never on it, so a run of written tabs
 * holds no name. A value of more than VALUE_CAP characters goes but where it starts as an option, a comment or the
 * next setting, which is all that is read of it: each name in a run with no space reads the rest of the run as its value.
 */
const SPACED_SETTING = /(?:(?<![A-Za-z0-9_.\-\\])|(?<=\\)(?![nrt])|(?<=\\[nrt]))([A-Za-z0-9_.-]*[A-Za-z0-9])(?:=(?![=>])[ \t]+|(?:[ \t]|\\t)+[:\uFF1A](?![:=])[ \t]*)/g;
const VALUE_CAP = 256;
function maskSpacedSettings(text: string): string {
  const word = wordReader(text), spaced = escapedSpaces(text, word);
  let out = '', last = 0, m: RegExpExecArray | null;
  SPACED_SETTING.lastIndex = 0;
  while ((m = SPACED_SETTING.exec(text))) {
    const start = m.index, name = m[1]!;
    const at = m.index + m[0].length, colon = !m[0].slice(name.length).startsWith('=');
    const kind = credentialKind(name);
    if (!kind || start < last) continue;
    const end = spaced(word(at, true), true);
    if (end === at) continue;
    const goes = end - at > VALUE_CAP ? !/^[-#]|^[A-Za-z_][\w.-]*=/.test(text.slice(at, at + VALUE_CAP))
      : spacedValueGoes(text, start, name, kind, colon, text.slice(at, end), end);
    if (!goes) continue;
    out += `${text.slice(last, at)}***`;
    last = withFragment(text, end);
    SPACED_SETTING.lastIndex = Math.max(SPACED_SETTING.lastIndex, last);
  }
  return out + text.slice(last);
}
/** The letter of a written break or tab at any level (`\n`, `\\n`), as the block rules read one: a name read from it starts after it. */
function escapedLetter(text: string, at: number): boolean {
  return /[nrt]/.test(text[at] ?? '') && text[at - 1] === '\\';
}
/** A lowercase word and a space right before `at`: `the token`, `your password`. */
function afterLowercaseWord(text: string, at: number): boolean {
  let j = at;
  while (j > 0 && at - j < 20 && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;
  if (j === at) return false;
  const e = j;
  while (j > 0 && e - j < 40 && text[j - 1]! >= 'a' && text[j - 1]! <= 'z') j--;
  return j < e && (j === 0 || !/[\w.-]/.test(text[j - 1]!));
}
function spacedValueGoes(text: string, nameAt: number, name: string, kind: CredentialKind, colon: boolean, value: string, end: number): boolean {
  if (/^[-#]/.test(value) || /^[A-Za-z_][\w.-]*=/.test(value) || noValue(value)) return false;
  if (/^(?:OLD)?PWD$/.test(name) && text[nameAt - 1] !== ';' && /^["']?(?:\/|~|\{path)/.test(value)) return false;
  if (!colon && !/^["']/.test(value) && (value.includes('[') || /^(?:null|undefined|None|nil|true|false|await|new|this|self)$/.test(value)
    || (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(value) && (text[end] === '(' || value.includes('.'))))) return false;
  // A value the rules masked part of (a credential known by then, `zqaa***`): the rest of it goes, whatever its shape.
  if (value.includes('***')) return true;
  const bare = value.replace(/^["']/, '').slice(0, trailingAt(value.replace(/^["']/, ''), '.,;:!?)\'"'));
  if (colon && afterLowercaseWord(text, nameAt)) return hasLetterAndDigit(bare) || (manyDigits(bare) && !/^(?:token|api)/i.test(name));
  if (kind === 'cred') return true;
  if (kind === 'key') return !colon || /\d/.test(value);
  if (kind === 'camel') return !(PLAIN_VALUE.test(bare) || TEST_PASS.test(name) || looksLikeCode(value) || (name.endsWith('Key') && colon && !/\d/.test(value)));
  if (name.length > 4 && !TEST_PASS.test(name)) return true;
  return !PLAIN_VALUE.test(bare) && (!colon || name === 'PASS' || hasLetterAndDigit(bare) || manyDigits(bare));
}

/**
 * What the rules leave of a credential setting's value, read from its *** or its opening quote (HB-2049, HB-2050,
 * HB-2060, HB-2063, HB-2064):
 * - after its *** and a space, the next word: the rest of the value when an escaped space split it (`PASSWORD=*** pie`
 *   from `plum\ pie`), or another setting's value when the mask took that setting's name (`password=*** hunter2` from
 *   `password=C:/x y/M),password: hunter2`; `*** : hunter2` keeps only its colon). It goes as after an option's, and
 *   the rest of a path with it, unless it is an option, a setting, a key, a comment, an operator, masks alone, or a word
 *   a sentence goes on with (`PASSWORD=*** in .env` stays, as the rules keep it); after a mask in quotes too, which is
 *   what the rules leave of a quoted value with an escaped quote in it (`password="***" pie` from `"plum\" pie`);
 * - a colon setting first on its line (after spaces and a list's `- `, after a real or a written break) is YAML: the
 *   rest of its line goes (`password: *** pie garden`), up to a comment, a setting or another key;
 * - a quote right after its *** with a word in it, where the rules took the value only up to an escaped quote
 *   (`password=***"zqb\""` from `password=zqa\"zqb\"` in a JSON string): the whole shell word from the *** goes, to
 *   the quote that closes it, which in a JSON string is the string's own (the rest of that string goes);
 * - a quote that opens the value and has no close on its line (`PASSWORD="plum`, `token: 'abc def`): the rest of the
 *   line (a single quote in a JSON string: the rest of the string), so the block rule then reads `password: "***` and
 *   takes the lines below it, as a double-quoted YAML value over two lines is. After a YAML name, first on its line,
 *   the lines down to the quote's close go too, however they are indented, unless a key, a setting, a heading, a
 *   fence or a tag starts a line first, or the close is more than CLOSE_BELOW_LINES lines down (`password: "plum\npie"`
 *   shows `password: "***\n***"`, as a YAML reader takes the value to its close; an apostrophe inside a word closes
 *   no single quote).
 *   A quote written a level down (`{"e":"password= \"{name} plum"}`) with no close at its level goes, with the rest of
 *   the string it is in.
 * - a value in braces a person wrote (`PASSWORD= {plum}`, `{secret-plum}`), which only the rules' own masks are not.
 * The setting is read back from its *** or quote a bounded way, and each word, line or quote's close once.
 */
function maskSettingTails(text: string): string {
  if (!/\*\*\*|["']|\{[a-z-]+\}/.test(text)) return text;
  const quotes = lineQuotes(text), word = wordReader(text, quotes), spaced = escapedSpaces(text, word), level = levelQuotes(text);
  const cap = stringCaps(text);
  let sqFrom = -1, sqTo = -1, sqClose = -1, leFrom = -1, leTo = -1;
  // The next ' on the line after `at`; a search is not made again inside its stretch.
  const singleClose = (at: number) => {
    if (at > sqFrom && at < sqTo) return sqClose;
    let i = at + 1;
    while (i < text.length && !isLineEnd(text[i]) && text[i] !== "'") i++;
    sqFrom = at; sqClose = text[i] === "'" ? i : -1; sqTo = i;
    return sqClose;
  };
  const lineEnd = (at: number) => {
    if (at >= leFrom && at <= leTo) return leTo;
    let i = at;
    while (i < text.length && !isLineEnd(text[i])) i++;
    leFrom = at; leTo = i;
    return i;
  };
  // The quote that closes one opened at `at` on one of the CLOSE_BELOW_LINES lines below, before a line a key, a
  // setting, a heading, a fence or a tag starts (the report's own sections are never part of a value); -1 if none.
  // An apostrophe inside a word (`it's`, `doesn't`) closes no single quote. There is one look a line (the quote right
  // after a YAML name first on its line), so each line is read by at most that many looks.
  const closeBelow = (at: number, q: string) => {
    let i = lineEnd(at);
    for (let lines = 0; i < text.length && lines < CLOSE_BELOW_LINES; lines++) {
      i++;
      if (text[i - 1] === '\r' && text[i] === '\n') i++;
      YAML_LINE_KEY.lastIndex = i;
      REPORT_LINE.lastIndex = i;
      if (YAML_LINE_KEY.test(text) || REPORT_LINE.test(text)) break;
      for (; i < text.length && !isLineEnd(text[i]); i++) {
        if (text[i] !== q) continue;
        if (q === '"') { if (!escapedAt(text, i)) return i; continue; }
        if (text[i + 1] === "'") { i++; continue; }
        if (!(/[\p{L}\p{N}]/u.test(text[i - 1] ?? '') && /[\p{L}\p{N}]/u.test(text[i + 1] ?? ''))) return i;
      }
    }
    return -1;
  };
  // A double quote that closes the JSON string it is in, with what may follow a JSON string after it (spaces, then `,`
  // `}` `]` `:` or the line's end: `"password="} retrying`): no value's opening quote. One with a letter after it
  // (`log "x PASSWORD="plum`, HB-2063) opens one. The spaces after a quote are read once: each quote has its own.
  const closesField = (at: number) => {
    if (cap(at) !== at) return false;
    let j = at + 1;
    while (text[j] === ' ' || text[j] === '\t') j++;
    return isLineEnd(text[j]) || ',}]:'.includes(text[j]!);
  };
  const ANCHOR = /\*\*\*(?!\*)|["']|\{[a-z-]+\}/g;
  let out = '', last = 0, m: RegExpExecArray | null;
  const write = (from: number, until: number) => {
    const to = wholeEscapes(text, from, until);
    out += `${text.slice(last, from)}${starsKeepingBreaks(text.slice(from, to))}`;
    last = to;
    ANCHOR.lastIndex = Math.max(ANCHOR.lastIndex, to);
  };
  while ((m = ANCHOR.exec(text))) {
    const at = m.index;
    if (at < last) continue;
    // A mask in quotes (`"***"`, `\"***\"`) is read from its opening quote; a quote a level down, from its backslashes.
    const run = m[0] === '***' ? quotedMask(text, at) : m[0] === '"' ? backslashesBefore(text, at) : 0;
    if (m[0] === '"' && run && !ESCAPE_LEVELS.has(run)) continue;
    const setting = settingBefore(text, at - run);
    if (!setting) continue;
    // A value in braces a person wrote (`PASSWORD= {plum}`): only the rules' own masks are masks (HB-2066). It goes,
    // and what follows it is read as after a mask; so is what follows `***}`, what the rules leave of `{plum}`.
    let tail = m[0] === '***' ? at + 3 + run : -1;
    if (m[0][0] === '{') {
      const to = Math.min(withFragment(text, word(at, true)), cap(at));
      if (noRulesValue(text.slice(at, to))) continue;
      write(at, to);
      tail = to;
    } else if (tail >= 0 && !run && text[tail] === '}' && (text[tail + 1] === ' ' || text[tail + 1] === '\t')) tail++;
    if (tail >= 0) {
      const after = text[tail];
      if (after === ' ' || after === '\t') {
        let w = tail;
        while (text[w] === ' ' || text[w] === '\t') w++;
        // Nothing past the close of the JSON string the setting is in: the fields after it stay.
        const end = cap(tail);
        if (isLineEnd(text[w]) || w >= end) continue;
        const line = setting.colon ? lineItStarts(text, setting.nameAt) : undefined;
        if (line) {
          let e = Math.min(yamlValueEnd(text, w, line === 'written'), end);
          while (e > w && (text[e - 1] === ' ' || text[e - 1] === '\t')) e--;
          if (e > w && hasRulesWord(text.slice(w, e))) write(w, e);
          continue;
        }
        let v = w, next = Math.min(word(v, true), end);
        if (/^[:=\uFF1A]$/.test(text.slice(v, next))) {
          v = next;
          while (text[v] === ' ' || text[v] === '\t') v++;
          if (isLineEnd(text[v]) || v >= end) continue;
          next = Math.min(word(v, true), end);
        }
        const residue = text.slice(v, next);
        if (next === v || SETTING_RESIDUE_KEPT.test(residue) || (v === w && sentenceGoesOn(bareWord(residue).toLowerCase()))) continue;
        // A setting written with spaces round its separator (`PASSWORD=*** api_key = ***`) keeps its name.
        if (/^[A-Za-z_][\w.-]*$/.test(residue) && SPACED_SEPARATOR_AFTER.test(text.slice(next, next + 66))) continue;
        const to = Math.min(beforeWrittenBreak(text, v, withFragment(text, spaced(next, true))), end);
        if (hasRulesWord(text.slice(v, to))) write(w, to);
      } else if (m[0] === '***' && !run && (after === '"' || after === "'" || after === '\\')) {
        let j = at + 3;
        while (j < text.length && j - at < 64 && (text[j] === '"' || text[j] === "'" || text[j] === '\\')) j++;
        if (!/[\p{L}\p{N}{]/u.test(text[j] ?? '')) continue;
        // No further than the close of the JSON string it is in, but for a quote right after the mask: that is what the
        // rules left of an escaped one (`password=***"plum\""`, HB-2064), and the value goes on past it, to the close of
        // the string that quote leaves it in (a level down, the escaped close of the string the setting was in).
        const close = cap(at + 3), limit = close > at + 3 ? close : cap(at + 4);
        const e = beforeWrittenBreak(text, at, Math.min(word(at, true), limit));
        if (e <= at + 3 || !hasRulesWord(text.slice(at + 3, e))) continue;
        let to = Math.min(withFragment(text, e), limit);
        // In that form the word's last quote, before what ends a field, is the string's own close: it stays.
        if (close === at + 3 && to > at + 4 && text[to - 1] === '"' && !escapedAt(text, to - 1) && (to >= text.length || /[,}\]\s]/.test(text[to]!))) to--;
        write(at, to);
      }
      continue;
    }
    // A quote a level down (`\"plum`): one with a close at its level is the rules' to read; one with none goes to the
    // end of the string it is in (HB-2063 in a failure's details).
    if (run) {
      if (level(at + 1, run) >= 0) continue;
      let stop = level(at + 1, (run - 1) / 2);
      // No close at the level below its own: the close of the string it is in, whatever that string's level.
      if (stop < 0) { const inside = cap(at - run); stop = inside < text.length ? inside : lineEnd(at); }
      while (stop > at + 1 && text[stop - 1] === '\\') stop--;
      // The opening quote goes with it, so the rules read what is left as they read a mask, again the same.
      if (!noRulesValue(text.slice(at + 1, stop))) write(at - run, stop);
      continue;
    }
    // A quote that opens the value: one with a close on its line is the rules' to read.
    if (m[0] === '"' ? quotes(at, at).count > 1 || closesField(at) : singleClose(at) >= 0) continue;
    // A single quote in a JSON string goes to that string's close, at its own level (a string a level down closes at
    // its escaped quote, not at the outer string's).
    const inside = m[0] === "'" ? cap(at) : text.length;
    const inString = inside < text.length ? inside : -1;
    let stop = inString >= 0 ? inString : lineEnd(at);
    const close = inString < 0 && setting.colon && lineItStarts(text, setting.nameAt) === 'real' ? closeBelow(at, m[0]) : -1;
    if (close >= 0) {
      // Each line's words down to the close, its indent and line breaks kept.
      for (let from = at + 1; from < close;) {
        let to = Math.min(lineEnd(from), close), e = to;
        while (e > from && (text[e - 1] === ' ' || text[e - 1] === '\t')) e--;
        if (e > from && !noRulesValue(text.slice(from, e))) write(from, e);
        from = to;
        while (from < close && (isLineEnd(text[from]) || text[from] === ' ' || text[from] === '\t')) from++;
      }
      continue;
    }
    while (stop > at + 1 && (text[stop - 1] === ' ' || text[stop - 1] === '\t')) stop--;
    if (!noRulesValue(text.slice(at + 1, stop))) write(at + 1, stop);
  }
  return out + text.slice(last);
}
/**
 * `to`, or the first written break (backslashes and n or r) in `[from, to)`: a word read on past one leaves the lines
 * below to the block rules, which mask them line by line (`password: ***  plum\n  pie` as main leaves a block).
 */
function beforeWrittenBreak(text: string, from: number, to: number): number {
  for (let i = from; i < to; i++) {
    if (text[i] !== '\\') continue;
    let j = i;
    while (text[j] === '\\') j++;
    if (j < to && (text[j] === 'n' || text[j] === 'r')) return i;
    i = j;
  }
  return to;
}
/** The backslashes right before `at` (at most 16): a quote's escape level. */
function backslashesBefore(text: string, at: number): number {
  let j = at;
  while (j > 0 && at - j < 16 && text[j - 1] === '\\') j--;
  return at - j;
}
/** The length of the quote after a *** at `at` when the same quote opens right before it (`"***"`, `\"***\"`, `'***'`), or 0. */
function quotedMask(text: string, at: number): number {
  let j = at + 3;
  while (j < text.length && j - at < 19 && text[j] === '\\') j++;
  if (text[j] !== '"' && text[j] !== "'") return 0;
  const run = j + 1 - (at + 3);
  return at >= run && text.slice(at - run, at) === text.slice(at + 3, j + 1) ? run : 0;
}
/** A sentence's or a log's word (the rules' own lists, and `and`, `of`, `the`): one right after a setting's *** stays (`PASSWORD=*** in .env`). */
const sentenceGoesOn = (word: string) => SENTENCE_WORDS.has(word) || LOG_WORDS.has(word) || word === 'and' || word === 'of' || word === 'the';
/** What after a setting's *** is no part of its value: an option, a comment, a setting, a key. */
const SETTING_RESIDUE_KEPT = /^-|^#|^[A-Za-z_][\w.-]*(?:=|[:\uFF1A](?=\s|$))/;
/** Spaces, then a setting's separator and a space or the line's end: the word before is a setting's name. */
const SPACED_SEPARATOR_AFTER = /^[ \t]{1,64}[=:\uFF1A](?=[ \t\r\n]|$)/;
/**
 * The credential setting whose value starts at `at`, read back from it: `=` after the name (spaces between too, as the
 * rules read `password = …`), or a colon with spaces or a JSON string's written tab before it, and spaces after either,
 * or a break after a colon with nothing else after it. A name starts after a written break's or tab's letter
 * (`\npassword`), never on it; `==`, `!=`, `+=` and `::` have no name before their separator.
 */
function settingBefore(text: string, at: number): { nameAt: number; colon: boolean } | undefined {
  let j = at;
  while (j > 0 && at - j < 16 && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;
  // A value on the line below a name with nothing after its colon (`password:\n  ***`), after a real or a written break.
  let k = j;
  if (text[k - 1] === '\n' || text[k - 1] === '\r') k -= text[k - 1] === '\n' && text[k - 2] === '\r' ? 2 : 1;
  else if ((text[k - 1] === 'n' || text[k - 1] === 'r') && text[k - 2] === '\\') {
    k--;
    while (k > 0 && j - k < 16 && text[k - 1] === '\\') k--;
    if (text[k - 1] === 'r' && text[k - 2] === '\\' && text[j - 1] === 'n') { k--; while (k > 0 && j - k < 32 && text[k - 1] === '\\') k--; }
  }
  if (k < j) {
    while (k > 0 && j - k < 48 && (text[k - 1] === ' ' || text[k - 1] === '\t')) k--;
    if (text[k - 1] === ':' || text[k - 1] === '\uFF1A') j = k;
  }
  const sep = text[j - 1];
  if (sep !== '=' && sep !== ':' && sep !== '\uFF1A') return undefined;
  const colon = sep !== '=';
  let e = j - 1;
  while (e > 0 && j - 1 - e < 16) {
    if (text[e - 1] === ' ' || text[e - 1] === '\t') e--;
    else if (colon && text[e - 1] === 't' && text[e - 2] === '\\') e -= 2;
    else break;
  }
  let s = e;
  while (s > 0 && e - s <= 128 && /[A-Za-z0-9_.-]/.test(text[s - 1]!)) s--;
  if (e - s > 128) return undefined;
  if (s < e && text[s - 1] === '\\' && /[nrt]/.test(text[s]!)) s++;
  const name = text.slice(s, e);
  return /[A-Za-z0-9]$/.test(name) && credentialKind(name) ? { nameAt: s, colon } : undefined;
}
/** Whether a name at `nameAt` is first on its line, after spaces (written tabs too) and a list's `- `: after a real break or a written one. */
function lineItStarts(text: string, nameAt: number): 'real' | 'written' | undefined {
  let j = nameAt;
  while (j > 0 && nameAt - j < 64) {
    const c = text[j - 1];
    if (c === ' ' || c === '\t' || (c === '-' && (text[j] === ' ' || text[j] === '\t'))) j--;
    else if (c === 't' && text[j - 2] === '\\' && text[j - 3] !== '\\') j -= 2;
    else break;
  }
  if (j === 0 || text[j - 1] === '\n' || text[j - 1] === '\r') return 'real';
  return (text[j - 1] === 'n' || text[j - 1] === 'r') && text[j - 2] === '\\' ? 'written' : undefined;
}
/**
 * Options the option rule leaves (HB-2060, HB-2064, HB-2066): one written right after `; , & | ) } ] = \` [` or a
 * written break's or tab's letter (`run;--password plum`, `x\n--token plum`), or with a written tab after it, at any
 * escape level (`--password\tplum` in a JSON string); and a value it left as masks alone, which with only the rules' own masks for
 * masks is a value: in braces a person wrote (`--password {plum}`), or with an escaped space after it (`'{name}'\\ plum`
 * a level down). The value is its whole shell word, past escaped spaces, and then the word after it as the option rule
 * takes one (an option, a setting or a comment stays); one the option rule masked is `***` and stays.
 */
const MORE_OPTION = /(?:(?<![^\s'"(])|(?<=[;,&|)}\]=`[])|(?<=\\[nrt]))(--?[A-Za-z0-9_-]*(?:password|passwd|passphrase|pass|pwd|token|secret|api-?key))(?:[ \t]+|=|(?:\\+t)+[ \t]*)/gi;
function maskMoreOptions(text: string): string {
  if (!/pass|pwd|token|secret|api/i.test(text)) return text;
  const quotes = lineQuotes(text), word = wordReader(text, quotes), spaced = escapedSpaces(text, word), cap = stringCaps(text);
  let out = '', last = 0, m: RegExpExecArray | null;
  MORE_OPTION.lastIndex = 0;
  while ((m = MORE_OPTION.exec(text))) {
    const at = m.index + m[0].length;
    if (at < last || isLineEnd(text[at]) || /[\s-]/.test(text[at]!)) continue;
    const lead = text[m.index - 1];
    const enclosing = lead === '"' || lead === "'" ? lead : undefined;
    // Nothing past the close of the JSON string the option is in: the fields after it stay.
    const close = cap(at);
    const end = Math.min(word(at, false, enclosing), close);
    if (end <= at) continue;
    const to = Math.min(withFragment(text, spaced(end, false, enclosing)), close);
    if (noRulesValue(text.slice(at, to))) continue;
    const kept = wholeEscapes(text, at, to);
    out += `${text.slice(last, at)}${starsKeepingBreaks(text.slice(at, kept))}`;
    last = kept;
    // Then the word after it, as the option rule takes after a value it masks, so a second read is the same.
    let w = to;
    while (text[w] === ' ' || text[w] === '\t') w++;
    if (w > to && w < close && !isLineEnd(text[w])) {
      const next = Math.min(word(w, false, enclosing), close), after = Math.min(withFragment(text, spaced(next, false, enclosing)), close);
      if (next > w && !/^-|^#|^[A-Za-z_][\w.-]*=/.test(text.slice(w, next)) && hasRulesWord(text.slice(w, after))) { const kept2 = wholeEscapes(text, w, after); out += `${text.slice(last, w)}${starsKeepingBreaks(text.slice(w, kept2))}`; last = kept2; }
    }
    MORE_OPTION.lastIndex = Math.max(MORE_OPTION.lastIndex, last);
  }
  return out + text.slice(last);
}
/**
 * `to`, or one before it when an odd run of backslashes ends `[from, to)`: its last backslash escapes the character after
 * the stretch (`\"` in a JSON string), so a mask never takes a backslash from what it escapes and the JSON stays whole.
 */
function wholeEscapes(text: string, from: number, to: number): number {
  let j = to;
  while (j > from && text[j - 1] === '\\') j--;
  return (to - j) % 2 === 1 ? to - 1 : to;
}
/** The escape level of a double quote after `run` backslashes (levelQuotes' reading: 0, 1, 3, 7 or 15), or -1. */
function quoteLevel(run: number): number {
  for (const k of [0, 1, 3, 7, 15]) if (run >= k && (run - k) % (2 * (k + 1)) === 0) return k;
  return -1;
}
/**
 * Where the JSON string a position is in closes: the next quote of the innermost escape level with an odd count of its
 * quotes before the position on its line (`"detail":"token: *** expired","code":401` ends at the quote after
 * `expired`, and a string a level down at its `\"`), or the text's length. The last pass's readers of the words after a
 * setting's mask and of an option's value stop there, so the fields after the string stay and the JSON stays whole (a
 * quote glued to a mask is the glued rule's: what the rules left of an escaped one). A line's quotes are found once,
 * while the positions asked go on.
 */
function stringCaps(text: string): (at: number) => number {
  let lineAt = -1, lineEnd = -1;
  const byLevel = new Map<number, number[]>();
  const index = (list: number[], p: number) => { let lo = 0, hi = list.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid]! < p) lo = mid + 1; else hi = mid; } return lo; };
  return (at) => {
    if (at < lineAt || at > lineEnd) {
      lineAt = at;
      while (lineAt > 0 && !isLineEnd(text[lineAt - 1])) lineAt--;
      lineEnd = at;
      while (lineEnd < text.length && !isLineEnd(text[lineEnd])) lineEnd++;
      byLevel.clear();
      for (let i = lineAt, run = 0; i < lineEnd; i++) {
        if (text[i] === '\\') { run++; continue; }
        if (text[i] === '"') {
          const k = quoteLevel(run);
          // A quote a level down closes where the backslashes that escape it start.
          if (k >= 0) (byLevel.get(k) ?? byLevel.set(k, []).get(k)!).push(i - k);
        }
        run = 0;
      }
    }
    let close = text.length;
    for (const list of byLevel.values()) {
      const before = index(list, at);
      if (before % 2 === 1 && before < list.length) close = Math.min(close, list[before]!);
    }
    return close;
  };
}
/**
 * `***` for a stretch the last pass masks, keeping each line break in it: a backslash before a break makes a shell word
 * go on to the next line, and a line is never lost (the block rules, and the person reading, count on them).
 */
function starsKeepingBreaks(stretch: string): string {
  return /[\r\n]/.test(stretch) ? stretch.replace(/[^\r\n]+/g, '***') : '***';
}
/**
 * A spaced colon setting first on a written line after an indent (`{"e":"x\n  password : plum"}`, after `\r\n` or a
 * written tab's indent too): the spaced setting's rule reads the written break's letter as a sentence's word before
 * the name and leaves the value, which on a real line it masks. The line's rest goes, as a YAML line's (to a comment,
 * a setting, a key, a written break or the string's close), unless its first word is a sentence's (`password : is
 * wrong`), an option, a setting or a comment.
 */
const INDENTED_WRITTEN_SETTING = /(?<=\\[nr])(?:[ \t]|\\t)+(?:-[ \t]+)?[A-Za-z0-9_.-]{1,128}[ \t]+[:\uFF1A][ \t]+/g;
function maskIndentedWrittenSettings(text: string): string {
  if (!text.includes('\\')) return text;
  const cap = stringCaps(text);
  let out = '', last = 0, m: RegExpExecArray | null;
  INDENTED_WRITTEN_SETTING.lastIndex = 0;
  while ((m = INDENTED_WRITTEN_SETTING.exec(text))) {
    const v = m.index + m[0].length;
    if (v < last || isLineEnd(text[v]) || text[v] === '\\') continue;
    const setting = settingBefore(text, v);
    if (!setting?.colon || lineItStarts(text, setting.nameAt) !== 'written') continue;
    const first = text.slice(v, v + 64).match(/^[^\s\\"]+/)?.[0] ?? '';
    if (SETTING_RESIDUE_KEPT.test(first) || sentenceGoesOn(bareWord(first).toLowerCase())) continue;
    let e = Math.min(yamlValueEnd(text, v, true), cap(v));
    while (e > v && (text[e - 1] === ' ' || text[e - 1] === '\t')) e--;
    if (e <= v || !hasRulesWord(text.slice(v, e))) continue;
    e = wholeEscapes(text, v, e);
    out += `${text.slice(last, v)}***`;
    last = e;
    INDENTED_WRITTEN_SETTING.lastIndex = Math.max(INDENTED_WRITTEN_SETTING.lastIndex, e);
  }
  return out + text.slice(last);
}
/** How many lines below a YAML name a quote left open on its line is looked for its close. */
const CLOSE_BELOW_LINES = 6;
/** A Markdown heading, a fence or a tag at a line's start: the report's own lines, where that look stops too. */
const REPORT_LINE = /[ ]{0,3}(?:#{1,6}(?=[ \t\r\n]|$)|```|~~~|<[A-Za-z/!])/y;
/** A line a key, a list's key or a setting starts (after its indent): where a quoted YAML value's look for its close stops. */
const YAML_LINE_KEY = /[ \t]*(?:-[ \t]+)?[A-Za-z0-9_.-]+[ \t]*[:=\uFF1A]/y;
/** A comment, a setting or another key at a word's start: where a YAML value on its line ends. */
const YAML_VALUE_ENDS = /#|[A-Za-z_][\w.-]*(?:=|[:\uFF1A](?=\s|\\|$))/y;
/**
 * Where a YAML value that starts at `from` ends on its line: before the spaces ahead of a comment, a setting or a key,
 * or at a written break (the block rules take the lines below it); a written line also at the string's closing quote.
 * Each character is read once or twice.
 */
function yamlValueEnd(text: string, from: number, written: boolean): number {
  let i = from, end = from;
  while (i < text.length) {
    const c = text[i]!;
    if (isLineEnd(c) || (written && c === '"')) break;
    if (c === ' ' || c === '\t') { i++; continue; }
    if (i === from || text[i - 1] === ' ' || text[i - 1] === '\t') {
      YAML_VALUE_ENDS.lastIndex = i;
      if (YAML_VALUE_ENDS.test(text)) break;
    }
    if (c === '\\') {
      let j = i;
      while (text[j] === '\\') j++;
      if (text[j] === 'n' || text[j] === 'r') break;
      i = (j - i) % 2 ? j + 1 : j;
      end = Math.min(i, text.length);
      continue;
    }
    i++;
    end = i;
  }
  return end;
}

/**
 * What a credential's name's line may hold after its colon when the lines below are its value: nothing, a mask (and
 * the words main left after it, of a comment or of the value: `password: *** note` from `password: # note`), a block's
 * indicator main left (`pass: |`, `GARDEN_KEY: >-`) or a comment, each of at most 256 characters.
 */
const BLOCK_LINE_REST = /^(?:["']?\*\*\*["']?(?:[ \t][\s\S]{0,256})?|[|>](?:[1-9][-+]?|[-+][1-9]?)?(?:[ \t]+#[\s\S]{0,256})?|#[\s\S]{0,256})?$/;
/** The words after a name's *** on its line, which go when the lines below are its value: a comment's, or the value's first. */
const AFTER_NAME_MASK = /^(["']?\*\*\*["']?[ \t]+)\S/;
/**
 * A YAML block under a credential's name, with real line breaks: the name first on its line (after spaces, a list's
 * `- ` or a quote), a colon, and BLOCK_LINE_REST. Each line below indented more than the name, blank ones between, is
 * the value, and becomes *** at its indent; so do the words after the name's ***. A line is read once.
 */
const CREDENTIAL_BLOCK_HEAD = /^([ \t]*(?:-[ \t]+)*)(["']?)([A-Za-z0-9_.-]{1,128})\2[ \t]*[:\uFF1A](?![:=])[ \t]*([\s\S]*)$/;
function maskCredentialBlocks(text: string): string {
  if (!/[:\uFF1A]/.test(text) || !text.includes('\n')) return text;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length - 1; i++) {
    const cr = lines[i]!.endsWith('\r') ? '\r' : '', line = cr ? lines[i]!.slice(0, -1) : lines[i]!;
    const head = CREDENTIAL_BLOCK_HEAD.exec(line);
    if (!head || !BLOCK_LINE_REST.test(head[4]!.trimEnd()) || !credentialKind(head[3]!)) continue;
    const column = head[1]!.length + head[2]!.length, at = i;
    for (let j = i + 1; j < lines.length; j++) {
      const end = lines[j]!.endsWith('\r') ? '\r' : '', content = end ? lines[j]!.slice(0, -1) : lines[j]!;
      const indent = /^[ \t]*/.exec(content)![0].length;
      if (indent === content.length) continue;
      if (indent <= column) break;
      if (hasWord(content.slice(indent))) lines[j] = `${content.slice(0, indent)}***${end}`;
      i = j;
    }
    const words = AFTER_NAME_MASK.exec(head[4]!);
    if (i > at && words) lines[at] = `${line.slice(0, line.length - head[4]!.length)}${words[1]}***${cr}`;
  }
  return lines.join('\n');
}

/**
 * A YAML block written in a JSON string (`{"error":"password: |\n  plum\n  pie\n"}`), as main leaves it. Its value's
 * rule took `|\n` into its ***, and left the indent, so the name's *** has two spaces or more after it and the first
 * line's text, to the next written line break or the string's end: that text goes. Then, as with real breaks, each
 * written line below indented more than the name's line, after a name's line that holds BLOCK_LINE_REST up to a
 * written break (`password: *** note\n`, `pass: |\n`), and the words after its *** with them. Only up to a written
 * break or a quote: on a line of its own, `password: ***  x` is no block. Each stretch is read once.
 */
const WRITTEN_BLOCK = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,128})(?:\\*["'])?[ \t]*[:\uFF1A][ \t]*/g;
function maskWrittenBlocks(text: string): string {
  return writtenBlocks(text, false);
}
/**
 * maskWrittenBlocks as the last pass runs it again: a written line also ends at the close of the JSON string it is in, at
 * that string's level (a quote a level down closes where its backslashes start), so the fields after it stay. The run
 * in layoutSteps is stream S104's, as it wrote it.
 */
function maskWrittenBlocksInString(text: string): string {
  return writtenBlocks(text, true);
}
function writtenBlocks(text: string, inString: boolean): string {
  if (!/\\[nr]|\*\*\* {2}/.test(text)) return text;
  // Where the written line or the string holding `at` starts, read on from where the last look ended.
  let seen = 0, lineAt = 0;
  const lineStart = (at: number) => {
    for (let i = seen; i < at; i++) {
      const c = text[i]!;
      if (c === '\n' || c === '\r' || c === '"') lineAt = i + 1;
      else if (c === '\\') {
        let j = i;
        while (text[j] === '\\') j++;
        if (text[j] === 'n' || text[j] === 'r') { lineAt = j + 1; i = j; }
        else i = (j - i) % 2 ? j : j - 1;
      }
    }
    seen = Math.max(seen, at);
    return lineAt;
  };
  // The end of a written line's text: a written break (backslashes and n or r), a quote no backslash escapes, a real break.
  // Each start follows no backslash, so one inside the last stretch read ends where it did: a long line is read once.
  let readFrom = -1, readTo = -1;
  const stretchEnd = (from: number): number => {
    if (from >= readFrom && from <= readTo) return readTo;
    readFrom = from;
    readTo = stretchFrom(from);
    return readTo;
  };
  const stretchFrom = (from: number): number => {
    let i = from;
    for (; i < text.length; i++) {
      const c = text[i]!;
      if (c === '\n' || c === '\r' || c === '"') return i;
      if (c === '\\') {
        let j = i;
        while (text[j] === '\\') j++;
        if (text[j] === 'n' || text[j] === 'r') return i;
        i = (j - i) % 2 ? j : j - 1;
      }
    }
    return i;
  };
  const written = (at: number) => at < text.length && text[at] === '\\';
  const BREAK = /(?:\\+r)?\\+n|\\+r/y;
  const cap = inString ? stringCaps(text) : undefined;
  const lineTextEnd = (from: number) => (cap ? Math.min(stretchEnd(from), cap(from)) : stretchEnd(from));
  // Main's form of a block's first line: the name's ***, two spaces or more, and the line's text; and words after a mask.
  const FIRST = /\*\*\* {2,}\S/y, AFTER_MASK = new RegExp(AFTER_NAME_MASK.source.slice(1), 'y');
  const at = (re: RegExp, from: number, to: number) => { re.lastIndex = from; const r = re.exec(text); return r && from + r[0].length <= to ? r : null; };
  let out = '', last = 0, m: RegExpExecArray | null;
  WRITTEN_BLOCK.lastIndex = 0;
  while ((m = WRITTEN_BLOCK.exec(text))) {
    const from = m.index + m[0].length, start = m.index + (escapedLetter(text, m.index) ? 1 : 0);
    if (start < last || !credentialKind(m[1]!.slice(start - m.index))) continue;
    let to = lineTextEnd(from);
    const restEnd = to;
    const firstMask = written(to) || text[to] === '"' ? at(FIRST, from, to) : null;
    if (!firstMask && !(written(to) && to - from <= 260 && BLOCK_LINE_REST.test(text.slice(from, to).trimEnd()))) continue;
    // A name alone on its line (after spaces or a list's `- `) stands at its own column, its opening quote's when quoted.
    const nameAt = start - (/["']/.test(text[start - 1] ?? '') ? 1 : 0), ls = lineStart(nameAt);
    let indent = 0;
    while (text[ls + indent] === ' ') indent++;
    if (/^[ -]*$/.test(text.slice(ls, nameAt))) indent = nameAt - ls;
    const masks: Array<[number, number]> = [];
    for (;;) {
      BREAK.lastIndex = to;
      if (!BREAK.exec(text)) break;
      const at = BREAK.lastIndex;
      let n = 0;
      while (text[at + n] === ' ') n++;
      const end = lineTextEnd(at + n);
      if (end > at + n && n <= indent) break;
      if (end > at + n) masks.push([at + n, end]);
      to = end;
    }
    const words = firstMask ? null : at(AFTER_MASK, from, restEnd);
    if (firstMask || (masks.length && words)) masks.unshift([from + (firstMask ? firstMask[0].length - 1 : words![1]!.length), restEnd]);
    for (const [a, b] of masks) {
      let e = b;
      while (e > a && text[e - 1] === ' ') e--;
      if (!hasWord(text.slice(a, e))) continue;
      out += `${text.slice(last, a)}***`;
      last = e;
    }
    WRITTEN_BLOCK.lastIndex = Math.max(WRITTEN_BLOCK.lastIndex, to);
    seen = Math.max(seen, to);
  }
  return out + text.slice(last);
}

/**
 * Blunt on purpose, like redactSecrets: an issue is public and permanent, so a
 * harmless path masked is the right side to err on. Free text can never be made
 * fully safe by patterns, so the person still reads every line before it goes
 * anywhere; docs/field-reports.md says what is masked and what is not. Each mask
 * holds on a second pass: the draft is masked again as it leaves. Runs in one
 * pass over the text on the server's one thread, so nothing here may start again
 * at every character of a run (test: "how long masking takes").
 */
export function redactForPublic(text: string, ctx: PublicRedactContext = localContext()): string {
  // Again until nothing changes: one mask can uncover what another is looking for. In sam@example.org$HOME/x the
  // path follows a letter, so it is no path until the address before it is masked.
  let out = maskOnce(text, ctx);
  for (let i = 0; i < 3; i++) {
    const again = maskOnce(out, ctx);
    if (again === out) break;
    out = again;
  }
  return out;
}

/**
 * The public masking as text leaves (a draft's page, its issue link and its file): redactForPublic, then the last
 * passes over what it gives (lastPass), which only write masks. Nothing they give is kept or read by the passes again:
 * a draft is kept as redactForPublic gives it, so each read masks main's text afresh, with what is known by then.
 */
export function redactForView(text: string, ctx: PublicRedactContext = localContext()): string {
  return lastPass(redactForPublic(text, ctx));
}

/**
 * The last passes, only as text leaves (redactForView, and the list's titles, which need no one's names): the
 * credential layouts (maskCredentialLayouts, HB-1996), which only write ***, then the paths the rules passed over
 * (maskSkippedPaths) and a path key's value on the lines below it (maskPathKeyBlocks), which only write {path} over
 * what they were given. What leaves is the rules' text with stretches masked, so nothing a rule or an earlier pass
 * masks can show; no pass is kept or read by the rules.
 */
export function lastPass(text: string): string {
  return maskPathKeyBlocks(maskSkippedPaths(maskCredentialLayouts(text)));
}

// A's start (a mask, a `]` after it or not, a colon and a separator) or C's (a scheme's name and a colon before a
// backslash). B's leads are PATH_START's, on a scan of their own.
const SKIPPED_START = new RegExp(String.raw`((?:\*\*\*\}?|${RULES_MASK})\]?:(?=[/\\]))|(?<![${LETTERS}_.~/\\-])(?:${anyCase('unix')}|${REMOTE_SCHEMES}):(?=\\)`, 'gu');
// PATH_START's leads, and a share or a home whose machine or user the rules masked after their path reader ran
// (`\\{host}\…`, `~{user}/…`), which PATH_START no longer finds (release review C of wave 13, F1).
const MASKED_LEAD = String.raw`(?<![${LETTERS}_.~/\\-])(?:\\\\\{(?:host|tailnet-host|ip|private-ip|name|user)\}(?=\\)|~\{(?:user|name)\}(?=/))`;
const SKIPPED_LEAD = new RegExp(`${PATH_START.source}|${MASKED_LEAD}`, 'gu');
// `-v` or `--volume`, and what docker takes between it and its argument.
const VOLUME_OPTION = /[\s"'(`](?:-v|--volume)(?:[ \t]{1,4}|=)$/;
const isSlashLead = (lead: string) => lead === '/' || lead === '//' || /^\\+\/$/.test(lead);
/**
 * The paths the rules' reader passed over (design S107: HB-2036, HB-2037 part 1, HB-2059), masked by a pass after the
 * credential layouts' that writes {path} over stretches of its input and nothing else: it never removes or moves
 * another character, never takes a line break (write) and never cuts a mask, so what it gives is what the passes
 * before it gave with more masked. One left-to-right scan, with three kinds of start:
 * - A. A colon right after a mask (`{path}`, `***`, main's cut `***}`, `{host}`, `{private-ip}`, a `]` after it or not)
 *   and a separator (`/`, `//`, `\`, an escaped slash): what the rules left of a second path whose first took the
 *   lead before its colon (`/srv/x (C:/Rivergate Family)` gave `{path}:/Rivergate Family)`), or a folder on a masked
 *   machine (`{host}:/…`). Read as maskPaths reads a path from that separator, with no one-name rule, and masked
 *   unless judgePath keeps it (`PATH=…:{path}:/bin` stays). Right after an opening quote that closes later on its line,
 *   to that close (D: `"{path}:{path}"`). A message after the colon (`"{path}: permission denied"`) has no separator,
 *   and stays. The container side of a docker volume stays (dockerSide).
 * - B. A lead the rules' scan passed over (a drive, a file URL's drive, a scheme's `://`, a share, `~name/`, `$VAR/`,
 *   `%VAR%\`), inside a path they kept: `/v1/x(C:/Rivergate)`, `~/.npm/x(smb://nas/Rivergate)`. Shown as maskPaths
 *   shows a path. Slash leads are the rules' own: the scan goes on inside one they kept. After a path it keeps or finds
 *   unnamed, the scan goes on where its run stopped, and at a colon the run could not read, with the lead that colon
 *   is part of (leadAcross); other leads inside it were judged with it, as the rules judged them.
 * - C. A scheme's address with escaped slashes (`file:\/\/\/C:\/…`, `sftp:\/\/[…]:22\/…`), which the rules read only
 *   in a JSON string's place: its run holds colons, brackets, ports and drives (escapedAddressEnd), and right after an
 *   opening quote that closes later on its line it is read to that close, as a quoted path is. Judged as the address
 *   it stands for, as a path field's value is (pathValueShown), and its mask put where that leaves it (stretchIn).
 * After a mask this pass writes, a colon and a separator start A again (chain). Linear: each start is read once; the
 * scan goes on after what a read took, or a lead's length on; leadAcross looks 17 characters back, dockerSide 64; a
 * quote's close is searched once per quote and level (levelQuotes, quoteCloses), and each line's volumes state once.
 */
function maskSkippedPaths(text: string): string {
  let out = '', last = 0;
  const doubleClose = levelQuotes(text), singleClose = quoteCloses(text, "'"), tickClose = quoteCloses(text, '`');
  const outerClose = outerQuotes(text);
  const inVolumes = volumeItems(text);
  /**
   * Where a quoted value ends that opens right before `at` (' or ` as written, " at a JSON writer's level 0, 1, 3 or 7)
   * and closes later on its line, or -1. Only a quote where one opens (not after a word's character or a closing
   * bracket: `'a'{path}` is a close), and only one that closes before the string around it does (a " at a level below
   * its own; any " for ' and `): `"\"{path}:/data","b":"x\""` is no value over two fields (release review C, F5).
   */
  const quotedEnd = (at: number): number => {
    const q = text[at - 1];
    if (q !== '"' && q !== "'" && q !== '`') return -1;
    let k = 0;
    while (k <= 8 && text[at - 2 - k] === '\\') k++;
    if (q === '"' ? !JSON_ESCAPES.has(k) : k > 0) return -1;
    if (at - 2 - k >= 0 && /[\p{L}\p{N}_.)\]}]/u.test(text[at - 2 - k]!)) return -1;
    const close = q === '"' ? doubleClose(at, k) : q === "'" ? singleClose(at) : tickClose(at);
    if (close < 0) return -1;
    const outer = q === '"' ? (k > 0 ? outerClose(at, quoteDepth(k)) : -1) : outerClose(at, 99);
    return outer >= 0 && outer < close ? -1 : close - k;
  };
  /**
   * {path} over [from, to): from no earlier than what is written, to the first line break at most, a mask that either
   * end falls inside taken whole, and a {path} right before or after it too, as the rules make two one (so a second
   * read gives the same). The end written, or -1.
   */
  const write = (from: number, to: number): number => {
    from = Math.max(from, last);
    for (let i = from; i < to; i++) if (text[i] === '\n' || text[i] === '\r') { to = i; break; }
    from = Math.max(last, maskAround(text, from)?.[0] ?? from);
    to = maskAround(text, to)?.[1] ?? to;
    [from, to] = keepEscapes(text, from, to, last);
    if (to <= from) return -1;
    while (text.startsWith('{path}', to)) to += 6;
    if (from === last && out.endsWith('{path}')) { last = to; return to; }
    while (from - 6 >= last && text.startsWith('{path}', from - 6)) from -= 6;
    out += text.slice(last, from) + '{path}';
    last = to;
    return to;
  };
  /**
   * The container side of a docker volume, which stays: one name and docker's options (`:ro`, `:rw`, `:z`, `:Z`, a
   * list of them) to a space, a quote (a backtick too) or the line's end, after a path's mask (`{path}`, in what this
   * pass was given) in the first word of `-v`'s or `--volume`'s argument, glued to `-v` or not (`-v {path}:/media`,
   * `-v ~/{path}:/media:ro`, `-v$PWD/{path}:/media`, `--volume="$HOME/{path}:/media"`) or of an item of a `volumes:`
   * list (`- {path}:/media`), with no `@` in it: a volume's host side is never a machine (`scp -v {user}@{host}:/x` is
   * read as any other, review 1 of S113). Where the scan goes on, or undefined.
   */
  const dockerSide = (maskAt: number, at: number): number | undefined => {
    if (text[at] !== '/' || !text.startsWith('{path}', maskAt)) return undefined;
    // A quote a JSON writer escaped ends it as a quote does (`\"docker run -v {path}:/data\" now`, release review C, F4).
    const quoteAt = (i: number) => { let j = i; while (text[j] === '\\') j++; return /["'`]/.test(text[j] ?? '') && (j === i || text[j] === '"'); };
    let e = at + 1;
    while (e < text.length && /[\w.-]/.test(text[e]!)) e++;
    if (e === at + 1) return undefined;
    if (text[e] === ':') {
      let f = e + 1;
      for (;;) {
        const two = text.slice(f, f + 2);
        if (two === 'ro' || two === 'rw') f += 2;
        else if (text[f] === 'z' || text[f] === 'Z') f++;
        else return undefined;
        if (text[f] !== ',') break;
        f++;
      }
      e = f;
    }
    if (e < text.length && !/\s/.test(text[e]!) && !quoteAt(e)) return undefined;
    let w = maskAt;
    while (w > 0 && maskAt - w < 64 && !/[\s"'=@]/.test(text[w - 1]!)) w--;
    if (w > 0 && !/[\s"'=]/.test(text[w - 1]!)) return undefined;
    let q = text[w - 1] === '"' || text[w - 1] === "'" ? w - 1 : w;
    if (q < w) while (q > 0 && maskAt - q < 80 && text[q - 1] === '\\') q--;
    const from = Math.max(0, q - 12);
    if (text.startsWith('-v', w) && w + 2 <= maskAt) return e;
    return VOLUME_OPTION.test((from === 0 ? ' ' : '') + text.slice(from, q)) || inVolumes(q) ? e : undefined;
  };
  /** A: what is after the mask at `maskAt` and its colon. Where the scan goes on; `last` is that place when it wrote a mask. */
  const anchor = (maskAt: number, colon: number): number => {
    const at = colon + 1;
    const docker = dockerSide(maskAt, at);
    if (docker !== undefined) return docker;
    const sep = leftoverLead(text, at);
    if (sep === undefined) return at;
    const close = quotedEnd(maskAt);
    // A written line break or tab after the separator ends it, as a real one ends main's read of a JSON string
    // (release review C, F3); the separator is the lead's own (`{path}:\\nas\x`).
    const to = writtenBreak(text, at + sep.length, close > at ? close : readPath(text, at, sep, false, true).stop);
    const raw = text.slice(at, to);
    const escaped = /^\\+\/$/.test(sep);
    const flat = escaped ? raw.replace(ESCAPED_SLASH, '/') : raw;
    if (!hasRulesWord(flat)) return at;
    // A kept one stays, and the scan goes on inside it, as inside a slash path the rules kept.
    if (isSlashLead(sep) && pathView('/', sep === '//' ? flat.slice(1) : flat).kept) return at;
    return Math.max(at, write(at, to));
  };
  /** After a mask this pass wrote from `maskAt` to `end`: a colon and a separator start A again (`{path}:{path}:{path}`). */
  const chain = (maskAt: number, end: number): number => {
    while (text[end] === ':' && leftoverLead(text, end + 1) !== undefined) {
      const next = anchor(maskAt, end);
      if (last !== next) return next;
      maskAt = end + 1;
      end = next;
    }
    return end;
  };
  /**
   * B: the lead `l` at `start`. Where the scan goes on. Not right after a star: the credential pass's *** stands where
   * the rules read a letter, so what follows was never a lead (`pie\\nMODE`, a written break a level down, is no share).
   */
  const readLead = (start: number, l: string): number => {
    if (isSlashLead(l) || text[start - 1] === '*') return start + l.length;
    for (;;) {
      const p = readPath(text, start, l, false, true);
      let shown: string | undefined, to = p.stop;
      if (p.named) {
        shown = maskedPath(l, p.body);
        // As maskPaths: one kept that a joiner parts from a second path is kept only when what goes on to that path's colon is.
        if (p.joinedTo !== undefined && pathView(l, p.flat).kept && !pathView(l, text.slice(p.bodyAt, p.joinedTo)).kept) shown = maskedCore(l, p.flat, {});
      } else if (FILE_DRIVE_LEAD.test(l)) {
        shown = 'file://{path}';
        to = start + l.length;
      }
      const raw = text.slice(start, to);
      if (shown !== undefined && shown !== raw) {
        const [a, b] = stretchIn(raw, raw, shown, 0);
        const w = write(start + a, writtenBreak(text, start + l.length, start + b));
        return w < 0 ? to : Math.max(chain(start + a, w), to);
      }
      const on = Math.max(p.stop, p.end, start + l.length);
      if (text[p.end] !== ':' || p.stop > p.end) return on;
      const next = leadAcross(text, start, p.end);
      if (!next) return on;
      [start, l] = next;
    }
  };
  /** C: a scheme's address with escaped slashes, its name at `start` and its colon at `colon`. Where the scan goes on. */
  const scheme = (start: number, colon: number): number => {
    let k = colon + 1;
    while (text[k] === '\\') k++;
    if (text[k] !== '/') return colon + 1;
    const close = quotedEnd(start);
    const read = close > k ? { stop: close, end: close } : escapedAddressEnd(text, start, colon + 1);
    // A regex's: the scan goes on after its run, so no start inside it reads that run again (review 1 of S113).
    if (read.stop < 0) return Math.max(read.end, colon + 1);
    const stop = read.stop;
    const raw = text.slice(start, stop), flat = raw.replace(ESCAPED_SLASH, '/');
    // Nothing of a name but masks after its slashes (`unix:\/\/{path}`, as this pass shows one): nothing to mask.
    const body = addressBody(raw, colon + 1 - start);
    if (!hasRulesWord(raw.slice(body))) return Math.max(stop, k + 1);
    const shown = pathValueShown(text[start - 1] === "'" || text[start - 1] === '`' ? text[start - 1]! : '"', flat);
    if (shown === undefined || shown === flat) return Math.max(stop, k + 1);
    const [a, b] = stretchIn(raw, flat, shown, body);
    const w = write(start + a, writtenBreak(text, colon + 1, start + b));
    return w < 0 ? Math.max(stop, k + 1) : Math.max(chain(start + a, w), stop);
  };
  SKIPPED_START.lastIndex = 0;
  SKIPPED_LEAD.lastIndex = 0;
  let own = SKIPPED_START.exec(text), lead = SKIPPED_LEAD.exec(text);
  while (own || lead) {
    let pos: number;
    const takeOwn = own !== null && (!lead || own.index <= lead.index);
    if (takeOwn) {
      const colon = own!.index + own![0].length - 1;
      if (own![1] === undefined) pos = scheme(own!.index, colon);
      else {
        const next = anchor(own!.index, colon);
        pos = last === next ? chain(colon + 1, next) : next;
      }
    } else pos = readLead(lead!.index, lead![0]);
    // A mask's colon inside a lead's path that B left as it was is still A's (`~/{path}:/Rivergate`): only one handled
    // or written over is passed.
    if (own && (takeOwn || own.index < last)) { SKIPPED_START.lastIndex = Math.max(pos, last); own = SKIPPED_START.exec(text); }
    if (lead && (!takeOwn || lead.index < pos)) { SKIPPED_LEAD.lastIndex = pos; lead = SKIPPED_LEAD.exec(text); }
  }
  return out + text.slice(last);
}
/**
 * The separator after a mask's colon that a leftover starts with, as readPath's lead: `/`, `//`, an escaped slash, or
 * `\\` or `\` before a name of two characters at least: not a regex's `\d+` or `\s*`, nor a written escape before
 * what no name has (`{path}:\n  at …`, `\t `, `\"`). One `\` before `n r t b f u` is a written escape (a log's next
 * line, HB-1998's kept message: `{path}:\nKeyError: 'a'`), unless a backslash before a name that is no such escape
 * follows on the line, within 64 characters and before a quote (`\temp\Rivergate`, `\tax returns\x.pdf`).
 */
function leftoverLead(text: string, at: number): string | undefined {
  if (text[at] === '/') return text[at + 1] === '/' ? '//' : '/';
  let k = at;
  while (text[k] === '\\') k++;
  if (k === at) return undefined;
  if (text[k] === '/') return text.slice(at, k + 1);
  const name = (c: string | undefined) => c !== undefined && (/[A-Za-z0-9_.~$%-]/.test(c) || c > '\x7f');
  if (!name(text[k]) || !name(text[k + 1])) return undefined;
  if (k - at === 1 && 'nrtbfu'.includes(text[k]!)) {
    let j = k + 1;
    for (; j < text.length && j - k < 64 && !/[\r\n"'`]/.test(text[j]!); j++) if (text[j] === '\\' && name(text[j + 1]) && !'nrtbfu'.includes(text[j + 1]!)) break;
    if (text[j] !== '\\') return undefined;
  }
  return k - at >= 2 ? '\\\\' : '\\';
}
/**
 * Where a read over [from, to) ends at a written line break or tab (`\n`, `\r`, `\t`, with any number of backslashes,
 * a JSON writer's at any level): `{"e":"{path}:/x\nKeyError: 'a'"}` keeps its message (release review C of wave 13,
 * F3). Not one written with as many backslashes as a separator of the read (a run before a name that is no such
 * escape: `\temp\Rivergate`, `\\temp\\Rivergate\n…`), which is a folder's start. Two passes over the read.
 */
function writtenBreak(text: string, from: number, to: number): number {
  const seps = new Set<number>();
  const runs = (each: (at: number, n: number, next: string | undefined) => boolean): number => {
    for (let i = from; i < to;) {
      if (text[i] !== '\\') { i++; continue; }
      let k = i;
      while (k < to && text[k] === '\\') k++;
      if (k < to && each(i, k - i, text[k])) return i;
      i = k;
    }
    return to;
  };
  runs((_, n, c) => { if (c !== undefined && !'nrtbfu"\'/'.includes(c) && /[\p{L}\p{N}_.~$%-]/u.test(c)) seps.add(n); return false; });
  return runs((_, n, c) => (c === 'n' || c === 'r' || c === 't') && !seps.has(n));
}
/**
 * [start, to) moved so a write splits no run of backslashes and takes none that escapes a quote after it: `to` back
 * before such a run (`{"m":"… -v {path}:/data\" now"}` keeps its escaped quote, so the JSON stays whole: release
 * review C of wave 13, F4), `start` back to the start of one it falls inside (an odd run left before `{path}` would
 * escape its brace), no earlier than `min`.
 */
function keepEscapes(text: string, start: number, to: number, min: number): [number, number] {
  if (text[start] === '\\') while (start > min && text[start - 1] === '\\') start--;
  let s = to, e = to;
  while (s > start && text[s - 1] === '\\') s--;
  while (text[e] === '\\') e++;
  if (s < to && (e > to || text[e] === '"')) to = s;
  return [start, to];
}
/** The depth of a double quote written with `k` backslashes: 0 when it closes a string as written, 1 a level down (1, 5, …), 2 two levels down (3, …). */
function quoteDepth(k: number): number {
  let d = 0;
  while (k % 2 === 1) { d++; k = (k - 1) / 2; }
  return d;
}
/**
 * The first double quote from `open` on its line at a depth below `depth` (quoteDepth): where a string a quote at that
 * depth opened in ends at the latest. Each depth's search goes on from where its last one ended, as levelQuotes', so a
 * line is read about once a depth.
 */
function outerQuotes(text: string): (open: number, depth: number) => number {
  const searched = new Map<number, { from: number; close: number; lineEnd: number }>();
  return (open, depth) => {
    const had = searched.get(depth);
    if (had && open >= had.from && (had.close >= 0 ? open <= had.close : open < had.lineEnd)) return had.close;
    let i = open;
    for (; i < text.length && text[i] !== '\n' && text[i] !== '\r'; i++) {
      if (text[i] !== '"') continue;
      let j = i;
      while (j > open && text[j - 1] === '\\') j--;
      if (quoteDepth(i - j) < depth) { searched.set(depth, { from: open, close: i, lineEnd: i }); return i; }
    }
    searched.set(depth, { from: open, close: -1, lineEnd: i });
    return -1;
  };
}
/** The mask that `at` falls strictly inside, as [start, end): a word in braces (`{pa|th}`) or a run of stars. */
function maskAround(text: string, at: number): [number, number] | undefined {
  for (let b = at - 1; b >= 0 && b >= at - 15; b--) {
    if (text[b] === '}') break;
    if (text[b] !== '{') continue;
    MASK_AT.lastIndex = b;
    const m = MASK_AT.exec(text);
    if (m && b + m[0].length > at) return [b, b + m[0].length];
    break;
  }
  if (text[at - 1] !== '*' || text[at] !== '*') return undefined;
  let s = at, e = at;
  while (s > 0 && text[s - 1] === '*') s--;
  while (text[e] === '*') e++;
  return [s, e];
}
/**
 * The lead whose colon stopped a run at `colon` (a drive's, a scheme's): one PATH_START would start, its look behind
 * included, after `start` and at most 17 characters before the colon, that reads past it. Or undefined.
 */
function leadAcross(text: string, start: number, colon: number): [number, string] | undefined {
  for (let j = Math.max(start + 1, colon - 17); j < colon; j++) {
    PATH_START_AT.lastIndex = j;
    const l = PATH_START_AT.exec(text)?.[0];
    if (l && !isSlashLead(l) && j + l.length > colon) return [j, l];
  }
  return undefined;
}
/**
 * Where a path's mask goes in what was read: `shown` is `flat` (what was read, its escaped slashes plain, the same as
 * `raw` when it has none) with one stretch made {path} (`~/{path}`, `file://{path}`, `/usr/lib/{path}*`), and that
 * stretch, in `raw`, is where it goes. Anything else (never met): all of it from `min` on.
 */
function stretchIn(raw: string, flat: string, shown: string, min: number): [number, number] {
  const i = shown.indexOf('{path}');
  const before = shown.slice(0, i), after = shown.slice(i + 6);
  if (i < 0 || shown.includes('{path}', i + 6) || !flat.startsWith(before) || !flat.endsWith(after) || before.length + after.length >= flat.length) return [min, raw.length];
  if (raw === flat) return [before.length, flat.length - after.length];
  return [rawAt(raw, before.length), rawAt(raw, flat.length - after.length)];
}
/** Where the `n`th character of an escaped text read plain (an escaped slash one character) starts in it. */
function rawAt(raw: string, n: number): number {
  let r = 0;
  for (let f = 0; f < n; f++) {
    let k = r;
    while (raw[k] === '\\') k++;
    r = k > r && raw[k] === '/' ? k + 1 : r + 1;
  }
  return r;
}
/** Where an escaped address's body starts: after its colon and two escaped slashes (`file:\/\/` stays, as `file://{path}` is shown). */
function addressBody(raw: string, at: number): number {
  for (let n = 0; n < 2; n++) {
    let k = at;
    while (raw[k] === '\\') k++;
    if (k === at || raw[k] !== '/') break;
    at = k + 1;
  }
  return at;
}
/** A scheme's address read as a path, for whether a run of it is kept: the lead PATH_START finds and what follows it. */
function schemeView(flat: string): { kept?: 'system' | 'soft'; body: string } {
  PATH_START_AT.lastIndex = 0;
  const lead = PATH_START_AT.exec(flat)?.[0];
  return lead ? { kept: pathView(lead, flat.slice(lead.length)).kept, body: flat.slice(lead.length) } : { body: flat };
}
/**
 * The end of a run of a scheme's address with escaped slashes from `i`: to a space, `"`, `` ` < > | ; ``, a plain
 * slash (a writer that escapes them leaves none) or a backslash that starts no escaped slash or `\u` escape (a written
 * `\n` ends it).
 */
function escapedAddressRun(text: string, i: number): number {
  while (i < text.length) {
    const c = text[i]!;
    if (c === '\\') {
      let k = i;
      while (text[k] === '\\') k++;
      if (text[k] === '/') { i = k + 1; continue; }
      if (k === i + 1 && text[k] === 'u' && /^[0-9A-Fa-f]{4}$/.test(text.slice(k + 1, k + 5))) { i = k + 5; continue; }
      break;
    }
    // Not at an apostrophe, as ESCAPED_RUN reads one (`it's`); a quoted address is read to its close (quotedEnd).
    if (c === '"' || c === '`' || c === '<' || c === '>' || c === '|' || c === ';' || c === '/' || /\s/.test(c)) break;
    i++;
  }
  return i;
}
/**
 * Where a scheme's address with escaped slashes that starts at `start` ends (C), as readPath reads a path: its runs
 * (escapedAddressRun), each cut as trimEnd cuts a path's, and the words after a space that afterSpace takes (`stop`),
 * and where the read ended (`end`). `stop` is -1 for a regex's (`/^unix:\/\/\/(?!\/)[^\s?#]+$/`): its own first run
 * ends at a plain slash or an escape JSON never writes, as readPath tells an escaped path from one. A later word's run
 * that ends so is no part of the address, which ends before it (`… 1/2 ok`, `w/o`: review 1 of S113).
 */
function escapedAddressEnd(text: string, start: number, bodyAt: number): { stop: number; end: number } {
  let end = bodyAt, stop = bodyAt, first = true;
  const regexEnd = (e: number) => text[e] === '/' || (text[e] === '\\' && !/["\\/bfnrtu]/.test(text[e + 1] ?? ''));
  for (;;) {
    const runAt = end;
    end = escapedAddressRun(text, end);
    if (regexEnd(end)) {
      if (first) return { stop: -1, end };
      break;
    }
    stop = trimEnd(text, runAt, end);
    const view = first ? schemeView(text.slice(start, stop).replace(ESCAPED_SLASH, '/')) : { body: '' };
    first = false;
    if (view.kept === 'system' && (!FOLDER_WITH_SPACES.test(view.body) || LIBRARY_FILE.test(view.body) || text[end] !== ' ')) break;
    const sentence = /[.!?]/.test(text.slice(stop, end)) && !FOLDER_ABBREVIATION.test(text.slice(Math.max(bodyAt, end - 6), end));
    const next = afterSpace(text, end, ESCAPED_SEP, !view.kept && !sentence);
    if (next.at === undefined) { if (next.end > end) stop = next.end; break; }
    end = next.at;
  }
  return { stop, end: Math.max(end, stop) };
}
/**
 * The close of a quote `q` (' or `) that opened before `open`: the next `q` on its line no backslash escapes, or -1.
 * Its search goes on from where the last one ended, as levelQuotes', so a line is read about once.
 */
function quoteCloses(text: string, q: string): (open: number) => number {
  let seenFrom = -1, close = -1, lineEnd = -1;
  return (open) => {
    if (seenFrom >= 0 && open >= seenFrom && (close >= 0 ? open <= close : open < lineEnd)) return close;
    let i = open;
    for (; i < text.length && text[i] !== '\n' && text[i] !== '\r'; i++) {
      if (text[i] === q && !escapedAt(text, i)) { seenFrom = open; close = lineEnd = i; return i; }
    }
    seenFrom = open; close = -1; lineEnd = i;
    return -1;
  };
}
/**
 * Whether `at` is where an item of a `volumes:` list starts (`- ` after any indent), on a line inside the list: from a
 * `volumes:` key with nothing after its colon but a comment, to a line that is not blank and no item, at that key's
 * indent or less. Asked in order through the text: each line is read once.
 */
function volumeItems(text: string): (at: number) => boolean {
  let lineAt = 0, nl = text.indexOf('\n'), keyIndent = -1, headLine = -1, head = -1;
  return (at) => {
    while (nl >= 0 && nl < at) {
      keyIndent = volumesAfter(text, lineAt, nl, keyIndent);
      lineAt = nl + 1;
      nl = text.indexOf('\n', lineAt);
    }
    if (keyIndent < 0 || at < lineAt) return false;
    if (headLine !== lineAt) {
      headLine = lineAt;
      let i = lineAt;
      while (text[i] === ' ' || text[i] === '\t') i++;
      head = -1;
      if (text[i] === '-' && (text[i + 1] === ' ' || text[i + 1] === '\t')) {
        i++;
        while (text[i] === ' ' || text[i] === '\t') i++;
        head = i;
      }
    }
    return head === at;
  };
}
/** The indent of the `volumes:` key whose list goes on after the line [from, to), or -1. */
function volumesAfter(text: string, from: number, to: number, keyIndent: number): number {
  let i = from;
  while (i < to && (text[i] === ' ' || text[i] === '\t')) i++;
  if (i >= to || text[i] === '\r') return keyIndent;
  let j = i;
  const q = text[j] === '"' || text[j] === "'" ? text[j++]! : '';
  if (text.startsWith('volumes', j) && (!q || text[j + 7] === q)) {
    let k = j + 7 + q.length;
    while (text[k] === ' ' || text[k] === '\t') k++;
    if (text[k] === ':') {
      k++;
      while (text[k] === ' ' || text[k] === '\t') k++;
      if (k >= to || text[k] === '\r' || text[k] === '#') return i - from;
    }
  }
  const item = text[i] === '-' && (i + 1 >= to || text[i + 1] === ' ' || text[i + 1] === '\t' || text[i + 1] === '\r');
  return keyIndent >= 0 && !item && i - from <= keyIndent ? -1 : keyIndent;
}

// Where a path key's value can start (maskPathKeyBlocks): a mask (main's cut `***}` too), or as a path field's does.
const VALUE_MASK = new RegExp(String.raw`\*\*\*\}?|${RULES_MASK}`, 'y');
const valueBegins = (text: string, at: number): boolean => {
  VALUE_MASK.lastIndex = at;
  if (VALUE_MASK.test(text)) return true;
  FIELD_PATH_START.lastIndex = at;
  return FIELD_PATH_START.test(text);
};
// What one path key's value is read to on the lines below it (S96's cap on a block).
const PATH_KEY_VALUE_MAX = 4096;
/** The end of the line that starts at `ls` (before its \r\n, \n or \r), and where the next one starts. */
function lineBounds(text: string, ls: number): [number, number] {
  let e = ls;
  while (e < text.length && text[e] !== '\n' && text[e] !== '\r') e++;
  return [e, text[e] === '\r' && text[e + 1] === '\n' ? e + 2 : e + 1];
}
const isBlank = (c: string | undefined) => c === ' ' || c === '\t';
/**
 * Whether the line from `c` (its first character that is not blank) to `e` starts like a log's line, which is never
 * more of a value above it: a label or an exception's name and a colon (`KeyError:`, `Options:`), a log's level or word
 * (LOG_WORDS: `ERROR`, `[warn]`, `failed`), or an error's phrase in any case (`Permission denied`, `No such file`).
 */
function startsLikeLog(text: string, c: number, e: number): boolean {
  let w = c;
  while (w < e && !/\s/.test(text[w]!)) w++;
  const word = text.slice(c, w);
  if (/^\p{L}[\p{L}\p{N}_.-]*:$/u.test(word)) return true;
  // Brackets and stops trimmed by two loops, not a regex: `[\])>:,.!]+$` tried again from each character of a long
  // run of them was quadratic (release review C of wave 13, F6).
  let from = 0, to = word.length;
  while (from < to && '[(<'.includes(word[from]!)) from++;
  while (to > from && '])>:,.!'.includes(word[to - 1]!)) to--;
  if (LOG_WORDS.has(word.slice(from, to).toLowerCase())) return true;
  return proseAfter(text.slice(c, Math.min(e, c + 400)).toLowerCase(), 0);
}
/** Whether a word of `s` holds a separator or ends like a file's name, as afterSpace's first step takes one. */
function holdsPathWord(s: string): boolean {
  for (const word of s.split(/\s+/)) {
    const core = word.slice(0, trimEnd(word, 0, word.length));
    if (core && !SLASH_WORD.test(core) && (/[\\/]/.test(core) || FILE_END.test(core))) return true;
  }
  return false;
}

/**
 * E (design S107: HB-2037 part 2, HB-2050's path keys): a path key's value on the lines below it, which the rules
 * read a line at a time (`path: >-` / `  /srv/Rivergate` / `  Family/x.pdf` showed `Family/x.pdf`). A key first on
 * its line (after spaces, `- ` or a quote) that PATH_FIELD takes, and a colon; its value is what is after the colon
 * on its line and the lines below indented more than the key (blank ones between), to 4,096 characters, and a quoted
 * one to its close, which stays. Read only when it begins, after a quote or not, with a mask or as a path field's
 * value does (FIELD_PATH_START): on the key's line, or on the first line below when the key's line has nothing after
 * the colon, a comment or `>`; so prose under `Location:` and `source:` over `data: {path}` are left. Under `|` each
 * line is its own value, as the rules read it: left. Otherwise the parts on each line are joined with one space and
 * read once, as the rules read that value on the key's line: a quoted one as a path field's (pathValueShown), all of it
 * when it begins with a mask; a plain one, or under `>`, as maskPaths reads a path from its start (readPath,
 * maskedPath), or after a mask as afterSpace reads on from a path the rules masked (`path: {path}` over `family
 * photos` stays, as on one line). What was read is mapped back, and each line's part of it becomes {path}; if the read
 * reaches the cap, the rest of the value goes too. Only writes {path}, never across a line break, never cutting a mask,
 * so what it gives is what it was given with more masked. Linear: each line is looked at as a key once, a value's
 * lines are read once and written at most once more, and the scan goes on after the value of a key that was read.
 */
function maskPathKeyBlocks(text: string): string {
  let out = '', last = 0;
  // {path} over [from, to) of one line, a mask either end falls inside taken whole, a {path} before or after made one.
  const write = (from: number, to: number) => {
    from = Math.max(last, maskAround(text, from)?.[0] ?? from);
    to = maskAround(text, to)?.[1] ?? to;
    if (to <= from) return;
    while (text.startsWith('{path}', to)) to += 6;
    if (from === last && out.endsWith('{path}')) { last = to; return; }
    while (from - 6 >= last && text.startsWith('{path}', from - 6)) from -= 6;
    out += text.slice(last, from) + '{path}';
    last = to;
  };
  /** The value of a key at `i` (its column `keyCol`) on the line ending at `le`, the next starting at `nl`: where the scan goes on, or -1. */
  const value = (i: number, le: number, nl: number, keyCol: number): number => {
    const kq = text[i] === '"' || text[i] === "'" ? text[i]! : '';
    const nameAt = i + kq.length;
    let k = nameAt;
    while (k < le && /[\w.-]/.test(text[k]!)) k++;
    // The name's last 63 characters, as pathFieldBefore reads one: PATH_FIELD over a long word backtracks (review 1 of S113).
    if (k === nameAt || !PATH_FIELD.test(text.slice(Math.max(nameAt, k - 63), k))) return -1;
    if (kq) { if (text[k] !== kq) return -1; k++; }
    while (k < le && isBlank(text[k])) k++;
    if (text[k] !== ':' || (k + 1 < le && !isBlank(text[k + 1]))) return -1;
    let v = k + 1;
    while (v < le && isBlank(text[v])) v++;
    // Where the value starts, and the line after the one it starts on.
    let at = v, below = nl, folded = false;
    if (v < le && (text[v] === '>' || text[v] === '|')) {
      let j = v + 1;
      while (j < le && (text[j] === '-' || text[j] === '+' || (text[j]! >= '0' && text[j]! <= '9'))) j++;
      let c = j;
      while (c < le && isBlank(text[c])) c++;
      if (c < le && (text[c] !== '#' || c === j)) return -1;
      if (text[v] === '|') return -1;
      folded = true;
      at = le;
    }
    if (at === le || text[at] === '#') {
      // Nothing after the colon but a comment or `>`: the value is on the first line below that is not blank.
      let p = nl;
      for (;;) {
        if (p >= text.length) return -1;
        const [e, n] = lineBounds(text, p);
        let c = p;
        while (c < e && isBlank(text[c])) c++;
        if (c < e) { if (c - p <= keyCol) return -1; at = c; below = n; break; }
        p = n;
      }
    }
    const q = text[at] === '"' || text[at] === "'" ? text[at]! : '';
    if (!valueBegins(text, at + q.length)) return -1;
    // The value's parts, a line each, to the cap; and where the scan goes on, after the lines indented more. A quoted
    // one (not under `>`) ends at its close, looked for in each part as it is taken (a backslash escapes in "…", a
    // doubled quote in '…'), so its lines are read once: one closed on its first line is the rules', and is not read on.
    const parts: Array<[number, number, number]> = [];
    let total = 0, capAt = -1, resume = below, quoted = false;
    const closeIn = (s: number, e: number): number => {
      for (let c = s; c < e; c++) {
        if (q === '"' && text[c] === '\\') { c++; continue; }
        if (text[c] !== q) continue;
        if (q === "'" && text[c + 1] === "'") { c++; continue; }
        return c;
      }
      return -1;
    };
    const add = (s: number, e: number, n: number) => {
      while (e > s && isBlank(text[e - 1])) e--;
      if (capAt >= 0 || e <= s) return;
      const room = PATH_KEY_VALUE_MAX - total - (parts.length ? 1 : 0);
      if (e - s > room) { e = s + Math.max(0, room); capAt = e; }
      if (e <= s) return;
      const close = q && !folded ? closeIn(s, e) : -1;
      if (close >= 0) { e = close; quoted = true; capAt = -1; resume = n; }
      total += (parts.length ? 1 : 0) + e - s;
      parts.push([s, e, n]);
    };
    add(at + q.length, lineBounds(text, at)[0], below);
    if (quoted) return -1;
    for (let p = below; p < text.length && !quoted;) {
      const [e, n] = lineBounds(text, p);
      let c = p;
      while (c < e && isBlank(text[c])) c++;
      if (c < e && c - p <= keyCol) break;
      // A log's line under the value ends it, unless the value is quoted (release review C of wave 13, F2).
      if ((!q || folded) && c < e && startsLikeLog(text, c, e)) break;
      add(c, e, n);
      p = n;
      if (c < e && !quoted) resume = n;
    }
    // A value with no line below it read with the first is the rules' (`target: {user}@{host} Kitchen Tablet`).
    if (parts.length < 2) return resume;
    const joined = parts.map(([s, e]) => text.slice(s, e)).join(' ');
    let a = -1, b = -1;
    VALUE_MASK.lastIndex = 0;
    const mask = VALUE_MASK.exec(joined)?.[0];
    if (quoted) {
      const shown = mask ? '{path}' : pathValueShown(q, joined);
      if (shown !== undefined) [a, b] = stretchIn(joined, joined, shown, 0);
    } else if (mask) {
      // After a mask, as afterSpace reads on from a path the rules masked: after the masks joined to it too
      // (`{user}@{host}:{path}`, `{path}:{path})`, as the passes before write them).
      let m = mask.length;
      for (;;) {
        let j = m;
        while (j - m < 2 && ':@/\\'.includes(joined[j] ?? ' ')) j++;
        VALUE_MASK.lastIndex = j;
        const more = VALUE_MASK.exec(joined)?.[0];
        if (!more) break;
        m = j + more.length;
      }
      for (let n = 0; n < 2 && ')]}'.includes(joined[m] ?? ' '); n++) m++;
      a = m;
      while (isBlank(joined[a])) a++;
      const next = afterSpace(joined, m, /[\\/]/, true);
      b = next.at === undefined ? next.end : readPath(joined, next.at, '/').stop;
    } else {
      PATH_START_AT.lastIndex = 0;
      const lead = PATH_START_AT.exec(joined)?.[0];
      const path = lead ? readPath(joined, 0, lead) : undefined;
      if (lead && path && (path.named || FILE_DRIVE_LEAD.test(lead))) {
        const whole = joined.slice(0, path.stop);
        const shown = path.escaped ? escapedMask(lead, path.body, maskedPath('/', path.flat)) : maskedPath(lead, path.body);
        if (shown !== whole) [a, b] = stretchIn(whole, whole, shown, 0);
      }
    }
    // A line below that the read reached with names alone and did not take whole is no more of the value: the value
    // ends before it (`file: {path}` over `Traceback (most recent call last)` and `Kitchen Tablet notes` stay).
    if (!quoted) {
      let off = 0;
      for (let j = 0; j < parts.length; j++) {
        const [s, e] = parts[j]!;
        const len = e - s;
        if (j > 0 && b > off && b < off + len && !holdsPathWord(joined.slice(off, b))) { b = off - 1; break; }
        off += len + 1;
      }
    }
    if (b <= a || !hasRulesWord(joined.slice(a, b))) return resume;
    let off = 0;
    for (const [s, e] of parts) {
      const from = Math.max(a, off), to = Math.min(b, off + e - s);
      if (to > from) write(s + from - off, s + to - off);
      off += e - s + 1;
    }
    // Read to the cap: the rest of the value goes too, a line at a time.
    if (capAt >= 0 && b >= joined.length) {
      write(capAt, lineBounds(text, capAt)[0]);
      for (let p = lineBounds(text, capAt)[1]; p < resume;) {
        const [e, n] = lineBounds(text, p);
        let c = p, d = e;
        while (c < e && isBlank(text[c])) c++;
        while (d > c && isBlank(text[d - 1])) d--;
        if (d > c) write(c, d);
        p = n;
      }
    }
    return resume;
  };
  for (let ls = 0; ls < text.length;) {
    const [le, nl] = lineBounds(text, ls);
    let i = ls;
    while (i < le && isBlank(text[i])) i++;
    if (text[i] === '-' && isBlank(text[i + 1])) { i += 2; while (i < le && isBlank(text[i])) i++; }
    const resume = value(i, le, nl, i - ls);
    ls = resume > nl ? resume : nl;
  }
  return out + text.slice(last);
}

// A credential-name rule may consume the env call's opening word first. Mask the
// literal fallback while the Laravel expression is still intact.
function maskEnvDefaults(text: string): string {
  const credentialName = /(?:pass(?:word|wd|phrase)?|pwd|token|secret|key|credentials?)$/i;
  return text.replace(/(?:['"]([\w.-]+)['"]\s*(?:=>|:)\s*)?\benv\([ \t]*['"]([\w.-]+)['"][ \t]*,[ \t]*("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g,
    (m, field: string | undefined, name: string, literal: string) => credentialName.test(field ?? '') || credentialName.test(name)
      ? m.slice(0, -literal.length) + literal[0] + '***' + literal[0] : m);
}

function maskOnce(text: string, ctx: PublicRedactContext): string {
  // Key material first: a known value or a shorter rule cutting a block's lines would leave the rest of it behind.
  const material = maskKeyMaterial(String(text ?? '').replace(OLD_MASK, '{$1}'));
  let out = maskCredentialForms(redactSecrets(maskCredentialPaths(maskEnvDefaults(maskKnownValues(material, ctx.secrets)))));
  // A URL's credentials are masked above; ssh://pat:pw@mybox kept the machine after them.
  out = out.replace(/\/\/\*\*\*:\*\*\*@(?!\{)[^\s/:?#'"<>()]+/g, '//***:***@{host}');
  // Longest first, and before home: a folder inside home keeps its "~/…" form.
  const known: RegExp[] = [];
  for (const p of [...new Set([...(ctx.paths ?? [])].map((x) => String(x ?? '').replace(/\/+$/, '')))].sort((a, b) => b.length - a.length)) {
    if (p.length < 3 || (ctx.home && (p === ctx.home || p.startsWith(`${ctx.home}/`)))) continue;
    // Whole paths only: "/backups" is masked in "/backups/2026-10-22", never inside
    // "docs/backups.md", "/v1/backups" or "/backups-old" (regression audit, 2026-10-22).
    known.push(new RegExp(`(?<![\\w.~/-])${regexpEscape(p)}(?=/|[^\\w.-]|\\.(?!\\w)|$)`, 'g'));
  }
  // The whole name: /home/patricia is not inside /home/pat. It was "~ricia".
  const home = ctx.home && ctx.home.length > 1 ? new RegExp(String.raw`(?<![${LETTERS}_./~-])${regexpEscape(ctx.home)}(?![${LETTERS}_.-])`, 'gu') : undefined;
  const knownPaths = (text: string) => {
    let t = text;
    for (const re of known) t = t.replace(re, '{path}');
    return home ? t.replace(home, '~') : t;
  };
  const paths = (text: string) => {
    const t = knownPaths(text);
    return maskPaths(maskPathFields(maskMountSources(t)).replace(QUOTED_PATH, maskQuotedPath).replace(/(?<![\w.~%-])[\w.~%-]*%(?:2F|5C)[^\s&"'<>]*%(?:2F|5C)[^\s&"'<>]*/gi, '{path}').replace(SYSTEMD_ESCAPED, (_m, a?: string, b?: string) => `{path}${a ?? b}`).replace(QUERY_VALUE, maskQueryValue));
  };
  // A JSON string's own escapes first (\/, \u00e9, \" a level down): its paths are judged as it reads (HB-0499).
  out = paths(maskJsonStrings(out, paths, knownPaths));
  out = out
    .replace(/(?:\{path\})+/g, '{path}')
    .replace(ADDRESS_RUN, maskAddress)     // an email, in any script or as %40; ssh's user@host with no dot in the name
    .replace(NAME_RUN, maskName)           // Tailscale and LAN names, and a name carrying an address
    // A machine a runner's address names, whether or not this app still knows it, and any folder after it. In brackets
    // it is a name or an IPv6 address, 255 characters at most: with no closer each `ssh://[` read on to the end of the word (HB-2163).
    .replace(/\b(ssh|tcp):\/\/(?![{*])(?:\[[^\]\s]{0,255}\]|[^\s/:@'"<>(){}[\]]*[^\s/:@'"<>(){}[\].,;!?])/g, '$1://{host}')
    .replace(/\b((?:ssh|tcp):\/\/(?:\*\*\*:\*\*\*@|\{[\w-]+\}@)?\{[\w-]+\}(?::\d+)?)(\/[^\s'"`<>)]*)/g, (m, at: string, p: string) => (/^\/[^/]+\/./.test(p) ? `${at}{path}` : m))
    .replace(/(?<![\w:-])[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}(?![\w:-])/gi, '{mac}')
    // Whole addresses only ("00:23:10.123" in a timestamp is not one). A home's public
    // address finds it as well as a private one maps it, so both go; only what no
    // machine has stays (0.0.0.0, a netmask), and "::".
    // IPv6 before IPv4, so a mapped ::ffff:10.0.0.7 is judged whole. Only what parses as an address: "10:00:00" is a time.
    .replace(/(?<![\w:.])(?:[0-9a-f]{0,4}:){2,7}(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]{0,4})(?:%[\w.-]+)?(?![\w:])/gi, (m) => {
      if (isPrivateV6(m)) return '{private-ip}';
      const ip = m.replace(/%.*$/, '');
      return isIPv6(ip) && ip !== '::' ? '{ip}' : m;
    })
    .replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, (m, a: string, b: string, c: string, d: string) => {
      if ([a, b, c, d].some((x) => +x > 255)) return m;
      if (isPrivateV4(+a, +b)) return '{private-ip}';
      return +a === 0 || +a >= 224 ? m : '{ip}';
    })
    // A Telegram bot's username (they all end in "bot"): public, so anyone could write to it. Not our own name.
    .replace(/@?\b(?!hatchabot\b)[A-Za-z][A-Za-z0-9_]{2,}bot\b/gi, '{bot}');
  out = maskSshWords(out);
  // A person's numbers: a phone, and a chat app's id where the words around it say it is one.
  out = out
    .replace(/(?<![\w+.])\+\d[\d ().-]{6,}\d(?!\w)/g, (m) => {
      const digits = m.replace(/\D/g, '').length;
      return digits >= 8 && digits <= 15 && !/^\+\d{4}-\d{2}-\d{2}/.test(m) ? '{phone}' : m;
    })
    .replace(/(?<![\w.:/-])(?:\(\d{3}\) ?\d{3}[ .-]|\d{3}[.-]\d{3}[ .-]|\d{3} \d{3}[.-])\d{4}(?![\w-]|\.\d|:\d)/g, '{phone}')
    // With only spaces, not inside a list of numbers (sizes 512 256 1024 2048).
    .replace(/(?<![\w.:/-]|\d\d )\d{3} \d{3} \d{4}(?![\w-]|\.\d|:\d| \d)/g, '{phone}')
    .replace(/\b(telegram(?:[ _-]?(?:user|chat))?(?:[ _-]?id)?|(?:chat|user|sender|from)[ _-]?id)(["']?[ \t]{0,3}[:=]?[ \t]{0,3}["']?)(\d{5,})\b/gi, '$1$2{id}');
  // A whole name first: a username that is one of its parts would split it, and an everyday surname would stay.
  out = maskWords(out, wholeNames(ctx.people), '{name}', 'any');
  out = maskUsers(out, [...(ctx.user ? [ctx.user] : []), ...(ctx.users ?? [])]);
  // This machine as a runner is: a Mac's Sams-Notebook.local is often written without the .local.
  out = maskWords(out, [...(ctx.host ? [ctx.host, ctx.host.split('.')[0]!] : []), ...(ctx.hosts ?? [])].filter((h) => h !== 'localhost'), '{host}');
  out = maskWords(out, ctx.names, '{name}');
  return maskPeople(out, ctx.people, ctx.ids);
}

export interface ReportInput {
  title: string;
  whatHappened: string;
  steps?: string;
  diagnosis?: string;
  confidence?: 'low' | 'medium' | 'high';
  /** A unified diff against the installed release, paths from the repo root. */
  suggestedPatch?: string;
  /** Who wrote the words: the person, or the manager agent on their behalf. */
  by: 'person' | 'agent';
}

export interface ReportFacts {
  version: string;
  /** "bundle linux-arm64", "git", … */
  install: string;
  platform: string;
  node: string;
  openclaw?: string;
  doctor?: Array<{ level: string; text: string; fix?: string }>;
  /** `agent` is for the manager agent (diagnostics); a public report leaves names out. */
  failures?: Array<{ at: string; event: string; agent?: string; detail?: string }>;
  /** How many other failures of these days are not in `failures`, which holds the newest. */
  moreFailures?: number;
  agent?: { name: string; state: string; reason?: string; model?: string; image?: string; onRunner?: boolean; logs?: string };
}

/** The first `n` UTF-16 units of `s`, one fewer when the cut would split an emoji's surrogate pair (#159). */
const cut = (s: string, n: number) => {
  const c = s.charCodeAt(n - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
};
const clip = (s: string, n: number) => (s.length > n ? `${cut(s, n - 1)}…` : s);
/**
 * The start of a masked text, `n` characters at most, as far as the last pass (lastPass) reads it as it reads the
 * whole: that pass runs on what is kept, as the draft leaves, and a cut can take what it needs, such as the quote
 * that closes a password.
 */
const start = (s: string, n: number): string => {
  if (s.length <= n) return s;
  const whole = lastPass(s);
  for (let k = n; k > 20; k = Math.floor(k * 0.8)) {
    const kept = clip(s, k);
    if (whole === s || whole.startsWith(lastPass(kept).slice(0, -1))) return kept;
  }
  return '…';
};
/** Both ends of a masked line: what was tried is at its start, why it failed at its end. Only its start where the last pass has something to mask in it: the end alone would not say so. */
const ends = (s: string, n: number) => (s.length > n && lastPass(s) === s ? `${cut(s, n / 2)} … ${s.slice(-n / 2).replace(/^[\uDC00-\uDFFF]/, '')}` : start(s, n));
/**
 * Input held to `max` before it is masked: past the bound, the cut word goes
 * too. A credential cut in two no longer matches the value it is masked by,
 * so its first half would stay (#210). Masking comes first everywhere else;
 * this is for where text must be bounded before it can be masked. The cut
 * walks back to the first whitespace: a pattern for the cut word (/\S*$/)
 * started again at every character of a long one, and 60,000 of them took
 * seconds (HB-1998).
 */
export function boundInput(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = cut(s, max);
  let wordStart = c.length;
  while (wordStart > 0 && !/\s/.test(c[wordStart - 1]!)) wordStart--;
  return c.slice(0, wordStart);
}
const LEFT_OUT = /^\((\d+) older lines? left out\)(?:\n|$)/;
/** How far a line is indented; a blank one goes with the lines above it. */
const indent = (line: string) => { const n = line.search(/\S/); return n < 0 ? Infinity : n; };
/**
 * The newest whole lines of a text, `max` characters of them at most; above them, how many older ones were left out
 * (made again of its own answer, the two counts are added). For a log before it is masked: it has no size limit, and
 * masking takes everybody's time by its length (HB-2007). A line longer than `max` is left out whole too and said in
 * its place, never cut: half a credential no longer matches what masks it (#210). Nor does a YAML block's value
 * without the line that names it, so the lines indented under one that is left out go with it.
 *
 * `read`, for a text that is masked already: what the last pass (lastPass) makes of all of it. That pass runs on what
 * is kept, as the draft leaves, so the oldest of the kept lines go too while it reads them otherwise there than in the
 * whole (start's rule, from the other end): the second line of a password in quotes, say (HB-2164). No line goes by
 * its indent then, and nothing older than a line too long to show is kept.
 */
export function newestLines(text: string, max: number, read?: string): string {
  const before = LEFT_OUT.exec(text);
  const lines = text.slice(before?.[0].length ?? 0).split('\n');
  const shown = (line: string) => (line.length > max ? `(a line of ${line.length} characters left out)` : line);
  let oldest = lines.length;
  for (let size = 0; oldest > 0; oldest--) {
    size += shown(lines[oldest - 1]!).length + 1;
    if (size > max + 1) break;
  }
  let older = oldest;
  const newest: string[] = [];
  if (read !== undefined) {
    // The last one there is no room for, or too long to show: what is newer may be kept.
    const past = lines.findLastIndex((line, i) => i < oldest || line.length > max);
    const kept = lines.slice(past + 1);
    const same = kept.findIndex((_, i) => read.endsWith(lastPass(kept.slice(i).join('\n'))));
    const gone = same < 0 ? kept.length : same;
    if (past >= oldest) newest.push(shown(lines[past]!));
    newest.push(...kept.slice(gone));
    older = Math.max(past, oldest) + gone;
  } else {
    let under = Infinity;
    for (const line of lines.slice(0, oldest)) under = Math.min(under, indent(line));
    for (const line of lines.slice(oldest)) {
      if (indent(line) > under) { older++; continue; }
      under = line.length > max ? indent(line) : Infinity;
      newest.push(shown(line));
    }
  }
  older += Number(before?.[1] ?? 0);
  return (older ? [`(${older} older line${older === 1 ? '' : 's'} left out)`, ...newest] : newest).join('\n');
}
/** A lone surrogate (pasted text can carry one) made U+FFFD: encodeURIComponent throws on one. */
const wellFormed = (s: string) => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
const fence = (s: string, lang = '') => `\`\`\`${lang}\n${s.replace(/```/g, "'''")}\n\`\`\``;

/** The issue body: the person's (or agent's) words, then the facts. Redacted for public use. */
export function buildReport(input: ReportInput, facts: ReportFacts, ctx: PublicRedactContext = localContext()): { title: string; body: string } {
  // The agent it is about is private wherever it turns up — its log, the prose, the patch — not only in the facts.
  const own = { ...ctx, names: [...(ctx.names ?? []), ...(facts.agent?.name ? [facts.agent.name] : [])] };
  // Masked whole, then clipped: a value cut at the clip no longer matches what masks it (#210).
  const r = (s: string) => redactForPublic(s, own);
  const parts: string[] = [];
  parts.push(`<!-- ${REPORT_FORMAT} version=${facts.version} install=${facts.install.replace(/\s+/g, '-')} -->`);
  parts.push('### What happened', start(r(input.whatHappened.trim()), 4000));
  if (input.steps?.trim()) parts.push('### Steps to reproduce', start(r(input.steps.trim()), 2000));
  if (input.diagnosis?.trim()) {
    parts.push(`### Diagnosis${input.by === 'agent' ? ' (by the Hatchabot agent on this machine' + (input.confidence ? ` — confidence: ${input.confidence}` : '') + ')' : ''}`, start(r(input.diagnosis.trim()), 5000));
  }
  if (input.suggestedPatch?.trim()) {
    parts.push(`### Suggested fix (against ${facts.version})`, fence(start(r(input.suggestedPatch.trim()), 12000), 'diff'));
  }
  const env = [`- Hatchabot ${facts.version} (${facts.install}) · ${facts.platform} · Node ${facts.node}${facts.openclaw ? ` · OpenClaw ${facts.openclaw}` : ''}`];
  if (facts.agent) {
    const a = facts.agent;
    env.push(`- Agent: ${a.state}${a.reason ? ` — ${start(r(a.reason), 300)}` : ''}${a.model ? ` · ${a.model}` : ''}${a.image ? ` · image ${a.image}` : ''}${a.onRunner ? ' · on a runner' : ''}`);
  }
  parts.push('### Environment', r(env.join('\n')));
  if (facts.doctor?.length) {
    const mark = (l: string) => (l === 'ok' ? '✓' : l === 'warn' ? '⚠' : l === 'fail' ? '✗' : '·');
    parts.push('### hatchabot doctor', fence(r(facts.doctor.map((d) => `${mark(d.level)} ${d.text}${d.fix && d.level !== 'ok' ? `\n    → ${d.fix}` : ''}`).join('\n'))));
  }
  if (facts.failures?.length) {
    const failed = facts.failures.slice(0, 15).map((f) => `${f.at.slice(0, 16).replace('T', ' ')}  ${f.event}${f.detail ? `  ${ends(r(f.detail), 400)}` : ''}`);
    if (facts.moreFailures) failed.push(`(${facts.moreFailures} more left out)`);
    parts.push('### Recent failures (last 3 days)', fence(r(failed.join('\n'))));
  }
  if (facts.agent?.logs?.trim()) {
    // Its end, where the fault is, and one long line does not push the others out (HB-2164). Where the last pass has
    // something left to mask, no line is cut short.
    const log = r(facts.agent.logs.trim()), read = lastPass(log), short = read === log ? log.split('\n').map((l) => clip(l, 1000)).join('\n') : log;
    parts.push('### Agent log (last lines)', fence(newestLines(short, 6000, read === log ? short : read)));
  }
  parts.push(`<sub>Prepared with Hatchabot's Report a problem${input.by === 'agent' ? ' by the Hatchabot agent' : ''}, and reviewed by the person who sent it.</sub>`);
  return { title: start(r(input.title.trim()), 120), body: parts.join('\n\n') };
}

/**
 * The pre-filled "new issue" link. GitHub refuses very long URLs, so past
 * `max` the long sections are cut from the LINK (never from the draft) and a
 * line asks for the saved file to be attached.
 */
export function issueUrl(title: string, body: string, opts: { slug?: string; max?: number; file?: string } = {}): { url: string; trimmed: boolean } {
  const base = `https://github.com/${opts.slug ?? REPORT_SLUG}/issues/new?labels=field-report`;
  const make = (b: string) => `${base}&title=${encodeURIComponent(wellFormed(title))}&body=${encodeURIComponent(wellFormed(b))}`;
  const max = opts.max ?? 7500;
  if (make(body).length <= max) return { url: make(body), trimmed: false };
  const note = `\n\n> **The full report is in the attached file** (\`${opts.file ?? 'hatchabot-report.md'}\`) — this link was too long for GitHub. Drag the file into this box to attach it.`;
  // Drop the bulkiest sections first, then cut what is left.
  let b = body;
  for (const h of ['### Agent log (last lines)', '### Recent failures (last 3 days)', '### hatchabot doctor', '### Suggested fix']) {
    if (make(b + note).length <= max) break;
    const i = b.indexOf(h);
    if (i < 0) continue;
    const j = b.indexOf('\n### ', i + h.length);
    const sub = b.lastIndexOf('\n\n<sub>');
    b = b.slice(0, i) + `${h} — in the attached file` + (j >= 0 ? b.slice(j) : sub > i ? b.slice(sub) : '');
  }
  while (make(b + note).length > max && b.length > 200) b = cut(b, Math.floor(b.length * 0.85));
  return { url: make(b + note), trimmed: true };
}

// ---- the installed source, read-only -------------------------------------
// The code and docs of the release on this machine, so the agent can diagnose
// against what actually runs and answer settings questions from the docs.
// Never the install's own state: .env, data, backups, node_modules, .git.

const SOURCE_ROOTS = ['src', 'web', 'scripts', 'docs', 'bin', 'docker', 'deploy', 'test'];
const SOURCE_FILES = ['README.md', 'CHANGELOG.md', 'package.json', 'install.sh', '.env.example', 'channels.json'];
const MAX_FILE = 2 * 1024 * 1024;

const inReadableSet = (rel: string) => SOURCE_ROOTS.includes(rel.split(sep)[0]!) || SOURCE_FILES.includes(rel);

/** The lexical check: a repo-relative path naming the readable set. */
function lexicalPath(appDir: string, path: string): string {
  const rel = normalize(String(path ?? '').replace(/^\.?\/+/, ''));
  if (!rel || rel.startsWith('..') || rel.includes(`${sep}..${sep}`) || rel.startsWith(sep)) throw new Error('A path inside the Hatchabot source, like src/api/routes.ts.');
  if (!inReadableSet(rel)) {
    throw new Error(`Only the source and docs: ${[...SOURCE_ROOTS.map((r) => `${r}/`), ...SOURCE_FILES].join(', ')}.`);
  }
  const abs = resolve(appDir, rel);
  if (relative(resolve(appDir), abs).startsWith('..')) throw new Error('Outside the source.');
  return abs;
}

/**
 * The real file or folder behind a path, when THAT is in the readable set.
 * A link is followed and its target checked, not its name: a link under src/
 * to .env or outside the install read what it pointed at (security audit,
 * 2026-10-09). A link to somewhere else in the source is fine. undefined: not
 * there, a loop, or outside.
 */
function realInside(realRoot: string, abs: string): string | undefined {
  let real: string;
  try { real = realpathSync(abs); } catch { return undefined; }
  const rel = relative(realRoot, real);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  return inReadableSet(rel) ? real : undefined;
}
const realRootOf = (appDir: string): string => { try { return realpathSync(appDir); } catch { return resolve(appDir); } };

/** A path inside the readable set — as resolved, links followed — or an Error saying why not. */
export function sourcePath(appDir: string, path: string): string {
  const abs = lexicalPath(appDir, path);
  let real: string;
  try { real = realpathSync(abs); } catch {
    // Not there (readSource says so) — or a link that leads nowhere or round in a loop: refused.
    let link = false;
    try { link = lstatSync(abs).isSymbolicLink(); } catch { /* not there */ }
    if (link) throw new Error('Outside the source.');
    return abs;
  }
  if (!realInside(realRootOf(appDir), real)) throw new Error('Outside the source.');
  return real;
}

export function readSource(appDir: string, path: string, from = 1, to?: number): { path: string; from: number; to: number; lines: number; text: string } {
  const abs = sourcePath(appDir, path);
  const st = statSync(abs, { throwIfNoEntry: false });
  if (!st) throw new Error(`No file ${path} in this release.`);
  if (st.isDirectory()) {
    // A link in the folder that leads out of the source is not listed either.
    const realRoot = realRootOf(appDir);
    const names = readdirSync(abs, { withFileTypes: true }).filter((d) => !d.isSymbolicLink() || realInside(realRoot, join(abs, d.name)))
      .map((d) => (d.isDirectory() || (d.isSymbolicLink() && statSync(join(abs, d.name), { throwIfNoEntry: false })?.isDirectory()) ? `${d.name}/` : d.name)).sort();
    return { path, from: 1, to: names.length, lines: names.length, text: names.join('\n') };
  }
  if (!st.isFile()) throw new Error(`${path} is not a file.`);
  if (st.size > MAX_FILE) throw new Error(`${path} is too big to read here.`);
  const all = readFileSync(abs, 'utf8').split('\n');
  const a = Math.max(1, Math.floor(from) || 1);
  const b = Math.min(all.length, to && to >= a ? Math.floor(to) : a + 399, a + 399);
  return { path, from: a, to: b, lines: all.length, text: all.slice(a - 1, b).map((l, i) => `${a + i}\t${l}`).join('\n') };
}

/**
 * The knowledge pack: searched before anything else (AGENTS.md), each of its
 * two parts with its own room. The playbook is its index's head and then its
 * area files in the index's order (playbook.ts), one part sharing one room;
 * the index's list of areas below its head is not searched, nor an area
 * file's preamble. The architecture map the same way: its index's head, then
 * its section files (HB-1632), the lines it had as one file, in their order,
 * at their new places.
 */
interface PackFile { rel: string; group: string; playbook?: boolean; head?: boolean; body?: boolean }
function packFiles(appDir: string): PackFile[] {
  const areas = playbookAreas(appDir);
  const sections = mapAreas(appDir);
  return [
    { rel: PLAYBOOK, group: PLAYBOOK, playbook: true, ...(areas.length ? { head: true } : {}) },
    ...areas.map((rel) => ({ rel, group: PLAYBOOK, playbook: true, body: true })),
    { rel: ARCHITECTURE_MAP, group: ARCHITECTURE_MAP, ...(sections.length ? { head: true } : {}) },
    ...sections.map((rel) => ({ rel, group: ARCHITECTURE_MAP, body: true })),
  ];
}

/**
 * The bounds of one search (security audit, 2026-10-09): a pattern that
 * backtracks without end held the server's one thread, for every account.
 * The scan runs in a worker thread that is stopped at `ms`, over at most
 * `files` files and `bytes` bytes; a query is at most `query` characters, and
 * only so many searches run at once, per caller and in all.
 */
export const SEARCH_LIMITS = { query: 300, files: 5000, bytes: 48 * 1024 * 1024, line: 4000, ms: 3000, perCaller: 2, total: 6 };
/** The searches under way, each held under its caller's key until it gives its slot back. */
const runningFor = underWay();
/** Searches running now (their workers alive): for tests. */
export const searchesRunning = (): number => runningFor.total;

// The scan itself, run in the worker: plain JavaScript, no imports from the app. It cuts a file at its
// headings with headingLevels' own source (headings.mjs), as every other reader does: a heading quoted
// in a code fence starts no entry.
const SEARCH_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const headingLevels = ${headingLevels.toString()};
const { readFileSync } = require('node:fs');
const { files, query, regex, limit, packLimit, line: maxLine, truncated } = workerData;
const re = regex ? new RegExp(query, 'i') : null;
const lower = query.toLowerCase();
const hit = re ? (l) => re.test(l.length > maxLine ? l.slice(0, maxLine) : l) : (l) => l.toLowerCase().includes(lower);
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '\\u2026' : s);
// The playbook's lines go by their entries, in an order of their own (not check_known_problem's scores):
// an entry whose title has what is looked for first, then the newest "Fixed in", an entry with none (a
// setting, the machine) as new as the newest, then by title (as playbookOrder orders equal scores). The
// room is shared out a line at a time: each entry's first matching line, best entry first, then each
// one's second, and so on, so a broad word ("swap", "ssh") shows as many entries as fit, not a few
// entries' every line; each entry's lines stay together, in their order. The lines in no entry (the
// index's head, an area's heading) come after every entry's, so a word in an area's name ("and",
// "Telegram") never takes the room from the entries that have it. Where an entry is, in which file,
// never decides whether its lines fit in the room (HB-1632). An entry runs from its "### " line to the
// next "### " or "## " line, neither in a code fence.
const version = (v) => { const m = /(\\d+)\\.(\\d+)\\.(\\d+)/.exec(v || ''); return m ? [+m[1], +m[2], +m[3]] : null; };
// Negative when release x is newer than y.
const byVersion = (x, y) => { for (let k = 0; k < 3; k++) if (x[k] !== y[k]) return y[k] - x[k]; return 0; };
const byEntry = (newest) => (a, b) => {
  if (a.titled !== b.titled) return a.titled ? -1 : 1;
  const x = version(a.fixedIn) || newest, y = version(b.fixedIn) || newest;
  const v = x && y ? byVersion(x, y) : 0;
  if (v) return v;
  return a.title < b.title ? -1 : a.title > b.title ? 1 : a.at - b.at;
};
const FIXED_IN = /^- \\*\\*Fixed in:\\*\\*\\s*\`?(v[\\d.]+)\`?/;
const matches = [];
let more = false, fromPack = 0, book;
const used = Object.create(null);
const flush = () => {
  if (!book) return;
  let newest = null;
  for (const e of book.entries) { const v = version(e.fixedIn); if (v && (!newest || byVersion(v, newest) < 0)) newest = v; }
  const found = book.entries.filter((e) => e.hits.length).sort(byEntry(newest));
  const take = found.map(() => 0);
  let left = packLimit;
  for (let round = 0, any = true; left > 0 && any; round++) {
    any = false;
    for (let k = 0; k < found.length && left > 0; k++) if (found[k].hits.length > round) { take[k]++; left--; any = true; }
  }
  found.forEach((e, k) => matches.push(...e.hits.slice(0, take[k])));
  matches.push(...book.loose.slice(0, left));
  fromPack = matches.length;
  book = undefined;
};
for (const f of files) {
  if (!f.playbook) flush();
  if (!f.pack && more) break;
  let text;
  try { text = readFileSync(f.real, 'utf8'); } catch { continue; }
  const lines = text.split('\\n');
  const level = f.playbook || f.head || f.body ? headingLevels(lines) : [];
  let i = 0;
  if (f.body) while (i < lines.length && !level[i]) i++;
  if (f.playbook) {
    book = book || { loose: [], entries: [] };
    let cur;
    for (; i < lines.length; i++) {
      const l = lines[i];
      if (f.head && level[i] === 2) break;
      if (level[i] === 3) { cur = { title: l.slice(4).trim(), titled: hit(l), fixedIn: undefined, at: book.entries.length, hits: [] }; book.entries.push(cur); }
      else if (level[i] === 2) cur = undefined;
      else if (cur && cur.fixedIn === undefined) { const m = FIXED_IN.exec(l); if (m) cur.fixedIn = m[1]; }
      if (!hit(l)) continue;
      const m = { path: f.rel, line: i + 1, text: clip(l.trim(), 200) };
      if (cur) { m.entry = clip(cur.title, 160); cur.hits.push(m); } else book.loose.push(m);
    }
    continue;
  }
  for (; i < lines.length; i++) {
    if (f.head && level[i] === 2) break;
    if (!hit(lines[i])) continue;
    if (f.pack ? (used[f.group] = (used[f.group] || 0) + 1) > packLimit : matches.length - fromPack >= limit) { if (!f.pack) more = true; break; }
    matches.push({ path: f.rel, line: i + 1, text: clip(lines[i].trim(), 200) });
  }
  if (f.pack) fromPack = matches.length;
}
flush();
parentPort.postMessage({ matches, more: more || truncated });
`;

/**
 * Lines containing the query (case-insensitive), across the readable set or
 * under one folder; `regex` for a regular expression. The knowledge pack
 * comes first, with its own room (`packLimit`): a broad search ("400", a model
 * id) filled the 40 lines with code before it reached docs/, and the
 * Hatchabot agent never saw the playbook entry that answered the question
 * (2026-10-07). A playbook line carries the entry it belongs to.
 *
 * Plain text by default, a regular expression only when asked, and either way
 * in a worker stopped at the time limit (SEARCH_LIMITS, 2026-10-09).
 */
export async function searchSource(appDir: string, query: string, under?: string, limit = 40, packLimit = 15,
  opts: { regex?: boolean; caller?: string; ms?: number } = {}): Promise<{
  matches: Array<{ path: string; line: number; text: string; entry?: string }>; more: boolean;
}> {
  const q = String(query ?? '');
  if (!q.trim()) throw new Error('Say what to look for.');
  if (q.length > SEARCH_LIMITS.query) throw new Error(`At most ${SEARCH_LIMITS.query} characters to look for.`);
  let regex = !!opts.regex;
  if (regex) { try { new RegExp(q, 'i'); } catch { regex = false; } } // not a valid expression: looked for as written
  const files = sourceFiles(appDir, under);
  const caller = opts.caller ?? '';
  if (runningFor.total >= SEARCH_LIMITS.total || runningFor.count(caller) >= SEARCH_LIMITS.perCaller) {
    throw new Error('Other searches are running: try again in a few seconds.');
  }
  // The slot is given back once (a second call does nothing): when the worker answers, its work
  // is done (it exits a little later, after terminate()); one that never answers keeps it until its
  // thread has exited, since a runaway match runs until then. Freed only at the exit, a caller's
  // next searches straight after an answer were turned away (HB-0851).
  const done = runningFor.enter(caller);
  let worker: Worker;
  try {
    worker = new Worker(SEARCH_WORKER, {
      eval: true,
      workerData: { files: files.list, query: q, regex, limit, packLimit, line: SEARCH_LIMITS.line, truncated: files.truncated },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
  } catch (e) { done(); throw e; }
  return new Promise((ok, no) => {
    let settled = false;
    const finish = (err?: Error, value?: { matches: Array<{ path: string; line: number; text: string; entry?: string }>; more: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) no(err); else ok(value!);
    };
    // Stopped, not abandoned: terminate() ends the thread mid-match, so the work ends with the request.
    const timer = setTimeout(() => {
      void worker.terminate();
      finish(new Error(`The search took longer than ${Math.round((opts.ms ?? SEARCH_LIMITS.ms) / 1000)} s and was stopped: look for plain text, or a simpler expression.`));
    }, opts.ms ?? SEARCH_LIMITS.ms);
    worker.once('message', (m) => { done(); finish(undefined, m); void worker.terminate(); });
    worker.once('error', (e: Error) => finish(new Error(`The search failed: ${e.message}`)));
    worker.once('exit', () => { done(); finish(new Error('The search stopped.')); });
  });
}

/**
 * The files a search reads, in order: the knowledge pack, then the rest.
 * Each one as resolved — a link counts as where it leads, and a folder
 * reached twice (a link loop, or a link to a folder already searched) is
 * searched once (2026-10-09). Bounded in files and bytes.
 */
type SearchFile = { real: string; rel: string; pack: boolean } & Partial<Omit<PackFile, 'rel'>>;
function sourceFiles(appDir: string, under?: string): { list: SearchFile[]; truncated: boolean } {
  const realRoot = realRootOf(appDir);
  const rest = under ? [lexicalPath(appDir, under)] : ['docs', 'README.md', ...SOURCE_ROOTS.filter((r) => r !== 'docs'), ...SOURCE_FILES.filter((f) => f !== 'README.md')].map((p) => join(appDir, p));
  if (under && statSync(rest[0]!, { throwIfNoEntry: false }) && !realInside(realRoot, rest[0]!)) throw new Error('Outside the source.');
  // Under the playbook's index, or the map's: the whole of it, as when it was one file.
  const whole = !under ? undefined : rest[0] === resolve(appDir, PLAYBOOK) ? PLAYBOOK : rest[0] === resolve(appDir, ARCHITECTURE_MAP) ? ARCHITECTURE_MAP : undefined;
  const pack = packFiles(appDir).map((f) => ({ ...f, abs: join(appDir, f.rel) }))
    .filter((f) => !under || f.abs === rest[0] || f.abs.startsWith(rest[0] + sep) || f.group === whole);
  const list: SearchFile[] = [];
  const seen = new Set<string>();
  let bytes = 0, truncated = false;
  const visit = (abs: string, packFile?: PackFile): void => {
    if (truncated) return;
    const real = realInside(realRoot, abs);
    if (!real || seen.has(real)) return;
    seen.add(real);
    const st = statSync(real, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory()) {
      for (const d of readdirSync(real).sort()) { if (d !== 'node_modules' && !d.startsWith('.')) visit(join(abs, d)); if (truncated) return; }
      return;
    }
    // Only regular files: a pipe or a device would block the read.
    if (!st.isFile() || st.size > MAX_FILE || !/\.(ts|mjs|cjs|js|sh|md|html|json|yml|yaml|txt|example|service|timer|plist|conf)$|\/[A-Za-z]+file[^/]*$|\.runtime$/.test(abs) && !SOURCE_FILES.some((f) => abs.endsWith(f))) return;
    if (list.length >= SEARCH_LIMITS.files || bytes + st.size > SEARCH_LIMITS.bytes) { truncated = true; return; }
    bytes += st.size;
    const { group, playbook, head, body } = packFile ?? {};
    list.push({ real, rel: relative(appDir, abs), pack: !!packFile, ...(group ? { group } : {}), ...(playbook ? { playbook } : {}), ...(head ? { head } : {}), ...(body ? { body } : {}) });
  };
  for (const f of pack) visit(f.abs, f);
  for (const s of rest) visit(s);
  return { list, truncated };
}

/**
 * Known problems this report may be: playbook entries sharing a quoted phrase
 * (an error message, a log line) with the report, either way round. The
 * Hatchabot agent drafted a public bug report — with a wrong diagnosis — for a
 * problem the playbook already explained (2026-10-07); now the draft says so,
 * to the agent and in the review panel. From the playbook's cached index: it
 * was read and normalized again on each GET of a draft. The ones sharing the
 * most quoted text first.
 */
export function knownProblems(appDir: string, text: string, max = 3): Array<{ title: string; fixedIn?: string; file: string }> {
  const index = playbookIndex(appDir);
  if (!index) return [];
  // At most so many: a draft of nothing but quoted phrases compared each with every entry, on each GET of it.
  const mine = knownNorm(text), myPhrases = knownQuoted(text).slice(0, 100);
  // Scored by the quoted text they share, each phrase once: a long message in common says more than a
  // short one ("hatchabot doctor" is in hundreds of entries), and a message the entry's own title quotes
  // counts again, as the title is the entry's word on what it is. Equal scores: the newest fix first, then
  // by title (playbookOrder). The first entries in the playbook's order were listed, so the files' layout
  // decided which, and moving an entry changed it (HB-1632).
  const phrases = [...new Set(myPhrases)];
  const shared = new Array<number>(index.entries.length).fill(0);
  for (const q of phrases) for (const i of occurrences(index.known, index.knownStarts, q)) shared[i]! += q.length;
  const found: Array<{ e: PlaybookEntry; score: number }> = [];
  for (const [i, e] of index.entries.entries()) {
    let score = shared[i]!;
    for (const q of e.knownTitleQuoted) if (mine.includes(q)) score += q.length;
    if (score > 0) {
      // Several entries can quote the same setting. The rest of a reported heading distinguishes them.
      if (mine.includes(knownNorm(e.title))) score += e.title.length;
      found.push({ e, score });
    }
  }
  found.sort((a, b) => b.score - a.score || playbookOrder(a.e, b.e, index.newest));
  return found.slice(0, max).map(({ e }) => {
    const fixedIn = reportedFix(e, text);
    return { title: e.title, ...(fixedIn ? { fixedIn } : {}), file: e.file };
  });
}
// The end's punctuation by a walk back, not `[\s.,;:]+$`: tried from each character of a long run of them not at the
// start, that reads to the run's end every time (16,000 dots took 0.3 s on each GET of a draft; release review C).
const KNOWN_EDGE = /[\s.,;:]/;
const knownNorm = (v: string) => {
  const s = v.toLowerCase().replace(/[“”‘’]/g, "'").replace(/\s+/g, ' ').replace(/^[\s.,;:]+/, '');
  let keptTo = s.length;
  while (keptTo > 0 && KNOWN_EDGE.test(s[keptTo - 1]!)) keptTo--;
  return s.slice(0, keptTo);
};
const knownQuoted = (v: string) => [...v.matchAll(/"([^"\n]{10,240})"|'([^'\n]{10,240})'|`([^`\n]{10,240})`|“([^”\n]{10,240})”/g)]
  .map((m) => knownNorm(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '')).filter((q) => q.length >= 10);

const STOP = new Set(('about after again agent agents also because before being could every from have into just more most only other over same some such than that their them then there these they this those through when where which while with would your yours what does still after hatchabot').split(' '));
const versionParts = (v: string) => (/(\d+)\.(\d+)\.(\d+)/.exec(v) ?? []).slice(1).map(Number);
/** a > b, as release versions. */
export function newerRelease(a: string, b: string): boolean {
  const x = versionParts(a), y = versionParts(b);
  if (x.length < 3 || y.length < 3) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

/**
 * The order of playbook entries the same in every other way (HB-1632, the
 * owner's decision of 2026-12-04): the newest "Fixed in" first, then by title,
 * then by text. An entry with no release ("Fixed in: —": a setting, the
 * machine, often the answer) counts as current, as new as the playbook's
 * newest (`newest`), not as older than every release. Never by where an entry
 * is: which file holds it, and where in it, decided which known problems were
 * listed when scores tied, so moving an entry changed the answer. Negative
 * when `a` comes first. The search's worker (SEARCH_WORKER) orders its
 * playbook lines the same way, in its own words, after the entries whose
 * title has what is looked for.
 */
function playbookOrder(a: { fixedIn?: string; title: string; text?: string }, b: { fixedIn?: string; title: string; text?: string }, newest?: string): number {
  const of = (v?: string) => { const p = v ? versionParts(v) : []; return p.length === 3 ? p : newest ? versionParts(newest) : []; };
  const x = of(a.fixedIn), y = of(b.fixedIn);
  if (x.length === 3 && y.length === 3) { for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i]! - x[i]!; }
  const code = (s: string, t: string) => (s < t ? -1 : s > t ? 1 : 0);
  return code(a.title, b.title) || code(a.text ?? '', b.text ?? '');
}

/**
 * The playbook's entries as the checks read them: each from its `### ` line
 * to the next `### ` or `## ` line, neither in a code fence. A `## ` line is an area's heading, and the
 * text under it before the first entry is the area's: it was read as part of
 * the entry before it, so an entry's words, and its score, changed with the
 * one that happened to come next.
 */
function playbookEntries(doc: string): string[] {
  // Each from its "### " line to the next heading outside a code fence (headings.mjs, the one splitter).
  return entryChunks(doc).map((c) => c.slice(4));
}

const matchNorm = (v: string) => v.toLowerCase().replace(/[“”‘’]/g, "'").replace(/[^a-z0-9.'"`/:_ -]+/g, ' ').replace(/\s+/g, ' ').trim();
const matchQuoted = (v: string) => [...v.matchAll(/"([^"\n]{8,240})"|'([^'\n]{8,240})'|`([^`\n]{8,240})`|“([^”\n]{8,240})”/g)]
  .map((m) => matchNorm(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '')).filter((q) => q.length >= 8);
const matchWords = (v: string) => matchNorm(v).replace(/['"`]/g, ' ').split(' ').filter(Boolean);

/** An entry of the playbook; `file` is the one it is in (repository-relative), where a reader is sent for it. */
interface FixCase { description: string; fixedIn: string }
interface PlaybookEntry { fixCases?: FixCase[]; title: string; titleQuoted: string[]; titleKeys: Set<string>; knownTitleQuoted: string[]; body: string; fixedIn?: string; text: string; file: string }
/**
 * The playbook split, normalized and indexed once per version of the file
 * (its time and size): a query only looks up. Every symptom phrase was a
 * substring scan of every entry, a quarter of a second of the server's one
 * thread for a long symptom (HB-1099); the indexes give the same answers.
 * They hold numbers, not strings: each key is a 28-bit hash (FNV-1a) packed
 * with where it is into one sorted Float64Array, so a lookup is a binary
 * search, and a hash two keys share only adds a candidate that the check of
 * the text itself then turns down. About 9.5 MB for a 1 MB playbook, where a
 * Map of string keys and arrays held 29 MB.
 */
interface PlaybookIndex {
  entries: PlaybookEntry[];
  /** The entries' bodies (matchNorm) joined by a newline, which none of them has, and where each starts. */
  all: string;
  starts: number[];
  /** Their words joined by single spaces (matchWords), the same way, and where each starts. */
  plain: string;
  plainStarts: number[];
  /**
   * Each word of `plain` that has a word on either side in its entry, as
   * hash(last letter before, word, first letter after) * 2^24 + where it starts, sorted; undefined for a
   * playbook too big to pack. A run "a b c" is in an entry's plain text
   * exactly when b is a whole word with a word ending in a before it and
   * one starting with c after it.
   */
  middles?: Float64Array;
  /** Each token of each body (split at its single spaces) as hash(token) * 2^24 + its entry, sorted, each once. */
  tokens: Float64Array;
  /** knownProblems' own normalization of each block (knownNorm), joined the same way, and where each starts. */
  known: string;
  knownStarts: number[];
  /** The newest "Fixed in" of any entry: what an entry with none counts as when scores tie (playbookOrder). */
  newest?: string;
}
const PACK_AT = 2 ** 24;
/** FNV-1a of s[from, to), to 28 bits; `pre` and `post` (char codes, or -1 for none) hashed before and after it with a space between. */
function hashOf(s: string, from: number, to: number, pre = -1, post = -1): number {
  let h = 0x811c9dc5;
  const mix = (c: number) => { h ^= c; h = Math.imul(h, 0x01000193); };
  if (pre >= 0) { mix(pre); mix(32); }
  for (let k = from; k < to; k++) mix(s.charCodeAt(k));
  if (post >= 0) { mix(32); mix(post); }
  return (h >>> 4);
}
/** The first index of `arr` (sorted) whose value is at least x. */
function lowerBound(arr: Float64Array, x: number): number {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid]! < x) lo = mid + 1; else hi = mid; }
  return lo;
}
/** Which entry a place in a joined text is in. */
function entryAt(starts: number[], at: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= at) lo = mid; else hi = mid - 1; }
  return lo;
}
/** The entries whose part of a joined text has q in it, ascending, each once: one pass over the text. */
function occurrences(hay: string, starts: number[], q: string): number[] {
  const out: number[] = [];
  for (let from = hay.indexOf(q); from >= 0; ) {
    const i = entryAt(starts, from);
    out.push(i);
    from = i + 1 < starts.length ? hay.indexOf(q, starts[i + 1]!) : -1;
  }
  return out;
}
const joined = (parts: string[]) => {
  const starts: number[] = [];
  let at = 0;
  for (const p of parts) { starts.push(at); at += p.length + 1; }
  return { text: parts.join('\n'), starts };
};

let playbookCache: { stamp: string; index: PlaybookIndex } | undefined;
/** A semicolon can introduce a qualifier before its version ("the advice for a runner, v…").
 * Parentheses can mention affected releases. Keep them in the description only. */
function documentedFixes(line: string): FixCase[] {
  const cases: FixCase[] = [];
  let start = 0, release = '';
  let separator: RegExpMatchArray | undefined;
  for (const m of line.matchAll(/\([^)]*\)|;|,\s*(?=`?v\d)|\bv\d+\.\d+\.\d+\b/g)) {
    if (m[0].startsWith('(')) continue;
    if (!m[0].startsWith('v')) {
      if (release) separator ??= m;
      continue;
    }
    if (separator) {
      cases.push({ fixedIn: release, description: line.slice(start, separator.index).trim() });
      start = separator.index! + separator[0].length;
      separator = undefined;
      release = '';
    }
    release ||= m[0];
  }
  if (release) cases.push({ fixedIn: release, description: line.slice(start).trim() });
  return cases;
}

/** Later clauses describe exceptions to the initial fix. If the symptom does not
 * distinguish the cases, the manager still gets their full descriptions. */
function reportedFix(entry: PlaybookEntry, symptom: string): string | undefined {
  if (!entry.fixCases) return entry.fixedIn;
  const words = (s: string) => (s.toLowerCase().match(/\b[a-z]{3,}\b/g) ?? [])
    .filter(w => !STOP.has(w) && !['the', 'and', 'for', 'one', 'was', 'are', 'its', 'during', 'fixed', 'release', 'advice', 'original'].includes(w))
    .map(w => w.replace(/(?:ed|s)$/, ''));
  const reported = new Set(words(symptom));
  const matches = entry.fixCases.filter(c => words(c.description).some(w => reported.has(w)));
  const specific = matches.filter(c => c !== entry.fixCases![0]);
  if (specific.length === 1) return specific[0]!.fixedIn;
  return matches.length === 1 ? matches[0]!.fixedIn : undefined;
}

/** The playbook of the release in appDir (playbook.ts: the index's area files, or the one file), indexed once per version of its files. */
function playbookIndex(appDir: string): PlaybookIndex | undefined {
  const stamp = playbookStamp(appDir);
  if (!stamp) return undefined;
  if (playbookCache?.stamp === stamp) return playbookCache.index;
  const parts = playbookParts(appDir);
  if (parts === undefined) return undefined;
  // File by file, so each entry knows its file: the same entries as the files joined (an entry ends at the
  // next heading either way), but for the blank lines at the end of a file's last, which no reader keeps.
  const placed = parts.flatMap((p) => playbookEntries(p.text).map((block) => ({ block, file: p.file })));
  const blocks = placed.map((x) => x.block);
  const bodies = blocks.map(matchNorm);
  const { text: all, starts } = joined(bodies);
  // The same as matchWords(block).join(' '), from the body already made.
  const { text: plain, starts: plainStarts } = joined(bodies.map((b) => b.replace(/['"`]/g, ' ').replace(/ +/g, ' ').trim()));
  const { text: known, starts: knownStarts } = joined(blocks.map(knownNorm));
  const entries: PlaybookEntry[] = blocks.map((block, i) => {
    const title = block.split('\n')[0]!.trim();
    const releaseLine = /^- \*\*Fixed in:\*\*[ \t]*(`?v\d.*)$/m.exec(block)?.[1] ?? '';
    const fixCases = documentedFixes(releaseLine);
    const fixedIn = fixCases[0]?.fixedIn;
    return {
      ...(fixCases.length > 1 ? { fixCases } : {}),
      title,
      titleQuoted: matchQuoted(title),
      titleKeys: new Set(matchWords(title).filter((x) => x.length >= 4 && !STOP.has(x))),
      knownTitleQuoted: knownQuoted(title),
      // A slice of `all`: the same characters, not a second copy of them.
      body: all.slice(starts[i]!, starts[i]! + bodies[i]!.length),
      ...(fixedIn ? { fixedIn } : {}),
      text: `### ${block.trim()}`,
      file: placed[i]!.file,
    };
  });
  const words = (s: string, from: number, to: number) => {
    const out: number[] = [];
    for (let k = from; k < to; ) { const e = s.indexOf(' ', k); const end = e < 0 || e > to ? to : e; if (end > k) out.push(k, end); k = end + 1; }
    return out;
  };
  let middles: Float64Array | undefined;
  if (plain.length < PACK_AT) {
    const packed: number[] = [];
    plainStarts.forEach((s, i) => {
      const w = words(plain, s, i + 1 < plainStarts.length ? plainStarts[i + 1]! - 1 : plain.length);
      for (let k = 2; k + 2 < w.length; k += 2) {
        packed.push(hashOf(plain, w[k]!, w[k + 1]!, plain.charCodeAt(w[k - 1]! - 1), plain.charCodeAt(w[k + 2]!)) * PACK_AT + w[k]!);
      }
    });
    middles = Float64Array.from(packed).sort();
  }
  const tokenPairs: number[] = [];
  starts.forEach((s, i) => {
    const w = words(all, s, s + bodies[i]!.length);
    for (let k = 0; k < w.length; k += 2) tokenPairs.push(hashOf(all, w[k]!, w[k + 1]!) * PACK_AT + i);
  });
  const sortedTokens = Float64Array.from(tokenPairs).sort();
  let n = 0;
  for (let k = 0; k < sortedTokens.length; k++) if (k === 0 || sortedTokens[k] !== sortedTokens[k - 1]) sortedTokens[n++] = sortedTokens[k]!;
  let newest: string | undefined;
  for (const e of entries) if (e.fixedIn && versionParts(e.fixedIn).length === 3 && (!newest || newerRelease(e.fixedIn, newest))) newest = e.fixedIn;
  const index: PlaybookIndex = { entries, all, starts, plain, plainStarts, ...(middles ? { middles } : {}), tokens: sortedTokens.slice(0, n), known, knownStarts, ...(newest ? { newest } : {}) };
  playbookCache = { stamp, index };
  return index;
}

/** The entries whose normalized body has `q` in it, ascending. */
function entriesWith(index: PlaybookIndex, q: string): number[] {
  const toks = q.split(' ');
  // A token between two of q's spaces is a whole token of the body: only the entries that have the rarest one can.
  if (toks.length >= 3) {
    let best: [number, number] | undefined;
    for (let i = 1, at = toks[0]!.length + 1; i < toks.length - 1; at += toks[i]!.length + 1, i++) {
      const h = hashOf(q, at, at + toks[i]!.length);
      const range: [number, number] = [lowerBound(index.tokens, h * PACK_AT), lowerBound(index.tokens, (h + 1) * PACK_AT)];
      if (!best || range[1] - range[0] < best[1] - best[0]) best = range;
    }
    const out: number[] = [];
    for (let k = best![0]; k < best![1]; k++) {
      const i = index.tokens[k]! % PACK_AT;
      if (i !== out.at(-1) && index.entries[i]!.body.includes(q)) out.push(i);
    }
    return out; // one hash: its entries ascending
  }
  // Else one pass over all of them, each entry once.
  return occurrences(index.all, index.starts, q);
}

/** At most so many of a symptom's quoted phrases are looked for, as knownProblems does: a symptom of nothing but quotes. */
const MAX_SYMPTOM_QUOTES = 100;

/**
 * The playbook entries a symptom most likely is, best first, each in full (the
 * Hatchabot agent's check_known_problem). Scored on what a person or a log
 * actually shows: a quoted message shared either way (strongest), runs of
 * three words in common, then the distinctive words of the entry's title. A
 * weak overlap is not returned: no entry is better than a wrong one. Equal
 * scores go by playbookOrder: the newest fix first, then by title.
 */
export function matchKnownProblems(appDir: string, symptom: string, installed: string, max = 3): {
  installed: string;
  matches: Array<{ title: string; score: number; fixedIn?: string; fixedInNewerRelease?: boolean; fixCases?: Array<FixCase & { fixedInNewerRelease: boolean }>; text: string; file: string }>;
} {
  const index = playbookIndex(appDir);
  if (!index) return { installed, matches: [] };
  const { entries } = index;
  const sym = matchNorm(symptom), symWords = matchWords(symptom);
  const shingles = new Set(symWords.slice(0, -2).map((_, i) => symWords.slice(i, i + 3).join(' ')).filter((g) => g.replace(/ /g, '').length >= 9));
  const symKeys = new Set(symWords.filter((w) => w.length >= 4 && !STOP.has(w)));
  const scores = new Array<number>(entries.length).fill(0);
  // A quoted phrase of the symptom in an entry: 12 each time it is quoted.
  const quotes = new Map<string, number>();
  for (const q of matchQuoted(symptom)) if (quotes.has(q) || quotes.size < MAX_SYMPTOM_QUOTES) quotes.set(q, (quotes.get(q) ?? 0) + 1);
  for (const [q, times] of quotes) for (const i of entriesWith(index, q)) scores[i]! += 12 * times;
  // A run of three of its words in an entry's plain text: 2 for each entry it is in (see PlaybookIndex.middles).
  for (const g of shingles) {
    const [a, b, c] = g.split(' ') as [string, string, string];
    if (!index.middles) { for (const i of occurrences(index.plain, index.plainStarts, g)) scores[i]! += 2; continue; }
    const h = hashOf(b, 0, b.length, a.charCodeAt(a.length - 1), c.charCodeAt(0));
    const end = lowerBound(index.middles, (h + 1) * PACK_AT);
    // Where the middle word starts, ascending: "a b c" is there when the text says so from a's start.
    for (let k = lowerBound(index.middles, h * PACK_AT), last = -1; k < end; k++) {
      const o = index.middles[k]! % PACK_AT, from = o - a.length - 1;
      if (from < 0 || !index.plain.startsWith(g, from)) continue;
      const i = entryAt(index.plainStarts, o);
      if (i !== last) { scores[i]! += 2; last = i; }
    }
  }
  const scored: Array<{ title: string; score: number; fixedIn?: string; fixedInNewerRelease?: boolean; fixCases?: Array<FixCase & { fixedInNewerRelease: boolean }>; text: string; file: string }> = [];
  for (const [i, e] of entries.entries()) {
    let score = scores[i]!;
    for (const q of e.titleQuoted) if (sym.includes(q)) score += 12;
    // One more when every word of the title is in the symptom: of two titles that share those words, the
    // one that is no more than them is the closer ("A removed member can still message the agent", and
    // the same ", and Access says it still lets them in"), which only its place in the playbook decided.
    let all = e.titleKeys.size > 0;
    for (const w of e.titleKeys) { if (symKeys.has(w)) score += 1; else all = false; }
    if (all) score += 1;
    if (score < 5) continue;
    const fixedIn = reportedFix(e, symptom);
    scored.push({ title: e.title, score, text: e.text, file: e.file,
      ...(fixedIn ? { fixedIn, fixedInNewerRelease: newerRelease(fixedIn, installed) } : {}),
      ...(e.fixCases ? { fixCases: e.fixCases.map(c => ({ ...c, fixedInNewerRelease: newerRelease(c.fixedIn, installed) })) } : {}),
    });
  }
  // Equal scores: the newest fix first, then by title (playbookOrder), never by where the entry is.
  scored.sort((a, b) => b.score - a.score || playbookOrder(a, b, index.newest));
  return { installed, matches: scored.slice(0, max) };
}

