import { createHash } from 'node:crypto';
import { regexpEscape } from '../domain/regexpEscape.js';
import type { ExecResult } from './provider.js';

export interface MockWebChatTurn {
  agentId: string;
  sessionKey: string;
  message: string;
  rights: string;
  scopes: string[];
  timeoutMs: number;
}

interface ShellState {
  runtimes: ReadonlyMap<string, { spec: import('./provider.js').RuntimeSpec }>;
  execLog: string[][];
  usage: Map<string, unknown>;
  webChatSessions: Map<string, unknown>;
  webChatTurns: MockWebChatTurn[];
  webChatTurnOpts: Array<{ timeoutMs?: number } | undefined>;
  webChatReply?: ExecResult | ((req: MockWebChatTurn) => ExecResult | Promise<ExecResult>) | undefined;
}

type Scope = 'container' | 'volume';
type Answer = (mock: ShellState, script: string, ref: string, opts?: { timeoutMs?: number }, override?: ExecResult) => ExecResult | Promise<ExecResult>;
type Operation = {
  matches: (script: string) => boolean;
  scope: Scope | 'either';
  answer: Answer;
  recordsCall: boolean;
};
const success = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
const empty = () => success('');

function fingerprint(script: string): string {
  return createHash('sha256').update(script).digest('hex').slice(0, 24);
}

// Record the whole shell, including any embedded program. For a variable script,
// replace only its input fields with NUL before fingerprinting. The prefix skips
// unrelated recordings. To refresh a changed script, review it at the caller and
// fingerprint its normalized text; never print its arguments (some ride on stdin).
// accessOverview's probe script starts with its input; named here, as a
// fingerprint beside that word reads to gitleaks as a key.
const PROBE_INPUT = 'HB_ACCESS_PROBE=';

function record(prefix: string, fingerprints: string, inputs?: RegExp | ((script: string) => string)) {
  const expected = fingerprints.split(' ');
  return (script: string) => {
    if (!script.startsWith(prefix)) return false;
    let text = script;
    if (inputs instanceof RegExp) text = script.replace(inputs, '\0');
    else if (inputs) text = inputs(script);
    return expected.includes(fingerprint(text));
  };
}

function valueOrJson(value: unknown, fallback: unknown): ExecResult {
  return value && typeof value === 'object' && 'code' in value ? value as ExecResult : success(JSON.stringify(fallback));
}

const usage: Answer = (mock, _script, ref, _opts, override) => {
  mock.execLog.push(['usage-read', ref]);
  const value = mock.usage.get(ref) ?? mock.usage.get('*');
  return override ?? valueOrJson(value, value ?? { models: {}, sessions: 0, first: 0, last: 0 });
};

const history: Answer = (mock, script, _ref, _opts, override) => {
  const key = /SKEY='([^']+)'/.exec(script)![1]!;
  mock.execLog.push(['webchat-history', key]);
  const messages = mock.webChatSessions.get(key);
  return override ?? valueOrJson(messages, { messages: messages ?? [] });
};

const turn: Answer = (mock, script, _ref, opts, override) => {
  const payload = /REQ='([^']+)'/.exec(script)![1]!;
  let req: MockWebChatTurn;
  try {
    req = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as MockWebChatTurn;
  } catch {
    return { code: 2, stdout: '', stderr: 'bad request' };
  }
  if (!req || typeof req !== 'object' || Array.isArray(req)) return { code: 2, stdout: '', stderr: 'bad request' };
  // TURN_SCRIPT treats every non-owner as a member and stringifies the
  // requested scopes before checking them, ahead of any gateway reply.
  const scopes = Array.isArray(req.scopes) ? req.scopes.map(String) : [];
  if (req.rights !== 'owner' && scopes.includes('operator.admin')) {
    return { code: 2, stdout: '', stderr: 'a member turn asked for operator.admin' };
  }
  mock.webChatTurns.push(req);
  mock.webChatTurnOpts.push(opts);
  if (override) return override;
  return typeof mock.webChatReply === 'function' ? mock.webChatReply(req) : mock.webChatReply ?? success('ok');
};

export function importsTook(script: string): string {
  return Array.from(script.matchAll(/echo "IMPORTED (\d+) \$rc"/g), ([, i]) => `IMPORTED ${i} 0\n`).join('');
}

export function noSendTook(script: string): string {
  return Array.from(script.matchAll(/ && echo "(NO SEND \d+)" \|\| echo "NOT TAKEN \d+"$/gm), ([, line]) => `${line}\n`).join('');
}

