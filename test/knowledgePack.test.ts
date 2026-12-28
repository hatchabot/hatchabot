import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixtureShell, readerHome } from './helpers/scriptEnv.js';
import { ARCHITECTURE_MAP, PLAYBOOK, mapAreas, mapText, playbookAreas, playbookText } from '../src/orchestrator/diagnostics/playbook.js';
import { entryChunks } from '../src/orchestrator/diagnostics/headings.mjs';
import { entriesOf, fillLine, pendingClauses } from '../scripts/fixed-in.mjs';

/**
 * The knowledge pack (docs/troubleshooting.md, docs/architecture-map.md):
 * shipped with every release for the Hatchabot agent to diagnose from. A pack
 * that names a file or function that moved sends the agent the wrong way, so
 * every path must exist and every symbol must still be in its file; a "Fixed
 * in" must be a real release. Both are public: no addresses of any kind.
 * The playbook is an index and the area files it names in
 * docs/troubleshooting/ (HB-1632): its entries are read from there, as the
 * Hatchabot agent reads them (playbook.ts). The map likewise: an index and
 * the section files it names in docs/architecture-map/, read as one.
 */
const PATH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*(\/|\.(ts|mjs|cjs|js|sh|md|html|json|yml|yaml|service|timer|example|plist|runtime|browser))$/;
const read = (p: string) => readFileSync(p, 'utf8');
/** Every release the changelog has: CHANGELOG.md's, and the older ones in docs/changelog/ (HB-1632). */
const changelogs = ['CHANGELOG.md', ...(existsSync('docs/changelog') ? readdirSync('docs/changelog').filter((n) => n.endsWith('.md')).map((n) => join('docs/changelog', n)) : [])];
const releases = new Set(changelogs.flatMap((f) => [...read(f).matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1])));

type RefSource = { kind: 'missing' } | { kind: 'directory' } | { kind: 'file'; text: string; symbols: Map<string, boolean> };
// The repository is immutable during this check. Hundreds of entries name
// the same large routes/UI files: stat and read each path once, and reuse
// repeated symbol searches without losing the diagnostic for any entry.
const sources = new Map<string, RefSource>();
/**
 * A code file without its comments (HB-1903): a function the pack names must
 * be in the file's code, so one that moved away and left a comment that
 * mentions it is not taken for still there. Strings, templates and regular
 * expressions stay (route patterns, messages). Other files are read whole.
 */
function codeOnly(path: string, text: string): string {
  return /\.(ts|mts|cts|js|mjs|cjs)$/.test(path) ? withoutComments(text) : text;
}
/** JavaScript or TypeScript without its comments; a template's `${…}` is code again, to its closing brace. */
function withoutComments(src: string): string {
  let i = 0, out = '', last = '', word = '';
  const REGEX_AFTER = /^(return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/;
  const quoted = (q: string) => {
    out += src[i++];
    while (i < src.length && src[i] !== q) {
      if (src[i] === '\\') { out += src[i++]; }
      else if (q === '`' && src.startsWith('${', i)) { out += '${'; i += 2; code(true); }
      if (i < src.length) out += src[i++];
    }
    if (i < src.length) out += src[i++];
  };
  const regex = () => {
    let cls = false;
    out += src[i++];
    while (i < src.length && src[i] !== '\n' && (cls || src[i] !== '/')) {
      if (src[i] === '\\') out += src[i++];
      else if (src[i] === '[') cls = true;
      else if (src[i] === ']') cls = false;
      if (i < src.length) out += src[i++];
    }
    if (src[i] === '/') out += src[i++];
  };
  function code(inTemplate: boolean): void {
    let depth = 0;
    while (i < src.length) {
      const c = src[i]!, n = src[i + 1];
      if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === '/' && n === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 2; out += ' '; continue; }
      if (c === '"' || c === "'" || c === '`') { quoted(c); last = c; word = ''; continue; }
      if (c === '/' && (!/[\w$)\]]/.test(last) || REGEX_AFTER.test(word))) { regex(); last = '/'; word = ''; continue; }
      if (inTemplate && c === '{') depth++;
      if (inTemplate && c === '}' && depth-- === 0) return; // the closing brace goes back to the template
      out += c; i++;
      if (/[\w$]/.test(c)) word = /[\w$]/.test(last) ? word + c : c;
      if (!/\s/.test(c)) last = c;
    }
  }
  code(false);
  return out;
}
function refSource(path: string): RefSource {
  let source = sources.get(path);
  if (!source) {
    const st = existsSync(path) ? statSync(path) : undefined;
    source = !st ? { kind: 'missing' } : st.isDirectory() ? { kind: 'directory' }
      : { kind: 'file', text: codeOnly(path, read(path)), symbols: new Map() };
    sources.set(path, source);
  }
  return source;
}