function googleNoSend(onVolume: boolean) {
  const first = onVolume
    ? ["export GOG_HOME='/home/node/.openclaw/connections/gog'", `[ -f "$GOG_HOME/keyring_password" ] || { echo 'NO ACCOUNTS'; exit 0; }`] : [];
  return (script: string): boolean => {
    const lines = script.split('\n');
    return lines.length > first.length && first.every((line, i) => lines[i] === line)
      && lines.slice(first.length).every((line, i) =>
        /^\{ ~\/\.local\/bin\/gog config no-send set "([\w.%+@-]+)" \|\| gog config no-send set "\1"; \} >\/dev\/null && echo "NO SEND (\d+)" \|\| echo "NOT TAKEN \2"$/.exec(line)?.[2] === String(i));
  };
}

function googleImport(script: string): boolean {
  if (!script.startsWith('set -e\nmkdir -p /home/node/.openclaw/connections/gog ')) return false;
  const [setup, batch, extra] = script.split('\nexec 3>&1\n');
  if (!setup || !batch || extra !== undefined) return false;
  const data = /(?<=echo ")[A-Za-z0-9+/=]+(?=")/g;
  if (fingerprint(setup.replace(data, '\0')) !== '26757ddfea2d14890e37ffd6') return false;
  const lines = batch.split('\n');
  if (lines.length % 4 !== 0) return false;
  for (let i = 0; i < lines.length; i += 4) {
    const n = i / 4;
    const command = lines[i]!.replace(data, '\0').replace(/(?<=(?:--email|no-send set|no-send remove) ")[\w.%+@-]+(?=")/g, '\0');
    const put = 'echo "\0" | base64 -d | ~/.local/bin/gog auth import --email "\0" --refresh-token-stdin --no-input --force';
    // "No send" first, and no import without it; with sending allowed, one left from before is taken out.
    const first = command.includes('no-send set')
      ? `{ why=$(~/.local/bin/gog config no-send set "\0" 2>&1 >/dev/null) || { echo "'no send' could not be put in place, so the account was not imported: $why" >&2; false; }; } && `
      : '{ ~/.local/bin/gog config no-send remove "\0" >/dev/null 2>&1 || true; }; ';
    const expected = `rc=0; err=$( { { ${first}${put}; } | sed 's/^/[${n}] /' >&3; exit "\${PIPESTATUS[0]}"; } 2>&1 ) || rc=$?`;
    if (command !== expected || lines[i + 1] !== `if [ "$rc" -ne 0 ]; then printf '%s\\n' "$err" | sed 's/^/[${n}] /' >&2; fi`
      || lines[i + 2] !== 'echo' || lines[i + 3] !== `echo "IMPORTED ${n} $rc"`) return false;
  }
  return true;
}

function googleRemovalBatch(script: string): boolean {
  const lines = script.split('\n');
  return lines.length >= 5
    && lines[0] === "export GOG_HOME='/home/node/.openclaw/connections/gog'"
    && lines[1] === `if [ ! -f "$GOG_HOME/keyring_password" ]; then echo 'no Google accounts kept by Hatchabot on this volume (GOG_HOME has no keyring)' >&2; exit 3; fi`
    && lines.at(-2) === "printf '%s\\n' '--- hatchabot: gog auth list ---'"
    && lines.at(-1) === '~/.local/bin/gog auth list --json 2>/dev/null || gog auth list --json 2>/dev/null'
    && lines.slice(2, -2).every((line) => /^\{ ~\/\.local\/bin\/gog auth remove --force -- "([\w.%+@-]+)" \|\| gog auth remove --force -- "\1"; \} >\/dev\/null 2>&1$/.test(line));
}

function appUnitTests(script: string): boolean {
  const wrapper = /^cd '\/home\/node\/\.openclaw\/apps\/[a-z0-9][a-z0-9-]{1,39}\/(?:staging\/[a-f0-9]{12}-code|releases\/[a-f0-9]{12})' && env (.*) 'python3' '-m' 'unittest' 2>&1$/s.exec(script);
  if (!wrapper) return false;
  const env = wrapper[1]!;
  // installRelease joins the entries of the manifest's environment object.
  const fields = [...env.matchAll(/([A-Z_][A-Z0-9_]{0,63})='(?:[^']|'\\'')*'/g)];
  if (fields.some(field => field[1] === 'PATH')) return false;
  return fields.map(field => field[0]).join(' ') === env && new Set(fields.map(field => field[1])).size === fields.length;
}

function volumeModelList(script: string): boolean {
  const match = /^openclaw 'config' 'set' '(--batch-json|agents\.defaults\.models)' '((?:[^']|'\\'')+)' '--replace' >\/dev\/null(?: && openclaw models set '((?:[^']|'\\'')+)' >\/dev\/null)?$/.exec(script);
  if (!match) return false;
  const [, setting, quotedJson, selected] = match;
  const json = quotedJson!.replaceAll("'\\''", "'");
  try {
    const batch = setting === '--batch-json';
    const input = JSON.parse(json);
    const models = batch ? input[0].value : input;
    const ids = Object.keys(models);
    const first = ids[0];
    const provider = first && /^[\w.-]+\//.exec(first)?.[0];
    if (!first || !provider || !ids.every(id => id.startsWith(provider) && id.length > provider.length)) return false;
    if (selected && (!batch || selected.replaceAll("'\\''", "'") !== first)) return false;
    const entry = models[first];
    if (!['{}', '{"agentRuntime":{"id":"claude-cli"}}'].includes(JSON.stringify(entry))) return false;
    const map = Object.fromEntries(ids.map(id => [id, entry]));
    const expected = batch ? [
      { path: 'agents.defaults.models', value: map },
      { path: 'agents.defaults.modelPolicy.allow', value: ids },
    ] : map;
    return json === JSON.stringify(expected);
  } catch {
    return false;
  }
}

function operation(scope: Operation['scope'], pattern: string | RegExp | Operation['matches'], answer: Answer = empty, recordsCall = false): Operation {
  const matches = typeof pattern === 'string' ? (script: string) => script === pattern
    : pattern instanceof RegExp ? (script: string) => pattern.test(script) : pattern;
  return { scope, matches, answer, recordsCall };
}

const agentSlugInPath = /(?<=\/agents\/)[a-z0-9_-]+(?=\/)/g;
const mailbox = /(?<=")[a-zA-Z0-9._+%-]+@[a-zA-Z0-9.-]+(?=")/g;
function jsonAssignment(field: 't' | 'targets') {
  const assignment = new RegExp(`(?<=const ${field} = )[^\\n]+(?=;\\n)`);
  return (script: string) => script.replace(assignment, (value) => {
    try {
      const input = JSON.parse(value);
      if (field === 'targets' && !(Array.isArray(input) && input.every(target =>
        target && ['channel', 'acct', 'id', 'cred'].every(key => typeof target[key] === 'string')))) return value;
      return '\0';
    } catch {
      return value;
    }
  });
}
const memberTarget = jsonAssignment('t');
const transcriptInputs = /(?<=SLUG=')[a-z0-9_-]+|(?<=NAME_B64=')[A-Za-z0-9+\/=]*|(?<=TZ=')[\w+\/:-]+|(?<=OUT=')\/[\w.\/-]+/g;
const homePath = /(?<=realpath -e ')\/home\/node(?:\/(?:[^']|'\\'')*)?(?=' 2>\/dev\/null)/g;
// Compare every use of the temporary and final path with the same pair.
// Unguarded writes quote the path before the suffix; guarded writes quote both together.
function snapshotWrite(script: string): boolean {
  if (!script.startsWith('set -e; ')) return false;
  const dest = /mv -fT -- \S+ "(\/home\/node\/\.openclaw\/agents\/[a-z0-9_-]+\/agent\/[\w./-]+)"(?:;|$)/.exec(script)?.[1];
  if (!dest) return false;
  const q = JSON.stringify(dest);
  const data = /echo ("[A-Za-z0-9+/=]*") \| base64 -d >/.exec(script)?.[1];
  const suffix = /"\.tmp-([0-9a-f]{32});|\.tmp-([0-9a-f]{8})" (?=")/.exec(script);
  const nonce = suffix?.[1] ?? suffix?.[2];
  if (!nonce) return false;
  if (nonce.length === 32 && data) {
    const tmp = `${q}.tmp-${nonce}`;
    const content = Buffer.from(JSON.parse(data), 'base64');
    const expected = createHash('sha256').update(content).digest('hex');
    return script === `set -e; T=${tmp}; set -C; exec 3>"$T"; set +C; ` +
      `ours() { [ ! -L "$1" ] && [ "$1" -ef /proc/self/fd/3 ]; }; ` +
      `trap 'if ours "$T"; then rm -f -- "$T"; fi' EXIT; trap 'exit 1' HUP INT TERM; ` +
      `echo ${data} | base64 -d >&3; ours "$T"; mv -fT -- ${tmp} ${q}; ours ${q}; ` +
      `[ -f /proc/self/fd/3 ]; [ "$(wc -c < /proc/self/fd/3)" -eq ${content.length} ]; ` +
      `[ "$(sha256sum < /proc/self/fd/3)" = "${expected}  -" ]; ours ${q}`;
  }
  const digest = / = "([0-9a-f]{64})" \]/.exec(script)?.[1];
  const expected = / = "([0-9a-f]{64})" \]$/.exec(script)?.[1];
  if (nonce.length !== 8 || !digest || !expected) return false;
  // Over the file read, or where there was none (ifUnchanged's null).
  const none = `{ [ ! -e ${q} ] && [ ! -L ${q} ]; }`;
  const same = script.includes(`${none} || `) ? none : `[ "$(sha256sum < ${q} | cut -d' ' -f1)" = "${digest}" ]`;
  const tmp = JSON.stringify(`${dest}.tmp-${nonce}`);
  const stage = data ? `echo ${data} | base64 -d > ${tmp}; ` : '';
  return script === `set -e; ${stage}${same} || { echo 'it changed meanwhile' >&2; exit 3; }; mv -fT -- ${tmp} ${q}; [ ! -L ${q} ] && [ -f ${q} ] && [ "$(sha256sum < ${q} | cut -d' ' -f1)" = "${expected}" ]`;
}