/** Backticked tokens in order, grouped: a path, then the symbols that must be in it. */
function refs(text: string): Array<{ path: string; symbols: string[] }> {
  const out: Array<{ path: string; symbols: string[] }> = [];
  for (const [, tok] of text.matchAll(/`([^`]+)`/g)) {
    if (PATH.test(tok!) && !tok!.startsWith('/')) out.push({ path: tok!, symbols: [] });
    else if (out.length) out.at(-1)!.symbols.push(tok!);
  }
  return out;
}
/**
 * A symbol is in a file as a whole word: `ASK_TIMEOUT_MS` is not in a file
 * that has only `HATCHABOT_ASK_TIMEOUT_MS`, nor `Agen` in one with `Agent`.
 * An edge of the symbol that is not a word character (`(`, `/`, `"`) needs
 * nothing next to it.
 */
function namedIn(text: string, symbol: string): boolean {
  const word = /\w/;
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const before = word.test(symbol[0]!) ? '(?<!\\w)' : '';
  const after = word.test(symbol.at(-1)!) ? '(?!\\w)' : '';
  return new RegExp(before + escaped + after).test(text);
}
function checkRefs(where: string, text: string, bad: string[]) {
  for (const { path, symbols } of refs(text)) {
    const source = refSource(path);
    if (source.kind === 'missing') { bad.push(`${where}: no ${path}`); continue; }
    if (source.kind === 'directory') continue;
    for (const s of symbols) {
      if (!source.symbols.has(s)) source.symbols.set(s, namedIn(source.text, s));
      if (!source.symbols.get(s)) bad.push(`${where}: \`${s}\` is not in ${path}`);
    }
  }
}
const PUBLIC = [
  [/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/, 'an email address'],
  [/\b(10|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(\.\d{1,3}){2,3}\b/, 'a private IP address'],
  [/\.ts\.net\b/, 'a Tailscale name'],
] as const;

it('cached references still report each missing path and symbol, and a symbol that is only part of a word, while accepting directories and valid symbols', () => {
  const bad: string[] = [];
  const text = '`src/` `directory description` `src/domain/types.ts` `Agent` `Agen` `__knowledge_pack_missing_symbol__` `src/knowledge-pack-missing-fixture.ts`';
  checkRefs('first entry', text, bad);
  checkRefs('second entry', text, bad);
  expect(bad).toEqual([
    'first entry: `Agen` is not in src/domain/types.ts',
    'first entry: `__knowledge_pack_missing_symbol__` is not in src/domain/types.ts',
    'first entry: no src/knowledge-pack-missing-fixture.ts',
    'second entry: `Agen` is not in src/domain/types.ts',
    'second entry: `__knowledge_pack_missing_symbol__` is not in src/domain/types.ts',
    'second entry: no src/knowledge-pack-missing-fixture.ts',
  ]);
});

describe('a symbol only a comment mentions is not in the file (HB-1903)', () => {
  it('keeps code, strings, templates and regular expressions, and drops line and block comments', () => {
    const src = [
      '// startsStillOwed moved to operationsResume.ts',
      '/* settleOwed */ const a = "keep // this", b = \'and /* this */\';',
      'const t = html`<b>${x ? html`<i>${"in"}</i>` : `// not a comment`}</b>`; // gone',
      'const r = /\\/\\/[/*]x/.test(s); return /a\\/b/ ; const q = n / 2 / 3; // also gone',
      'function realOne() { return 1; } /** a JSDoc naming ghostFn */',
    ].join('\n');
    const out = withoutComments(src);
    for (const kept of ['"keep // this"', "'and /* this */'", 'html`<i>${"in"}</i>`', '`// not a comment`', '/\\/\\/[/*]x/', '/a\\/b/', 'n / 2 / 3', 'function realOne()']) expect(out).toContain(kept);
    for (const gone of ['startsStillOwed', 'settleOwed', '// gone', 'also gone', 'ghostFn']) expect(out).not.toContain(gone);
  });
});

describe('docs/troubleshooting.md', () => {
  const files = [PLAYBOOK, ...playbookAreas(process.cwd())];
  const doc = playbookText(process.cwd()) ?? '';
  // Cut as the readers cut it (headings.mjs): a heading in a code fence starts no entry.
  const entries = entryChunks(doc).map((c) => c.slice(4));

  it('exists, with entries', () => {
    expect(doc, 'docs/troubleshooting.md is missing').not.toBe('');
    expect(entries.length).toBeGreaterThanOrEqual(20);
    for (const f of files) expect(existsSync(f), `${f} is named by the index and missing`).toBe(true);
  });

  it('the timer recovery command targets only this install’s marker in its state directory (HB-1901)', () => {
    const entry = entries.find(e => e.startsWith('One of two installs under the same user')) ?? '';
    const command = /```sh\n([\s\S]*?)```/.exec(entry)?.[1];
    expect(command).toBeTruthy();
    const home = readerHome('hb-marker-');
    try {
      const sh = fixtureShell(home, ['bash', 'cksum', 'cut']);
      // Capture the operands of the documented command, including any shell glob expansion.
      writeFileSync(join(home, 'bin', 'rm'), '#!/bin/bash\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      const cwd = join(home, 'install with spaces');
      mkdirSync(cwd);
      // Use the timer's actual assignment so a change to its key must update the playbook too.
      const timerKey = read('scripts/follow-channel.sh').match(/^KEY=.+$/m)?.[0];
      expect(timerKey).toBeTruthy();
      const key = spawnSync('bash', ['-ec', `DIR="$PWD"\n${timerKey}\nprintf %s "$KEY"`], { ...sh, cwd, encoding: 'utf8' });
      expect(key.error).toBeUndefined();
      expect(key.status, key.stderr).toBe(0);
      for (const override of ['', join(home, 'custom state')]) {
        const folder = join(override || join(home, '.local', 'state'), 'hatchabot');
        mkdirSync(folder, { recursive: true });
        const own = join(folder, 'follow-channel-failed-' + key.stdout);
        for (const marker of [own, join(folder, 'follow-channel-failed-42'), join(folder, 'follow-channel-failed')]) writeFileSync(marker, 'v1.0.0');
        const env = { ...sh.env, XDG_STATE_HOME: override };
        const result = spawnSync('bash', ['-ec', command!], { ...sh, env, cwd, encoding: 'utf8' });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trimEnd().split('\n')).toEqual(['-f', own]);
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('gives the follow-latest recovery for both timer symptoms (HB-1901)', () => {
    const timer = read('scripts/follow-latest.sh').match(/^FAILED="\$STATE\/([^"]+)"/m)![1];
    for (const heading of ['The channel timer says a release "will not be retried"', 'The channel timer set a release aside after the disk']) {
      const entry = entries.find(e => e.startsWith(heading));
      expect(entry).toContain('rm -f "${XDG_STATE_HOME:-$HOME/.local/state}/hatchabot/' + timer + '"');
    }
  });

  it('points interrupted public-switch recovery to both the admission guard and the switch', () => {
    const entry = entries.find(text => text.startsWith('Public access briefly opens during recovery')) ?? '';
    const code = refs(entry.split('**Code:**')[1] ?? '');
    expect(code).toContainEqual({ path: 'src/api/bootListeners.ts', symbols: ['listenerPhase'] });
    expect(code).toContainEqual({ path: 'src/api/machine/reachRoutes.ts', symbols: ['createPublicSwitch'] });
  });

  it('explains the observed candidate engine and locates the Practice release pin', () => {
    const entry = entries.find(text => text.includes('HB-1799')) ?? '';
    expect(entry).toMatch(/reports.*baked/i);
    expect(entry).toMatch(/image inspect.*embed-engine/);
    expect(entry).toMatch(/upgrade Hatchabot/i);
    expect(entry).not.toMatch(/prefixed|leading v|v\d{4}\.|search off/i);
    const guide = read('docs/releasing.md');
    expect(guide).toMatch(/`PRACTICE_OPENCLAW` in `src\/openclaw\/releaseLabel\.mjs`/);
  });

  it('gives inspection and recovery steps for move and promotion refusals', () => {
    const move = entries.find(e => e.includes('HB-1800'))!;
    expect(move).toMatch(/upgrade both/i);
    expect(move).toMatch(/selected image/i);
    expect(move).not.toMatch(/unknown passes|lets? .*through/i);
    const promotion = entries.find(e => e.startsWith('`hatchabot upgrade-image` refuses to build'))!;
    expect(promotion).toMatch(/Settings → Hosts/);
    expect(promotion).toMatch(/Promote/);
    expect(promotion).not.toMatch(/skips every check|built anyway|built for, as before/i);
  });

  it('runner recovery points from a generic server error to the log and recoverable backups', () => {
    const entry = entries.find(text => text.includes('HB-1792')) ?? '';
    expect(entry).toContain('Settings → Hosts');
    expect(entries.find(text => text.includes('(HB-1787).'))).toContain('Settings → Advanced → Runtime images');
    expect(entry).toMatch(/generic server error/i);
    expect(entry).toMatch(/No such host.*server log/i);
    expect(entry).toMatch(/recover the original runner record/i);
    expect(entry).toMatch(/restore an agent backup/i);
  });

  it('existing duplicate members can be reconciled after the named invitation expires', () => {
    const entry = doc.split('### Someone you invited shows twice in Members')[1]?.split('\n### ')[0];
    expect(entry).toContain('Keep any row used to sign in or for web chat');
    expect(entry).toContain('remove that chat-only row');
    expect(entry).toContain('**Let them in again** on the retained seat');
  });

  it('the bulk detach tour and playbook disclose invite expiry, recycling failures and rebuild timing', () => {
    const tour = read('docs/features.md').split('Choose **Detach chat app**')[1]?.split('\n## ')[0];
    const entry = entries.find(e => e.startsWith('Bulk detach removed one chat app'));
    for (const doc of [tour, entry]) {
      const words = doc?.replace(/\s+/g, ' ');
      expect(words).toMatch(/every outstanding invite for that agent, including web-chat invites/i);
      expect(words).toMatch(/own pool.*shared pool/i);
      expect(words).toMatch(/pasted.*forgotten/i);
      expect(words).toMatch(/could not be saved as a spare/i);
      expect(words).toMatch(/goodbyes are best effort/i);
      expect(words).toMatch(/stopped and sleeping agents.*next start/i);
    }
  });

  it('moved-copy detach recovery distinguishes the apps carried to the destination', () => {
    const fix = entries.find(e => e.startsWith('Detach says the agent was moved'))?.split('**Fix:**')[1]?.split('\n')[0];
    expect(fix).toMatch(/Telegram.*detach.*destination/i);
    expect(fix).toMatch(/Discord and Slack.*only if.*connected.*separately/i);
    expect(fix).toMatch(/Runs here again.*move was undone/i);
  });

  it('invite troubleshooting attributes concurrent seat changes to an independent SQLite writer', () => {
    const joins = entries.filter(e => e.includes('`redeemInvite`'));
    const spent = joins.find(e => e.startsWith('A web chat invite was used'));
    expect(spent).toMatch(/independent SQLite writer/i);
    expect(joins.filter(e => /during an upgrade|overlap.{0,60}upgrade/i.test(e)).map(e => e.split('\n')[0])).toEqual([]);
  });

  it('every entry says how to check, the cause, the fix, when it was fixed and where the code is', () => {
    const bad: string[] = [];
    for (const e of entries) {
      const title = e.split('\n')[0]!.slice(0, 70);
      for (const f of ['Check', 'Cause', 'Fix', 'Fixed in', 'Code']) {
        const n = [...e.matchAll(new RegExp(`^- \\*\\*${f}:\\*\\*`, 'gm'))].length;
        if (!n) bad.push(`${title}: no ${f}`);
        // A merge that kept both sides of a changed line left the old advice beside the new, and an old marker beside its release (HB-1969).
        if (n > 1) bad.push(`${title}: ${f} is there ${n} times`);
      }
      const fixed = /^- \*\*Fixed in:\*\*\s*(.*)$/m.exec(e)?.[1] ?? '';
      for (const [, v] of fixed.matchAll(/`v(\d+\.\d+\.\d+)`/g)) if (!releases.has(v!)) bad.push(`${title}: v${v} is not a release in CHANGELOG.md or docs/changelog/`);
      if (fixed && !/`v\d+\.\d+\.\d+`|—/.test(fixed)) bad.push(`${title}: Fixed in is a version in backticks or —`);
      const code = /^- \*\*Code:\*\*\s*(.*)$/m.exec(e)?.[1] ?? '';
      if (code && !refs(code).length) bad.push(`${title}: Code names no file`);
      checkRefs(title, code, bad);
    }
    expect(bad).toEqual([]);
  });

  it('every `hatchabot …` command it and the README name is one the CLI has (HB-2199)', () => {
    const cli = codeOnly('src/cli.ts', read('src/cli.ts'));
    const unknown = [playbookText(process.cwd()) ?? '', read('README.md')].flatMap((text) => [
      ...[...text.matchAll(/`hatchabot ([a-z][a-z-]*)(?=[ `])/g)].map((m) => m[1]!).filter((word) => !cli.includes(`'${word}'`)),
      ...[...text.matchAll(/`hatchabot accounts ([a-z][a-z-]*)/g)].map((m) => m[1]!).filter((sub) => !cli.includes(`sub === '${sub}'`)).map((sub) => `accounts ${sub}`),
    ]);
    expect([...new Set(unknown)]).toEqual([]);
  });

  // A fix not released yet says so (`— (unreleased, HB-NNNN)`), and the release that ships it writes
  // its version there with scripts/fixed-in.mjs (HB-1925): a marker in words it cannot place would stop
  // that release's version commit at scripts/release.sh, so it is refused here, when it is written.
  // Which fields say so is found here by words listed by hand, not by the script's MARKER (review point 5:
  // "awaiting release" passed both): a new way of saying it fails here until the script knows it.
  const NOT_OUT = /\b(?:unreleased|not (?:yet )?released|pending|awaiting|next release|release after|upcoming|branch)\b/i;
  /** The entries of `text` whose Fixed in says a fix is not out, and those of them the script cannot fill. */
  const notOut = (file: string, text: string) => {
    const seen: string[] = [], stuck: string[] = [];
    let fields = 0;
    for (const e of entriesOf(text)) {
      if (e.field) fields++;
      const field = e.field?.text ?? '';
      if (!NOT_OUT.test(field)) continue;
      seen.push(e.title);
      if (!pendingClauses(field).length || fillLine(field, '9.9.9') === null) stuck.push(`${file}: ${e.title.slice(0, 70)}: ${field}`);
    }
    return { fields, seen, stuck };
  };
  it('every "Fixed in" that says a fix is unreleased is one scripts/fixed-in.mjs knows and can fill', () => {
    // Shown on made-up entries: the real playbook has none left once each names its release (HB-1969).
    const made = ['— (unreleased, HB-0001).', 'not yet released (HB-0002)', 'the release after `v1.0.0`', '`v1.0.0` (HB-0003).', '—']
      .map((field, i) => `### Entry ${i}\n\n- **Check:** x\n- **Fixed in:** ${field}\n- **Code:** y\n`).join('\n');
    expect(notOut('made-up.md', made)).toEqual({
      fields: 5, seen: ['Entry 0', 'Entry 1', 'Entry 2'],
      stuck: ['made-up.md: Entry 1: - **Fixed in:** not yet released (HB-0002)', 'made-up.md: Entry 2: - **Fixed in:** the release after `v1.0.0`'],
    });
    const found = ['docs/troubleshooting.md', ...readdirSync('docs/troubleshooting').filter((n) => n.endsWith('.md')).map((n) => `docs/troubleshooting/${n}`)]
      .map((f) => notOut(f, read(f)));
    // Every entry's field was read, so an empty list is no broken reader.
    expect(found.reduce((n, f) => n + f.fields, 0)).toBe(entries.length);
    expect(found.flatMap((f) => f.stuck), 'Write it as `- **Fixed in:** — (unreleased, HB-NNNN)`').toEqual([]);
  });

  // The index lists areas, not entries (HB-1632): a pointer names the area file, and the entry is there, its
  // title having the words. An entry moved to another file, or retitled, fails it until the pointer follows.
  it('an entry the code sends someone to by its words is there: in the file named, in its title', () => {
    const named: Array<{ from: string; file: string; words: string }> = [];
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
      .flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : /\.(ts|js)$/.test(d.name) ? [join(dir, d.name)] : []));
    const FILE = 'docs\\/troubleshooting(?:\\.md|\\/[A-Za-z0-9._-]+\\.md)';
    for (const f of [...walk('src'), ...walk('web/app')]) {
      // `docs/troubleshooting/<area>.md, "Two installs share one data folder"` and `see \"git host key\" in docs/troubleshooting/<area>.md`
      for (const m of read(f).matchAll(new RegExp(`(${FILE}), "([^"]+)"|\\\\?"([^"\\\\]+)\\\\?" in (${FILE})`, 'g'))) {
        named.push({ from: f, file: (m[1] ?? m[4])!, words: (m[2] ?? m[3])! });
      }
    }
    expect(named.length).toBeGreaterThanOrEqual(2);
    const entryTitlesOf = (text: string) => entryChunks(text).map((b) => b.slice(4).split('\n')[0]!.trim());
    const astray = named.filter(({ file, words }) => {
      if (file === PLAYBOOK || !existsSync(file)) return true;
      return !entryTitlesOf(read(file)).some((t) => t.includes(words));
    }).map((n) => `${n.from}: "${n.words}" in ${n.file}`);
    expect(astray, 'Name the area file that has the entry (the index lists none), with words of its title').toEqual([]);
  });

  it('is public: no addresses', () => {
    for (const f of files) {
      const text = existsSync(f) ? read(f) : '';
      for (const [re, what] of PUBLIC) expect(re.test(text), `${f} has ${what}: ${re.exec(text)?.[0]}`).toBe(false);
    }
  });
});

/**
 * "Settings → X", in the docs and in what the app says, is a tab of the page's
 * own list (`V2_SETTINGS`), and "its X tab" one of an agent's (`V2_TABS`):
 * well over a hundred places still named tabs that had been renamed or merged
 * (Settings → AI sources, → Access, → Images), so people were sent to places
 * the app does not have (HB-2107). Only the tab is checked, not what follows
 * it: "Settings → Connections → Voice & media", once that part had moved to
 * AI, would pass.
 */
describe('the tabs the docs and the app send people to are there (HB-2107)', () => {
  const labels = (file: string, list: string) => [...(read(file).split(`const ${list} = [`)[1]?.split('];')[0] ?? '').matchAll(/\['\w+', '([^']+)'/g)].map((m) => m[1]!);
  const inSettings = labels('web/app/settings.js', 'V2_SETTINGS');
  const onAgent = labels('web/app/sheet.js', 'V2_TABS');
  // What may stand between the words: spaces, tags, Markdown, quotes, an emoji, a joined string's `' + '`.
  const GAP = '(?:<[^>]*>|[^\\w<→.;:(){}$])*';
  const SETTINGS = new RegExp(`Settings${GAP}→${GAP}([A-Z][A-Za-z]*(?: sources| keys)?)`, 'g');
  const ITS_TAB = new RegExp(`\\b(?:[Ii]ts|[Aa]gent\\\\?['’]s)${GAP}([A-Z][A-Za-z]*)${GAP}tab\\b`, 'g');
  /** The tabs `text` names, as written: every one, and those that are on neither list. */
  const tabsNamed = (text: string) => {
    const words = text.replace(/\n[\s>]*/g, ' ');
    const found = [...[...words.matchAll(SETTINGS)].map((m) => ({ tab: `Settings → ${m[1]}`, there: inSettings.includes(m[1]!) })),
      ...[...words.matchAll(ITS_TAB)].map((m) => ({ tab: `its ${m[1]} tab`, there: onAgent.includes(m[1]!) }))];
    return { all: found.length, gone: found.filter((f) => !f.there).map((f) => f.tab) };
  };
  // Another product's settings, and words about how Hatchabot's own were.
  const OTHERS = [
    'docs/voice.md: Settings → Talk', // OpenClaw's
    'docs/runner-setup.md: Settings → Sharing', 'web/index.html: Settings → Sharing', // macOS
    'src/orchestrator/apps/gitSource.ts: Settings → Deploy keys', 'web/app/connections.js: Settings → Deploy keys', // the git host's
    'web/app/setup.js: Settings → API keys', // the Anthropic console's
    'docs/channel-parity.md: Settings → Telegram', 'docs/channel-parity.md: Settings → Discord', // the request, quoted
    'docs/troubleshooting/telegram-discord-and-slack-1.md: Settings → Telegram', // the entry on where it went
    ...['Settings → AI sources', 'Settings → Access', 'Settings → Images', 'Settings → Data', 'its Environment tab'].map((t) => `docs/troubleshooting/the-web-app.md: ${t}`), // the entry on where each one is now
    'docs/features.md: its Tools tab', 'docs/features.md: its Health tab', // the old Status page's
  ];
  // Written for their day: what changed when, plans, and audits.
  const HISTORY = /^docs\/(?:changelog|deck)\/|^docs\/audit|-design\.md$|-runs\.md$|^docs\/architecture-spec\.md$/;
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]));
  const docs = () => ['README.md', 'AGENTS.md', ...walk('docs').filter((f) => f.endsWith('.md') && !HISTORY.test(f))].map((f) => ({ file: f, text: read(f) }));
  /** What the app and the scripts say: their text without comments. */
  const said = () => [
    ...[...walk('src').filter((f) => /\.(?:ts|mjs|cjs)$/.test(f)), ...walk('web/app').filter((f) => f.endsWith('.js'))].map((f) => { const s = refSource(f); return { file: f, text: s.kind === 'file' ? s.text : '' }; }),
    { file: 'web/index.html', text: read('web/index.html').replace(/<style>[\s\S]*?<\/style>|<!--[\s\S]*?-->/g, ' ') },
    ...['install.sh', ...walk('scripts').filter((f) => f.endsWith('.sh'))].map((f) => ({ file: f, text: read(f).replace(/^\s*#.*$/gm, '') })),
  ];

  it('reads the page\'s own lists, and tells a tab that is there from one that is not, however it is written', () => {
    expect(inSettings).toEqual(expect.arrayContaining(['You', 'AI', 'Messaging', 'Advanced']));
    expect(onAgent).toEqual(expect.arrayContaining(['Overview', 'Data', 'Telegram', 'Advanced']));
    expect(tabsNamed('⚙ Settings → AI, <b>⚙ Settings</b> → <b>You</b>, **Settings →\n  Messaging → Telegram**, its **Data** tab, the agent\'s Schedule tab').gone).toEqual([]);
    expect(tabsNamed('⚙ Settings → AI sources, <b>Settings</b> → <b>Access</b>, **Settings →\n> Images**, `Settings → ` + \'Bot pool\', its Peers tab, the agent\\\'s **Runtime** tab').gone)
      .toEqual(['Settings → AI sources', 'Settings → Access', 'Settings → Images', 'Settings → Bot', 'its Peers tab', 'its Runtime tab']);
  });

  it('every tab named in the docs, the playbook, the app and the scripts is one of them', () => {
    const read1 = docs().map((d) => ({ file: d.file, ...tabsNamed(d.text) })), read2 = said().map((d) => ({ file: d.file, ...tabsNamed(d.text) }));
    // Both were read: hundreds in the docs, tens in the app.
    expect(read1.reduce((n, d) => n + d.all, 0)).toBeGreaterThan(500);
    expect(read2.reduce((n, d) => n + d.all, 0)).toBeGreaterThan(80);
    const gone = [...new Set([...read1, ...read2].flatMap((d) => d.gone.map((t) => `${d.file}: ${t}`)))];
    expect(gone.filter((g) => !OTHERS.includes(g)), 'The page has no such tab: name the one it is on now (V2_SETTINGS in web/app/settings.js, V2_TABS in web/app/sheet.js)').toEqual([]);
    expect(OTHERS.filter((o) => !gone.includes(o)), 'No longer said: take it off OTHERS').toEqual([]);
  });
});

it('the switch inventory describes the surviving Off decision, volatile targets and missing-mark fallback', () => {
  const row = read('docs/architecture.md').split('\n').find(line => line.startsWith('| `switching`'));
  expect(row).toMatch(/mark.*keeps public access off.*confirmed On/i);
  expect(row).toMatch(/cleanup targets.*memory/i);
  expect(row).toMatch(/without a mark.*saved setting.*reopen/i);
});

describe('docs/architecture-map.md', () => {
  // The index's head and every section file it names, as the search and the Hatchabot agent read them.
  const doc = mapText('.') ?? '';

  it('exists, with sections, and every section file it names is there', () => {
    expect(doc, 'docs/architecture-map.md is missing').not.toBe('');
    expect(doc.match(/^## /gm)?.length ?? 0).toBeGreaterThanOrEqual(8);
    expect(mapAreas('.').filter((f) => !existsSync(f)), `${ARCHITECTURE_MAP} names section files that are not there`).toEqual([]);
    if (mapAreas('.').length) expect(doc.match(/^## /gm)!.length, `each file of docs/architecture-map/ is one "## " section, linked from ${ARCHITECTURE_MAP}`).toBe(mapAreas('.').length);
  });

  it('maps restore deadlines and pre-admission cancellations to the code that decides them', () => {
    const moves = read('docs/architecture-map/moves-import-and-export.md').split('\n').flatMap(refs);
    expect(moves).toContainEqual({ path: 'src/orchestrator/transfer/migrate.ts', symbols: expect.arrayContaining(['postRestore', 'destinationHasAgent']) });
    expect(moves).toContainEqual({ path: 'src/store/moveReceiptStore.ts', symbols: expect.arrayContaining(['offerMove', 'moveStatus', 'move_cancellations']) });
  });

  it('every file it names exists, and every symbol after a file is in it', () => {
    const bad: string[] = [];
    for (const line of doc.split('\n')) {
      if (!/^\s*- `/.test(line)) continue;
      // The symbols end where the description starts: the first ": " after a backtick.
      const head = line.split(/`:\s/)[0]! + '`';
      checkRefs(line.trim().slice(0, 60), head, bad);
    }
    expect(bad).toEqual([]);
  });

  it('is public: no addresses', () => {
    for (const [re, what] of PUBLIC) expect(re.test(doc), `architecture-map.md has ${what}: ${re.exec(doc)?.[0]}`).toBe(false);
  });
});

it('the live Funnel checklist uses an explicit root and verifies the sibling publication', () => {
  const checklist = read('docs/public-access.md').split('### The checklist')[1]!.split('\n## ')[0]!;
  expect(checklist).toContain('--https=8443 --set-path=/ off');
  expect(checklist).not.toMatch(/--https=8443 off/);
  const afterOff = checklist.split('--https=8443 --set-path=/ off`')[1]!.split('\n2.')[0]!;
  expect(afterOff).toContain('`/other` still answers externally');
  expect(afterOff).toContain('`AllowFunnel` still lists that address');
});