// Each source is the literal path between pathPattern's two boundaries.
// The destination is data and may itself contain apostrophes.
function rewritePair(pair: unknown): boolean {
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') return false;
  const before = String.raw`(?<![\p{L}\p{N}_.~-])`;
  const after = String.raw`(?![\p{L}\p{N}_~+@%=-]|\.[\p{L}\p{N}_~+@%=-])`;
  const source = pair[0].slice(before.length, -after.length).replace(/\\(.)/gs, '$1');
  return source.length > 0 && pair[0] === before + regexpEscape(source) + after;
}

function rewriteInputs(script: string): string {
  const argument = /^PAIRS='((?:[^']|'\\'')*)' WSDIR=/.exec(script);
  if (!argument) return script;
  try {
    const json = argument[1]!.replaceAll("'\\''", "'");
    const pairs = JSON.parse(json);
    if (!Array.isArray(pairs) || !pairs.every(rewritePair) || JSON.stringify(pairs) !== json) return script;
    return ("PAIRS='\0' WSDIR=" + script.slice(argument[0].length)).replace(agentSlugInPath, '\0');
  } catch {
    return script;
  }
}

function skillFile(action: 'read' | 'update' | 'replace' | 'rollback') {
  const program = record("node - '", "0b6ee5c8c21e6e678521be06", /(?<=^node - ')[A-Za-z0-9+/=]+/);
  return (script: string) => {
    const encoded = /^node - '([A-Za-z0-9+/=]+)' <<'HB_SKILL_FILES_JS'/.exec(script)?.[1];
    if (!encoded) return false;
    try {
      const input = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      if (input.action !== action || typeof input.slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.slug)) return false;
      const expectedRevision = action === 'read' ? undefined : input.expectedRevision;
      if (action !== 'read' && (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision))) return false;
      // skillFileScript refuses an id that is not curated before it makes the
      // script; the mock checks the shape it makes (providers sit below openclaw).
      const catalog = input.catalog;
      if (typeof input.id !== 'string' || !catalog || typeof catalog.version !== 'string' || typeof catalog.content !== 'string') return false;
      const payload = { slug: input.slug, id: input.id, action, expectedRevision, catalog: { version: catalog.version, content: catalog.content } };
      return Buffer.from(JSON.stringify(payload)).toString('base64') === encoded && program(script);
    } catch {
      return false;
    }
  };
}
const repositoryInputs = /(?<=\/\.ssh\/)[\w.-]+(?=_deploy)|(?<=\/\.openclaw\/)[\w-][\w.-]*(?=[' \/])|(?:https:\/\/|git@)[\w.:\/@-]+|(?<=config user\.name ')(?:[^']|'\\'')*|(?<=config user.email ')[\w.@-]+|(?<=ssh-keygen -F ')[\w.-]+|(?<=ed25519,rsa ')[\w.-]+|(?<=echo ')[A-Za-z0-9+\/=]+|(?<= = )[0-9a-f]{64}/g;
// The live path supplies the entire filename, even when it ends in .prev or
// .none. The staging-only state probe starts with the unadorned staged path.
function appPaths(script: string): string {
  const configFile = /'(\/home\/node\/\.openclaw\/apps\/[a-z0-9][a-z0-9-]{1,39})\/(data|staging\/[a-f0-9]{12})\/([\w.-]+)'/g;
  const files = [...script.matchAll(configFile)];
  const base = files.find(match => match[2] === 'data') ?? files[0];
  const stage = files.find(match => match[2] !== 'data')?.[2];
  const paths = script.replace(configFile, (path, root, dir, file) => {
    if (!base || root !== base[1] || (dir !== 'data' && dir !== stage)) return path;
    const name = base[3]!;
    if (name.length > 64) return path;
    for (const suffix of ['', '.prev', '.none']) {
      if (file === name + suffix) return `'${root}/${dir}/\0${suffix}'`;
    }
    return path;
  });
  return paths.replace(/(?<=\/apps\/)[a-z0-9_-]+|(?<=releases\/)[0-9a-f]{12,40}|(?<=staging\/)[0-9a-f]{12,40}/g, '\0');
}

// Each entry owns its default reply. Most shell writes and probes historically
// returned an empty success. Only the three stateful readers/turns keep their
// own call logs and take their data from the individual mock instance.
const operations = {
  probe: operation('either', "true"),
  readUsage: operation('container', record("node -e \"$(echo ", "f002ee948f10133c0c238e1e"), usage, true),
  webChatHistory: operation('either', record("set -e; T=/tmp/hatchabot-webchat-", "2d8b9267cd6c09e012e63aed", /(?<=SLUG=')[a-z0-9_-]+|(?<=SKEY=')agent:[a-z0-9_-]+:web:[a-f0-9]{16}|(?<=CAP=')\d+|(?<=PENDING=')[a-f0-9,-]*(?=')/g), history, true),
  webChatTurn: operation('container', record("T=/tmp/hatchabot-webturn-", "cf4235926031eeace90eac94", /(?<=REQ=')[A-Za-z0-9+\/=]+/g), turn, true),
  inspectTranscript: operation('volume', record("set ", "fcc633d311676175f0aa15bb", /(?<=SLUG=')[a-z0-9_-]+|(?<=MAX_TURNS=)\d+/g), () => success('{}\n')),
  importGoogleAccounts: operation('container', googleImport, (_mock, script) => success(importsTook(script))),
  readCronStore: operation('container', record("[ ", "65cc1c809f29d2b210489d5b", /(?<=' )[a-z0-9_-]+(?= 2>\/dev\/null)/g)),
  pairingRequests: operation('container', record("node ", "8836b4d0bdb616be198aef10 18b089e0a22a3297c129d581 68a5fdddbd2320946e3d6e45")),
  consoleState: operation('container', record("node ", "ab68f15c829e519bc578df57")),
  consoleConfigBatch: operation('container', record("( umask 077 &&", "cf8b55c7197a839b92b23784", /(?<=builtin printf %s ')\[(?:[^']|'\\'')*\](?=' >&3)/)),
  pendingDevices: operation('container', record("node ", "ffd96f4296fab86a610267b2")),
  readSessions: operation('container', record("if ", "cfe52730fcd010c1ea61b0e3", agentSlugInPath)),
  hookKeys: operation('container', record('[ -x ', '1391d645259e0bd77cd99528'), (mock, _script, ref) => {
    const spec = mock.runtimes.get(ref)?.spec;
    const salt = 'fixture';
    const keys = Object.values(spec?.env ?? {}).concat(spec?.workspace.configPatch.embed?.token ?? '').filter(Boolean)
      .map(value => [createHash('sha256').update(salt).update(value).digest('hex'), value.length]);
    return success(JSON.stringify({ salt, keys }));
  }),
  rebuildHook: operation('container', "rc=0; if [ -x \"/home/node/.openclaw/on-rebuild.sh\" ]; then timeout --kill-after=10 300 bash -c 'trap : TERM; set -o pipefail; bash \"$1\" 2>&1 | (trap \"\" TERM; exec tail -c 8193)' _ \"/home/node/.openclaw/on-rebuild.sh\" || rc=$?; fi; echo HB_HOOK_STATUS=$rc >&2", () => ({ code: 0, stdout: '', stderr: 'HB_HOOK_STATUS=0' })),
  removeWorkspaceFile: operation('either', /^rm -f "\/home\/node\/\.openclaw\/agents\/[a-z0-9_-]+\/agent\/[\w.\/-]+"$/),
  writePeerHelper: operation('container', record("set ", "88d083a8b792ffa763338f29", /(?<=echo ")[A-Za-z0-9+\/=]*(?=" \| base64 -d > ~\/.openclaw\/peers.json)/g)),
  removePeerHelper: operation('container', "rm -f ~/.local/bin/call-agent ~/.openclaw/peers.json"),
  readSharedFile: operation('container', record('node - ', '1b5de0395efd0b6fab9a1a8b', /(?<=\/agents\/)[a-z0-9_-]+\/agent\/(?:SOUL|AGENTS|MEMORY)\.md/g)),
  // As a snapshot reads it, and as the editor does, with its revision (readCoreFile's onRevision, HB-2111).
  readOwnCoreFile: operation('either', record('node - ', '0ed189b3d5aca5f8659d49eb 58ca656c2e997d9f18e0dbb5', /(?<=\/agents\/)[a-z0-9_-]+\/agent\/(?:SOUL|AGENTS|MEMORY)\.md/g)),
  // The AGENTS.md docs syncs' reads (readWholeCoreFile, HB-2061): the text (TOOLS.md's too), and the memory budget's bytes.
  readCoreFileText: operation('container', record('node - ', '9c7a286965d4b74a16288bcb', /(?<=\/agents\/)[a-z0-9_-]+\/agent\/(?:SOUL|AGENTS|MEMORY|TOOLS)\.md/g)),
  readCoreFileBase64: operation('container', record('node - ', 'da8da2550a1593f817d44f0e', /(?<=\/agents\/)[a-z0-9_-]+\/agent\/(?:SOUL|AGENTS|MEMORY)\.md/g)),
  writeSnapshot: operation('either', snapshotWrite),
  removeQueuedGoogleAccounts: operation('volume', googleRemovalBatch),
  putNoSend: operation('container', googleNoSend(false), (_mock, script) => success(noSendTook(script))),
  putNoSendOnVolume: operation('volume', googleNoSend(true), (_mock, script) => success(noSendTook(script))),
  readGoogleAccounts: operation('container', "~/.local/bin/gog auth list --json 2>/dev/null || gog auth list --json 2>/dev/null"),
  listGoogleAccounts: operation('container', "gog auth list --json 2>/dev/null || true"),
  listNoSend: operation('container', "~/.local/bin/gog config no-send list --json 2>/dev/null || gog config no-send list --json 2>/dev/null"),
  removeGoogleAccount: operation('container', record("~/.local/bin/gog ", "bae970342804770e6bb3c68b", mailbox)),
  removeVaultAccount: operation('container', record("gog ", "f31f1ac7f9c54e4a2afd09d6", mailbox)),
  probeAccess: operation('container', record(PROBE_INPUT, "0d44cc925f52ee3e41a480c9", /(?<=HB_ACCESS_PROBE=)[A-Za-z0-9+\/=]+/g)),
  readRestoreIdentities: operation('volume', record("node ", "75dbc51ef9d04b3d663b6bb6")),
  keepTelegramAccount: operation('volume', record("node ", "50639f50da09f525b8691c44", /(?<=const keep = )(?:"[A-Za-z0-9_]+"|null)/g)),
  disableRestoredChannels: operation('volume', record("node ", "6002da98459299df745ca289")),
  scrubAllowlist: operation('volume', record("node ", "c0d60770a5db7f184c5d885d", jsonAssignment('targets'))),
  setDmPolicy: operation('volume', record("node ", "1ccb8d323c2181b7737a94b3", memberTarget)),
  grantRoomAccess: operation('volume', record("node ", "2b93d45842b7904d3be99c6b", memberTarget)),
  grantChannelAccess: operation('volume', record("node ", "11393d66ef64b5c73b517de0", memberTarget)),
  scrubChannelAllowlist: operation('volume', record("node ", "3b201e5cc7631a726988ac17", memberTarget)),
  denyPairing: operation('volume', record("node ", "a4d2213432cd34a9e16aa960", /(?<=\/credentials\/)[a-z]+(?=-pairing.json)|(?<=\.run\(")[a-z]+(?=",)|(?<=", ")[A-Za-z0-9_-]+(?="\)\.changes)|(?<=!== ")[A-Za-z0-9_-]+(?="\))/g)),
  memoryCheckpoint: operation('container', record("cd ", "e667e6fcd59d3b669e0605dd", agentSlugInPath)),
  contextStats: operation('either', record("set ", "e38026766e1de758c4b5eec6", transcriptInputs)),
  exportTranscript: operation('either', record("set ", "ace493bdfa5a7cc22577d082", transcriptInputs)),
  recoverTranscript: operation('container', record("set ", "c8ed8644a4eaab07484562f3 f58abc8c68ec2f96c7cbfc3e", transcriptInputs)),
  launchRecordedRecovery: operation('container', record('receipt=', "41d98804e5adcb2684e298df", /(?<=recovered-turns\/)[a-f0-9]{64}|(?<=--agent )[a-z0-9_-]+|(?<=echo )[A-Za-z0-9+\/=]+(?= \| base64)/g)),
  launchRecovery: operation('container', record("nohup ", "43b3c7a96723dd39d1f3a76c", /(?<=--agent )[a-z0-9_-]+|(?<=echo )[A-Za-z0-9+\/=]+/g)),
  probeCronSession: operation('container', record("node ", "4d4e4307d86a566d3b2367c2", /(?<=\/agents\/)[a-z0-9_-]+(?=\/)|(?<=\.get\("agent:)[\w:-]+/g)),
  adoptedGateway: operation('volume', record('exec /usr/bin/env', '451cd5c3bf1314675f8a2e17'), (mock, _script, ref) => {
    const patch = mock.runtimes.get(ref)?.spec.workspace.configPatch;
    const token = patch?.gatewayToken;
    return success(JSON.stringify({ mode: patch?.console ? 'trusted-proxy' : token ? 'token' : 'missing',
      maskable: !!token, hash: token ? createHash('sha256').update(token).digest('hex') : '' }));
  }),
  readOwnerAllowFrom: operation('container', "node -e 'const c=JSON.parse(require(\"fs\").readFileSync(\"/home/node/.openclaw/openclaw.json\",\"utf8\"));process.stdout.write(JSON.stringify(c?.commands?.ownerAllowFrom||[]))'"),
  readTimezone: operation('container', "node -e 'const c=JSON.parse(require(\"fs\").readFileSync(\"/home/node/.openclaw/openclaw.json\",\"utf8\"));process.stdout.write(String(c.agents?.defaults?.userTimezone||\"\"))'"),
  readChannelCaps: operation('container', record("node ", "c0c6718560b6134e716c6365", /(?<=\x27 )channels\.(telegram|slack|discord)\.mediaMaxMb \1(?: channels\.(telegram|slack|discord)\.mediaMaxMb \2)*$/g)),
  readCloneMemory: operation('container', record("node -e ", "201afc726443e635abb9c01e", agentSlugInPath)),
  rewriteImportedPaths: operation('container', record("PAIRS=", "5de47dfe0baa5b12416178a9", rewriteInputs)),
  inspectWorkspace: operation('volume', record("if ", "d054d79f957db8c46d68320d", agentSlugInPath)),
  inspectFile: operation('volume', /^\[ -e '(\/home\/node\/\.openclaw\/agents\/[a-z0-9_-]+\/agent\/[\w.-]+)' \] \|\| exit 3; head -c \d+ '\1'$/),
  listHome: operation('volume', record("P=$(realpath ", "4a6296d61477f9f245cbcbb8", homePath)),
  statHomeEntry: operation('volume', record("P=$(realpath ", "4df382f991c3f3ce8cc67bdf", homePath)),
  measureHomeDirectory: operation('volume', record("P=$(realpath ", "19011b927371f815bca52656", homePath)),
  setMediaCap: operation('volume', /^openclaw config set channels\.(?:slack|discord|telegram)\.mediaMaxMb \d+ >\/dev\/null$/),
  setVolumeModelList: operation('volume', volumeModelList),
  setVolumeModel: operation('volume', /^openclaw models set '[\w.-]+\/(?:[^']|'\\'')+' >\/dev\/null$/),
  readConfigValue: operation('container', record("node ", "1082e28f48facf0620e9e7ef", /(?<=' )[\w.]+$/g)),
  probeWebSearch: operation('container', record("T=/tmp/hatchabot-searchtest-$$.cjs; ", "6752b55c2d61d1fd8fe69485", /(?<=SLUG=')[a-z0-9_-]+/g)),
  syncRepository: operation('container', record("set ", "8f2369dfce9f355042c4a410 cf7d9fa6b4df8f71baddb198", repositoryInputs)),
  endRepositoryDownload: operation('container', record("c='/home/node/.openclaw/", "c58948f7224ab220ffb0e43c", repositoryInputs)),
  removeRepository: operation('either', record("", "4e46f83d94cffbc674110d5c 100c5fdc4de55cbae672cf65 f0f98803f8fbc973711644bc 64a5bbcf5f7148719f469a5c 0eb05bed5ddd70ee306a218c dcb4f76be69b5f87c46f8110", repositoryInputs)),
  searchConversations: operation('either', record("T=/tmp/hatchabot-search-", "9a26f361fe0b98ee44ba1a19", /(?<=SLUG=')[a-z0-9_-]+|(?<=ASK_B64=')[A-Za-z0-9+\/=]+/g), () => success(JSON.stringify({ v: 1, n: 0, by: [], lines: [], partial: false }))),
  recentMessages: operation('container', record("SLUG='", "f6205ae0a4e97560ef6d132b", /(?<=SLUG=')[a-z0-9_-]+|(?<=KEYS_B64=')[A-Za-z0-9+\/=]+/g)),
  readSkillFile: operation('either', skillFile('read')),
  updateSkillFile: operation('either', skillFile('update')),
  replaceSkillFile: operation('either', skillFile('replace')),
  rollbackSkillFile: operation('either', skillFile('rollback')),
  runSkillTrial: operation('container', record("node ", "84938a932cf2036fdd2cbca5", /(?<= ')[A-Za-z0-9+\/=]+(?='$)/g)),
  probeImageGeneration: operation('container', record("SLUG='", "a8cf98931769fcfe74482803", /(?<=SLUG=')[a-z0-9_-]+|(?<=PROBE_TIMEOUT_MS=)\d+/g)),
  readLockdown: operation('container', record("node ", "2ec0bed7a7216f3767ae428b")),
  checkRecoveryProcess: operation('container', record("t=''\nst=''; ", "9143526ce658f2e3eb25992b", /(?<=\/proc\/)\d+|(?<=\x22 = ')\d+/g)),
  configureWebSearch: operation('container', record("set ", "5fdbeea6bd6e495ea3c74863 03fd0807ec1c5aeac6066f2f a9e6f5fccdbfc1c37bd7453d 75663ab694a68e81fec8f39a 00241fd9139d9e2ad8d29cd5 fb68e462aea53c46fcb92bd1 2fae5f4ecf7aac930cd78270 ef34963f2a2376014ff65a37 53d67a648c265c3d9d9d1b11 3d28230bb0a576c1b2180552", /(?<=")[a-f0-9]{64}(?=")|(?<=")(?:\$(?:EXA|FIRECRAWL|GEMINI|GOOGLE|KIMI|MINIMAX|MOONSHOT|PERPLEXITY|TAVILY|XAI)_API_KEY)+(?=")/g)),
  appCurrent: operation('either', record("if ", "5ced30fc64b1567abfe8abb8", appPaths)),
  appConfig: operation('container', record("if ", "f7efd1e0ee5c4f8dc056fd64", appPaths)),
  appManifest: operation('either', record("cat ", "2fd5002fde03bc2f1d22c0b8", appPaths)),
  appManifestState: operation('container', record("if ", "79e90fd38d19f190043ee50c", appPaths)),
  appConfigState: operation('container', record("if ", "6f9b85a071fb1af0d4360b9e", appPaths)),
  appStage: operation('container', record("{ ", "77ddbd9bd7e0c48438182096", appPaths)),
  appCopy: operation('container', record("rm ", "58d53bea8bb48f406a086b82", appPaths)),
  appPrune: operation('container', record("cd ", "427e7c2988ad4a6ae12a0011", appPaths)),
  appRestoreRelease: operation('container', record("rc=0; ", "143f8475b25d004675215055 b9e5d1222011bf5f788591cb 2788832e18aa7bd7b3b9cb68 6a4f1c0a7200c660bf08e4d2", appPaths)),
  appClearStaging: operation('container', record("rm -rf ", "1b7a58795d1a298561b6dc46 494c1c510012f12fd507402d", appPaths)),
  appResumeConfig: operation('container', record("{ ", "062c2aa76961a4534a98b0a7", appPaths)),
  appEnable: operation('container', record("cd ", "29dc9c23dfc5c91dc37c089e", appPaths)),
  appRestoreConfig: operation('container', record("{ ", "4819f84c1530be6b1822c8f8", appPaths)),
  appSwitchConfig: operation('container', record("cd ", "7e32826be34fdbd85be17cdd", appPaths)),
  appSwitch: operation('container', record("cd ", "9de56a4e24bb31c443426115", appPaths)),
  measureDisk: operation('volume', "export LC_ALL=C; set -o pipefail; du -sb /home/node | cut -f1"),
  checkGoogleAuth: operation('container', "G=~/.local/bin/gog; [ -x \"$G\" ] || G=gog; \"$G\" auth list --check --json --no-input"),
  checkGmailInbox: operation('container', /^G=~\/\.local\/bin\/gog; \[ -x "\$G" \] \|\| G=gog; "\$G" gmail labels get INBOX --account "(?=[^"]{1,254}")[A-Za-z0-9][\w.%+-]*@[A-Za-z0-9.-]+" --json --no-input$/),
  readSharedAppConfig: operation('container', /^cat '\/home\/node\/\.openclaw\/apps\/[a-z0-9_-]+\/data\/[\w.-]+'$/),
  testAppRelease: operation('container', appUnitTests),
  readAppTaskRecord: operation('container', /^if \[ -e '(\/home\/node\/\.openclaw\/apps\/[a-z0-9_-]+\/\.tasks-(?:transition|settled)\.json)' \]; then printf 'present\\n'; cat '\1'; fi$/),
  removeAppTaskRecord: operation('container', /^rm -f '\/home\/node\/\.openclaw\/apps\/[a-z0-9_-]+\/\.tasks-(?:transition|settled)\.json'$/),
  restoreAppLink: operation('container', /^cd '\/home\/node\/\.openclaw\/apps\/[a-z0-9_-]+' && ln -sfn 'releases\/[0-9a-f]{12,40}' current\.new && mv -T current\.new current$/),
  removeAppLink: operation('container', /^rm -f '\/home\/node\/\.openclaw\/apps\/[a-z0-9_-]+\/current'$/),
} satisfies Record<string, Operation>;

export type MockShellOperation = keyof typeof operations;
const names = Object.keys(operations) as MockShellOperation[];

export function matchingShellOperations(script: string, scope: Scope) {
  if (script.includes('\0')) return [];
  return names.filter((key) => {
    const op = operations[key];
    return (op.scope === scope || op.scope === 'either') && op.matches(script);
  });
}

export function findShellOperation(script: string, scope: Scope) {
  const matches = matchingShellOperations(script, scope);
  if (matches.length !== 1) return undefined;
  const name = matches[0]!;
  return { name, ...operations[name] };
}
