#!/usr/bin/env -S npx tsx
import { shellQuote } from './openclaw/configWriter.js';
import { adoptionNotice } from './domain/localOwner.js';
/**
 * hatchabot — command-line companion to the web app, speaking the same /v1
 * HTTP API. Exists for the things a browser is clumsy at: scripting, remote
 * management, and above all moving agents between machines:
 *
 *   laptop$  hatchabot backup kitchen-helper -o kitchen.hatchabot
 *   desktop$ hatchabot restore kitchen.hatchabot
 *
 * Config: HATCHABOT_URL (default http://localhost:8080) and
 * HATCHABOT_PASSWORD, or --url/--password flags.
 */
import './envCompat.js'; // must stay the first import: aliases AGENTCLAW_* env on load
import { chmod, mkdtemp, open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { chmodSync, createReadStream, createWriteStream, fstatSync, lstatSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { copyName } from './domain/copyName.js';
import { spareDetachOutcome, telegramDetachOutcome } from './domain/detachOutcome.js';
import { localTime } from './util/localTime.js';

// Flags > environment > ~/.config/hatchabot/env (KEY=VALUE lines, chmod 600 —
// keeps the password out of shell history and .bashrc).
function configDefaults(): Record<string, string> {
  // Pre-rename ~/.config/agentclaw/env first, then the current file on top —
  // a fresh `login` writes only the token to the new file and must not hide
  // the URL that still lives in the old one. Keys are aliased on read.
  return { ...readConfigFile(legacyConfigPath()), ...readConfigFile(configPath()) };
}

/** The pre-rename config file, read beneath the current one. */
function legacyConfigPath(): string {
  return join(homedir(), '.config', 'agentclaw', 'env');
}

function readConfigFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return out; }
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    if (!l || l.startsWith('#') || !l.includes('=')) continue;
    out[l.slice(0, l.indexOf('=')).replace(/^AGENTCLAW_/, 'HATCHABOT_')] = unquoteEnvValue(l.slice(l.indexOf('=') + 1));
  }
  return out;
}

/**
 * setup-host.sh writes the password shell-single-quoted (the one form both
 * systemd's EnvironmentFile and shell sourcing agree on), e.g.
 * `HATCHABOT_PASSWORD='p@ss'`. Without undoing that here the CLI sent the
 * literal quotes and every login 401'd while the web UI worked. Mirror the
 * two quoting styles a shell would: single-quoted (with `'\''` escapes) and
 * double-quoted; leave a bare value untouched.
 */
function unquoteEnvValue(v: string): string {
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
  }
  return v;
}

const USAGE = `hatchabot <command> [options]      (hbt is the same command, shorter)

Commands:
  login [--token <tok>]        Save an access token from the app (⚙ Settings → Security).
                               Works with any sign-in method, including Google.
                               [--email <addr>] uses email/password instead.
  accounts [list]              Local sign-in accounts (HATCHABOT_AUTH=accounts).
  accounts create <user> [--host-owner] [--cli-token [--token-days N]] [--json]
                               Make an account from the machine itself; the
                               person chooses a password on the one-time link it
                               prints. --host-owner makes the first one, the
                               owner; --cli-token also prints a CLI token.
  accounts reset-password <user> [<new>]
                               Reset a password from the machine itself — the
                               way back in when the host owner is locked out.
  upgrade [channel|vX.Y.Z] [--dry-run]
                               Move this machine to the newest release on its
                               channel (stable unless you chose another), or
                               to stable | beta | latest | an exact version —
                               which is also how you roll back. Restores the
                               previous release if the new one does not start.
                               --dry-run: say what it would do, and do nothing
  channels [all] [--json]      Where stable, beta and latest point now, and what
                               this machine runs; all: every published release
  versions [--json]            The release installed here (--version: the same
                               in one line)
  doctor [--json]              Check this installation: Node, Docker, runtime
                               image, .env, database, service, control plane,
                               disk, backups, Tailscale — with the fix for
                               anything wrong. --json: for a program (the same
                               lines plus the facts; exit 1 on any ✗).
  doctor --repair-image <ref>  Restore and inspect the configured runtime image on the service's Docker.
  reach [status]               Public access ("Reach it from anywhere"): whether
                               the sign-in page is reachable from the internet,
                               its address, and every safeguard it stands on.
  reach on [--yes]             Make this Hatchabot reachable from the internet
                               through Tailscale Funnel. Refused, with what is
                               missing, unless every safeguard holds: accounts
                               or Google sign-in, a second factor for the owner,
                               only invited people, automatic upgrades
                               (docs/public-access.md). --invited-only also
                               turns that switch on first.
  reach off                    Take the public address down again, completely.
  reach guests on|off          Let chat-only web-chat guests use the public
                               address without a second factor (off unless you
                               turn it on; it asks first). Everyone else who
                               signs in with a password always needs one there.
  second-factor reset <user>   Machine owner: clear someone's passkeys,
                               authenticator app and backup codes (a lost phone).
                               Your own: asks for your password.
  list [--all]                 Agents with state, model, and last activity.
                               --all (host owner): every user's agents, with
                               the owner id — find another login's leftovers.
  users [--all]                Every Telegram user across your agents: which
                               agents they belong to, when they joined, and
                               when they were last heard from.
  migrate-source <from> --to <target> [--no-checkpoint] [--recover] [--yes]
                               Host owner: move EVERY agent on source <from> —
                               other accounts' included — to the SHARED source
                               <target> and rebuild them. Lists the agents and
                               asks first. Names or ids. --no-checkpoint skips
                               Chat → Memory (use when the old source is dead);
                               --recover restores lost context afterwards, on the running ones.
  bots [--check]               Every Telegram bot this + your registered servers
                               use, flagging reclaimable/dead slots. --check adds
                               a live Telegram probe per bot.
  sources                      Summary: which agents are on which AI source
                               (yours + other accounts' counts, shared flag,
                               id), which models they run, and each source's
                               live spend — requests over the last 5 h / 7 d,
                               refusals, the heaviest agents, and whether the
                               source is being rate-limited right now.
  switch-source --to <id|name> [--agents a,b,c] [--rebuild]
                               Move agents onto one AI source in a single call
                               (default: all of yours). --rebuild applies now,
                               else each shows "rebuild to apply".
  create <name> [--persona <text>] [--profile <id|name>] [--host <id>]
         [--no-telegram] [--timeout <min>] [--print-id]
                               Create an agent and wait for it to boot (up to
                               15 min). Without --profile it gets your ⭐
                               default AI source, as in the app. --print-id writes
                               "created-id <id>" before waiting for it to boot.
                               Prompts for a BotFather token if the bot pool
                               is empty. --no-telegram: no bot at all; talk
                               to it in the web app instead.
  ask <agent> <message>        Say something to an agent and print its answer —
                               the console, from a terminal. No message: read
                               it from stdin. --json for scripts.
  tasks <agent>                Its scheduled tasks: schedule, on/off, how the
                               last run went, when the next one is due.
  tasks <agent> add <name> (--every 30m | --cron "0 8 * * *") [--tz <zone>]
         [--message <text>] [--quiet]
                               Something it does on its own, on a schedule. The
                               message is what it is told each time (stdin if
                               omitted). --quiet: don't post the result to its chat
                               (its console conversation when it has no chat app).
  tasks <agent> run <task> [--wait] [--timeout <min>]
                               Run it now; --wait prints the result and exits
                               non-zero if the run failed.
  tasks <agent> runs <task> [--limit <n>]
                               What its recent runs produced.
  tasks <agent> pause|resume|rm <task>
  delete <agent> [--yes] [--no-recycle] [--machine-gone <machine>]
                               Delete an agent and its memory (copies in this
                               machine's nightly backups age out in 14 days;
                               retypes the name unless --yes). A bot you gave
                               it is parked in your Bot pool for the next
                               agent; --no-recycle forgets it instead (one
                               leased from the pool goes back there anyway).
                               A Discord or Slack bot kept for it while it
                               was archived goes back to your spare bots even
                               with --no-recycle: remove it there.
                               --machine-gone: the machine it is on, by name, is
                               gone for good and does not answer: delete it
                               without that machine. Its container and volume
                               stay there, and its bot goes to no other agent
  archive <agent> [--yes]      Park an agent and hand its Telegram bot back for
                               another agent to use. Keeps memory, members and
                               settings; members are told in the chat.
  unarchive <agent> [--wait]   Bring an archived agent back (the web app calls
                               this Restore). It gets a NEW bot — send members
                               the new link.
  download <agent> [-o <file>] [--run-elsewhere]
                               Save a private backup (.hatchabot) and leave the
                               agent stopped. Restore starts web-only. Use
                               --run-elsewhere to carry an eligible Telegram bot
                               and reserve it on source archive or delete.
  restore <file> [--profile <aiProfileId>] [--host <id>] [--build-image|--drop-pin] [--no-wait]
                               Restore an agent from a downloaded copy and boot it.
                               Pinned to an image this machine lacks: shows its
                               recipe and asks (build it here, or default image)
  backups [list]               This machine's nightly backup sets (machine owner)
  backups restore <agent name> <YYYY-MM-DD> --yes [--no-wait] [--other-key]
                               Put an agent back as it was in that night's set:
                               the agent's full name and --yes, as the app asks.
                               Its current bot, members and settings are put
                               back over it; a copy of it now is kept first.
                               --other-key: a set made by another install, or
                               under an earlier key (it says so first)
  ops [agent] [--all] [--json] Long changes — moves, imports, restores, archives,
                               app installs: kind, status, step n/m, outcome, age.
                               Without --all: what is not over and the last day's
  ops recover <op-id> <action> Choose for one held after a restart (its choices
                               are listed by ops --json and in the app's Alerts)

  Moves, imports and restores run on the server in the background: the commands
  that start one follow it with a line per step until it ends (exit 1 if it
  failed, was undone or is waiting for a choice). --no-wait returns at once;
  --timeout <min> stops following (default 60; it goes on regardless).
  share <agent> [-o <file>] [--include-memory]
                               Share a TEMPLATE for someone else — a copy of its
                               instructions and scheduled tasks, without its bot,
                               members or conversations; MEMORY.md only with
                               --include-memory. Read it before you send it: it
                               lists the addresses and numbers it mentions
  import <file> [--name <n>] [--profile <aiProfileId>] [--host <id>] [--values <json>] [--no-telegram]
                               Import a template as a fresh agent (you give it
                               its own bot); prompts for the template's setup
                               fields ({{key}} placeholders) and prints what it
                               still needs. --no-telegram: web-only, no bot
                               (templates only; a full copy uses the channels in its file)
  clone <agent> [new name] [--no-telegram]
                               Duplicate an agent here — a faithful copy (MEMORY.md,
                               its daily notes and USER.md) with its own bot and name.
                               --no-telegram: web-only, no pool bot taken
  start|stop|rebuild <agent> [--wait]
                               Lifecycle controls; --wait returns once it is
                               RUNNING (or STOPPED)
  hibernate|wake <agent>       Put an idle agent to sleep (stopped, volume kept)
                               or wake it. HATCHABOT_HIBERNATE_AFTER=6h makes the
                               machine do this on its own; a Telegram message,
                               opening its console or "ask" wakes a sleeper.
  rebuild --outdated [--required] [--dry-run]
                               Rebuild every running agent that needs it (says
                               why); a stopped one is rebuilt when started
  rebuild-policy [required-only|auto|manual] [--at-once <N>] [--max-age <days>]
                               When this machine rebuilds agents on its own:
                               required ones once idle (default), those plus
                               the rest in the quiet hours, or never
  retry <agent> [--wait]       Retry a FAILED agent's provisioning
  skip-telegram <agent>        An agent parked on "paste a bot token" (the pool
                               is empty): finish it as a web-only agent instead
  rename <agent> <new name>    Change the display name
  ai [<agent>] [<source id or name>] [--now]
                               Show AI sources, or point an agent at one (applies
                               at its next rebuild; --now rebuilds it at once)
  adopt <workspace-dir> <name> [--reuse-bot | --no-telegram] [--profile <id>]
                               Turn an existing OpenClaw agent's workspace
                               into a managed Hatchabot agent (copies the
                               WHOLE folder; the original is only read).
                               --no-telegram: no bot; talk to it in the web
                               console, and attach a bot later if you want one
  app inspect <dir|url> [--ref <ref>]
                               An app's manifest (hatchabot.json) and what it asks for.
                               Apps: docs/apps-in-agents.md (machine owner only).
  app install <agent> <dir|url> [--ref <ref>] [key=value …]
                               Install an app into a running agent: its code, its
                               config (key=value for what it asks), its tests run
                               first, then its scheduled commands.
  app create <name> <dir|url> [--profile <source>] [--no-telegram] [key=value …]
                               A new agent with the app's name, chat and model,
                               then the install.
  app update <agent> [--ref <ref>] [key=value …]
                               The newest commit from where it came (tested first).
  app rollback <agent>         Back to the release before the last install or update.
  app status <agent>           Which app, which commit, from where.
  app remove <agent>           Stop it (its scheduled commands); code and data stay.
  folders <agent>              List everything an agent can access (folders and
                               git repos), each at /data/<name>
  folders <agent> add <path> [--rw]
                               Share a host folder (read-only, or --rw writable)
  folders <agent> add-repo <git-url> [--rw | --public]
                               Clone a git repo onto the agent's volume; prints
                               the deploy key to add to the repo
  folders <agent> rm <name>    Stop sharing a folder or repo (by its /data/<name>)
  servers                      Other Hatchabot servers you can move agents to
  servers add <name> <url> <token>
                               Register one (on that server: ⚙ Settings →
                               Security → "Token for moving agents here")
  move <agent> <machine> [--drop-pin] [--no-wait]
                               Move an agent to another machine of this Hatchabot
                               (this machine ⇄ a runner): same bot, same members.
                               A pinned image the machine lacks is rebuilt there;
                               --drop-pin runs its default image instead
  rehost <agent> <server> [--drop-pin] [--profile <id>] [--no-wait]
                               Move an agent there: preflight, transfer, verify.
                               The source is left STOPPED, never deleted.
                               A pinned image is rebuilt there from its recipe
                               (if your token is that server's owner's);
                               --drop-pin runs its default image instead;
                               --profile runs it on that AI source there
                               (offered when it would land on another vendor's)
  invite <agent>               Mint a join link for the web flow
  pairing [<agent>]            Pending "wants to talk" requests
  approve <agent> <code> [--kind discord|slack]   Let a pending requester in (creates a member)
  deny <agent> <code> [--kind discord|slack]      Turn a pending requester away (not a ban)
  members <agent>              List members
  kick <agent> <userId>        Revoke a member
  env <agent>                  List env var names (values are write-only)
  env <agent> set <NAME> [<value>]
                               Set one (omit the value to read it from stdin,
                               keeping secrets out of shell history)
  env <agent> rm <NAME>        Remove one
  checkpoint <agent>           Write the chat's key facts to MEMORY.md now (~20s)
  snapshot <agent> [--label <text>]
                               Save a restore point of SOUL/AGENTS/MEMORY
  snapshots <agent>            List restore points
  revert <agent> <snapshotId>  Roll those files back (current state is saved first)
  token <agent>                Reveal the agent's Telegram bot token
  telegram remove <agent> [--yes]
  discord add|remove <agent> [--yes]     discord bots
  slack add|remove <agent> [--yes]       slack apps
                               Detach the app and try to save its bot for reuse.
                               The agent keeps its memory.
  logs <agent> [-n <lines>]    Recent runtime output
  events <agent> [-n <count>]  The setup log: what Hatchabot did to it and when
                               (each step of a setup, rebuild or move)
  browser <agent> [on|off]     Its own browser (docs/browser.md): show, or switch it
                               (rebuilds the agent). Off by default — browsing is
                               costly in tokens; for sites it must use
  browser <agent> forget       Forget the logins its browser keeps (Keep its logins,
                               switched on in the app): it starts again, empty
  memory <agent> [<cap>|default]
                               Its container's memory cap ("4g"): show, set (applied
                               live, kept across rebuilds), or back to the default
  swap <agent> [<size>|off|default]
                               Its compressed swap allowance on top of the cap
                               ("2g"): show (with how much is in swap now), set
                               (applied live), off, or back to the default. Given
                               only where the machine compresses swap
  console <agent> [--check]    The agent's OpenClaw console address; --check
                               loads it the way a browser would and says
                               whether the app bundle is reachable
  files <agent> [path]         List a folder inside the agent (its home by
                               default; the workspace is agents/<slug>/agent
                               under .openclaw). Works stopped or archived.
  get <agent> <path> [-o <file>]
                               Download a file, or a folder as .tar.gz (. is its
                               whole home folder)
  put <agent> <file> [dir] [--overwrite]
                               Upload a file into a folder of the agent (its
                               workspace when no dir is given)
  health <agent>               Checks its gateway and chat connection, and when
                               its AI source last answered
  usage [agent]                Token usage by model; no agent → the fleet ranked by tokens
  top [--sort cpu|mem|name]    Live CPU and memory per agent, per machine
                               (docker's own measurement; a second per machine).
  embedder [status|start|stop|restart] [--host <runner>]
                               The machine's memory search service: one engine for
                               every agent's semantic memory search (Settings →
                               Hosts). Each runner has its own (--host <name>).
  embedder guests | guest-add <name> [--json] | guest-rm <name>
                               Keys for other Hatchabots (the tenants of a shared
                               host) to use this machine's service: guest-add prints
                               the key ONCE with the three .env lines they set.
  embedder use <agent> shared|baked
                               Which engine an agent's memory search uses —
                               the shared service, or the one in its image.
                               Applies on its next rebuild (it re-indexes then).
  embedder default [shared|baked]
                               Which engine NEW agents get (shows it when bare).
  embedder move-all shared|baked [--now]
                               Switch every agent on this machine; --now
                               rebuilds the idle running ones at once, otherwise
                               the quiet hours do it (never mid-conversation).
  runtime                      Runtime image's OpenClaw version vs the npm latest
  upgrade-image [--version <X>] [--candidate] [--no-engine]
                               Rebuild the shared runtime image to a new OpenClaw
                               version (default: latest stable), for the whole
                               fleet. --candidate builds without promoting to
                               :latest so you can smoke-test first. --no-engine
                               leaves out the memory search engine (agents use
                               the shared service; 2026.8+ always). Run on the host.
  image [list]                 Derived runtime images (host owner). A derived
                               image is FROM the base + your Dockerfile lines,
                               for system packages (apt) a volume install can't
                               provide; your lines run as root, then USER node.
  image derive <name> [--from <file>] [--base <tag>] [--timeout <min>]
                               Build one (Dockerfile lines from --from or stdin)
                               and follow its output (default 60 min). The build
                               continues after timeout. Run on the host.
  image rebuild <name> [--base <tag>] [--timeout <min>]
                               Rebuild and follow its output. Both commands report
                               bytes missed if the reader falls behind.
  image rm <name>              Delete it (refused while an agent pins it)
  image log <name>             Show the last build's output
  image pin <agent> <name-or-tag>       Pin an agent to an image (next rebuild)
  image tags                   Every runtime image tag on this machine, who is
                               pinned to each, and where the default is current.
  image try <agent> <tag>      Pin ONE agent to a tag and rebuild it now (memory
                               kept) — the safe way to test a candidate.
  image promote <tag>          Make a candidate the default here and on runners
                               that already hold a compatible copy.
  image unpin <agent>          Return an agent to the fleet default image

Global options:
  --yes, -y, -f      Skip the y/N question of a destructive command (delete
                     still wants the name typed unless --yes)
  --url <url>        Control plane (env HATCHABOT_URL, default http://localhost:8080)
  --password <pw>    Shared password (env HATCHABOT_PASSWORD)
  --json             Machine-readable output (list, ask, tasks, doctor, accounts create)

<agent> is an agent's name or slug (any case), or 4+ characters of its id.
Options must be ones listed here: a mistyped one is an error, not a guess.`;

// Only on the machine Hatchabot is developed on (HATCHABOT_DEV_DIR is set).
const MAINTAINER_USAGE = `

Release (this is the development machine):
  release X.Y.Z                Tag a release in the dev repo: the publisher publishes it, then
                               GitHub's release workflow builds it (land the version commit first;
                               docs/releasing.md). --publisher-copy-matches: publish.toml changed
                               since the last release, and the publisher's copy now matches it
  deploy [vX.Y.Z]              Put a release on this machine now (default: the newest published tag)
  promote [vX.Y.Z] [channel]   New installs get it (default: what this machine runs → stable): house promote,
                               run in the development checkout. --dry-run: what would move, and stop
                               (it does not ask CI, the live tests or the release's page).
                               --back --reason "<why>": to an older release
  channels [all]               On this machine also the releases not published yet`;

// `hatchabot list | head` must not crash when the pipe closes early.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

interface Ctx {
  url: string;
  cookie: string;
  /** Identity mode: a fresh ID token, exchanged from the stored refresh token. */
  bearer?: string;
}

interface IdentityConfig {
  authMode: string;
  identity?: { apiKey?: string; projectId?: string };
  /** 2: the server says when a bot hand-over's step is answered (HANDOVER_SAYS). */
  handover?: number;
}

/** ~/.config/hatchabot/env — same file the password default lives in. */
function configPath(): string {
  return join(homedir(), '.config', 'hatchabot', 'env');
}

/**
 * Set KEY in the config file, which holds a sign-in token. Written to a new
 * private file and renamed over the old one: writeFileSync's mode applies
 * only when it creates the file, so a file made 0644 by hand or by an older
 * release stayed readable by everyone with the token in it (A068).
 */
export function writeConfigValue(key: string, value: string, path = configPath()): void {
  writeConfigValues({ [key]: value }, path);
}

/**
 * Set several keys in one write, so a sign-in's server and credentials land
 * together. `null` takes a key out (HB-0539, HB-0541).
 */
export function writeConfigValues(values: Record<string, string | null>, path = configPath()): void {
  // Both spellings go: a pre-rename AGENTCLAW_ line is read as the same key
  // (readConfigFile), so one left beside the new value could win over it.
  const keys = Object.keys(values);
  const dropped = keys.flatMap((k) => [k, k.replace(/^HATCHABOT_/, 'AGENTCLAW_')]);
  let lines: string[] = [];
  try {
    lines = readFileSync(path, 'utf8').split('\n').filter((l) => !dropped.some((key) => l.trim().startsWith(`${key}=`)));
  } catch { /* first write */ }
  lines = lines.filter((l) => l.trim().length > 0);
  for (const key of keys) {
    const value = values[key];
    if (value !== null && value !== undefined) lines.push(`${key}=${value}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true }); // a leftover keeps its own mode; start fresh
  writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/**
 * A request to the Hatchabot server the CLI talks to, every one through
 * installFetch (config/installTls.ts), which reads the address once: at this
 * install's own https address (setup saves one when it serves TLS itself),
 * its own certificate (HATCHABOT_TLS_CERT in the checkout's .env) is pinned
 * there (HB-1375), or nothing is sent (HB-1974); anywhere else, a plain
 * fetch, its redirects followed by hand. An address with a zone
 * (HATCHABOT_URL=http://[fe80::1%25eth0]:8080), which fetch refuses, is asked
 * by its host and port, as doctor asks it (zonedTarget; HB-1539). The CLI
 * kept a test of its own on the raw address, which a space before it passed
 * by, to a plain fetch (HB-1974).
 */
async function installRequest(url: string, init: RequestInit = {}): Promise<Response> {
  const { installFetch } = await import('./config/installTls.js');
  return installFetch(url, init, join(repoDir(), '.env'));
}

/** The CLI refused its own request: the install's certificate (or its settings) cannot be used, and nothing was sent (HB-1974). */
const pinRefused = (err: unknown): boolean => (err as { name?: unknown } | undefined)?.name === 'UnusablePinError';

async function serverConfig(url: string): Promise<IdentityConfig> {
  try {
    const res = await installRequest(`${url}/v1/config`);
    if (res.ok) return (await res.json()) as IdentityConfig;
  } catch (err) {
    // Said as it is: taken for an older server, `login --email` said to set a shared password (HB-1974).
    if (pinRefused(err)) throw err;
    /* older server: password mode */
  }
  return { authMode: 'password' };
}

/** Refresh token → short-lived ID token (the securetoken endpoint is form-encoded). */
async function idTokenFrom(refreshToken: string, apiKey: string): Promise<string> {
  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${apiKey}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`,
  });
  const data = (await res.json()) as any;
  if (!res.ok) fail(`session expired (${data?.error?.message ?? res.status}) — run: hatchabot login`);
  return data.id_token as string;
}

/**
 * Read a secret without echoing it. The old prompts echoed passwords to the
 * screen (and to any terminal recording) — CLI audit. Not a terminal (a pipe,
 * a script): read one plain line.
 */
async function askSecret(q: string): Promise<string> {
  process.stderr.write(q);
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const { createInterface } = await import('node:readline');
    const rl = createInterface({ input: stdin, terminal: false });
    return new Promise((r) => { let got = false; rl.once('line', (l) => { got = true; rl.close(); r(l); }); rl.once('close', () => { if (!got) r(''); }); });
  }
  return new Promise((resolveSecret) => {
    let buf = '';
    const done = () => { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); process.stderr.write('\n'); resolveSecret(buf); };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n' || c === '\u0004') return done();
        if (c === '\u0003') { stdin.setRawMode(false); process.stderr.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') buf = buf.slice(0, -1);
        else buf += c;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
}

/** A hand-built agent's bot, by its account's key in OpenClaw's config: no @handle ("default", say) (HB-1300). `start`: a sentence's first words. */
function adoptBotName(key: unknown, start = false): string {
  return `${start ? 'Its' : 'its'} bot (Telegram account ${JSON.stringify(String(key))})`;
}

/**
 * The line that switches a Telegram account off in OpenClaw's config, as
 * the owner pastes it: the command for a key a shell takes as it is, else
 * the change in words. A key edited by hand may hold a space, a quote, `;`
 * or `$(…)`, and the command pasted as printed broke, or ran it (HB-1031).
 */
function accountOffLine(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key)
    ? `  openclaw config set channels.telegram.accounts.${key}.enabled false\n`
    : `  in OpenClaw's config (openclaw.json), under channels.telegram.accounts, set "enabled": false on the account ${JSON.stringify(key)}\n`;
}

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

/** The archive route's answer: where the bot went (HB-0476); null when it had none. */
type ArchiveAnswer = { botReturn?: { username: string; outcome: 'pool' | 'left-to-copy' | 'left-to-other-docker' | 'not-parked' | string } | null };

/**
 * What became of an archived agent's bot, as the server says it happened: a
 * bot it could not park is free but not in the pool. A server too old to say
 * (no botReturn): what should have happened, as before.
 */
export function archivedBotLine(r: ArchiveAnswer): string {
  if (!r || !('botReturn' in r)) return ' — its bot is back in the pool';
  const b = r.botReturn;
  if (!b) return '';
  if (b.outcome === 'left-to-copy') return ` — bot @${b.username} was left to the downloaded copy, not put back in the pool`;
  if (b.outcome === 'left-to-other-docker') return ` — bot @${b.username} was not put back in the pool: its container may still answer on it from the other Docker; stop it there (docker --context <it> stop <its container>) before giving the bot to another agent`;
  if (b.outcome === 'not-parked') return ` — its bot @${b.username} could not be put back in the pool; to use it again, paste its token into an agent`;
  return ' — its bot is back in the pool';
}

/**
 * Whether a bot-token post was refused for the token itself (the token check:
 * 400, or 422), so adopt asks for another. A 409 is the agent's state ("not
 * waiting for a bot token", "a bot token came in already"): another token
 * meets the same answer, so it stops with that. A throttle (429) or no answer
 * (5xx) says nothing of the token.
 */
export function tokenTurnedDown(err: unknown): boolean {
  const status = (err as { status?: number } | undefined)?.status ?? 0;
  return status === 400 || status === 422;
}

/**
 * The command that restarts OpenClaw's gateway on this machine, as the
 * server's own hand-over runs it (gatewayRestart, HB-0981): its systemd unit
 * on Linux; elsewhere (a Mac, whose launchd runs it) OpenClaw's own command,
 * which knows its service manager (HB-1163). Only for a server whose inspect
 * sends none: the server's own (existingBot.restartCommand) is built on its
 * machine with its settings, which this shell and platform need not share,
 * as with --url to another machine (HB-1282).
 */
export function gatewayRestartCommand(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  return platform === 'linux' ? `systemctl --user restart ${shellQuote(env.HATCHABOT_OPENCLAW_GATEWAY_UNIT || 'openclaw-gateway')}` : 'openclaw gateway restart';
}

/** The bot an agent is on: its botUsername, or (a server before v2.178 sends none for one agent) its t.me link. */
export function botOf(a: { botUsername?: string; deepLink?: string }): string | undefined {
  return a.botUsername?.replace(/^@/, '') || /^https:\/\/t\.me\/([A-Za-z0-9_]+)/.exec(a.deepLink ?? '')?.[1];
}

/**
 * When a running agent is on another bot than the one handed over to it (a
 * pool bot leased as the token came in): which bot, and that the handed-over
 * one was not used. Undefined when they match, or either is not known.
 */
export function otherBotLine(a: { botUsername?: string; deepLink?: string }, handedOver: string | undefined): string | undefined {
  const on = botOf(a);
  const gave = handedOver?.replace(/^@/, '');
  if (!on || !gave || on.toLowerCase() === gave.toLowerCase()) return undefined;
  return `  note: it is on @${on}, not @${gave} — @${gave} was not used`;
}

/** An agent that had not got past `state` when the command's --timeout ran out. */
class StillWaiting extends Error {
  constructor(readonly state: string, readonly minutes: number) {
    super(`still ${state} after ${minutes} min — it may yet finish; check: hatchabot list`);
  }
}

/**
 * Waits before a bot token is posted again when the server or Telegram did
 * not answer (502–504), or the connection failed or dropped (noAnswer): that
 * says nothing of the token, so the same one is sent again rather than asked
 * for again.
 */
const HANDOVER_RETRY_MS = [2_000, 4_000, 8_000];
/**
 * Telegram itself not answering (the server's 503) is waited out for longer:
 * after those, every 15 s until a minute from the first post, and said so. A
 * token is never taken unchecked (HB-1417).
 */
const HANDOVER_TELEGRAM_EVERY_MS = 15_000;
const HANDOVER_TELEGRAM_PATIENCE_MS = 60_000;

/**
 * The channel-token route's answer to a hand-over: the bot's name, and
 * `stepAnswered` from a server that marks the step answered until setup
 * takes the token (after v2.177).
 */
type HandOverAnswer = { username?: string; stepAnswered?: boolean };

/**
 * A server whose /v1/config says `handover` this or more marks a bot-token
 * step answered when a token comes in, until setup takes it or turns it
 * down, and answers the same token posted again 202. One that does not say
 * (v2.177 and before) is told apart by that, not by timing.
 */
export const HANDOVER_SAYS = 2;

/**
 * How long an older server's bot-token step may stay after a hand-over (it
 * shows the step until setup takes the token) before the CLI stops waiting:
 * not a refusal, which that server does not tell apart (StepNotSaid). Only
 * for a server without HANDOVER_SAYS.
 */
export const STEP_GRACE_MS = 30_000;

/**
 * How long the server may take over one hand-over post before the step
 * shows answered (HB-1427): a workspace's bot is looked at first (5 s,
 * POLL_STATE_DEADLINE_MS in src/orchestrator/transfer/adopt.ts), its token
 * checked with Telegram (10 s, VERIFY_DEADLINE_MS in
 * src/channels/telegramManual.ts), and a margin for the post's way there.
 * Counted from the last post sent. The web app's handOverBot waits the same.
 */
export const HANDOVER_POST_BOUND_MS = 20_000;

/**
 * A bot hand-over that may have gone through, and the agent could not say
 * whether it did: not read after, or an older server's step, which shows
 * until setup takes the token (HB-1277). Removed then, an agent that took
 * the bot took it offline: kept, and said. `what`: what the posts got, as
 * handOver's takenOrNot words it.
 */
class HandOverUnknown extends Error {
  constructor(readonly what: string, readonly why: string) {
    super(`${what}, and ${why}, so whether it has its bot is not known`);
  }
}

/**
 * The agent read after a bot hand-over that may have gone through was gone
 * (404): removed meanwhile, so there is nothing to keep, and no delete to
 * run. Said as "was kept", it pointed at an agent that was not there
 * (HB-1277 review).
 */
class AgentGone extends Error {
  constructor(readonly said: string) {
    super(`is gone (${said}): it was removed while its bot was being handed over`);
  }
}

/**
 * A server of v2.177 or before still showed the bot-token step
 * STEP_GRACE_MS after a hand-over: it does not say whether setup took the
 * token or turned it down, so the agent is left as it is.
 */
class StepNotSaid extends Error {
  constructor(readonly agentId: string) {
    super(`it still asks for a bot token ${STEP_GRACE_MS / 1000} s after the hand-over, and this server (v2.177 or before) does not say whether setup took it — watch: hatchabot setup-log ${agentId}`);
  }
}

/**
 * Whether a post got no answer: Telegram or a proxy did not answer (502–504),
 * or the connection failed: fetch rejects with a TypeError "fetch failed",
 * the socket's code (ECONNRESET, ENOTFOUND, UND_ERR_SOCKET…) on its cause.
 * Another TypeError is a bug (an invalid URL, ERR_INVALID_URL on its cause;
 * a bad header), and is not sent again; nor is an answer. The web's
 * handOverBot counts any TypeError: a browser names its network failures
 * in its own words.
 */
export function noAnswer(err: unknown): boolean {
  const e = err as { status?: unknown; message?: unknown; cause?: { code?: unknown } } | undefined;
  if (typeof e?.status === 'number') return e.status >= 502 && e.status <= 504;
  if (!(err instanceof TypeError)) return false;
  const code = e?.cause?.code;
  return e?.message === 'fetch failed' || (typeof code === 'string' && !code.startsWith('ERR_'));
}

/** A failed request in words: fetch's own ("fetch failed") with the socket's code (ECONNRESET) when it has one. */
function noAnswerWords(err: unknown): string {
  const code = (err as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  const text = err instanceof Error ? err.message : String(err);
  return typeof code === 'string' && !text.includes(code) ? `${text} (${code})` : text;
}

/** <repo> root, from this file's location (<repo>/src/cli.ts). */
function repoDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

// Every flag the CLI knows. An unknown one is an error, not a guess: the old
// parser took any unlisted flag to have a value, so `--no-telegram` (missing
// from the list) swallowed the next argument — `create --no-telegram Foo` lost
// its name, `switch-source --rebuild --to X` lost its target (CLI audit, v2.33).
/**
 * A file the person named on the command line, resolved against THEIR
 * directory. A wrapper that `cd`s into the install before running the CLI
 * (the Spark's hbt shim does) exports HATCHABOT_CWD; without it the process
 * cwd is theirs already. Found when `hbt get -o report.pdf` landed in the
 * install directory (2026-09-24).
 */
const userPath = (p: string): string => resolve(process.env.HATCHABOT_CWD || process.cwd(), p);

/**
 * Whether rename() may not replace an existing file: in a folder with the
 * sticky bit (like /tmp) only the file's owner, the folder's owner or root may
 * (HB-0358) — found then only after a backup had stopped the agent.
 */
export function renameRefused(dir: { uid: number; mode: number }, file: { uid: number }, uid: number): boolean {
  return (dir.mode & 0o1000) !== 0 && uid !== 0 && uid !== file.uid && uid !== dir.uid;
}

/**
 * Where a download is saved, made ready BEFORE the server is asked for it: a
 * folder, or one this account can't write into, is refused while nothing has
 * happened yet — `backup` stops the agent to export it (HB-0358). The bytes go
 * to a new 0600 file beside the destination, which replaces it only once
 * complete: an interrupted download left the earlier copy cut short (HB-0360).
 * A destination that is a symlink is written through, as before — a dangling
 * one too, to the file the system would make. A pipe or device receives
 * the archive only after the complete response has been staged on disk.
 */
async function saveTarget(out: string, nothingDone: string) {
  const { randomBytes } = await import('node:crypto');
  const { basename } = await import('node:path');
  let direct: FileHandle | undefined;
  let stdout = false;
  let target = out;
  let exists = false;
  try {
    const st = statSync(out, { bigint: true });
    if (st.isDirectory()) fail(`${out} is a folder — give the file to save as (--out ${join(out, 'name')}) — ${nothingDone}`);
    try {
      const terminal = fstatSync(1, { bigint: true });
      stdout = terminal.dev === st.dev && terminal.ino === st.ino;
    } catch { /* stdout can be closed when the named file is the only output */ }
    if (!stdout && !st.isFile()) {
      direct = await open(out, fsConstants.O_WRONLY).catch((e: Error) => fail(`cannot write to ${out}: ${e.message} — ${nothingDone}`));
    } else if (!stdout) {
      target = realpathSync(out);
      exists = true;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') fail(`cannot use ${out}: ${(e as Error).message} — ${nothingDone}`);
    // A link to a file not made yet: the file it names (stat followed it and
    // found nothing). Its folder part is resolved by the system, never by
    // text: `..` after a linked folder is that folder's parent, and by text
    // it named another file, which the download then replaced (HB-0360).
    for (let hops = 0; hops < 40; hops++) {
      let link: string;
      try { link = readlinkSync(target); } catch { break; }
      const name = basename(link);
      const folder = link.startsWith('/') ? dirname(link) : `${dirname(target)}/${dirname(link)}`;
      try {
        target = name === '..' || name === '.' ? realpathSync.native(`${folder}/${name}`) : `${realpathSync.native(folder)}/${name}`;
      } catch {
        // Its folder is not there, so the system could make nothing. Text would
        // name another folder (one that may exist), so this stops as it would.
        fail(`cannot write to ${out}: the folder its link names, ${folder}, is not there — ${nothingDone}`);
      }
    }
  }
  // A name near the 255-byte limit leaves no room for the part file's own.
  const chars = [...basename(target)];
  while (Buffer.byteLength(chars.join('')) > 200) chars.pop();
  const tag = randomBytes(4).toString('hex');
  // 'wx': made new, never a file (or symlink) someone else left there.
  const part = direct || stdout ? join(tmpdir(), `hatchabot-${tag}.part`) : join(dirname(target), `.${chars.join('')}.${tag}.part`);
  // One this account may not replace (another's file in /tmp) was found only
  // at the rename, after the backup stopped the agent: refused now. Nor is it
  // written into: its owner could read what the download holds.
  let refused = false;
  if (exists) try { refused = renameRefused(statSync(dirname(target)), statSync(target), process.getuid?.() ?? 0); } catch { /* the open below says */ }
  if (refused) fail(`cannot replace ${target}: another account's file, in a shared folder — ${nothingDone}`);
  const file = await open(part, 'wx+', 0o600).catch(async () => {
    await direct?.close();
    return fail(`cannot write into ${dirname(part)} — ${nothingDone}`);
  });
  await file.chmod(0o600).catch(() => {}); // restore owner permissions removed by umask
  const original = await file.stat({ bigint: true });
  const sameFile = (name: string) => {
    const st = lstatSync(name, { throwIfNoEntry: false, bigint: true });
    return st?.isFile() && st.dev === original.dev && st.ino === original.ino ? st : undefined;
  };
  const removePart = () => { if (sameFile(part)) rmSync(part, { force: true }); };
  const onSignal = () => { try { removePart(); } finally { process.exit(130); } };
  process.once('SIGINT', onSignal);
  return {
    status: stdout ? console.error : console.log,
    receive: async (res: Response) => {
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel();
        throw new Error(`Expected a complete download (HTTP 200), received HTTP ${res.status}.`);
      }
      let bytes = 0n;
      for await (const chunk of Readable.fromWeb(res.body as never)) {
        await file.writeFile(chunk);
        bytes += BigInt(chunk.length);
      }
      await file.sync();
      if (sameFile(part)?.size !== bytes) throw new Error('The staged download changed before it could be saved.');
      if (stdout || direct) {
        const input = file.createReadStream({ start: 0 });
        if (direct) await pipeline(input, direct.createWriteStream());
        else await pipeline(input, process.stdout, { end: false });
      } else {
        renameSync(part, target);
        if (sameFile(target)?.size !== bytes) throw new Error('The download changed during replacement.');
      }
    },
    close: async () => {
      process.off('SIGINT', onSignal);
      try { removePart(); }
      finally { await file.close(); await direct?.close(); }
    },
  };
}

/**
 * An app's `<dir|url>`: a git address (https://…, ssh://…, git@host:…) goes
 * as typed, for the server to check; anything else is a folder here, from
 * where the command was typed. Every address was made a local path, which
 * no folder matched (audit #057).
 */
export function appSourceArg(src: string, cwd = process.env.HATCHABOT_CWD || process.cwd(), home = homedir()): string {
  const t = src.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^[\w.-]+@[\w.-]+:/.test(t)) return t;
  return resolve(cwd, t.replace(/^~(?=\/|$)/, home));
}

/** `--agents a,b`: the names in it, or undefined when it was not given. Given and empty is an error, not "all of them" (audit #059). */
export function agentsFilter(flags: Map<string, string>): { names?: string[]; problem?: string } {
  if (!flags.has('agents')) return {};
  const names = flags.get('agents')!.split(',').map((x) => x.trim()).filter(Boolean);
  return names.length ? { names } : { problem: '--agents names no agent — leave it out to include all of yours' };
}

/** The agents a bare `hatchabot pairing` asks: running ones of yours on a chat app (a web-only agent has no pairing requests, audit #058). */
export function pairingTargets<T extends { state?: string; role?: string; botUsername?: string; otherChannels?: unknown[] }>(list: T[]): T[] {
  return list.filter((a) => a.state === 'RUNNING' && (!a.role || a.role === 'owner') && (!!a.botUsername || !!a.otherChannels?.length));
}

const BOOL_FLAGS = new Set(['private', 'no-wait', 'yes', 'help', 'none', 'no-engine', 'overwrite', 'reuse-bot', 'rw', 'candidate', 'check', 'all', 'include-memory', 'drop-pin', 'build-image', 'host-owner', 'cli-token', 'outdated', 'required', 'dry-run', 'now', 'no-checkpoint', 'recover', 'public', 'no-telegram', 'print-id', 'rebuild', 'json', 'wait', 'quiet', 'draft-only', 'invited-only', 'other-key', 'no-recycle', 'run-elsewhere', 'publisher-copy-matches', 'back']);
/**
 * The commands about releases, with the options each has. Any other option was dropped and the command's script ran:
 * `upgrade --dry-run` upgraded, and `upgrade --version vX` went to the newest (HB-2258). `--yes` is let by: they ask nothing.
 */
const SCRIPT_COMMANDS: Record<string, readonly string[]> = { upgrade: ['dry-run'], deploy: [], promote: ['back', 'reason', 'dry-run'], channels: ['json'], versions: ['json'], release: ['draft-only', 'publisher-copy-matches'] };
const VALUE_FLAGS = new Set(['repair-image', 'ref', 'kind', 'at-once', 'max-age', 'agents', 'base', 'email', 'from', 'host', 'label', 'lines', 'name', 'new-password', 'out', 'password', 'persona', 'profile', 'to', 'token', 'url', 'values', 'version', 'timeout', 'every', 'cron', 'tz', 'message', 'limit', 'token-days', 'sort', 'machine-gone', 'reason']);

export function parseArgs(argv: string[]) {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  const value = (name: string, i: number): string => {
    const v = argv[i];
    if (v === undefined || (v.startsWith('--') && v.length > 2)) throw new Error(`--${name} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      // --force is --yes. Like every on/off flag it takes no value, so
      // `--force=false` is refused rather than read as "skip the question".
      if (name === 'force' || BOOL_FLAGS.has(name)) {
        if (eq > 0) throw new Error(`--${name} takes no value`);
        flags.set(name === 'force' ? 'yes' : name, '1');
      } else if (VALUE_FLAGS.has(name)) {
        flags.set(name, eq > 0 ? a.slice(eq + 1) : value(name, ++i));
      } else {
        throw new Error(`unknown option --${name}`);
      }
    } else if (a === '-y' || a === '-f') flags.set('yes', '1');
    else if (a === '-o') flags.set('out', value('o', ++i));
    else if (a === '-n') flags.set('lines', value('n', ++i));
    else positional.push(a);
  }
  return { flags, positional };
}

async function login(url: string, password: string): Promise<Ctx> {
  const res = await installRequest(`${url}/v1/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) fail(`login failed (${res.status}) — check HATCHABOT_PASSWORD`);
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
  return { url, cookie };
}

async function api(ctx: Ctx, path: string, init: RequestInit = {}): Promise<Response> {
  const auth: Record<string, string> = ctx.bearer
    ? { authorization: `Bearer ${ctx.bearer}` }
    : { cookie: ctx.cookie };
  const res = await installRequest(`${ctx.url}${path}`, {
    ...init,
    headers: { ...auth, ...(init.headers ?? {}) },
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}) as any);
    // Throw (not exit) so callers can catch expected misses; uncaught ones
    // still land in main().catch → fail().
    throw Object.assign(
      new Error((data as any).error ?? (data as any).message ?? `${init.method ?? 'GET'} ${path} → ${res.status}`),
      { data, status: res.status }, // the whole answer, for the callers that act on a `code`
    );
  }
  return res;
}

/**
 * One look of a wait (--timeout): GET `path`'s JSON within what is left
 * before `deadline`, or undefined when it did not answer in time (`init`
 * for a request that starts what is waited for, as a POST). The
 * request and its body are cut off: a server or proxy that took the request
 * and then stalled its answer held the wait minutes past its limit, or for
 * good (HB-1068). The look a wait makes as it runs out still gets
 * LOOK_MIN_MS, so a wait ends on what the server last said, as before.
 * No look gets more than LOOK_MAX_MS, the most a timer holds: past it Node
 * fired the timer at once, and further on refused it, so a --timeout of
 * 40000 min or more broke every wait (HB-1068 review). Other failures
 * throw as api()'s do.
 */
const LOOK_MIN_MS = 5_000;
const LOOK_MAX_MS = 2_147_483_647;
async function pollJson(ctx: Ctx, path: string, deadline: number, init: RequestInit = {}, minimum = LOOK_MIN_MS): Promise<any> {
  let signal: AbortSignal | undefined;
  try {
    const left = Math.ceil(Math.max(deadline - Date.now(), minimum));
    signal = AbortSignal.timeout(Number.isFinite(left) ? Math.min(left, LOOK_MAX_MS) : LOOK_MIN_MS);
    return await (await api(ctx, path, { ...init, signal })).json();
  } catch (e) {
    if (signal?.aborted) return undefined;
    throw e;
  }
}

// Read the caller's path once, including when it is a FIFO. Preview and image
// approval then describe exactly the bytes sent on every attempt.
async function withUploadCopy<T>(source: string, use: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'hatchabot-upload-'));
  const file = join(dir, 'copy');
  const onSignal = () => { try { rmSync(dir, { recursive: true, force: true }); } finally { process.exit(130); } };
  process.once('SIGINT', onSignal);
  try {
    await pipeline(createReadStream(source), createWriteStream(file, { flags: 'wx', mode: 0o600 }));
    return await use(file);
  } finally {
    process.off('SIGINT', onSignal);
    await rm(dir, { recursive: true, force: true });
  }
}

/** Only interactive template imports need setup fields. A full copy can be many GB. */
async function templateSetupFields(file: string): Promise<any[]> {
  const input = createReadStream(file);
  const gzip = createGunzip();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    input.on('error', err => gzip.destroy(err)).pipe(gzip);
    for await (const chunk of gzip) {
      // A conventional backup announces its format first. An inconclusive
      // prefix (including a different key order) needs the bounded JSON parse.
      if (!bytes && /^\s*\{\s*"format"\s*:\s*"(?:hatchabot|agentclaw)-export"/.test(chunk.subarray(0, 64).toString())) return [];
      bytes += chunk.length;
      if (bytes > 64 * 1024 * 1024) return [];
      chunks.push(chunk);
    }
    const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!['hatchabot-template', 'agentclaw-template'].includes(manifest?.format)) return [];
    return Array.isArray(manifest?.parameters) ? manifest.parameters : [];
  } catch { return []; } // A framed copy or unreadable template: let the server identify it.
  finally { input.destroy(); gzip.destroy(); }
}

/**
 * Where a derived image's own build is, as `image list` says it, when that
 * is not this machine (GET /v1/images' `machine`, HB-1572); nothing for this
 * machine, or from an older server.
 */
export function derivedMachineWords(img: { machine?: unknown; rebuildingHere?: unknown }): string | undefined {
  if (img.rebuildingHere === true) return "building on this machine: it becomes this machine's only if this build succeeds";
  const m = img.machine as { name?: unknown; removed?: unknown; unknown?: unknown; onThisMachine?: unknown } | null | undefined;
  if (!m || typeof m !== 'object') return undefined;
  if (typeof m.name === 'string') return `built on ${m.name} (a Rebuild builds it on this machine, and makes it this machine's once it succeeds)`;
  if (m.removed === true) return 'built on a runner since removed';
  if (m.unknown === true && m.onThisMachine === false) return 'not on this machine (built on a runner before this release?)';
  return undefined;
}

/**
 * The question an import's image decision asks before it builds: on the
 * machine the server names (`where`: "this machine", or a runner's name).
 * An older server names none, and is asked as before (HB-1572).
 */
export const imageBuildQuestion = (d: { where?: unknown }): string =>
  `Build this image ${typeof d.where === 'string' && d.where ? `on ${d.where}` : 'here'} (it runs as root while building)? [y/N] `;

/**
 * Upload a .hatchabot file. One pinned to an image its target lacks stops
 * with the recipe: shown here, then built only on a yes (or --build-image),
 * or run on the default image (--drop-pin).
 */
export async function uploadAgentFile(ctx: Ctx, path: string, params: URLSearchParams, file: string, flags: Map<string, string>,
  askLine: (q: string) => Promise<string>, values?: Record<string, string>): Promise<any> {
  if (flags.has('build-image')) params.set('image', 'build');
  if (flags.has('drop-pin')) params.set('image', 'drop');
  // A template's setup answers go ahead of the file in the body: in the
  // address, long ones passed Node's 16 KB limit (HB-0093).
  const prefix = values ? Buffer.from(JSON.stringify({ values }) + '\n') : undefined;
  const send = async () => {
    const handle = await open(file, 'r');
    try {
      const stat = await handle.stat();
      const input = handle.createReadStream();
      const body = prefix ? Readable.from((async function* () { yield prefix; yield* input; })()) : input;
      try {
        return await (await api(ctx, `${path}${params.size ? `?${params}` : ''}`, {
          method: 'POST', duplex: 'half', body,
          headers: {
            'content-type': prefix ? 'application/vnd.hatchabot.import' : 'application/octet-stream',
            'content-length': String(stat.size + (prefix?.length ?? 0)),
          },
        })).json();
      } finally { body.destroy(); input.destroy(); }
    } finally { await handle.close(); }
  };
  try {
    return await send();
  } catch (e: any) {
    const d = e?.data;
    if (d?.code !== 'image_decision' || params.has('image')) throw e;
    console.log(d.error);
    if (d.recipe) {
      console.log(`\n  FROM ${d.recipe.base}`);
      if (d.recipe.packages?.length) console.log(`  apt packages: ${d.recipe.packages.join(' ')}`);
      if (d.recipe.lines) console.log(d.recipe.lines.split('\n').map((l: string) => `  | ${l}`).join('\n'));
      console.log('');
    }
    if (!process.stdin.isTTY) {
      throw new Error(`${d.mayBuild ? 'Re-run with --build-image to build it, or ' : 'Re-run with '}--drop-pin to use the default image.`);
    }
    const build = d.mayBuild && /^y/i.test(await askLine(imageBuildQuestion(d)));
    if (!build && !/^y/i.test(await askLine('Run the agent on the default image instead? [y/N] '))) throw new Error('nothing imported');
    params.set('image', build ? 'build' : 'drop');
    if (build) console.log('building… (a few minutes)');
    return send();
  }
}

async function agents(ctx: Ctx): Promise<any[]> {
  return (await api(ctx, '/v1/agents')).json() as Promise<any[]>;
}

/**
 * What `image derive`/`rebuild` say when their --timeout is up: the build
 * goes on on the server. `image log` prints its output so far once, and
 * does not follow it (review of HB-1229).
 */
const imageBuildOver = (name: string, limit: number, started: boolean): never => fail(started
  ? `\nstill building after ${limit} min — it goes on. Its output so far: hatchabot image log ${name} · done or not: hatchabot image list`
  : `\nno answer from the server in ${limit} min — the build may have started. See: hatchabot image list · its output so far: hatchabot image log ${name}`);

/** Read-only follow-up requests share the accepted build's deadline. */
async function readBuild(ctx: Ctx, path: string, deadline: number, over: () => never, retry: boolean) {
  while (Date.now() < deadline) {
    try {
      return (await pollJson(ctx, path, deadline, {}, 1)) ?? over();
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException };
      const code = e?.cause?.code ?? e?.code;
      if (!retry || !code || !['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(code)) throw err;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(1200, deadline - Date.now()))));
    }
  }
  return over();
}

/**
 * Poll a derived image's build log and stream new output until it finishes.
 * The build runs server-side (survives the CLI exiting); this just follows it.
 * Exits non-zero via fail() on FAILED so scripts can trust the status.
 * Until `deadline`, the end of the --timeout of `limit` minutes that the
 * request starting the build was made under too, each look within what is
 * left of it (pollJson): a server that took a look and never answered, or a
 * build that never ended, held it for good (HB-1229). The build goes on.
 */
async function streamImageBuild(ctx: Ctx, name: string, tag: string, limit: number, deadline: number, build?: string): Promise<void> {
  const over = () => imageBuildOver(name, limit, true);
  let printed = 0; // Older servers return a rolling text tail.
  let after = 0;
  for (;;) {
    const query = build ? `?build=${encodeURIComponent(build)}&after=${after}` : '';
    const r = await readBuild(ctx, `/v1/images/${encodeURIComponent(name)}/log${query}`, deadline, over, !!build);
    const log: string = r.log ?? '';
    if (build) {
      // READY with an error: this Rebuild here, of a record built elsewhere, was cut off by a restart and changed nothing (HB-1572).
      if (r.build !== build) fail(r.status === 'READY' && r.error
        ? `\n✗ This Rebuild of ${name} did not finish: ${r.error}. Nothing changed: the image is as it was.`
        : `A newer build of ${name} started before this one's end was seen. See its outcome with hatchabot image list.`);
      if (r.missed) console.error(`[${r.missed} bytes of output were not shown. The saved log keeps the start and the end. See hatchabot image log ${name} for its latest output.]`);
      if (log) {
        const output = r.raw ? Buffer.from(r.raw, 'base64') : log;
        await new Promise<void>((resolve, reject) => process.stdout.write(output, err => err ? reject(err) : resolve()));
      }
      if (r.end !== undefined) after = r.end;
      if (r.unopened) console.error('This build ended before its log opened.');
      else if (r.done && r.end === undefined) console.error(`After the restart, hatchabot image log ${name} shows the latest saved output, which may belong to another build.`);
    } else if (log.length > printed) {
      process.stdout.write(log.slice(printed));
      printed = log.length;
    }
    const drained = !build || (r.done && !r.more);
    if (drained && r.status === 'READY') {
      console.log(`\n✓ Built ${tag}. Pin an agent:  hatchabot image pin <agent> ${name}`);
      return;
    }
    if (drained && r.status === 'FAILED') fail(`\n✗ Build failed: ${r.error ?? 'see the log above'}`);
    if (Date.now() > deadline) over();
    if (build && r.more) continue;
    await new Promise((res) => setTimeout(res, 1200));
  }
}

/** An operation that is not over (operations.ts): followed until it is. */
const OP_GOING = new Set(['queued', 'running', 'interrupted']);

/** The 202 answer of a long change: `{ operation: { id, status… } }`. Undefined for an older server's answer. */
export function startedOperation(res: unknown): Record<string, any> | undefined {
  const op = (res as { operation?: unknown } | null)?.operation;
  return op && typeof op === 'object' && typeof (op as { id?: unknown }).id === 'string' ? (op as Record<string, any>) : undefined;
}

/** "step 4 of 10: its memory copied in" — or nothing before the first step. */
export function opStepLine(op: Record<string, any>): string {
  return op.stepN ? `step ${op.stepN} of ${op.steps}: ${op.stepLabel ?? op.step}` : '';
}

/**
 * Follow a long change the server runs in the background (moves, imports,
 * restores — operations.ts, phase 3): a line per step until it ends, then its
 * outcome. Returns the finished operation; exits non-zero when it failed, was
 * undone or is waiting for the owner's choice. `--no-wait`: say where to
 * watch it and return at once.
 */
async function followOperation(ctx: Ctx, started: Record<string, any>, flags: Map<string, string>, agentRef?: string): Promise<Record<string, any>> {
  const watch = `hatchabot ops ${agentRef ? JSON.stringify(agentRef) : ''}`.trim();
  console.log(`${started.title ?? started.kindLabel ?? 'Working'}… (operation ${started.id})`);
  if (flags.has('no-wait')) {
    console.log(`started — it goes on without you. Follow it with: ${watch}`);
    return started;
  }
  const limit = Number(flags.get('timeout') ?? 60);
  const deadline = Date.now() + (Number.isFinite(limit) && limit > 0 ? limit : 60) * 60_000;
  let op = started;
  let said = '';
  for (;;) {
    const line = opStepLine(op);
    if (line && line !== said) { console.log(`  ${line}`); said = line; }
    if (!OP_GOING.has(String(op.status))) break;
    const over = `still under way after ${limit} min — it goes on; follow it with: ${watch}`;
    if (Date.now() > deadline) fail(over);
    await new Promise((r) => setTimeout(r, 1000));
    op = ((await pollJson(ctx, `/v1/operations/${encodeURIComponent(started.id)}`, deadline)) ?? fail(over)) as Record<string, any>;
  }
  if (op.status === 'succeeded') {
    console.log(`✓ ${op.outcome ?? op.summary ?? 'done'}`);
    return op;
  }
  if (op.status === 'held') {
    console.log(`⏸ ${op.outcome ?? 'waiting for your choice'}`);
    for (const c of op.recovery?.actions ?? []) console.log(`    hatchabot ops recover ${op.id} ${c.action}    # ${c.label}${c.action === op.recovery?.recommended ? ' (recommended)' : ''}`);
    process.exit(1);
  }
  fail(`${op.status === 'rolled_back' ? 'undone' : 'failed'}: ${op.outcome ?? op.summary ?? op.status}`);
}

/** The table `hatchabot ops` prints: one line per operation. */
export function opsTable(ops: Array<Record<string, any>>, nameOf: (id: string | null) => string, now = Date.now()): string[] {
  if (!ops.length) return ['no operations'];
  const rows = ops.map((o) => [
    o.id,
    nameOf(o.agentId ?? null),
    o.kindLabel ?? o.kind,
    o.status,
    o.stepN ? `${o.stepN}/${o.steps}` : o.steps ? `0/${o.steps}` : '-',
    (() => { const s = (now - Date.parse(o.requestedAt)) / 1000; return s < 90 ? 'just now' : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; })(),
    String(o.outcome ?? o.title ?? '').replace(/\s+/g, ' ').slice(0, 90),
  ]);
  const head = ['OPERATION', 'AGENT', 'KIND', 'STATUS', 'STEP', 'STARTED', 'OUTCOME'];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (r: string[]) => r.map((c, i) => (i === r.length - 1 ? c : String(c).padEnd(w[i]!))).join('  ');
  return [line(head), ...rows.map(line)];
}

/**
 * `<agent>` → one agent. A whole id wins (it is the one name nobody can
 * reuse; an agent named after another's id must not shadow it); then a name
 * as it is shown, or a slug; then a name in any case, or a slug: a renamed
 * agent keeps its slug, so `kitchen` may be one agent's slug and what another
 * is called now, and is neither's alone (HB-2185). An id prefix only from 4
 * characters: the old rule matched ANY, so `hatchabot delete a` picked
 * whichever agent's id began with "a".
 */
export function matchAgent<T extends { id: string; name: string; slug: string }>(list: T[], ref: string): { hit?: T; problem?: string } {
  const r = ref.trim();
  if (!r) return { problem: 'give an agent (name, slug or id)' };
  const one = (xs: T[], what: string) =>
    xs.length === 1 ? { hit: xs[0] } : xs.length > 1 ? { problem: `"${r}" ${what} ${xs.length} agents: ${xs.map((a) => a.name).join(', ')}` } : undefined;
  const shown = list.some((a) => a.name === r);
  return one(list.filter((a) => a.id === r), 'is the id of')
    ?? one(list.filter((a) => a.slug === r || (shown ? a.name === r : a.name.toLowerCase() === r.toLowerCase())), 'names')
    ?? (r.length >= 4 ? one(list.filter((a) => a.id.startsWith(r)), 'starts the id of') : undefined)
    ?? { problem: `no agent matches "${r}"${r.length < 4 ? ' (an id needs at least 4 characters)' : ''} — try \`hatchabot list\`` };
}

/**
 * `<machine>` → one machine: its id, else its exact name, else its name in
 * any case. Two machines may share a name (Add allows it): then it is
 * refused with their ids, not resolved to the first listed (HB-1079). No
 * match is `{}`: each command says that its own way. Nothing, or only
 * spaces, is no match, not a machine with no name (HB-1079 review).
 */
export function matchMachine<T extends { id: string; name?: string }>(list: T[], ref: string): { hit?: T; problem?: string } {
  const r = ref.trim();
  if (!r) return {};
  const one = (xs: T[]) =>
    xs.length === 1 ? { hit: xs[0] } : xs.length > 1 ? { problem: `"${r}" names ${xs.length} machines — use its id: ${xs.map((h) => `${h.id} (${h.name})`).join(', ')}` } : undefined;
  return one(list.filter((h) => h.id === r))
    ?? one(list.filter((h) => h.name === r))
    ?? one(list.filter((h) => String(h.name ?? '').toLowerCase() === r.toLowerCase()))
    ?? {};
}

async function resolveAgent(ctx: Ctx, ref: string): Promise<any> {
  const { hit, problem } = matchAgent(await agents(ctx), ref);
  return hit ?? fail(problem!);
}

/** A task by id, name, or id prefix (4+). */
export function matchTask<T extends { id: string; name?: string }>(list: T[], ref: string): { hit?: T; problem?: string } {
  const r = ref.trim();
  const exact = list.filter((t) => t.id === r || t.name === r);
  if (exact.length === 1) return { hit: exact[0] };
  if (exact.length > 1) return { problem: `"${r}" matches more than one task — use its id` };
  const loose = list.filter((t) => (t.name ?? '').toLowerCase() === r.toLowerCase() || (r.length >= 4 && t.id.startsWith(r)));
  if (loose.length === 1) return { hit: loose[0] };
  if (loose.length > 1) return { problem: `"${r}" matches more than one task — use its id` };
  return { problem: `no task matches "${r}" — see: hatchabot tasks <agent>` };
}

/**
 * The AI source an agent should get: the one named, else your ⭐ default. A
 * name two sources share is refused with their ids, not resolved to the first
 * (that could be another account's, or another model).
 */
export function pickProfile<T extends { id: string; name: string; defaultSource?: boolean; mine?: boolean }>(profiles: T[], ref?: string): { hit?: T; problem?: string } {
  if (ref) {
    const byId = profiles.find((p) => p.id === ref);
    if (byId) return { hit: byId };
    const named = profiles.filter((p) => p.name.toLowerCase() === ref.toLowerCase());
    if (named.length > 1) return { problem: `"${ref}" names ${named.length} AI sources — use its id: ${named.map((p) => p.id).join(', ')}` };
    return named[0] ? { hit: named[0] } : { problem: `no AI source "${ref}" — see: hatchabot sources` };
  }
  // Not simply the first: that could be a local model nobody meant, or another
  // account's shared source. The app picks the ⭐ default; so does the CLI.
  const hit = profiles.find((p) => p.defaultSource) ?? profiles.find((p) => p.mine !== false) ?? profiles[0];
  return hit ? { hit } : { problem: 'no AI source — set one up first (web ⚙ Settings → AI)' };
}

/** Durations as people type them: 90s, 15m, 2h, 1d (bare number = minutes) → minutes. */
export function durationMinutes(v: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/i.exec(v.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = (m[2] ?? 'm').toLowerCase();
  return unit === 's' ? n / 60 : unit === 'h' ? n * 60 : unit === 'd' ? n * 1440 : n;
}

const ago = (iso?: string) => {
  if (!iso) return '-';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

/** Interactive sign-in for identity mode; stores the refresh token 0600. */
async function doLogin(url: string, server: IdentityConfig, flags: Map<string, string>): Promise<void> {
  // A server chosen for this sign-in (--url B, or HATCHABOT_URL=B) is saved
  // with its credential, in one write: the token alone, beside server A's
  // saved URL, went to A on every later command (night review, 2026-09-28;
  // HB-0539 for HATCHABOT_URL).
  const urlChosen = flags.has('url') || !!process.env.HATCHABOT_URL;
  // One way of signing in at a time. A saved access token is used before a
  // refresh token, so an email sign-in beside an old token went on acting as
  // the old account (HB-0541). A key the pre-rename file still holds is
  // saved empty rather than left out, or the old value would show through.
  const legacy = readConfigFile(legacyConfigPath());
  const save = (key: string, value: string, replaces: string) => writeConfigValues({
    [key]: value,
    [replaces]: replaces in legacy ? '' : null,
    ...(urlChosen ? { HATCHABOT_URL: url } : {}),
  });

  // An access token minted by the app. The only path that works for accounts
  // with no password — i.e. anyone who signed in with Google. Not echoed: a
  // pasted token is a credential (night review).
  if (flags.has('token') || !flags.has('email')) {
    const token =
      flags.get('token') ||
      (await askSecret(
        `Open ${url} → ⚙ Settings → Security → New token, then paste it here.\nToken (hidden): `,
      )).trim();
    if (!token) fail('no token given');
    if (!token.startsWith('hatchabot_') && !token.startsWith('agentclaw_')) fail('that does not look like a Hatchabot token');
    const res = await installRequest(`${url}/v1/agents`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) fail(`that token was rejected (${res.status})`);
    save('HATCHABOT_TOKEN', token, 'HATCHABOT_REFRESH_TOKEN');
    console.log(`signed in. Token saved to ${configPath()} (chmod 600)`);
    if (process.env.HATCHABOT_TOKEN && process.env.HATCHABOT_TOKEN.trim() !== token) envTokenNote();
    return;
  }

  if (server.authMode === 'accounts') {
    fail('this server signs the command line in with a token, not an email and password — run: hatchabot login\n  (open the app → ⚙ Settings → Security → New token, then paste it)');
  }
  if (server.authMode !== 'identity') {
    fail('this server uses a shared password — set HATCHABOT_PASSWORD instead (no login needed)');
  }
  const apiKey = server.identity?.apiKey ?? fail('server did not advertise an identity API key');
  const { createInterface } = await import('node:readline');
  const ask = (q: string): Promise<string> => {
    process.stderr.write(q);
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
    // Closed stdin answers "" (and fails below), never a silent exit 0.
    return new Promise((r) => { let got = false; rl.once('line', (l) => { got = true; rl.close(); r(l.trim()); }); rl.once('close', () => { if (!got) r(''); }); });
  };
  const email = flags.get('email') || (await ask('Email: ')) || fail('no email given');
  const password = await askSecret('Password: ');
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  const data = (await res.json()) as any;
  if (!res.ok) fail(`sign-in failed: ${data?.error?.message ?? res.status}`);
  save('HATCHABOT_REFRESH_TOKEN', data.refreshToken, 'HATCHABOT_TOKEN');
  console.log(`signed in as ${data.email}`);
  console.log(`refresh token saved to ${configPath()} (chmod 600)`);
  if (process.env.HATCHABOT_TOKEN) envTokenNote();
}

/** A token in the environment is used before a saved sign-in (main), so a new one would not count. */
function envTokenNote(): void {
  console.error('note: HATCHABOT_TOKEN is set in your environment, and it is used before this sign-in — unset it.');
}

/** And of the Google accounts it came with that are not attached to it here (HB-2135). */
export function googleToAttachLines(a: { googleToAttach?: string[] } | undefined): string[] {
  const waiting = a?.googleToAttach ?? [];
  if (!waiting.length) return [];
  const one = waiting.length === 1;
  return [`its Google account${one ? '' : 's'} ${waiting.join(', ')} ${one ? 'is' : 'are'} not attached to it here: in the web app, connect ${one ? 'it' : 'each'} under Settings → Connections if it is not yet, then attach it on the agent's Data tab (Connections)`];
}

/**
 * What `restore` and `import` say of the folders of this machine a full copy
 * asked for (the agent's `foldersAsked`, HB-1999): an import gives it none,
 * so each is named with the access asked and how to add it (read-only first;
 * one at its own path is added on its Data tab, which keeps that path).
 */
export function foldersAskedLines(a: { id?: string; name?: string; foldersAsked?: Array<{ path: string; access: string; atHostPath?: boolean }> } | undefined): string[] {
  const asked = a?.foldersAsked ?? [];
  if (!asked.length) return [];
  // The copy wrote the agent's name and its paths: the command names the agent
  // by its id and quotes the path for a shell, so pasting it runs nothing else,
  // and a path with a newline or a quote in it is shown written out.
  const shown = (p: string) => (/[\u0000-\u001f\u007f"]/.test(p) ? JSON.stringify(p) : p);
  return [
    `its copy asked for ${asked.length === 1 ? 'a folder' : `${asked.length} folders`} of this machine, given to it only once you add ${asked.length === 1 ? 'it' : 'them'}:`,
    ...asked.flatMap((f) => f.atHostPath
      ? [`  ${shown(f.path)} (it asked for ${f.access === 'rw' ? 'read and write' : 'read-only'}): at its own path, so add it on its Data tab in the web app`]
      : [
        `  ${shown(f.path)} (it asked for ${f.access === 'rw' ? 'read and write; add --rw to the command to let it write' : 'read-only'}):`,
        `    hatchabot folders ${shellQuote(a?.id ?? '')} add ${shellQuote(f.path)}`,
      ]),
  ];
}

/**
 * The `folders`/`data` command, extracted from main()'s switch so it can be
 * unit-tested with a fake API — its rm branch (legacy sharedPaths vs a real
 * data source) is real logic that would otherwise fail silently.
 */
export interface FoldersIo {
  /** Ask y/N before a removal (absent in tests). */
  confirm?: (q: string) => Promise<void>;
  resolveAgent: (ref: string) => Promise<any>;
  jsonPost: (path: string, body: unknown, method?: string) => Promise<{ json: () => Promise<any> }>;
  apiDelete: (path: string) => Promise<unknown>;
  log: (msg: string) => void;
  fail: (msg: string) => never;
  resolvePath: (raw: string) => string;
}

export async function runFolders(
  io: FoldersIo,
  rest: string[],
  flags: { has(k: string): boolean },
): Promise<void> {
  const usage = 'usage: hatchabot folders <agent> [add <path> [--rw] | add-repo <git-url> [--rw | --public] | rm <name>]';
  const a = await io.resolveAgent(rest[0] ?? io.fail(usage));
  const sub = rest[1];
  const confirm = async (q: string) => { if (io.confirm && !flags.has('yes')) await io.confirm(q); };

  // Back-compat: --none still clears the legacy read-only folder list.
  if (flags.has('none')) {
    await io.jsonPost(`/v1/agents/${a.id}`, { sharedPaths: [] }, 'PATCH');
    io.log(`"${a.name}" no longer reads any legacy host folder (on its next rebuild).`);
    return;
  }

  if (sub === 'add') {
    const raw = rest[2] ?? io.fail('usage: hatchabot folders <agent> add <path> [--rw]');
    const p = io.resolvePath(raw);
    const access = flags.has('rw') ? 'rw' : 'ro';
    await io.jsonPost(`/v1/agents/${a.id}/data-sources`, { kind: 'folder', access, path: p });
    io.log(`added ${access} folder ${p}  →  /data/${p.split('/').pop()} for "${a.name}".`);
    io.log('Takes effect on the next rebuild: hatchabot rebuild ' + JSON.stringify(a.name));
    return;
  }
  if (sub === 'add-repo') {
    const url = rest[2] ?? io.fail('usage: hatchabot folders <agent> add-repo <git-url> [--rw | --public]');
    const isPublic = flags.has('public');
    if (isPublic && flags.has('rw')) io.fail('a public repo is cloned without credentials, so it can only be read-only — drop --rw, or add it with a deploy key (no --public)');
    const access = flags.has('rw') ? 'rw' : 'ro';
    const up: any = await (await io.jsonPost(`/v1/agents/${a.id}/data-sources`, { kind: 'git', access, repoUrl: url, ...(isPublic ? { public: true } : {}) })).json();
    const src = (up.dataSources ?? []).filter((d: any) => d.kind === 'git').slice(-1)[0];
    io.log(`added ${isPublic ? 'public read-only' : access} git repo  →  /data/${src?.mountName ?? '?'} for "${a.name}".`);
    if (isPublic) io.log(up.state === 'RUNNING' ? 'No deploy key needed. Its page shows a warning until it is downloaded.' : 'No deploy key needed — it is cloned on the next rebuild.');
    if (src?.pubKey) {
      io.log(`\nAdd this deploy key to the repo${access === 'rw' ? ' (tick "Allow write access")' : ''}, then rebuild:`);
      io.log(src.pubKey);
    }
    return;
  }
  if (sub === 'rm') {
    const ref = rest[2] ?? io.fail('usage: hatchabot folders <agent> rm <name>');
    const src = (a.dataSources ?? []).find((d: any) => d.mountName === ref || d.id === ref);
    if (!src) io.fail(`no data source named "${ref}" on "${a.name}" — see: hatchabot folders ${JSON.stringify(a.name)}`);
    await confirm(`Stop sharing /data/${src.mountName} with "${a.name}"?`);
    if (src.legacy) {
      // Only this path, as the page sends it: the whole list sent back had the
      // folders that stay checked again, and one that no longer passed stopped
      // this removal (HB-0044).
      await io.jsonPost(`/v1/agents/${a.id}`, { removeSharedPath: src.hostPath }, 'PATCH');
    } else {
      await io.apiDelete(`/v1/agents/${a.id}/data-sources/${src.id}`);
    }
    io.log(`removed /data/${src.mountName} from "${a.name}" — rebuild to apply.`);
    return;
  }
  if (sub) io.fail(`unknown subcommand "${sub}" — ${usage}`);

  // List: one unified view of everything the agent can access (legacy read-only
  // folders + folder/git data sources), matching the web UI.
  const sources: any[] = a.dataSources ?? [];
  if (!sources.length) {
    io.log(`"${a.name}" has no data sources.`);
    return;
  }
  io.log(`"${a.name}" data sources:`);
  for (const d of sources) {
    const where = d.kind === 'git' ? d.repoUrl : d.hostPath;
    const tag = `${d.access} ${d.kind}`.padEnd(11);
    const mount = where ? `${String(d.mountName).padEnd(16)} ${where}` : d.mountName;
    io.log(`  ${tag} ${mount}${d.legacy ? '   (legacy)' : ''}${d.atBuild === 'gone' ? '   (not there when it was last built: put it back, then rebuild)' : d.atBuild === 'runner' ? '   (not mounted: it runs on another machine)' : d.atBuild === 'empty' ? '   (empty and owned by root when it was last built)' : ''}`);
  }
}

function fmtTok(n: unknown): string {
  const v = Number(n) || 0;
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(0) + 'K';
  return String(v);
}

/** A dollar amount, cents-aware for small figures: $0.05, $1.2, $47. */
function fmtUsd(n: number): string {
  if (n < 10) return '$' + n.toFixed(2);
  if (n < 100) return '$' + n.toFixed(1);
  return '$' + Math.round(n);
}

/** A cost range as one cell — collapses to a single figure when the bounds
 *  round the same, appends "+" when some tokens went unpriced. */
function fmtCostRange(c: { low: number; high: number; partial?: boolean }): string {
  const lo = fmtUsd(c.low);
  const hi = fmtUsd(c.high);
  const body = lo === hi ? lo : `${lo}–${hi}`;
  return body + (c.partial ? '+' : '');
}

/** `hatchabot health <agent>` output — the gateway probe plus when its AI source last answered, mirroring ❤️ Health. */
/**
 * Render the consolidated bot census as aligned, numbered lines. Pure so the
 * column alignment and the ⇄ "same bot elsewhere" markers are testable. `hosts`
 * is the `/v1/bots` response's host list.
 */
export function fmtBots(hosts: any[], live: boolean): string[] {
  const out: string[] = [];
  const order: Record<string, number> = { 'in-use': 0, reclaimable: 1, dead: 2 };
  // Size the username column to the widest bot across every host.
  const allBots = hosts.flatMap((h: any) => (h.error ? [] : h.bots));
  const uw = Math.max(10, ...allBots.map((b: any) => `@${b.username ?? '?'}`.length));

  // Same handle in more than one place = a bot that moved between agents/hosts.
  const places = new Map<string, Array<{ host: string; agent: string; state: string }>>();
  for (const h of hosts) {
    if (h.error) continue;
    for (const b of h.bots) {
      if (!b.username) continue;
      const at = { host: h.host, agent: b.agentName ?? b.source, state: b.state ?? '?' };
      (places.get(b.username) ?? places.set(b.username, []).get(b.username)!).push(at);
    }
  }
  const movedCount = [...places.values()].filter((v) => v.length > 1).length;

  let idx = 0;
  let reclaim = 0;
  let dead = 0;
  for (const h of hosts) {
    out.push(`\n${h.host}${h.error ? `  — ${h.error}` : ''}`);
    if (h.error) continue;
    if (!h.bots.length) out.push('  (no Telegram bots)');
    for (const b of [...h.bots].sort((x, y) => (order[x.cls] ?? 9) - (order[y.cls] ?? 9))) {
      if (b.cls === 'reclaimable') reclaim++;
      if (b.cls === 'dead') dead++;
      const tag = b.cls === 'in-use' ? 'in use' : b.cls === 'dead' ? 'DEAD' : 'reclaimable';
      const live_ = live
        ? (b.valid === false ? 'invalid' : 'valid') +
          (b.polling && b.polling !== 'unknown' ? `,${b.polling === 'busy' ? 'polled' : 'idle'}` : '')
        : '';
      const who = b.source === 'pool' ? 'pool bot (unleased)' : `${b.agentName} [${b.asleep ? 'asleep' : b.state}]`;
      const others = (places.get(b.username) ?? []).filter(
        (o) => !(o.host === h.host && o.agent === (b.agentName ?? b.source)),
      );
      const moved = others.length
        ? `  ⇄ also ${others.map((o) => `${o.host}:${o.agent}[${o.state}]`).join(', ')}`
        : '';
      const uname = `@${b.username ?? '?'}`.padEnd(uw);
      const n = `${String(++idx)}.`.padStart(4);
      out.push(`${n} ${uname}  ${tag.padEnd(11)}${live ? `  ${live_.padEnd(13)}` : '  '}${who}${moved}`);
    }
  }
  out.push(`\n${idx} line(s) · ${reclaim} reclaimable · ${dead} dead${movedCount ? ` · ${movedCount} bot(s) shared across agents/hosts (⇄)` : ''}`);
  out.push(`Telegram won't list your bots — open @BotFather → /mybots and /deletebot any not shown above.`);
  out.push(`Not counted here: OpenClaw's own bots — check with:  openclaw config get channels.telegram.accounts`);
  return out;
}

export function fmtHealth(name: string, h: any): string {
  const label =
    { healthy: 'responding', degraded: 'degraded', unreachable: 'not answering' }[
      h.status as string
    ] ?? String(h.status);
  const lines = [`${name}: ${label}`];
  if (h.reachable && h.telegram) {
    const t = h.telegram;
    lines.push(`  telegram: ${t.connected ? 'connected' : `disconnected${t.lastError ? ` (${t.lastError})` : ''}`}`);
  }
  // Discord and Slack degrade it too; said, or "degraded" had no reason (regression audit, 2026-10-22).
  for (const k of h.reachable && Array.isArray(h.disconnected) ? h.disconnected : []) lines.push(`  ${k}: disconnected`);
  if (h.eventLoop?.degraded) {
    lines.push(`  event loop: degraded${h.eventLoop.reasons?.length ? ' — ' + h.eventLoop.reasons.join(', ') : ''}`);
  }
  if (h.pluginErrors?.length) lines.push(`  plugin errors: ${h.pluginErrors.join(', ')}`);
  // The gateway answering is not its AI source answering (2026-09-30).
  const src = h.aiSource;
  if (src) {
    const named = src.name ? ` (${src.name})` : '';
    if (src.refusingSince) lines.push(`  AI source: ${src.refusal === 'refused' ? 'refused (rate-limited)' : 'failed'} since ${src.refusingSince}${src.lastAnsweredAt ? `; last answered ${src.lastAnsweredAt}` : ''}${named}`);
    else if (src.lastAnsweredAt) lines.push(`  AI source: last answered ${src.lastAnsweredAt}${named}`);
    else lines.push(`  AI source: no answer seen yet${named}`);
  }
  return lines.join('\n');
}

/** `hatchabot usage <agent>` output — tokens by model, mirroring 📊 Usage. */
export function fmtUsage(name: string, u: any): string {
  if (!u.sessions) return `${name}: no sessions yet`;
  const lines = [`${name}: ${fmtTok(u.totalTokens)} tokens · ${u.sessions} session${u.sessions > 1 ? 's' : ''}`];
  for (const m of u.byModel ?? []) lines.push(`  ${String(m.model).padEnd(24)} ${fmtTok(m.tokens)}`);
  return lines.join('\n');
}

/** One agent's cost cell for the fleet table: a range for API-keyed agents,
 *  else the reason it has no per-token cost. */
function usageCostCell(a: any): string {
  if (a.billing === 'local') return 'local';
  if (a.billing === 'included') return 'incl.';
  return a.cost ? fmtCostRange(a.cost) : a.unpriced ? 'no price' : '—';
}

/**
 * A budget's switch to a cheaper model does not travel with a download or a
 * move: the copy carries its owner's model, and no budget holds it there
 * (the list's budgetSwitch, HB-1299). The note that says so, or ''.
 */
export function budgetSwitchNote(a: { budgetSwitch?: { to: string; own?: string; scope?: string } }): string {
  const sw = a.budgetSwitch;
  if (!sw) return '';
  const bare = (m: string) => String(m).replace(/^.*\//, '');
  const runs = sw.own ? `your own model (${bare(sw.own)}) if the AI source there offers it, else its default,` : 'the default model of its AI source there';
  return `note: ${sw.scope === 'machine' ? "this Hatchabot's budget" : 'its budget'} had switched it to ${bare(sw.to)}; on the other machine it runs on ${runs} until you set a budget on that machine.`;
}

/** `hatchabot usage` (no agent) — running agents ranked by tokens, with an
 *  estimated API cost range (est. — OpenClaw reports combined in+out tokens).
 *  Lifetime totals, billed by the source each agent runs now: one whose total
 *  includes time on an earlier source is marked (HB-1272). */
export function fmtFleetUsage(f: any): string {
  const agents: any[] = f.agents ?? [];
  if (!agents.length) {
    return f.skipped ? `No running agents to measure (${f.skipped} stopped — usage is live-only).` : 'No agents yet.';
  }
  const nw = Math.max(5, ...agents.map((a) => String(a.name).length));
  const cells = agents.map((a) => usageCostCell(a) + (a.earlierSource ? '*' : ''));
  const cw = Math.max(4, ...cells.map((c) => c.length), f.cost ? fmtCostRange(f.cost).length : 0);
  const lines = agents.map((a, i) => {
    const top = a.byModel?.[0]?.model ? `  ${a.byModel[0].model}${a.byModel.length > 1 ? ` +${a.byModel.length - 1}` : ''}` : '';
    return `  ${String(a.name).padEnd(nw)}  ${fmtTok(a.totalTokens).padStart(6)}  ${cells[i]!.padStart(cw)}  ${String(a.sessions).padStart(3)} sess${top}`;
  });
  const totalCost = f.cost ? fmtCostRange(f.cost) : '—';
  lines.push(`  ${'—'.repeat(nw)}  ${fmtTok(f.totalTokens).padStart(6)}  ${totalCost.padStart(cw)}  ${String(f.totalSessions).padStart(3)} sess  (${f.counted} running${f.skipped ? `, ${f.skipped} not counted — live-only` : ''})`);
  if (f.cost) lines.push(`  est. API cost across ${f.cost.agents} API-keyed agent${f.cost.agents > 1 ? 's' : ''}: ${totalCost} — by the source each agent runs now; a range runs from every token as fresh input (an estimate: cached input costs less) to every token as output; subscription & local agents cost $0.`);
  else lines.push('  billed by the source each agent runs now; subscription & local agents cost $0.');
  if (agents.some((a) => a.earlierSource)) lines.push('  * its total includes time on an earlier AI source, billed here as the one it runs now.');
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  // Alone it asks for this program's own release; `upgrade-image --version <X>` takes a value.
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === 'version')) {
    const { runningRelease, runningWords } = await import('./config/releaseCommands.js');
    console.log(`hatchabot ${runningWords(runningRelease(repoDir()))}`);
    return;
  }
  const { flags, positional } = parseArgs(argv);
  const [cmd, ...rest] = positional;
  const devDir = process.env.HATCHABOT_DEV_DIR ?? configDefaults().HATCHABOT_DEV_DIR;
  if (!cmd || cmd === 'help' || flags.has('help')) {
    console.log(USAGE + (devDir ? MAINTAINER_USAGE : ''));
    return;
  }

  const own = Object.hasOwn(SCRIPT_COMMANDS, cmd) ? SCRIPT_COMMANDS[cmd] : undefined;
  const foreign = own && [...flags.keys()].find((f) => f !== 'yes' && !own.includes(f));
  if (foreign) fail(`hatchabot ${cmd} has no option --${foreign}: nothing was done. hatchabot help lists what it takes.`);

  // Where the channels point and what is installed here, for anyone. The development machine's
  // `channels` is its own script: it marks the dev tags that are not published yet.
  if (cmd === 'versions' || (cmd === 'channels' && (!devDir || flags.has('json')))) {
    const { showChannels, showVersions } = await import('./config/releaseCommands.js');
    if (cmd === 'versions') { showVersions(repoDir(), flags.has('json')); return; }
    if (rest.length && (rest.length > 1 || rest[0] !== 'all')) fail(`hatchabot channels takes "all" or nothing, not "${rest.join(' ')}"`);
    if (!showChannels(repoDir(), { all: rest[0] === 'all', json: flags.has('json') })) process.exitCode = 1;
    return;
  }

  // Release commands for the machine Hatchabot is DEVELOPED on: HATCHABOT_DEV_DIR
  // names the development checkout (the scripts, your push rights). Anywhere else
  // they do not exist — nobody else publishes releases, and `upgrade` is their verb.
  if (cmd === 'deploy' || cmd === 'promote' || cmd === 'channels' || cmd === 'release') {
    if (!devDir) fail(`"${cmd}" is for the machine Hatchabot is developed on. To update this machine: hatchabot upgrade`);
    const git = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const { spawnSync } = await import('node:child_process');
    let argv: string[];
    if (cmd === 'release') {
      // Tagged in the dev repo; the publisher publishes it and GitHub's release workflow builds it
      // (scripts/release.sh, docs/releasing.md). --draft-only is passed on for release.sh to say it is gone;
      // --publisher-copy-matches goes on past a publish.toml changed since the last release (HB-1492).
      const version = rest[0] ?? fail('say which version: hatchabot release X.Y.Z');
      argv = [join(devDir, 'scripts', 'release.sh'), version, ...(['draft-only', 'publisher-copy-matches'] as const).filter((f) => flags.has(f)).map((f) => `--${f}`)];
    } else if (cmd === 'deploy') {
      // The newest release the public repo has (a dev tag may still be waiting for the publisher).
      const remotes = git(devDir, 'remote').split('\n');
      const from = remotes.includes('public') ? 'public' : 'origin';
      const published = git(devDir, 'ls-remote', '--tags', from, 'refs/tags/v[0-9]*').split('\n')
        .map((l) => /refs\/tags\/(v[^^]+)$/.exec(l)?.[1]).filter((t): t is string => Boolean(t) && !/-(rc|beta|alpha)/.test(t!))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      const tag = rest[0] ?? published[0];
      argv = [join(devDir, 'scripts', 'deploy-release.sh'), tag ?? fail('no release tags')];
    } else if (cmd === 'promote') {
      // Default: what this machine runs — you promote what you have been running. The two words go in either order, as house has them the other way round.
      const channel = rest.find((w) => w === 'stable' || w === 'beta');
      let tag = rest.find((w) => w !== channel);
      if (rest.length > (channel ? 1 : 0) + (tag ? 1 : 0)) fail(`hatchabot promote takes a release and stable or beta, not "${rest.join(' ')}": nothing was done`);
      const why = flags.get('reason')?.replace(/\s+/g, ' ').trim();
      if (why !== undefined && !flags.has('back')) fail('--reason says why a channel goes back: it goes with --back. Nothing was done.');
      if (why === '') fail('--reason needs words: why the channel goes back. Nothing was done.');
      if (!existsSync(devDir)) fail(`HATCHABOT_DEV_DIR names ${devDir}, which is not there: it is the development checkout, where a channel is moved`);
      if (!tag) { try { tag = git(repoDir(), 'describe', '--tags', '--exact-match'); } catch { fail('this machine is not on a release — say which: hatchabot promote vX.Y.Z'); } }
      // The shared command moves it; scripts/promote-hook.sh, which it runs, asks what a release here needs (HB-2249).
      const r = spawnSync('house', ['promote', channel ?? 'stable', tag!, ...(['back', 'dry-run'] as const).filter((f) => flags.has(f)).map((f) => `--${f}`),
        ...(why ? ['--trailer', `Rollback-Reason: ${why}`] : [])], { cwd: devDir, stdio: 'inherit' });
      if (r.error) fail(`could not run the house command, which moves a channel (docs/releasing.md, "Channels"): ${r.error.message}`);
      if (r.status) console.error(`A house command shown above is run in ${devDir}. Here, a move back is: hatchabot promote ${tag} ${channel ?? 'stable'} --back --reason "<why>"`);
      process.exitCode = r.status ?? 1;
      return;
    } else {
      argv = [join(devDir, 'scripts', 'channels.sh'), ...rest];
    }
    const r = spawnSync('bash', argv, { stdio: 'inherit' });
    process.exitCode = r.status ?? 1;
    return;
  }

  const defaults = configDefaults();
  const url = (
    flags.get('url') ?? process.env.HATCHABOT_URL ?? defaults.HATCHABOT_URL ?? 'http://localhost:8080'
  ).replace(/\/$/, '');
  const password =
    flags.get('password') ?? process.env.HATCHABOT_PASSWORD ?? defaults.HATCHABOT_PASSWORD ?? '';

  // Diagnostics must work when the control plane is down — no handshake, no login.
  /**
   * Accounts-mode recovery, run ON the machine. Deliberately NOT an API call:
   * the point is to get back in when nobody can sign in — a forgotten host
   * owner password is otherwise an unrecoverable lockout, since there is no
   * email to send a reset to. Write access to the database IS the proof of
   * ownership here, the same trust as editing HATCHABOT_PASSWORD in .env.
   */
  if (cmd === 'accounts' || cmd === 'account') {
    process.chdir(repoDir());
    const sub = rest[0] ?? 'list';
    const { Store } = await import('./store/store.js');
    const { default: Database } = await import('better-sqlite3');
    const { defaultDbPath } = await import('./envCompat.js');
    // The checkout's .env says where the data lives (a production install keeps
    // it outside the checkout); without reading it, this found no database there.
    const { envMap, serviceUrl } = await import('./doctor.js');
    const dotenv = envMap('.env');
    const dbPath = process.env.HATCHABOT_DB ?? dotenv.HATCHABOT_DB ?? defaultDbPath();
    if (!existsSync(dbPath)) {
      console.error(`No database at ${dbPath}. Is this the Hatchabot checkout?`);
      process.exitCode = 1;
      return;
    }
    const { offlineAdoptionLock } = await import('./store/instanceLock.js');
    using instanceLock = (sub === 'create' || sub === 'add') && flags.has('host-owner') ? offlineAdoptionLock(dbPath) : undefined;
    const store = new Store(new Database(dbPath), undefined, { instanceLock });
    const rows = store.listLocalAccounts();
    if (sub === 'list') {
      if (!rows.length) {
        console.log('No local accounts. Either this install is not in accounts mode');
        console.log('(HATCHABOT_AUTH=accounts in .env), or nobody has created the first one yet —');
        console.log('open the app and it offers to.');
        return;
      }
      for (const a of rows) {
        const agents = store.listAgents(a.id).filter((x) => x.state !== 'DELETED').length;
        console.log(`${a.username}${store.isMachineOwner(a.id) ? '  (host owner)' : ''}${a.disabled ? '  [disabled]' : ''}  ${agents} agent${agents === 1 ? '' : 's'}`);
      }
      return;
    }
    if (sub === 'reset-password' || sub === 'reset') {
      const username = rest[1];
      // Typed at a hidden prompt when not given: an argument lands in shell history.
      const newPassword = rest[2] ?? flags.get('new-password') ?? (username ? await askSecret(`New password for ${username}: `) : '');
      if (!username || !newPassword) {
        console.error('Usage: hatchabot accounts reset-password <username>   (prompts for the password)');
        process.exitCode = 1;
        return;
      }
      const account = store.localAccountByUsername(username);
      if (!account) {
        console.error(`No account "${username}". Known: ${rows.map((r) => r.username).join(', ') || '(none)'}`);
        process.exitCode = 1;
        return;
      }
      const { hashPassword, passwordProblem } = await import('./api/signIn/accountsAuth.js');
      const problem = passwordProblem(newPassword);
      if (problem) { console.error(problem); process.exitCode = 1; return; }
      const { hash, salt } = await hashPassword(newPassword);
      store.setLocalAccountPassword(account.id, hash, salt);
      // Guesses at the old password do not refuse the new one (HB-2179).
      (await import('./api/signIn/auth.js')).clearFailures(account.username, undefined, store);
      // Its CLI tokens go too: a token minted from a stolen session outlived
      // every password reset (night review, 2026-09-28). Rehost tokens (a peer
      // machine's standing permission) and agents' own call tokens stay.
      let revoked = 0;
      for (const t of store.listCliTokens(account.id)) {
        if (t.scope === 'rehost') continue;
        if (store.revokeCliToken(account.id, t.id)) revoked++;
      }
      console.log(`Password reset for ${account.username}. Every session of that account is now signed out${revoked ? `, and its ${revoked} CLI token${revoked === 1 ? ' was' : 's were'} revoked (sign in again with hatchabot login)` : ''}.`);
      return;
    }
    if (sub === 'create' || sub === 'add') {
      // An account made from the machine itself — for a machine set up by a
      // program (a hosting provisioner) or by someone with no browser at hand.
      // Opening this database is the credential, as for reset-password. No
      // password is set here: the person chooses their own on a one-time link.
      const username = (rest[1] ?? '').trim();
      const owner = flags.has('host-owner');
      const { usernameProblem } = await import('./api/signIn/accountsAuth.js');
      const problem = username ? usernameProblem(username) : 'Usage: hatchabot accounts create <username> [--host-owner] [--cli-token [--token-days N]] [--json]';
      if (problem) { console.error(problem); process.exitCode = 1; return; }
      if (store.localAccountByUsername(username)) { console.error(`There is already an account "${username}".`); process.exitCode = 1; return; }
      if (owner && rows.some((r) => r.hostOwner)) {
        console.error('This installation already has its owner. Add other people without --host-owner.');
        process.exitCode = 1; return;
      }
      if (!owner && !rows.some((r) => r.hostOwner)) {
        console.error('Create the owner first: hatchabot accounts create <username> --host-owner');
        process.exitCode = 1; return;
      }
      const publicUrl = process.env.HATCHABOT_PUBLIC_URL || dotenv.HATCHABOT_PUBLIC_URL;
      const base = (publicUrl || serviceUrl(dotenv)).replace(/\/$/, '');
      // A scoped IPv6 address works for doctor's socket probe but browsers reject its URL.
      if (!URL.canParse(base)) {
        console.error('Set HATCHABOT_PUBLIC_URL to an address your browser can open, then create the account.');
        process.exitCode = 1; return;
      }
      const claimUrlNote = publicUrl ? undefined : 'This link opens only on this machine. Set HATCHABOT_PUBLIC_URL for a link to share.';
      const { randomBytes, randomUUID } = await import('node:crypto');
      const id = `acct-${randomUUID()}`;
      const code = randomBytes(16).toString('base64url');
      const expiresAt = new Date(Date.now() + 48 * 3600_000).toISOString();
      const days = Math.min(Math.max(Math.floor(Number(flags.get('token-days') ?? 1)) || 1, 1), 90);
      const { token, adoption } = store.transact(() => {
        if (owner && store.listLocalAccounts().some(a => a.hostOwner)) throw new Error('This installation already has its owner.');
        store.insertLocalAccount({ id, username, pwHash: '', pwSalt: '', hostOwner: owner, disabled: false, createdAt: new Date().toISOString() });
        const adoption = owner ? store.adoptLocalOwnerData(id) : undefined;
        store.recordAccount(id, username.includes('@') ? username : undefined);
        store.setLocalAccountClaim(id, code, expiresAt);
        return { adoption, token: flags.has('cli-token') ? store.createCliToken(id, 'command line', days) : undefined };
      });
      const link = `${base}/?claim=${code}`;
      const mode = process.env.HATCHABOT_AUTH ?? dotenv.HATCHABOT_AUTH ?? 'password';
      if (flags.has('json')) {
        console.log(JSON.stringify({ id, username, hostOwner: owner, claimUrl: link, claimUrlNote, claimExpiresAt: expiresAt,
          ...(adoption && { ...adoption, adoptionNotice: adoptionNotice(adoption) }),
          ...(token ? { cliToken: token.token, cliTokenExpiresAt: token.expiresAt } : {}), authMode: mode }));
      } else {
        console.log(`Created ${username}${owner ? ' (host owner)' : ''}. They choose a password here — once, within 48 hours:`);
        console.log(`  ${link}`);
        if (claimUrlNote) console.log(claimUrlNote);
        if (adoption) console.log(adoptionNotice(adoption));
        if (token) console.log(`CLI token (expires ${localTime(token.expiresAt).slice(0, 10)}):\n  ${token.token}`);
      }
      if (mode !== 'accounts') console.error(`note: this install signs in with "${mode}", so accounts are not used yet — set HATCHABOT_AUTH=accounts in .env and restart.`);
      return;
    }
    console.error(`Unknown: accounts ${sub}. Try: list | create <username> [--host-owner] | reset-password <username>`);
    process.exitCode = 1;
    return;
  }

  if (cmd === 'upgrade') {
    // A shell script, not TypeScript: it checks out a different release of the
    // very code this process is running from, then restarts the service.
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync('bash', [join(repoDir(), 'scripts', 'upgrade.sh'), ...rest.slice(0, 1), ...(flags.has('dry-run') ? ['--dry-run'] : [])], { stdio: 'inherit' });
    process.exitCode = r.status ?? 1;
    return;
  }

  if (cmd === 'doctor') {
    process.chdir(repoDir()); // .env, data/ and the scripts live in the checkout, wherever doctor was typed
    const { doctorReport, doctorTarget, envMap, gatherFacts, repairRuntimeImage } = await import('./doctor.js');
    // --url is asked; a saved or shell URL only when it is another machine's.
    // Else the listener this machine's .env describes, not the CLI's default
    // (HB-0549), nor a saved local address that a PORT change left behind.
    const env = envMap('.env');
    const repair = flags.get('repair-image');
    if (repair !== undefined) {
      if (!repairRuntimeImage(repair, env)) fail(`Could not restore and verify ${repair} on the service's Docker.`);
      return;
    }
    const target = await doctorTarget(flags.get('url'), process.env.HATCHABOT_URL ?? defaults.HATCHABOT_URL, env);
    const facts = await gatherFacts(target?.replace(/\/$/, ''), env);
    const lines = doctorReport(facts);
    if (flags.has('json')) {
      // For a program watching many installs (a hosting monitor): the verdict,
      // the same lines a person reads, and the raw facts behind them.
      const fails = lines.filter((l) => l.level === 'fail').length;
      console.log(JSON.stringify({
        ok: fails === 0,
        fails,
        warns: lines.filter((l) => l.level === 'warn').length,
        at: new Date().toISOString(),
        lines,
        facts,
      }));
      if (fails) process.exitCode = 1;
      return;
    }
    for (const l of lines) console.log(`${l.level === 'ok' ? '✓' : l.level === 'warn' ? '⚠' : '✗'} ${l.text}${l.fix ? `\n    → ${l.fix}` : ''}`);
    const fails = lines.filter((l) => l.level === 'fail').length, warns = lines.filter((l) => l.level === 'warn').length;
    console.log(fails ? `\n${fails} problem${fails === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}.` : `\nAll good${warns ? ` (${warns} warning${warns === 1 ? '' : 's'})` : ''}.`);
    if (fails) process.exitCode = 1;
    return;
  }

  const server = await serverConfig(url);
  if (cmd === 'login') {
    await doLogin(url, server, flags);
    return;
  }

  // A saved token belongs to the server it was minted on. Pointing the CLI at a
  // different one (--url, HATCHABOT_URL) used to send it anyway, and the answer
  // was a bare "auth required" that blamed the wrong thing.
  const savedUrl = (defaults.HATCHABOT_URL ?? '').replace(/\/$/, '');
  const tokenFromEnv = !!process.env.HATCHABOT_TOKEN;
  const savedToken = process.env.HATCHABOT_TOKEN ?? defaults.HATCHABOT_TOKEN;
  // Pointing at another server on purpose, with a password for it? That beats a
  // token saved for somewhere else — most saved configs carry a token and no
  // URL, so the mismatch can't always be detected from the config alone.
  const urlWasChosen = flags.has('url') || !!process.env.HATCHABOT_URL;
  const passwordWasChosen = flags.has('password') || !!process.env.HATCHABOT_PASSWORD;
  const preferPassword = urlWasChosen && passwordWasChosen && (!savedUrl || savedUrl !== url);
  const tokenFitsUrl = !preferPassword && (tokenFromEnv || !savedUrl || savedUrl === url);

  let ctx: Ctx;
  if (savedToken && preferPassword) {
    ctx = await login(url, password);
  } else if (savedToken && tokenFitsUrl) {
    ctx = { url, cookie: '', bearer: savedToken };
  } else if (savedToken) {
    fail(
      `the saved access token was minted for ${savedUrl}, but you asked for ${url}.\n` +
        `  Use a password for this one:  HATCHABOT_PASSWORD=… hatchabot --url ${url} …\n` +
        `  or sign in to it:             hatchabot login --url ${url}`,
    );
    throw new Error('unreachable');
  } else if (server.authMode === 'identity') {
    const refresh = process.env.HATCHABOT_REFRESH_TOKEN ?? defaults.HATCHABOT_REFRESH_TOKEN;
    const apiKey = server.identity?.apiKey;
    if (!refresh || !apiKey) fail('this server uses accounts — run: hatchabot login');
    ctx = { url, cookie: '', bearer: await idTokenFrom(refresh, apiKey) };
  } else if (server.authMode === 'accounts') {
    // Accounts have no shared password: a stale HATCHABOT_PASSWORD from an
    // older install (or a copied laptop) got a bare "login failed (401) — check
    // HATCHABOT_PASSWORD", which sent people looking for the wrong thing.
    fail('this server uses per-person accounts, not a shared password — sign in once with: hatchabot login\n  (open the app → ⚙ Settings → Security → New token, then paste it)');
  } else {
    ctx = await login(url, password);
  }

  const jsonInit = (body: unknown, method = 'POST'): RequestInit => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const jsonPost = (path: string, body: unknown, method = 'POST') => api(ctx, path, jsonInit(body, method));

  /** Destructive commands ask y/N unless --yes (-y, -f, --force): the app asks too (Chris, 2026-09-26). */
  const confirmOr = async (q: string): Promise<void> => {
    if (flags.has('yes')) return;
    const ok = await askLine(`${q} [y/N] `).catch(() => fail('not a terminal — pass --yes to skip the question'));
    if (!/^y(es)?$/i.test(ok.trim())) fail('nothing done');
  };
  const askLine = async (promptText: string): Promise<string> => {
    process.stderr.write(promptText);
    const { createInterface } = await import('node:readline');
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
    return new Promise((res, rej) => {
      let got = false;
      rl.once('line', (l) => { got = true; rl.close(); res(l.trim()); });
      // Non-interactive stdin closes without ever emitting a line. Without
      // this the command hangs forever holding a half-made agent.
      rl.once('close', () => { if (!got) rej(new Error('no input available — pass the value as a flag')); });
    });
  };

  const minutesFlag = (fallback: number): number => {
    const v = Number(flags.get('timeout') ?? fallback);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  // Bounded: an agent stuck provisioning used to hold the command forever,
  // which a script or a regression run can't tell from progress (CLI audit).
  // Thrown, not exited: a caller that made the agent cleans up first (HB-0543).
  /**
   * Whether the server says when a hand-over's step is answered: by its
   * /v1/config (HANDOVER_SAYS), not by timing.
   */
  const handoverSays = (server.handover ?? 0) >= HANDOVER_SAYS;
  /**
   * Until the agent runs, fails or waits on you. `handedOver`: the route's
   * answer to a bot hand-over. A server that says (handoverSays) shows no
   * step until setup takes the token up or turns it down, so a step seen
   * then is a refusal, however slow setup is. An older one (v2.177 and
   * before) shows its step until setup takes the token, and does not tell a
   * refusal apart: a step that stays STEP_GRACE_MS there is StepNotSaid.
   */
  const pollAgent = async (id: string, handedOver?: HandOverAnswer): Promise<any> => {
    const limit = minutesFlag(15);
    const deadline = Date.now() + limit * 60_000;
    if (handedOver) await new Promise((r) => setTimeout(r, 3000));
    let stepSince: number | undefined;
    let seen = 'setting up';
    for (;;) {
      // A look the server took and never answered ends with the wait (HB-1068).
      const a = (await pollJson(ctx, `/v1/agents/${id}`, deadline)) as any;
      if (a === undefined) throw new StillWaiting(seen, limit);
      seen = String(a.state);
      if (a.state === 'RUNNING' || a.state === 'FAILED') return a;
      if (!a.pendingAction) stepSince = undefined;
      else if (!handedOver || handedOver.stepAnswered || handoverSays) return a;
      else if (Date.now() - (stepSince ??= Date.now()) >= STEP_GRACE_MS) throw new StepNotSaid(id);
      if (Date.now() > deadline) throw new StillWaiting(String(a.state), limit);
      await new Promise((r) => setTimeout(r, 3000));
    }
  };
  /**
   * `--wait`: scripts need "stopped" / "running", not "requested" (CLI audit).
   * `answer`: a rebuild's, which names its operation. Ends at the state asked
   * for; a failed agent, one waiting on its owner, or the time run out exits 1.
   */
  const waitFor = async (a: { id: string; name: string }, want: 'RUNNING' | 'STOPPED', answer?: Response): Promise<void> => {
    const limit = minutesFlag(15);
    // One budget for the operation and the state check after it.
    const deadline = Date.now() + limit * 60_000;
    // A rebuild names its operation (#127): followed to its end, a rebuild
    // done before the first look counts too — watching for the agent to
    // leave RUNNING waited out the timeout on one (HB-0356).
    const started = answer && startedOperation(await answer.json().catch(() => null));
    if (started) await followOperation(ctx, started, new Map([...flags, ['timeout', String(limit)]]), a.name);
    else await new Promise((r) => setTimeout(r, 2000));
    // Without one (an older server), a rebuild of a running agent stays
    // RUNNING while it waits its turn and takes its checkpoint: "RUNNING" is
    // the answer only once it has been seen leaving (use-case audit, 2026-09-27).
    let left = !answer || !!started;
    let now: any;
    for (;;) {
      // A look that did not answer before the wait was over (HB-1068): the last state it saw, if any.
      const look = await pollJson(ctx, `/v1/agents/${a.id}`, deadline);
      if (look === undefined) fail(now ? `"${a.name}" is still ${now.state} after ${limit} min` : `"${a.name}" is not ${want} yet after ${limit} min (the server did not answer in time) — it goes on; check: hatchabot list`);
      now = look;
      if (!left && (now.state !== 'RUNNING' || now.busy)) left = true;
      if (left && now.state === want && !now.busy) { console.log(`"${a.name}" is ${want}.`); return; }
      // Busy, a retry may not have come to its turn yet: the failure is the last one's.
      if (now.state === 'FAILED' && !now.busy) fail(`"${a.name}" failed: ${now.stateReason ?? 'unknown'}`);
      if (now.state === 'PROVISIONING' && now.pendingAction && !now.busy) fail(`"${a.name}" is ${now.state} and waiting on you — see: hatchabot setup-log "${a.name}"`);
      if (Date.now() > deadline) fail(`"${a.name}" is still ${now.state} after ${limit} min`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  };
  /**
   * Posts a bot token (or the workspace's bot) and gives the route's answer;
   * {} when it is not JSON. "Telegram did not answer" (503, or a proxy's 502
   * or 504), or a connection refused or dropped, is sent again on its own a
   * few times (HANDOVER_RETRY_MS).
   */
  const handOver = async (id: string, body: Record<string, unknown>): Promise<HandOverAnswer> => {
    // A post that may have been taken: the agent is read. Its step answered
    // (or it runs, or failed), it was handed over. Still open on a server
    // that says, none was taken, and `err` stands. On an older one the step
    // shows until setup takes the token, so open says nothing; nor does a
    // read that failed: HandOverUnknown (HB-1277). `again`: `err` is a 409 to
    // a post sent again after no answer, which an earlier post that landed
    // brings: said so, not as a post with no answer (HB-1277 review). One
    // read was a snapshot: a post still being checked with Telegram could
    // take the bot after it, and the agent was removed with the token it held
    // (HB-1427). Still open on a server that says, it is read again once the
    // server's bound on a post (HANDOVER_POST_BOUND_MS) is out, counted from
    // the last post sent; on an older one it is looked at until STEP_GRACE_MS
    // from then, as pollAgent watches its step.
    const takenOrNot = async (err: unknown, again = false): Promise<HandOverAnswer> => {
      const said = again
        ? `an earlier hand-over of its bot may have gone through (sent again after no answer, it was refused: ${noAnswerWords(err)})`
        : `the hand-over of its bot may not have gone through (${noAnswerWords(err)})`;
      const read = async (): Promise<any> => {
        try { return await (await api(ctx, `/v1/agents/${id}`)).json(); }
        catch (e) {
          if ((e as { status?: unknown }).status === 404) throw new AgentGone(noAnswerWords(e));
          throw new HandOverUnknown(said, `it could not be read after that (${noAnswerWords(e)})`);
        }
      };
      const open = (a: any) => !!a?.pendingAction && a.state !== 'RUNNING' && a.state !== 'FAILED';
      const until = sentAt + (handoverSays ? HANDOVER_POST_BOUND_MS : STEP_GRACE_MS);
      let a = await read();
      if (open(a) && Date.now() < until) {
        console.error(`  waiting up to ${Math.ceil((until - Date.now()) / 1000)} s for the server to finish with the bot hand-over…`);
        while (open(a) && Date.now() < until) {
          await new Promise((r) => setTimeout(r, handoverSays ? until - Date.now() : Math.min(3000, until - Date.now())));
          a = await read();
        }
      }
      if (!open(a)) return handoverSays ? { stepAnswered: true } : {};
      if (handoverSays) throw err;
      throw new HandOverUnknown(said, 'it still asks for a bot token, which this server (v2.177 or before) shows until setup takes one');
    };
    // When the last post was sent: the bound above is counted from then.
    let sentAt = 0;
    const firstAt = Date.now();
    // The last post's failure, while it is sent again: it may have been taken.
    let unanswered: unknown;
    for (let attempt = 0; ; attempt++) {
      const lastSent = sentAt;
      sentAt = Date.now();
      try {
        return ((await (await jsonPost(`/v1/agents/${id}/channel-token`, body)).json().catch(() => ({}))) ?? {}) as HandOverAnswer;
      } catch (err) {
        // Sent again after no answer, and this one never left: the CLI
        // refused it (an install certificate it cannot use, HB-1974). The
        // earlier post may still have been taken, so the agent is read, as
        // after the last post with no answer: removed, the bot it may hold
        // went with it.
        if (attempt > 0 && pinRefused(err)) {
          sentAt = lastSent;
          return takenOrNot(unanswered);
        }
        // Sent again after no answer, and refused for the agent's state: the
        // first may have been taken. A server that says (handoverSays)
        // answers the same token 202 again, so the agent is read: a step
        // still open means the first never landed, and the 409 stands; one
        // answered, the agent is watched. A server of v2.177 or before
        // clears the step as it takes a token and does not know the same
        // token again: watched as after a hand-over to it (no stepAnswered).
        if (attempt > 0 && (err as { status?: number }).status === 409) {
          if (!handoverSays) return {};
          return takenOrNot(err, true);
        }
        const telegram = (err as { status?: number }).status === 503;
        const wait = HANDOVER_RETRY_MS[attempt]
          ?? (telegram && Date.now() - firstAt + HANDOVER_TELEGRAM_EVERY_MS <= HANDOVER_TELEGRAM_PATIENCE_MS ? HANDOVER_TELEGRAM_EVERY_MS : undefined);
        // The last post got no answer either: any of them may have been
        // taken, and removing the agent then took the bot offline (with
        // --reuse-bot the old account is off already), HB-1277.
        if (wait === undefined && noAnswer(err)) return takenOrNot(err);
        if (wait === undefined || !noAnswer(err)) throw err;
        unanswered = err;
        console.error(telegram ? `  Telegram isn't answering, still trying (again in ${wait / 1000} s)…` : `  ${noAnswerWords(err)} Trying again in ${wait / 1000} s…`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  };

  switch (cmd) {
    case 'reach': {
      const sub = rest[0] ?? 'status';
      const show = async (r: any): Promise<void> => {
        if (flags.has('json')) return console.log(JSON.stringify(r));
        console.log(r.recovered?.warning
          ? (r.listening === false ? 'The public listener is closed.' : 'Public cleanup is incomplete.')
          : r.on
          ? (r.serving ? `Public access: ON — ${r.url}\n  The sign-in page is reachable from the internet.` : r.listening === false ? 'Public access is configured on. The public listener is closed.' : `Public access: ON but REFUSED — a safeguard is off, so the public address answers 503.`)
          : 'Public access: off (private only).');
        for (const c of r.safeguards ?? []) console.log(`  ${c.ok ? '✓' : '✗'} ${c.letter}. ${c.title}${c.builtIn ? ' (built in)' : ''}${c.ok ? '' : ` — ${c.detail}`}${!c.ok && c.fix ? `\n      → ${c.fix}` : ''}`);
        for (const m of r.tailscale?.missing ?? []) console.log(`  ✗ Tailscale: ${m.what} ${m.fix}${m.link ? `\n      → ${m.link}` : ''}`);
        if (r.recovered?.rolledBack) console.log('  ! Turning public access on had begun and never finished: it has been turned back off.');
        if (r.recovered?.leftoverRemoved) console.log('  ! Tailscale Funnel pointed at the public port while public access was off: that entry has been removed.');
        if (r.recovered?.notice) console.log(`  ! ${r.recovered.notice}`);
        if (r.recovered?.warning) console.log(`  ! ${r.recovered.warning}`);
        else if (r.recovered?.funnelError) console.log(`  ! Tailscale kept a Funnel entry for the public port (${r.recovered.funnelError}). Run: ${r.recovered.command}`);
        console.log(r.guestsWithoutSecondFactor
          ? '  Second factor: required of everyone with a password, EXCEPT chat-only guests (your choice: hatchabot reach guests off).'
          : '  Second factor: required of everyone who signs in with a password.');
        const none = (r.withoutSecondFactor ?? []).filter((p: any) => !(r.guestsWithoutSecondFactor && p.chatOnlyGuest));
        if (none.length) console.log(`  No second factor yet, so stopped at the public address: ${none.map((p: any) => p.name).join(', ')}.\n      → Send each a reset link (Settings → You → Accounts); they add one right after using it, or at the private address.`);
        if (r.on && r.serving && r.url) {
          const QR = (await import('qrcode')).default;
          console.log(`\n${await QR.toString(r.url, { type: 'terminal', small: true })}`);
        }
      };
      if (sub === 'status') { await show(await (await api(ctx, '/v1/public-access?preflight=1')).json()); return; }
      if (sub === 'off') {
        const r: any = await (await jsonPost('/v1/public-access/off', {})).json();
        console.log(r.warning ? `Public access is off here. ${r.warning}`
          : `Public access is off: the public address is gone, and Tailscale Funnel no longer points ${r.notice ? 'at Hatchabot' : 'here'}.`);
        if (r.notice) console.log(`  ! ${r.notice}`);
        return;
      }
      if (sub === 'on') {
        if (flags.has('invited-only')) await jsonPost('/v1/public-access/invited-only', { on: true });
        const before: any = await (await api(ctx, '/v1/public-access?preflight=1')).json();
        const off = (before.safeguards ?? []).filter((c: any) => !c.ok);
        if (off.length || before.tailscale?.missing?.length) {
          await show(before);
          fail(`not turned on: ${[...off.map((c: any) => c.title), ...(before.tailscale?.missing ?? []).map((m: any) => m.what)].join('; ')}`);
        }
        await confirmOr(`${before.confirmText ?? 'This makes your sign-in page reachable from the internet.'} Anyone can then try to sign in; the safeguards above are what stops them. Turn public access on?`);
        try {
          await show(await (await jsonPost('/v1/public-access/on', { confirm: true })).json());
        } catch (err) {
          const d = (err as { data?: any }).data ?? {};
          for (const c of d.failing ?? []) console.error(`  ✗ ${c.letter ?? ''}. ${c.title}: ${c.detail}${c.fix ? `\n      → ${c.fix}` : ''}`);
          for (const m of d.missing ?? []) console.error(`  ✗ Tailscale: ${m.what} ${m.fix}${m.link ? `\n      → ${m.link}` : ''}`);
          if (d.link) console.error(`      → ${d.link}`);
          if (d.notice) console.error(d.notice);
          if (d.warning) console.error(d.warning);
          else if (d.command) console.error(`      (the command was: ${d.command})`);
          fail((err as Error).message);
        }
        return;
      }
      if (sub === 'guests') {
        const want = rest[1];
        if (want !== 'on' && want !== 'off') fail('usage: hatchabot reach guests on|off');
        if (want === 'on') await confirmOr('This lets chat-only guests use the public address with their password alone. Anyone who learns, guesses or phishes a guest\'s password can then read and send in that guest\'s chats from the internet. Turn it on?');
        const r: any = await (await jsonPost('/v1/public-access/guests', { on: want === 'on', confirm: true })).json();
        console.log(r.guestsWithoutSecondFactor ? 'Chat-only guests may now use the public address without a second factor.' : 'Everyone who signs in with a password needs a second factor at the public address.');
        return;
      }
      fail('usage: hatchabot reach [status|on|off|guests on|off]');
      return;
    }
    case 'second-factor': {
      if (rest[0] !== 'reset' || !rest[1]) fail('usage: hatchabot second-factor reset <username>');
      await confirmOr(`Clear every second factor of "${rest[1]}"? If they have owner rights and public access is on, it pauses until they add one again.`);
      const reset = (body: object) => jsonPost(`/v1/second-factor/reset/${encodeURIComponent(rest[1]!)}`, body);
      // Your own factors: the server asks for your password as well as the session.
      const r: any = await (await reset({}).catch(async (err: unknown) => {
        if (!(err as { data?: { needsPassword?: boolean } }).data?.needsPassword) throw err;
        return reset({ current: await askSecret('Your password (clearing your own second factor needs it): ') });
      })).json();
      console.log(`${r.removed} second factor${r.removed === 1 ? '' : 's'} and backup codes removed for "${rest[1]}". Public access: ${r.publicAccess}.`);
      return;
    }
    case 'sources': {
      // Summary: which agents are on which AI source, and which models they run.
      const [profiles, list, usage] = await Promise.all([
        (await api(ctx, '/v1/ai-profiles')).json() as Promise<any[]>,
        (await api(ctx, '/v1/agents')).json() as Promise<any[]>,
        // Live spend and rate-limit state. Best-effort: an older server, or one
        // that hasn't sampled yet, simply has nothing to add.
        (async () => { try { return (await (await api(ctx, '/v1/ai-profiles/usage')).json()) as any; } catch { return { sources: [] }; } })(),
      ]);
      const usageOf = (id: string) => (usage?.sources ?? []).find((u: any) => u.id === id);
      const owned = list.filter((a) => !a.role || a.role === 'owner');
      const bySource = new Map<string, any[]>();
      for (const a of owned) (bySource.get(a.aiProfileId) ?? bySource.set(a.aiProfileId, []).get(a.aiProfileId)!).push(a);

      console.log('AI sources:');
      for (const p of profiles) {
        const n = (bySource.get(p.id) ?? []).length;
        const cred = p.kind === 'subscription'
          ? (p.credential === 'setup-token' ? 'subscription · setup-token' : 'subscription · machine-login')
          : p.kind === 'local' ? 'local' : `api key · ${p.vendor}`;
        const others = p.inUse?.others ?? 0;
        console.log(`  ${p.name}  [${cred}${p.shared ? ' · shared' : ''}]  ${n} agent${n === 1 ? '' : 's'}${others ? ` + ${others} on other accounts` : ''}  ${p.id}`);
        // The answer to "why has everything gone quiet?" belongs here, not
        // only in the web app.
        const u = usageOf(p.id);
        if (u && u.status !== 'idle') {
          const w5 = u.window5h ?? {}, w7 = u.window7d ?? {};
          const state = u.status === 'limited'
            ? `RATE-LIMITED since ${new Date(u.limitedSince ?? u.lastLimitAt).toLocaleString()}`
            : 'answering';
          console.log(`      ${state} · last 5 h: ${w5.requests ?? 0} requests${w5.limited ? `, ${w5.limited} refused` : ''} · last 7 d: ${w7.requests ?? 0} requests${w7.limited ? `, ${w7.limited} refused` : ''}`);
          const top = (u.topAgents ?? []).slice(0, 3).map((a: any) => `${a.name} ${a.requests}`).join(' · ');
          if (top) console.log(`      heaviest: ${top}`);
        }
      }
      const orphanIds = [...bySource.keys()].filter((id) => !profiles.some((p) => p.id === id));
      for (const id of orphanIds) console.log(`  (unknown source ${id.slice(0, 8)})  ${bySource.get(id)!.length} agents`);

      console.log('\nModels in use now:');
      const byModel = new Map<string, number>();
      for (const a of owned) byModel.set(a.model ?? '(none)', (byModel.get(a.model ?? '(none)') ?? 0) + 1);
      for (const [m, c] of [...byModel.entries()].sort((x, y) => y[1] - x[1])) console.log(`  ${String(c).padStart(3)}  ${m}`);
      const pending = owned.filter((a) => a.pendingModel && a.pendingModel !== a.model);
      if (pending.length) console.log(`  (${pending.length} will change on next rebuild)`);

      console.log('\nBy source:');
      for (const p of profiles) {
        const ags = bySource.get(p.id) ?? [];
        if (!ags.length) continue;
        console.log(`  ${p.name}:`);
        for (const a of ags.sort((x, y) => x.name.localeCompare(y.name))) {
          const pin = a.modelOverride ? ' (pinned)' : '';
          const soon = a.pendingModel && a.pendingModel !== a.model ? ` -> ${a.pendingModel} on rebuild` : '';
          console.log(`    - ${a.name}  ${a.model ?? '(no model)'}${pin}${soon}`);
        }
      }
      return;
    }
    case 'switch-source': {
      // Move agents onto one AI source in a single call. --to <id|name>,
      // optional --agents a,b,c (default: ALL of yours), --rebuild to apply now.
      const profiles: any[] = await (await api(ctx, '/v1/ai-profiles')).json() as any[];
      const want = flags.get('to')?.trim() || fail('usage: hatchabot switch-source --to <source id or name> [--agents a,b] [--rebuild]');
      // The --profile rule: a name two sources share is refused with their
      // ids — the first could be another account's, and with no --agents
      // every agent of yours moved onto it (HB-0354).
      const picked = pickProfile(profiles, want);
      const target = picked.hit ?? fail(picked.problem!);
      const filter = agentsFilter(flags);
      if (filter.problem) fail(filter.problem);
      const apply = filter.names;
      let ids: string[] | undefined;
      if (apply) {
        // Each name, slug or id the way every <agent> argument is read: a
        // whole id is its own agent, a shared name is refused (HB-0355). All
        // are checked before anything moves.
        const all: any[] = await (await api(ctx, '/v1/agents')).json() as any[];
        const found = apply.map((a) => matchAgent(all, a));
        const problems = found.filter((f) => !f.hit).map((f) => f.problem);
        if (problems.length) fail(`${problems.join('; ')} — nothing was switched`);
        ids = found.map((f) => f.hit!.id);
      }
      const res: any = await (await jsonPost(`/v1/ai-profiles/${target.id}/adopt-agents`, {
        apply: ids,
        rebuild: flags.has('rebuild'),
      })).json();
      console.log(`switched ${res.switched} agent(s) to "${target.name}"${res.rebuilding ? `, rebuilding ${res.rebuilding} now` : res.atNextStart ? '' : ' (rebuild to apply)'}${res.atNextStart ? `; ${res.atNextStart} stopped or asleep stay so, and take it when they next start` : ''}`);
      for (const s of res.skipped ?? []) console.log(`  skipped ${s.name}: ${s.reason}`);
      return;
    }
    case 'create': {
      const name = rest.join(' ').trim() || fail('usage: hatchabot create <name> [options]');
      const profiles: any[] = await (await api(ctx, '/v1/ai-profiles')).json() as any[];
      const hosts: any[] = await (await api(ctx, '/v1/hosts')).json() as any[];
      const picked = pickProfile(profiles, flags.get('profile'));
      if (flags.has('private')) fail("--private is gone: an agent's memory is always shared with everyone who talks to it. For something private, give that person their own agent.");
      const profile = picked.hit?.id ?? fail(picked.problem!);
      const host = flags.get('host') ?? (hosts.find((h) => h.kind === 'local') ?? hosts[0])?.id ?? fail('no host configured');
      const res = await jsonPost('/v1/agents', {
        name,
        persona: flags.get('persona') || undefined,
        aiProfileId: profile,
        hostId: host,
        // --no-telegram: no bot; talk to it in the web app's console.
        telegram: flags.has('no-telegram') ? false : undefined,
      });
      const created: any = await res.json();
      if (flags.has('print-id')) console.log(`created-id ${created.id}`);
      console.log(`creating "${name}"…`);
      let a = await pollAgent(created.id);
      if (a.pendingAction?.type === 'bot_token') {
        // Never on the command line (it would sit in shell history and `ps`):
        // typed unseen at the prompt, or HATCHABOT_BOT_TOKEN for a script.
        let tok = process.env.HATCHABOT_BOT_TOKEN?.trim();
        if (!tok) {
          console.log(a.pendingAction.instructions ?? 'A Telegram bot token is needed.');
          tok = await askSecret('Paste bot token (hidden): ');
        }
        // Whether its hand-over went through not known (HB-1277): it is kept, as
        // create keeps every agent, and said, by name and id, with the way on.
        // Left to main()'s catch, only the bare sentence was said.
        const sub = await handOver(a.id, { token: tok }).catch((err: unknown) => {
          if (err instanceof AgentGone) return fail(`"${name}" ${err.message}. Run this again.`);
          if (!(err instanceof HandOverUnknown)) throw err;
          return fail(`"${name}" (${a.id}) was kept: ${err.message}.\n` +
            `Watch it with: hatchabot setup-log ${a.id} — if it still asks for a bot token, give it the token again in its sheet in the web app, or remove it (hatchabot delete ${a.id} --yes) and run this again.`);
        });
        console.log(`${sub.username ? `bot @${sub.username}` : 'bot'} attached — provisioning…`);
        a = await pollAgent(a.id, sub);
        if (a.state === 'RUNNING') { const other = otherBotLine(a, sub.username); if (other) console.log(other); }
      }
      if (a.state === 'FAILED') fail(`provisioning failed: ${a.stateReason ?? 'unknown'} (try: hatchabot retry "${name}")`);
      if (a.state !== 'RUNNING') fail(`"${a.name}" is ${a.state}${a.pendingAction ? ' and waiting on you' : ''} — check: hatchabot list`);
      console.log(`"${a.name}" is RUNNING.`);
      if (a.deepLink) console.log(`Say hi to claim it as owner: ${a.deepLink}`);
      else if (a.webOnly) console.log('No Telegram bot: talk to it in the web app (click its icon).');
      return;
    }
    case 'delete': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot delete <agent> [--yes] [--no-recycle] [--machine-gone <machine>]'));
      // What becomes of its Telegram bot, as the agent list says: its token is
      // never asked for here (HB-1419 review: every delete revealed it, and
      // the server logged a reveal, to print a note that was not true).
      const bot = typeof a.botUsername === 'string' && a.botUsername ? a.botUsername : undefined;
      // Its machine named as gone (HB-2097): what becomes of the bot is in the server's answer, below.
      if (bot && !flags.has('machine-gone')) {
        // Moved to another Hatchabot: the server leaves its bot to the peer that has it now.
        if (typeof a.migratedTo === 'string' && a.migratedTo && !a.botStayed) console.log(`note: bot @${bot} is left to "${a.name}" on ${a.migratedTo}, where it was moved: it is not parked for another agent here.`);
        // Held while Hatchabot's Docker had none of this machine's agents (HB-1733 review 2): the server leaves its bot out of the pool.
        else if (a.dockerHold && !a.dockerHold.emptyHere) console.log(`note: bot @${bot} is not parked for another agent: "${a.name}"'s container may still answer on it from the other Docker; stop that container there first (docker --context <it> stop <its container>).`);
        else if (a.exportedAt && !a.botStayed && a.state !== 'RUNNING') console.log(`note: bot @${bot} is left to the copy of "${a.name}" that was downloaded, which may answer on it: it is not parked for another agent here.`);
        // "Rebuild here, empty" chosen, no rebuild since (HB-1741): its bot is parked as for one not held, but
        // its container on the other Docker may still answer on it (S14 review 1 #3).
        else {
          const stop = a.dockerHold?.emptyHere ? ' If its container may still run on the other Docker, stop it there first (docker --context <it> stop <its container>): its bot goes to the pool for another agent.' : '';
          if (a.botPooled) console.log(`note: bot @${bot} goes back to the Bot pool it came from.${stop}`);
          else if (flags.has('no-recycle')) console.log(`note: bot @${bot} is forgotten, not parked: save its token first (hatchabot token ${a.id}) if you want it for another agent.`);
          else console.log(`note: bot @${bot} is parked in your Bot pool for the next agent (--no-recycle forgets it instead).${stop}`);
        }
      }
      if (!flags.has('yes')) {
        const typed = await askLine(`This permanently erases "${a.name}" and everything it remembers. Copies in this machine's nightly backups are removed as they age out (14 days).\nType the agent's name to confirm: `);
        if (typed !== a.name) fail('name did not match — nothing deleted');
      }
      // --no-recycle: its bots are forgotten, not parked in the Bot pool, as
      // the API's ?recycleBot=0. A parked bot is refused to an adopt, and the
      // CLI has no way to take one out of the pool (HB-1419).
      const machineGone = flags.get('machine-gone');
      const query = [...(flags.has('no-recycle') ? ['recycleBot=0'] : []), ...(machineGone !== undefined ? [`machineGone=${encodeURIComponent(machineGone)}`] : [])].join('&');
      const res = await api(ctx, `/v1/agents/${a.id}${query ? `?${query}` : ''}`, { method: 'DELETE' }).catch((err: any) => {
        // Its machine does not answer (HB-2097): what stays on it, and how to go on without it.
        if (err?.data?.code !== 'machine_away') throw err;
        return fail(`${err.message}\n${err.data.leftBehind}\nTo delete it without that machine: hatchabot delete ${a.id} --machine-gone ${shellQuote(String(err.data.machine))}`);
      });
      const { leftBehind } = await res.json().catch(() => ({})) as { leftBehind?: string };
      console.log(`"${a.name}" deleted.`);
      if (leftBehind) console.log(`note: ${leftBehind}`);
      return;
    }
    case 'retry': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot retry <agent>'));
      await jsonPost(`/v1/agents/${a.id}/provision`, {});
      if (flags.has('wait')) { await waitFor(a, 'RUNNING'); return; }
      console.log(`retry requested for "${a.name}" — add --wait to wait until it is running`);
      return;
    }
    case 'rename': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot rename <agent> <new name>'));
      const name = rest.slice(1).join(' ').trim() || fail('give the new name');
      await jsonPost(`/v1/agents/${a.id}`, { name }, 'PATCH');
      console.log(`renamed to "${name}"`);
      return;
    }
    case 'ai': {
      const profiles: any[] = await (await api(ctx, '/v1/ai-profiles')).json() as any[];
      if (!rest[0]) {
        for (const p of profiles) {
          console.log(`${p.id}  ${p.model.padEnd(24)} ${p.vendor === 'local' ? 'local' : p.kind}  ${p.name}`);
        }
        console.log('\nhatchabot ai <agent> <source id or name>   to point an agent at one');
        return;
      }
      const a = await resolveAgent(ctx, rest[0]);
      if (!rest[1]) {
        const cur = profiles.find((p) => p.id === a.aiProfileId);
        // Prefer the agent's effective model (its per-agent override if any)
        // over the source's default — that's what this agent actually runs.
        console.log(`${a.name}: ${cur?.name ?? '(unknown)'} — ${a.model ?? cur?.model}`);
        return;
      }
      // By id or name, as create and switch-source take it (HB-2149).
      const picked = pickProfile(profiles, rest[1]);
      const source = picked.hit ?? fail(picked.problem!);
      await jsonPost(`/v1/agents/${a.id}`, { aiProfileId: source.id }, 'PATCH');
      // One rule on every surface: the switch is recorded and applies at the next
      // rebuild; each surface offers "now" (the app asks, the chat says so, here --now).
      if (flags.has('now')) {
        // The switch is already recorded: a refused rebuild (busy, mid-checkpoint) must say so, not read as "nothing happened".
        try {
          const r: any = await (await jsonPost(`/v1/agents/${a.id}/rebuild`, { stoppedWaits: true })).json().catch(() => null);
          console.log(r?.rebuildMessage ?? (r?.atNextStart ? `"${a.name}" stays ${a.hibernatedAt ? 'asleep' : 'stopped'}, and is on that AI source when it next starts (memory kept).` : `"${a.name}" is rebuilding onto that AI source now (memory kept).`));
        } catch (err) {
          console.log(`The switch is recorded, but the rebuild could not start (${err instanceof Error ? err.message : String(err)}). Later: hatchabot rebuild "${a.name}"`);
        }
      } else {
        console.log(`"${a.name}" uses that AI source from its next rebuild — now with: hatchabot ai "${a.name}" ${source.id} --now`);
      }
      return;
    }
    case 'adopt': {
      // Absolute, from where the command was typed: the server resolved a
      // relative path against its own directory, and the Spark's hbt shim
      // runs from the install (night review, 2026-09-28).
      const dir = userPath((rest[0] ?? fail('usage: hatchabot adopt <workspace-dir> <name>')).replace(/^~(?=\/|$)/, homedir()));
      const name = rest.slice(1).join(' ').trim() || fail('give the new agent a name');

      const preview: any = await (await jsonPost('/v1/workspaces/inspect', { path: dir })).json();
      console.log(`${preview.path}`);
      const md: string[] = preview.markdownFiles;
      const shown = md.slice(0, 8).join(', ') + (md.length > 8 ? `, +${md.length - 8} more` : '');
      console.log(`  ${preview.files.length} files (${(preview.bytes / 1e6).toFixed(1)} MB), ${md.length} markdown: ${shown}`);
      if (preview.skipped?.length) {
        console.log(`  skipping ${preview.skipped.join(', ')} — built for this machine, and the agent can rebuild them`);
      }
      if (preview.links?.length) {
        const l: string[] = preview.links;
        console.log(`  not copied (links): ${l.slice(0, 6).join(', ')}${l.length > 6 ? `, +${l.length - 6} more` : ''} — copy what they point at into the folder if the agent needs it`);
      }

      const bot = preview.existingBot;
      if (bot) {
        console.log(`  already has a bot: Telegram account ${JSON.stringify(String(bot.accountId))} (used by "${bot.sourceAgentId}" in your hand-built instance)`);
        if (!flags.has('reuse-bot') && !flags.has('no-telegram')) {
          console.log(`  --reuse-bot takes it over: costs no new bot slot, and whoever already`);
          console.log(`  messages that bot keeps the same conversation.`);
          console.log(`  --no-telegram brings it in without a bot: you talk to it in the web console.`);
        }
      } else if (!flags.has('no-telegram')) {
        console.log(`  no bot of its own: it gets one from your pool or asks for a token —`);
        console.log(`  or add --no-telegram and talk to it in the web console.`);
      }
      if (flags.has('reuse-bot')) {
        if (!bot) fail(`no existing bot is bound to ${preview.path} — drop --reuse-bot and make one with @BotFather`);
        // Telegram hands each message to exactly ONE poller. Taking over a bot
        // the old instance still polls does not fail loudly — messages just
        // start disappearing into whichever copy won the race.
        // Telegram off for the whole instance is not the account off (HB-1031).
        if (bot.enabledInSource && bot.channelOffInSource && bot.polling !== 'busy') {
          fail(`Telegram is switched off in your hand-built instance's config, but its account "${bot.accountId}"\n` +
            `for "${bot.sourceAgentId}" is still on: switched back on there, Telegram would poll this bot in both copies.\n` +
            `Switch that account off too:\n` +
            accountOffLine(String(bot.accountId)) +
            `Then run this again.`);
        }
        if (bot.enabledInSource || bot.polling === 'busy') {
          fail(`${adoptBotName(bot.accountId, true)} is still live for "${bot.sourceAgentId}" in your hand-built instance.\n` +
            `Hand the bot over there first — two pollers on one token lose messages silently:\n` +
            accountOffLine(String(bot.accountId)) +
            `  ${typeof bot.restartCommand === 'string' && bot.restartCommand ? bot.restartCommand : gatewayRestartCommand()}\n` +
            `Then run this again.`);
        }
      }

      const profiles: any[] = await (await api(ctx, '/v1/ai-profiles')).json() as any[];
      const hosts: any[] = await (await api(ctx, '/v1/hosts')).json() as any[];
      // The ⭐ default, as create picks it: the first in the list may be any source (audit #060).
      const picked = pickProfile(profiles, flags.get('profile'));
      const profile = picked.hit?.id ?? fail(picked.problem!);
      const host = (hosts.find((h) => h.kind === 'local') ?? hosts[0])?.id ?? fail('no host configured');

      console.log(`creating "${name}"…`);
      // Carry the people already cleared to talk to it, so adopting doesn't
      // make the owner pair with their own agent. Independent of which bot it
      // ends up on: the allowlist names Telegram *users*, and they are the same
      // people whether or not the bot is reused.
      const seedMembers: string[] = bot?.allowFrom ?? [];
      if (seedMembers.length) {
        console.log(`  keeping ${seedMembers.length} approved chat member(s) — no re-pairing`);
      }
      // --no-telegram: web-only, as `create --no-telegram` — the console is how
      // it is talked to, and adopting costs no bot slot (2026-10-08).
      const webOnly = flags.has('no-telegram');
      if (webOnly && flags.has('reuse-bot')) fail('--reuse-bot and --no-telegram contradict each other: pick one');
      const created: any = await (await jsonPost('/v1/agents', {
        name, aiProfileId: profile, hostId: host,
        ...(webOnly ? { telegram: false } : {}),
        ...(seedMembers.length ? { seedMembers } : {}),
        // Reusing its bot: no pool bot, so provisioning stops and waits for
        // that bot's token. Without this a spare pool bot was taken instead,
        // and the old bot was never taken over (HB-0542).
        ...(flags.has('reuse-bot') ? { skipPool: true } : {}),
      })).json();

      // Everything past this point owns a half-made agent. If any step fails we
      // delete it before exiting: leaving it behind would hold the name, so the
      // obvious next move — run the same command again — would fail on a
      // collision instead of retrying.
      let res: any;
      // The route's answer once the bot or token went to the agent: from then
      // on the agent is set up with it, and a wait that runs out leaves it.
      let gave: HandOverAnswer | undefined;
      // Before every reason a --reuse-bot run stops.
      const notTaken = flags.has('reuse-bot') ? `${adoptBotName(bot!.accountId, true)} was not taken over: ` : '';
      try {
        let a = await pollAgent(created.id);
        if (flags.has('reuse-bot')) {
          if (a.state !== 'FAILED' && a.pendingAction?.type !== 'bot_token') {
            throw new Error(`${notTaken}"${name}" did not wait for a bot${botOf(a) ? ` (it has @${botOf(a)})` : ''}`);
          }
          if (a.state !== 'FAILED') {
            gave = await handOver(a.id, { fromWorkspace: dir });
            a = await pollAgent(a.id, gave);
          }
        } else if (a.pendingAction?.type === 'bot_token') {
          console.log(a.pendingAction.instructions ?? 'A Telegram bot token is needed.');
          let tok = process.env.HATCHABOT_BOT_TOKEN?.trim();
          // A wrong or already-used token is a typo-grade mistake, and we are
          // sitting at a prompt — ask again rather than discard the agent.
          for (let attempt = 0; ; attempt++) {
            if (!tok) tok = await askSecret('Paste bot token (hidden): ');
            try {
              gave = await handOver(a.id, { token: tok });
              break;
            } catch (err) {
              // Asked again only when the token itself was turned down
              // (tokenTurnedDown); the agent's state, a throttle or no answer stops here.
              // A token from the environment is a script's: re-prompting there
              // posted empty tokens twice (--bot-token is not a flag; night review).
              if (!tokenTurnedDown(err) || attempt >= 2 || process.env.HATCHABOT_BOT_TOKEN?.trim() || !process.stdin.isTTY) throw err;
              console.error(`  ${err instanceof Error ? err.message : String(err)}`);
              tok = undefined;
            }
          }
          a = await pollAgent(a.id, gave);
        }
        // Its bot handed over, then it failed: kept, as the web app's adopt
        // keeps it (HB-1225). Removed, it took the bot it had just been given
        // offline, and the token setup holds for a Retry went with it (HB-1276).
        // Removed now, nothing is parked (a failed setup let its bot's row go)
        // and the adopt runs again; a Retry runs it with nothing copied in, and
        // a delete after that parks the bot in the pool. Parked, --reuse-bot is
        // refused it, and an adopt without leases from the pool, it or another
        // spare. Taken out of the pool first, --reuse-bot takes it over, and an
        // adopt without asks for its token unless another spare is there. A
        // delete --no-recycle keeps it out of the pool (HB-1419). Said for the
        // removal now too: a setup whose undoing could not remove its container
        // keeps its bot's row, and a plain delete then parked the bot, which
        // the adopt again was refused (HB-1426); with nothing kept it changes nothing.
        if (a.state === 'FAILED' && gave) {
          fail(`"${name}" has its bot, but could not start (${a.stateReason ?? 'no reason given'}), so it was kept with its bot, and nothing was adopted.\n` +
            `To finish the adopt, remove it and run this again: hatchabot delete ${created.id} --yes --no-recycle\n` +
            `A Retry (hatchabot retry ${created.id}) brings the bot back up on an agent with nothing copied from the old one; to adopt again after that, remove it with: hatchabot delete ${created.id} --yes --no-recycle\n` +
            `(Removed without --no-recycle, the bot is parked in your Bot pool, and an adopt is refused it until it is taken out under ⚙ Settings → Messaging → Telegram.)` +
            (flags.has('reuse-bot') ? `\nDon't switch the bot's account back on in your hand-built instance while this agent holds it: once it runs, both would poll it, and messages would be lost.` : ''));
        }
        if (a.state === 'FAILED') throw new Error(`${notTaken}"${name}" could not start: ${a.stateReason ?? 'no reason given'}`);
        // Still waiting after the hand-over (the token was turned down): as
        // create does, say so and copy nothing.
        if (a.state !== 'RUNNING') throw new Error(`${notTaken}"${name}" is ${a.state}${a.pendingAction ? ' and waiting on you' : ''}`);
        // On another bot than the one handed over (one leased as the token
        // came in), by the server's own name for it: the workspace's account
        // key (bot.accountId) may be any name, such as "default".
        const other = gave ? otherBotLine(a, gave.username) : undefined;
        if (other) console.log(other);
        else if (flags.has('reuse-bot')) console.log(`  took over ${gave?.username ?? botOf(a) ? `@${gave?.username ?? botOf(a)}` : adoptBotName(bot!.accountId)} — same bot, same conversations`);

        res = await (await jsonPost(`/v1/agents/${a.id}/adopt-workspace`, { path: dir })).json();
      } catch (err) {
        // Gone at the read after its hand-over: nothing to keep or remove.
        if (err instanceof AgentGone) fail(`"${name}" ${err.message}, so nothing was adopted, and there is nothing to remove. Run this again.`);
        // Its hand-over may have gone through, and the agent could not say
        // (handOver): kept, as one on its bot is, and said (HB-1277).
        if (err instanceof HandOverUnknown) {
          fail(`"${name}" was kept, and nothing was adopted: ${err.message}.\n` +
            `Watch it with: hatchabot setup-log ${created.id} — if it still asks for a bot token, remove it (hatchabot delete ${created.id} --yes) and run this again. ` +
            `Once it runs on that bot, remove it with hatchabot delete ${created.id} --yes --no-recycle before adopting again: removed without --no-recycle, the bot is parked in your Bot pool, and an adopt is refused it until it is taken out under ⚙ Settings → Messaging → Telegram.` +
            (flags.has('reuse-bot') ? `\nDon't switch the bot's account back on in your hand-built instance while this agent may hold it: once it runs, both would poll it, and messages would be lost.` : ''));
        }
        // Its bot went to it, and it is still setting up (or an older server
        // does not say whether it took the token): left to finish, as the web
        // app's adopt leaves it, not removed mid-setup.
        if ((err instanceof StillWaiting || err instanceof StepNotSaid) && gave) {
          const what = err instanceof StillWaiting
            ? `was still ${err.state} after ${err.minutes} min, after its bot was handed over`
            : `still asks for a bot token ${STEP_GRACE_MS / 1000} s after its bot was handed over, and this server (v2.177 or before) does not say whether setup took it`;
          fail(`"${name}" ${what}: it was left to finish, and nothing was adopted.\n` +
            `Watch it with: hatchabot setup-log ${created.id} — once it runs, remove it (hatchabot delete ${created.id} --yes --no-recycle, which keeps its bot out of your Bot pool) and run this again.`);
        }
        // Its copy torn part way, the adopt is held on it (HB-0980): a Delete
        // goes through that, and a kept one says its own way out.
        const d = (err as { data?: { code?: unknown; operation?: unknown; detail?: unknown } } | undefined)?.data;
        // Copied in whole, but it could not be started (HB-0980 review): the
        // adopt is done, so the agent is kept, stopped, not cleaned up.
        if (d?.code === 'adopt-not-started') {
          fail(`${err instanceof Error ? err.message : String(err)}\n"${name}" (${created.id}) is kept, with every file copied in. Start it once its machine answers: hatchabot start ${created.id}`);
        }
        const torn = d?.code === 'adopt-held' && typeof d.operation === 'string' ? { operation: d.operation, detail: String(d.detail ?? 'no reason given') } : undefined;
        const why = torn ? `Copying the workspace into "${name}" failed part way (${torn.detail}).`
          : err instanceof StillWaiting ? `"${name}" was still ${err.state} after ${err.minutes} min`
          : err instanceof Error ? err.message : String(err);
        // Said only when the delete went through: a refused one (still
        // provisioning, the server gone) left the agent while this said it was
        // cleaned up, and the retry it suggested collided with it (HB-0544).
        const kept = await api(ctx, `/v1/agents/${created.id}`, { method: 'DELETE' }).then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)));
        if (kept === undefined) fail(`${why}\nNothing was adopted and "${name}" was cleaned up — fix the cause and run it again.`);
        if (torn) {
          fail(`${why}\nNothing was adopted, but "${name}" (${created.id}) could not be removed: ${kept}\n` +
            `Its files may be half-replaced, so it stays stopped. Copy the folder in again: hatchabot ops recover ${torn.operation} adopt-again\n` +
            `— or remove it: hatchabot delete ${created.id} --yes, then fix the cause and run this again.`);
        }
        fail(`${why}\nNothing was adopted, but "${name}" (${created.id}) could not be removed: ${kept}\n` +
          `Remove it with: hatchabot delete ${created.id} --yes — then fix the cause and run this again.`);
      }
      // Its tasks put off until it runs (into a stopped agent, or one another
      // operation held just then), and those carried before and edited in
      // the old workspace since, not brought: said, as the web app says them
      // (HB-1475, HB-1200).
      const later = Number(res.crons?.deferred) || 0;
      const changed = Number(res.crons?.changed) || 0;
      console.log(`adopted ${res.files} files (${(res.bytes / 1e6).toFixed(1)} MB) into "${name}".`
        + (later ? ` ${later} scheduled task${later > 1 ? 's' : ''} will be carried, disabled, once it is running.` : '')
        + (changed ? ` ${changed} task${changed > 1 ? 's' : ''} changed in the old workspace since ${changed > 1 ? 'they were' : 'it was'} carried — not brought.` : ''));
      console.log(`The original at ${preview.path} is untouched — retire it when you're happy,`);
      console.log(webOnly
        ? `It has no Telegram bot: talk to it in the web app (click its icon). A bot can be attached later.`
        : `and do not point both at the same Telegram bot.`);
      return;
    }
    case 'app': {
      const sub = rest[0];
      const kv = (args: string[]) => Object.fromEntries(args.filter((x) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(x)).map((x) => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]));
      const plain = (args: string[]) => args.filter((x) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(x));
      const show = (r: any) => {
        const a = r.app;
        if (!a) { console.log('No app installed.'); return; }
        console.log(`${a.name} (${a.app}) at ${String(a.sha).slice(0, 12)} from ${a.source} [${a.ref}]` +
          (a.previousSha ? `; previous ${String(a.previousSha).slice(0, 12)}` : '') + `\n  tasks: ${a.tasks.join(', ') || 'none'}` +
          (a.testOk === false ? '\n  its tests failed' : a.testOk ? '\n  its tests passed' : ''));
      };
      /** `commit`: the one an inspection read (create's), installed whatever the ref points to by then; the ref is kept for update (HB-1939). */
      const install = async (agentId: string, source: string, values: Record<string, string>, fromCreation = false, commit?: string) => {
        console.log('installing (copying, testing, scheduling)…');
        try {
          const r: any = await (await jsonPost(`/v1/agents/${agentId}/app`, { source, ref: flags.get('ref'), ...(commit ? { commit } : {}), values, ...(fromCreation ? { fromCreation } : {}) })).json();
          show(r);
        } catch (e: any) {
          if (e?.data?.test?.output) console.log(e.data.test.output);
          throw e;
        }
      };
      if (sub === 'inspect') {
        const src = rest[1] ?? fail('usage: hatchabot app inspect <dir|url> [--ref <ref>]');
        const r: any = await (await jsonPost('/v1/apps/inspect', { source: appSourceArg(src), ref: flags.get('ref') })).json();
        console.log(`${r.manifest.name} (${r.manifest.app}) at ${String(r.sha).slice(0, 12)}`);
        if (r.manifest.description) console.log(r.manifest.description);
        console.log(`tasks: ${(r.manifest.tasks ?? []).map((t: any) => `${t.name} (${t.every ?? t.cron})`).join(', ') || 'none'}`);
        if (r.ask.length) console.log('asks for:\n' + r.ask.map((f: any) => `  ${f.key}${f.required ? ' (required)' : ''}${f.default !== undefined ? ` [default ${JSON.stringify(f.default)}]` : ''}${f.label ? ` — ${f.label}` : ''}`).join('\n'));
        for (const c of r.connections) console.log(`needs a ${c.kind} connection: ${c.purpose}`);
        return;
      }
      if (sub === 'install') {
        const [ref, src] = plain(rest.slice(1));
        if (!ref || !src) fail('usage: hatchabot app install <agent> <dir|url> [--ref <ref>] [key=value …]');
        const a = await resolveAgent(ctx, ref!);
        await install(a.id, appSourceArg(src!), kv(rest.slice(1)));
        return;
      }
      if (sub === 'create') {
        const [name, src] = plain(rest.slice(1));
        if (!name || !src) fail('usage: hatchabot app create <name> <dir|url> [--profile <source>] [--no-telegram] [key=value …]');
        const source = appSourceArg(src!);
        // Its name too: the chat comes back with {app_dir}, {agent}… filled in for this agent (HB-0259).
        const look: any = await (await jsonPost('/v1/apps/inspect', { source, ref: flags.get('ref'), name })).json();
        // What is missing by installation's own rule: a required setting with a
        // valid default needs nothing typed (HB-0262).
        const { mergeConfig, AppError } = await import('./orchestrator/apps/apps.js');
        let missing: string[] = [];
        try { missing = mergeConfig(look.manifest, { slug: '', name: name!, timezone: '' }, {}, kv(rest.slice(1))).missingKeys; }
        catch (e) { if (e instanceof AppError) fail(e.message); throw e; }
        if (missing.length) fail(`${look.manifest.name} needs: ${missing.map((k: string) => `${k}=…`).join(' ')}`);
        const profiles: any[] = await (await api(ctx, '/v1/ai-profiles')).json() as any[];
        const hosts: any[] = await (await api(ctx, '/v1/hosts')).json() as any[];
        const picked = pickProfile(profiles, flags.get('profile'));
        const profile = picked.hit?.id ?? fail(picked.problem!);
        const host = (hosts.find((h) => h.kind === 'local') ?? hosts[0])?.id ?? fail('no host configured');
        const created: any = await (await jsonPost('/v1/agents', {
          name, persona: (look.chat ?? (look.manifest.chat || look.manifest.description))?.trim() || undefined, aiProfileId: profile, hostId: host,
          telegram: flags.has('no-telegram') ? false : undefined,
        })).json();
        console.log(`creating "${name}"…`);
        const a = await pollAgent(created.id);
        if (a.state !== 'RUNNING') {
          // As it was asked for: the ref too, or the install takes the newest code beside the instructions of the release asked for (HB-1939).
          const ref = flags.get('ref'), settings = Object.keys(kv(rest.slice(1)));
          fail(`"${name}" is ${a.state}${a.pendingAction ? ' (it is waiting on you: see the app)' : ''}; install with: hatchabot app install "${name}" ${src}${ref ? ` --ref ${ref}` : ''}${settings.map((k) => ` ${k}=…`).join('')}${settings.length ? ' (each … the value you gave)' : ''}`);
        }
        if (look.manifest.model) {
          try { await jsonPost(`/v1/agents/${a.id}/model`, { model: look.manifest.model }); } catch (e: any) { console.log(`note: model not set (${e.message})`); }
        }
        if (look.connections.length) console.log(look.connections.map((c: any) => `note: attach a ${c.kind} connection for ${c.purpose} (in the app: its Data tab → Connections)`).join('\n'));
        // The commit the persona was read from, though the ref may have moved on while the agent was set up (HB-1939).
        await install(a.id, source, kv(rest.slice(1)), true, typeof look.sha === 'string' ? look.sha : undefined);
        if (a.deepLink) console.log(`Say hi to claim it: ${a.deepLink}`);
        return;
      }
      const a = await resolveAgent(ctx, plain(rest.slice(1))[0] ?? fail(`usage: hatchabot app ${sub ?? '<inspect|install|create|update|rollback|status|remove>'} <agent>`));
      if (sub === 'update') {
        const r: any = await (await jsonPost(`/v1/agents/${a.id}/app/update`, { ref: flags.get('ref'), values: Object.keys(kv(rest)).length ? kv(rest) : undefined })).json();
        if (r.unchanged) console.log('Already running the newest commit.');
        show(r);
        return;
      }
      if (sub === 'rollback') { show(await (await jsonPost(`/v1/agents/${a.id}/app/rollback`, {})).json()); return; }
      if (sub === 'status') { show(await (await api(ctx, `/v1/agents/${a.id}/app`)).json()); return; }
      if (sub === 'remove') {
        const r: any = await (await api(ctx, `/v1/agents/${a.id}/app`, { method: 'DELETE' })).json();
        console.log(`Stopped: ${r.tasks} scheduled command(s) removed; its code and data are still in the agent.`);
        return;
      }
      fail('usage: hatchabot app <inspect|install|create|update|rollback|status|remove> …');
      return;
    }
    case 'data':
    case 'folders': {
      await runFolders(
        {
          confirm: confirmOr,
          resolveAgent: (ref) => resolveAgent(ctx, ref),
          jsonPost,
          apiDelete: (p) => api(ctx, p, { method: 'DELETE' }),
          log: console.log,
          fail,
          resolvePath: (raw) => userPath(raw.replace(/^~(?=\/|$)/, homedir())),
        },
        rest,
        flags,
      );
      return;
    }
    case 'health': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot health <agent>'));
      const h: any = await (await api(ctx, `/v1/agents/${a.id}/health`)).json();
      console.log(fmtHealth(a.name, h));
      if (h.status === 'unreachable') process.exitCode = 1; // a script asks whether it answers
      return;
    }
    case 'usage': {
      // No agent named → the fleet rollup, agents ranked by tokens.
      if (!rest[0]) {
        const f: any = await (await api(ctx, '/v1/usage')).json();
        console.log(fmtFleetUsage(f));
        return;
      }
      const a = await resolveAgent(ctx, rest[0]);
      const u: any = await (await api(ctx, `/v1/agents/${a.id}/usage`)).json();
      console.log(fmtUsage(a.name, u));
      return;
    }
    case 'runtime': {
      const r: any = await (await api(ctx, '/v1/runtime')).json();
      console.log(`Runtime image: OpenClaw ${r.imageVersion ?? 'unknown'}`);
      if (!r.npmLatest) console.log('  (could not reach npm to check the latest stable)');
      else if (r.upgradeAvailable) {
        console.log(`  ⬆ latest stable on npm is ${r.npmLatest} — upgrade with: hatchabot upgrade-image`);
        if (r.upgradeNeedsSharedEmbedder) console.log(`    an image for it carries no memory search engine: its agents use the shared service${r.upgradeBuildable ? '' : ' — start it first: hatchabot embedder start'}`);
      }
      else console.log(`  ✓ up to date with the latest stable (${r.npmLatest})`);
      if (r.npmExtendedStable) console.log(`  extended-stable track: ${r.npmExtendedStable}`);
      return;
    }
    case 'upgrade-image': {
      let version = flags.get('version');
      if (!version) {
        const r: any = await (await api(ctx, '/v1/runtime')).json();
        version = r.npmLatest;
        if (!version) fail('Could not determine the latest OpenClaw version from npm — pass one with --version <X>.');
        console.log(`No --version given; using the latest stable on npm: ${version}`);
      }
      const { buildRelease, needsSharedEmbedder } = await import('./openclaw/releaseLabel.mjs');
      version = buildRelease(version) ?? fail('Name a complete OpenClaw release to build.');
      const candidate = flags.has('candidate');
      const script = join(repoDir(), 'scripts', 'build-runtime-image.sh');
      if (!existsSync(script)) fail(`Build script not found at ${script} — run this on the Hatchabot host.`);
      // The fleet's image settings are the service's .env's, as upgrade.sh
      // takes them, not this shell's: the build landed in hatchabot-runtime
      // whatever HATCHABOT_IMAGE the .env named, and `image try` of the
      // candidate then named an image never built (review of HB-1182).
      const { envMap } = await import('./doctor.js');
      const { baseBuildRepo, baseBuildTag, movesFleetDefault } = await import('./orchestrator/machines/runtimeImages.js');
      const dotenv = envMap(join(repoDir(), '.env'));
      // Every build is the script's candidate: a default one moves :latest
      // here once it is built, when the check asked then (built=1) lets it:
      // the rule the app's build ends with (defaultRefusal), an engine-free
      // image with the shared memory service off and agents it would strand,
      // not the pins, as its tag names the new image by then (HB-1450).
      // --no-engine is the CLI's way to ask for a lite image (EMBED_ENGINE=none is the script's, docs/features.md).
      const engine = flags.has('no-engine') || needsSharedEmbedder(version) ? 'none' : 'baked';
      const env: NodeJS.ProcessEnv = { ...process.env, OPENCLAW_VERSION: version, NO_LATEST: '1', EMBED_ENGINE: engine };
      // The daemon is the service's, as doctor asks it (serviceDockerEnv): the
      // one .env names, or the default, never one this shell points at. A
      // shell's DOCKER_CONTEXT, DOCKER_TLS_VERIFY and DOCKER_CERT_PATH were
      // kept, and its DOCKER_HOST when .env names none, so the build landed
      // on a daemon the service never looks at (HB-1354). DOCKER_CONFIG goes
      // too: its config.json's currentContext names a daemon as well; and
      // DOCKER_TLS, which turns TLS on, as upgrade.sh has it (HB-1973). Read
      // as the service reads .env (serviceEnvNamed: the scripts' reader), not
      // a line at a time: a DOCKER_TLS=1 line inside another setting's quoted
      // value is that value's text to systemd (review of HB-1973).
      const daemon = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'DOCKER_CONFIG'];
      const { serviceEnvNamed } = await import('./config/serviceEnvNamed.js');
      const daemonEnv = serviceEnvNamed(repoDir(), daemon)
        ?? fail(`Could not read ${join(repoDir(), '.env')} as Hatchabot's service reads it (scripts/service-env.sh), so the Docker it runs its agents on is not known: nothing was built.`);
      for (const k of daemon) {
        delete env[k];
        const v = daemonEnv.get(k);
        if (v) env[k] = v;
      }
      for (const k of ['HATCHABOT_IMAGE', 'HATCHABOT_IMAGE_REGISTRY']) {
        if (k in dotenv) { if (dotenv[k]) env[k] = dotenv[k]; else delete env[k]; }
      }
      // And the context the service's start pinned, unless .env names a
      // daemon: the docker CLI's current one is not the service's once
      // Docker Desktop opened on Linux, and the build landed there (HB-1728).
      // Its database is .env's, from the install's folder, as the service finds it.
      const { serviceContextEnv, uncheckedContextWords, unusableContextWords } = await import('./providers/dockerContext.js');
      const { defaultDbPath } = await import('./envCompat.js');
      const pinned = serviceContextEnv(env, resolve(repoDir(), dotenv.HATCHABOT_DB ?? defaultDbPath(join(repoDir(), 'data'))));
      if (pinned.context) env.DOCKER_CONTEXT = pinned.context;
      if (pinned.unusable) console.log(`⚠ ${unusableContextWords(pinned.unusable)}`);
      if (pinned.context && pinned.unchecked) console.log(`⚠ ${uncheckedContextWords(pinned.context, pinned.unchecked)}`);
      // The name the script writes (baseBuildTag, held to its dry run): -lite, -plus-… and -custom-… included.
      const dockerfileVersion = (() => { try { return /^ARG OPENCLAW_VERSION=(\S+)/m.exec(readFileSync(join(repoDir(), 'docker', 'Dockerfile.runtime'), 'utf8'))?.[1]; } catch { return undefined; } })();
      // The fleet default by the catalogue's rule, as the service reads it: empty is the default too (HB-1731).
      const { fleetDefaultImage } = await import('./config/fleetImage.js');
      const fleetDefault = fleetDefaultImage(env);
      const repo = baseBuildRepo(fleetDefault, env);
      const built = `${repo}:${baseBuildTag(env, dockerfileVersion) ?? version}`;
      // With HATCHABOT_IMAGE pinned to a version tag or a digest (or the
      // repository HATCHABOT_IMAGE_REPO names another), the build moves that
      // repository's :latest, and the fleet default stays (HB-1256).
      const movesDefault = movesFleetDefault(`${repo}:latest`, fleetDefault);
      // HATCHABOT_IMAGE_REPO, a by-hand override in this shell, builds where
      // the app and its image list never look: said, before and after, with
      // how to bring the image into the fleet's repository (HB-1386).
      const { imageRepository } = await import('./domain/imageRepository.js');
      const fleetRepo = imageRepository(fleetDefault);
      const elsewhere = repo !== fleetRepo
        ? `⚠ ${built} is built in ${repo} (HATCHABOT_IMAGE_REPO, set in this shell), not in the fleet's repository ${fleetRepo}: the app and its image list do not look there. To use it, build again without HATCHABOT_IMAGE_REPO, or tag it in:  docker tag ${built} ${fleetRepo}:${built.slice(repo.length + 1)}`
        : undefined;
      if (elsewhere) console.log(elsewhere);
      // A build onto a tag agents or classes are pinned to replaces what they
      // run, and one made the default may strand agents already past it:
      // refused, as the app's own build is (POST /v1/runtime/build), by the
      // route's own check (HB-1428; its review: the image listing showed
      // fewer pins, and the default not at all). Signed out, or not the
      // machine's owner, it is refused, and so is any other answer that is
      // not the check's: a 404 is a service older than this CLI (in the
      // middle of an upgrade), whose answer was read as none and the build
      // went ahead (HB-1450). Only a service that cannot be asked (not
      // running) is said, before the build and after it, and it builds.
      let unasked: string | undefined;
      // Restarted by the install's own script: the CLI has no restart command (HB-1450 review).
      const older = "Hatchabot's service is older than this CLI: restart it onto this release (./scripts/restart.sh in its install folder), then build.";
      /** The check's refusal, or undefined: none, or a service that did not answer (said). Any other answer ends here, `then` saying what that leaves. */
      const check = async (q: URLSearchParams, then: string): Promise<string | undefined> => {
        const asked = await api(ctx, `/v1/runtime/build/check?${q}`)
          .then((r) => r.json() as Promise<{ refused?: string | null; built?: boolean }>, (err: unknown) => (err instanceof Error ? err : new Error(String(err))));
        if (!(asked instanceof Error)) {
          // Asked once built, a service from before built=1 (2.191, 2.192) answers the check before a build, the pins and no engine check: not taken (HB-1450 review).
          if (q.get('built') === '1' && asked.built !== true) fail(`${older}${then}`);
          return asked.refused ?? undefined;
        }
        const status = (asked as { status?: number }).status;
        if (status === 401) fail(`Hatchabot did not take this CLI's sign-in, so it could not say whether ${built} may be built. Log in again (hatchabot login), then build.${then}`);
        if (status === 403) fail(`${asked.message} Building a runtime image is the machine owner's: log in as them (hatchabot login), then build.${then}`);
        if (status === 404) fail(`${older}${then}`);
        // A refusal of the question itself (a tag or version it does not take) is said in its own words.
        if (status !== undefined && status < 500) fail(`${asked.message}${then}`);
        if (status !== undefined) fail(`Hatchabot could not say whether ${built} may be built (${asked.message}). Try again once it answers.${then}`);
        // Said as it is first met, and again as the last line.
        if (!unasked) console.log((unasked = `⚠ Could not ask Hatchabot whether ${built} may be built (${asked.message}): if agents are pinned to it, or would run it as the new default, this build changes what they run.`));
        return undefined;
      };
      const refused = await check(new URLSearchParams({ tag: built, version, ...(candidate ? { candidate: '1' } : {}) }), '');
      if (refused) fail(refused);
      console.log(`Building ${built} for OpenClaw ${version}${candidate ? ' (candidate — :latest untouched)' : movesDefault ? ` (promotes to ${repo}:latest)` : ` (moves ${repo}:latest; the fleet default stays ${fleetDefault})`}…\n`);
      try {
        execFileSync('bash', [script], { stdio: 'inherit', env });
      } catch {
        fail('Image build failed — see the output above.');
      }
      if (!candidate) {
        // Asked again now it is built (built=1), as the app's build is as it
        // ends: an agent that reached 2026.8 or newer during the build (up to
        // 90 minutes), or an engine-free image with the shared memory service
        // off, went unseen while the script moved :latest itself (HB-1450).
        // Refused, it stays the candidate the script built, and says why.
        const latest = `${repo}:latest`;
        const notMoved = movesDefault ? 'Then Hatchabot did not make it the fleet default' : `Then Hatchabot did not move ${latest} to it`;
        const stays = `\nIt stays a candidate: ${built}, with ${latest} untouched.`;
        const after = await check(new URLSearchParams({ tag: built, version, engine, built: '1' }), `\n${notMoved}.${stays}`);
        if (after) fail(`${notMoved}: ${after}${stays}`);
        try {
          execFileSync('docker', ['tag', built, latest], { stdio: ['ignore', 'ignore', 'pipe'], env });
        } catch (err) {
          fail(`${notMoved}: docker could not tag it as ${latest} (${String((err as { stderr?: Buffer }).stderr ?? (err as Error).message ?? err).trim().slice(0, 200)}).${stays}`);
        }
        // What was done, after the script's own last line ("candidate — :latest untouched"), as the app's build says it (HB-1508).
        console.log(movesDefault
          ? `Then Hatchabot made it the fleet default: ${latest} names ${built} now.`
          : `Then Hatchabot moved ${latest} to it: ${latest} names ${built} now. The fleet default stays ${fleetDefault}${elsewhere ? '' : ', as HATCHABOT_IMAGE pins it'}.`);
      }
      if (candidate && movesDefault) {
        console.log(`\nCandidate built as ${built} (:latest untouched). Smoke-test it, then promote:`);
        console.log(`  HATCHABOT_IMAGE=${built} npm run e2e:docker   (from ${repoDir()})`);
        console.log(`  docker tag ${built} ${repo}:latest`);
      } else if (candidate) {
        // Under the pin, retagging :latest moves no default (HB-1256): the setting does.
        console.log(`\nCandidate built as ${built} (:latest untouched). Smoke-test it:`);
        console.log(`  HATCHABOT_IMAGE=${built} npm run e2e:docker   (from ${repoDir()})`);
        // Outside the fleet's repository, how to use it is the warning's alone (below): one way said, not three (review of HB-1386).
        if (!elsewhere) console.log(`The fleet default stays ${fleetDefault} (HATCHABOT_IMAGE): to make ${built} the default, set HATCHABOT_IMAGE in .env to it and restart Hatchabot.`);
      } else if (elsewhere) {
        console.log(`\nDone — ${built} is built, and ${repo}:latest moved with it. The fleet default stays ${fleetDefault}.`);
      } else if (movesDefault) {
        console.log(`\nDone — ${repo}:latest is now OpenClaw ${version}. Each agent shows "update available";`);
        console.log(`Rebuild it to adopt the new version, memory kept:  hatchabot rebuild "<agent>"`);
      } else {
        console.log(`\nDone — ${repo}:latest is now OpenClaw ${version}. The fleet default stays ${fleetDefault}:`);
        console.log(`only agents pinned to ${repo}:latest show "update available". Rebuild one to adopt it, memory kept:  hatchabot rebuild "<agent>"`);
        // How the fleet moves onto it (set HATCHABOT_IMAGE, Promote being off under the pin): said once
        // (HB-1355), here now that the script builds a candidate and says nothing of it (HB-1450).
        console.log(`To make it the fleet default, set HATCHABOT_IMAGE in .env to ${built} and restart Hatchabot.`);
      }
      if (elsewhere) console.log(`\n${elsewhere}`);
      if (unasked) console.log(`\n${unasked}`);
      return;
    }
    case 'image':
    case 'images': {
      // Derived runtime images: FROM the base + your Dockerfile lines, for system
      // packages a volume install can't provide. Host-owner only (the API gates
      // it). A bare name means the derived tag from deriveTag — imported, not
      // re-spelled, so the tag scheme has exactly one definition.
      const { deriveTag } = await import('./orchestrator/machines/derivedImage.js');
      const { cliImageRelease } = await import('./openclaw/compatibility.js');
      const { imageRepository } = await import('./domain/imageRepository.js');
      // "2026.9.8" is the base image of that OpenClaw version; another bare name is a derived image's.
      // Both in the fleet's own names, as the server has them: its default's
      // repository, and a derived image's record (one made before the fleet
      // moved to another repository keeps its tag). hatchabot-runtime was
      // named whatever HATCHABOT_IMAGE said (HB-1182).
      let fleet: Promise<{ base?: string; images?: Array<{ name: string; tag: string }> }> | undefined;
      const toTag = async (ref: string): Promise<string> => {
        if (ref.includes(':')) return ref;
        const r = await (fleet ??= api(ctx, '/v1/images').then((x) => x.json() as Promise<{ base?: string; images?: Array<{ name: string; tag: string }> }>));
        const repo = imageRepository(r.base || 'hatchabot-runtime:latest');
        const release = cliImageRelease(ref);
        if (release) return `${repo}:${release}`;
        return r.images?.find((i) => i.name === ref)?.tag ?? deriveTag(ref, repo);
      };
      const sub = rest[0];

      if (!sub || sub === 'list') {
        const r: any = await (await api(ctx, '/v1/images')).json();
        if (!r.images?.length) {
          console.log(`No derived images. Build one:\n  hatchabot image derive <name> --from <Dockerfile-snippet>`);
          console.log(`(base: ${r.base})`);
          return;
        }
        console.log(`base: ${r.base}\n`);
        for (const img of r.images) {
          const mark = img.status === 'READY' ? '✓' : img.status === 'FAILED' ? '✗' : '…';
          const pins = img.pinnedBy ? `  ${img.pinnedBy} agent(s)` : '';
          console.log(`${mark} ${img.name.padEnd(20)} ${img.tag.padEnd(38)} ${img.status}${pins}`);
          // The machine of its own build, when it is not this one (HB-1572).
          const built = derivedMachineWords(img);
          if (built) console.log(`    ${built}`);
          if (img.status === 'FAILED' && img.error) console.log(`    ${img.error.split('\n').pop()}`);
          // READY with an error: a Rebuild here of a record built elsewhere that failed or was cut off, which changed nothing.
          if (img.status === 'READY' && img.error) console.log(`    its last Rebuild here did not finish, so nothing changed: ${img.error.split('\n').pop()}`);
        }
        return;
      }

      if (sub === 'derive') {
        const name = rest[1] ?? fail('usage: hatchabot image derive <name> [--from <file>] [--base <tag>] [--timeout <min>]');
        // The Dockerfile snippet comes from --from <file>, or stdin if piped.
        const fromFile = flags.get('from');
        let dockerfile: string;
        if (fromFile) {
          dockerfile = readFileSync(userPath(fromFile.replace(/^~(?=\/|$)/, homedir())), 'utf8');
        } else if (!process.stdin.isTTY) {
          dockerfile = readFileSync(0, 'utf8');
        } else {
          fail('Provide the Dockerfile lines with --from <file>, or pipe them on stdin.\n' +
            "  e.g.  echo 'RUN apt-get update && apt-get install -y ffmpeg' | hatchabot image derive media");
        }
        if (!dockerfile.trim()) fail('The Dockerfile snippet is empty.');
        // `image derive <name>` is also how an image's lines are changed.
        const body: any = { name, dockerfile, replace: true };
        if (flags.get('base')) body.base = flags.get('base');
        // The --timeout holds from the start: the request that starts the
        // build had none, and a server that took it and never answered held
        // the command for good (review of HB-1229).
        const limit = minutesFlag(60), deadline = Date.now() + limit * 60_000;
        const res: any = (await pollJson(ctx, '/v1/images', deadline, jsonInit(body))) ?? imageBuildOver(name, limit, false);
        // The base it took for the fleet's image, when that is pinned by digest (HB-1353).
        if (res.said) console.log(res.said);
        console.log(`Building ${res.tag}… (runs as root, then restores USER node)\n`);
        await streamImageBuild(ctx, name, res.tag, limit, deadline, res.build);
        return;
      }

      if (sub === 'rebuild') {
        const name = rest[1] ?? fail('usage: hatchabot image rebuild <name> [--base <tag>] [--timeout <min>]');
        const body: any = {};
        if (flags.get('base')) body.base = flags.get('base');
        // Its start and the look for its tag within the --timeout too (review of HB-1229).
        const limit = minutesFlag(60), deadline = Date.now() + limit * 60_000;
        const res: any = (await pollJson(ctx, `/v1/images/${encodeURIComponent(name)}/rebuild`, deadline, jsonInit(body))) ?? imageBuildOver(name, limit, false);
        // One of a record built elsewhere builds here, and makes it this machine's only if it succeeds (HB-1572).
        console.log(res.rebuildingHere === true ? `Rebuilding ${name} on this machine: it becomes this machine's only if the build succeeds…\n` : `Rebuilding ${name}…\n`);
        if (!res.tag) fleet = readBuild(ctx, '/v1/images', deadline, () => imageBuildOver(name, limit, true), true);
        await streamImageBuild(ctx, name, res.tag || await toTag(name), limit, deadline, res.build);
        return;
      }

      if (sub === 'rm' || sub === 'delete') {
        const name = rest[1] ?? fail('usage: hatchabot image rm <name>');
        await confirmOr(`Delete the derived image "${name}"?`);
        const res: any = await (await api(ctx, `/v1/images/${encodeURIComponent(name)}`, { method: 'DELETE' })).json().catch(() => ({}));
        console.log(`Removed derived image "${name}".`);
        // A runner's image is left there (HB-1572): the server says where, and how to free its space.
        if (typeof res?.note === 'string' && res.note) console.log(res.note);
        return;
      }

      if (sub === 'log') {
        const name = rest[1] ?? fail('usage: hatchabot image log <name>');
        const r: any = await (await api(ctx, `/v1/images/${encodeURIComponent(name)}/log`)).json();
        console.log(r.log || '(no build log yet)');
        return;
      }

      if (sub === 'pin') {
        const agentRef = rest[1] ?? fail('usage: hatchabot image pin <agent> <name-or-tag>');
        const image = rest[2] ?? fail('usage: hatchabot image pin <agent> <name-or-tag>');
        const a = await resolveAgent(ctx, agentRef);
        const tag = await toTag(image);
        await jsonPost(`/v1/agents/${a.id}`, { image: tag }, 'PATCH');
        console.log(`"${a.name}" pinned to ${tag} — applies on: hatchabot rebuild "${a.name}"`);
        return;
      }

      if (sub === 'unpin') {
        const agentRef = rest[1] ?? fail('usage: hatchabot image unpin <agent>');
        const a = await resolveAgent(ctx, agentRef);
        const r: any = await (await jsonPost(`/v1/agents/${a.id}`, { image: null }, 'PATCH')).json();
        console.log(r.sameImage ? `"${a.name}" unpinned — it already runs the fleet default image, nothing to rebuild.` : `"${a.name}" returned to the fleet default image — applies on: hatchabot rebuild "${a.name}"`);
        return;
      }

      if (sub === 'tags') {
        const r = (await (await api(ctx, '/v1/runtime/images?runnerDefaults=1')).json()) as any;
        const count = r.confirmedFollowers;
        const followers = typeof count === 'number' ? `  (${count} agent(s) without a pin on confirmed machines)` : '';
        console.log(`default on this machine: ${r.default}${followers}`);
        for (const host of r.runners ?? []) console.log(`  ${host.name}: ${host.status}`);
        for (const t of r.tags) {
          // This machine's copy of a runner's derived image: no status of its own, which is the runner's build's (HB-1572).
          const kind = t.derived?.copyOf ? `derived, a copy: its own build is on ${t.derived.copyOf}` : t.derived ? `derived ${t.derived.status}` : t.isLatest ? 'same as default' : t.exists ? 'candidate' : 'NOT BUILT';
          const pins = t.pinned.map((a: any) => a.name).join(', ');
          const held = (t.blockers ?? []).filter((b: any) => b.kind === 'derived' || b.kind === 'container').map((b: any) => `${b.name} (${b.label})`);
          console.log(`  ${t.tag}  [${kind}]${pins ? '  pinned: ' + pins : ''}${t.classes.length ? '  classes: ' + t.classes.map((c: any) => c.name).join(', ') : ''}${held.length ? '  held by: ' + held.join(', ') : ''}`);
        }
        return;
      }
      if (sub === 'try') {
        const agentRef = rest[1] ?? fail('usage: hatchabot image try <agent> <tag>');
        const image = rest[2] ?? fail('usage: hatchabot image try <agent> <tag>');
        const a = await resolveAgent(ctx, agentRef);
        const tag = await toTag(image);
        const r: any = await (await jsonPost(`/v1/agents/${a.id}`, { image: tag }, 'PATCH')).json();
        if (r.sameImage) { console.log(`"${a.name}" pinned to ${tag} — it already runs that image, nothing to rebuild.`); return; }
        const b: any = await (await jsonPost(`/v1/agents/${a.id}/rebuild`, { stoppedWaits: true }, 'POST')).json().catch(() => null);
        if (b?.rebuildMessage) { console.log(`"${a.name}" is pinned to ${tag}. ${b.rebuildMessage}`); return; }
        console.log(b?.atNextStart
          ? `"${a.name}" stays ${a.hibernatedAt ? 'asleep' : 'stopped'}, and moves onto ${tag} when it next starts (memory kept). Undo: hatchabot image unpin "${a.name}"`
          : `"${a.name}" is rebuilding on ${tag} (memory kept). Undo: hatchabot image unpin "${a.name}" && hatchabot rebuild "${a.name}"`);
        return;
      }
      if (sub === 'promote') {
        const tag = rest[1] ?? fail('usage: hatchabot image promote <tag>');
        const r = (await (await jsonPost('/v1/runtime/images/promote', { tag: await toTag(tag) }, 'POST')).json()) as any;
        console.log(`${r.promoted} is now ${r.now} on this machine. ${(r.followers ?? []).length} agent(s) without a pin on confirmed machines will adopt it on rebuild — hatchabot list shows "update available"; rebuild them via Bulk actions or: hatchabot rebuild <agent>`);
        for (const host of r.runners ?? []) console.log(`  ${host.name}: ${host.status}${host.reason ? ' — ' + host.reason : ''}`);
        return;
      }
      fail(`unknown: hatchabot image ${sub}\n  try: list | tags | derive | rebuild | rm | log | pin | unpin | try | promote`);
    }
    case 'servers': {
      if (rest[0] === 'add') {
        const [, name, url] = rest;
        if (!name || !url) fail('usage: hatchabot servers add <name> <url>   (prompts for its token)');
        const token = rest[3] ?? await askSecret(`Token from ${url} (⚙ Settings → Security): `);
        if (!token) fail('no token given');
        const p: any = await (await jsonPost('/v1/peers', { name, url, token })).json();
        console.log(`added "${p.name}" (${p.url})`);
        return;
      }
      const peers: any[] = await (await api(ctx, '/v1/peers')).json() as any[];
      if (!peers.length) return console.log('no servers yet — hatchabot servers add <name> <url> <token>');
      for (const p of peers) console.log(`${p.id}  ${p.name.padEnd(20)} ${p.url}`);
      return;
    }
    case 'rehost':
    case 'migrate': { // 'migrate' kept as an alias for the old name
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot rehost <agent> <server>'));
      const ref = rest[1] ?? fail('give the destination server (see: hatchabot servers)');
      const peers: any[] = await (await api(ctx, '/v1/peers')).json() as any[];
      const peer = peers.find((p) => p.id === ref || p.name === ref);
      if (!peer) fail(`no server matches "${ref}"`);
      console.log(`rehosting "${a.name}" to ${peer.name}…`);
      if (budgetSwitchNote(a)) console.log(budgetSwitchNote(a));
      // A pinned image is rebuilt there from its recipe; --drop-pin opts out.
      // --profile <id>: run on that AI source there (the one a refusal offers).
      const source = flags.get('profile');
      let res: any = await (await jsonPost(`/v1/agents/${a.id}/rehost`, {
        peerId: peer.id, ...(flags.has('drop-pin') ? { allowDroppedPin: true } : {}), ...(source ? { aiProfileId: source } : {}),
      }).catch((e) => {
        const c = e.data?.code === 'source_choice' && e.data.sourceChoice;
        if (c) fail(`${e.message}\n  to move it onto ${c.name} (${c.vendor}/${c.model}): hatchabot rehost ${rest[0]} ${ref} --profile ${c.id}`);
        throw e;
      })).json();
      // Since v2.156.0 the move goes on in the background: follow it.
      const started = startedOperation(res);
      if (started) {
        const op = await followOperation(ctx, started, flags, a.name);
        if (op.status !== 'succeeded') return;
        res = { movedTo: op.result?.movedTo ?? peer.name, remoteAgentId: op.result?.remoteAgentId ?? '(see that server)', sourceState: 'STOPPED' };
      }
      console.log(`done — now running on ${res.movedTo} as ${res.remoteAgentId}`);
      console.log(`"${a.name}" here is ${res.sourceState} and was NOT deleted.`);
      console.log(`Keep it that way: each of the two would learn on its own, and they would fight over a Telegram bot that went along.`);
      return;
    }
    case 'ops': {
      // Long changes (operations.ts): moves, imports, restores, archives, app installs.
      if (rest[0] === 'recover' && rest[1]?.startsWith('op_')) {
        const opId = rest[1];
        const action = rest[2] ?? fail('usage: hatchabot ops recover <op-id> <action>  (see: hatchabot ops)');
        const op = (await (await api(ctx, `/v1/operations/${encodeURIComponent(opId)}`)).json()) as any;
        const choices: Array<{ action: string; label: string }> = op.recovery?.actions ?? [];
        if (op.status !== 'held') fail(`${op.title ?? opId} is ${op.status}, not waiting for a choice`);
        if (!choices.some((c) => c.action === action)) {
          fail(`"${action}" is not one of its choices:\n${choices.map((c) => `  ${c.action.padEnd(12)} ${c.label}`).join('\n')}`);
        }
        const r = (await (await jsonPost(`/v1/operations/${encodeURIComponent(opId)}/recover`, { action })).json()) as any;
        console.log(`${r.operation?.status === 'held' ? '⏸' : r.operation?.status === 'succeeded' || r.operation?.status === 'rolled_back' ? '✓' : '•'} ${r.operation?.outcome ?? 'done'}`);
        return;
      }
      const a = rest[0] ? await resolveAgent(ctx, rest[0]) : undefined;
      const all = flags.has('all');
      const list = ((await (await api(ctx, `/v1/operations?limit=${all ? 200 : 50}${a ? `&agentId=${encodeURIComponent(a.id)}` : ''}`)).json()) as any).operations as any[];
      // Without --all: what is not over, and what ended in the last day.
      const dayAgo = Date.now() - 86_400_000;
      const shown = all ? list : list.filter((o) => OP_GOING.has(o.status) || o.status === 'held' || Date.parse(o.finishedAt ?? o.updatedAt ?? o.requestedAt) >= dayAgo);
      if (flags.has('json')) return console.log(JSON.stringify(shown, null, 2));
      const names = new Map(((await agents(ctx)) as any[]).map((x) => [x.id, x.name]));
      for (const l of opsTable(shown, (id) => (id ? names.get(id) ?? id.slice(0, 8) : 'machine'))) console.log(l);
      const held = shown.filter((o) => o.status === 'held');
      if (held.length) console.log(`\n${held.length} waiting for your choice — hatchabot ops recover <operation> <action>; its choices: hatchabot ops ${a ? JSON.stringify(a.name) + ' ' : ''}--json`);
      if (!all && shown.length < list.length) console.log(`(${list.length - shown.length} older — --all shows them)`);
      return;
    }
    case 'move': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot move <agent> <machine> [--drop-pin]'));
      const ref = rest.slice(1).join(' ').trim() || fail('give the machine to move it to (see: ⚙ Settings → Hosts)');
      const hostList = (await (await api(ctx, '/v1/hosts')).json()) as any[];
      const lower = ref.toLowerCase();
      const named = matchMachine(hostList, ref);
      if (named.problem) fail(named.problem);
      const host = named.hit
        ?? (['local', 'here', 'this machine'].includes(lower) ? hostList.find((h) => h.kind === 'local') : undefined)
        ?? fail(`no machine matches "${ref}" — one of: ${hostList.map((h) => h.name).join(', ')}`);
      if (host.id === a.hostId) fail(`"${a.name}" is already on ${host.name}`);
      let res: any;
      try {
        res = await (await jsonPost(`/v1/agents/${a.id}/move-host`, { hostId: host.id, ...(flags.has('drop-pin') ? { dropPin: true } : {}) })).json();
      } catch (e: any) {
        if (e?.data?.code === 'pinned_image_missing') fail(`${e.message}\n  Re-run with --drop-pin to move it on ${host.name}'s default image.`);
        throw e;
      }
      const started = startedOperation(res);
      if (!started) { console.log(`moved "${a.name}" to ${host.name} (${res.state})`); return; }
      const op = await followOperation(ctx, started, flags, a.name);
      if (op.status === 'succeeded') console.log(`"${a.name}" now runs on ${host.name}.`);
      return;
    }
    case 'backups': {
      const sub = rest[0] ?? 'list';
      if (sub === 'list') {
        const b = (await (await api(ctx, '/v1/backups')).json()) as any;
        const sets: any[] = b.backups ?? [];
        if (flags.has('json')) return console.log(JSON.stringify(b, null, 2));
        if (!sets.length) return console.log('no backups yet — the nightly job runs at about 4 in the morning');
        for (const s of sets) console.log(`${s.date}  ${String((s.volumes ?? []).length).padStart(3)} agents  ${((s.sizeBytes ?? 0) / 1e9).toFixed(2)} GB${s.complete === false ? '  (incomplete)' : ''}${s.foreign ? '  (made by another install, or under an earlier key)' : ''}`);
        return;
      }
      if (sub !== 'restore') fail(`unknown: backups ${sub}. Try: backups [list] | backups restore <agent> <date> --yes`);
      // Machine owner (the server checks), and typed like the web's: the
      // agent's own name, and --yes. It replaces everything it remembers.
      const usage = 'usage: hatchabot backups restore <agent name> <YYYY-MM-DD> --yes';
      const ref = rest[1] ?? fail(usage);
      const date = rest[2] ?? fail(usage);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`"${date}" is not a backup date (YYYY-MM-DD) — see: hatchabot backups`);
      // The machine owner may restore any agent on it, not only their own.
      const everyone = ((await api(ctx, '/v1/agents?all=1').then((r) => r.json()).catch(() => null)) as any[] | null) ?? (await agents(ctx));
      const named = everyone.filter((x) => String(x.name).toLowerCase() === ref.toLowerCase() && x.state !== 'DELETED');
      if (named.length !== 1) {
        const { hit } = matchAgent(everyone, ref);
        fail(named.length > 1
          ? `"${ref}" names ${named.length} agents — restore from the web app (Settings → Backups) to pick one`
          : hit ? `type the agent's name to confirm: "${hit.name}"` : `no agent is named "${ref}" — see: hatchabot list`);
      }
      const a = named[0]!;
      if (!flags.has('yes')) {
        fail(`This replaces everything "${a.name}" remembers with the ${date} backup (a copy of it now is kept first, and its current bot, members and settings are put back over it).\n  Re-run with --yes to do it.`);
      }
      // --other-key: the owner's yes to a set made by another install or under an earlier key (the server says why).
      const res = (await (await jsonPost('/v1/backups/restore', { agentId: a.id, date, ...(flags.has('other-key') ? { otherKey: true } : {}) })).json()) as any;
      const started = startedOperation(res);
      if (!started) { console.log(`restored "${a.name}" from the ${date} backup`); return; }
      if (started.status === 'held') {
        if (!started.kind) fail('Restore is held. The agent’s owner must choose how to recover it in Alerts.');
        console.log('Restore is held. Choose how to recover it in Alerts.');
        // Its outcome and recovery choices are already in this reply, even with --no-wait.
        await followOperation(ctx, started, new Map(), a.name);
        return;
      }
      if (!started.kind) {
        console.log(`Restore started for "${a.name}" from the ${date} backup.`);
        return;
      }
      const op = await followOperation(ctx, started, flags, a.name);
      if (op.status === 'succeeded') console.log(`"${a.name}" is back as it was on ${date}.`);
      return;
    }
    case 'invite': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot invite <agent>'));
      const inv: any = await (await jsonPost(`/v1/agents/${a.id}/invites`, {})).json();
      console.log(inv.url ?? `${ctx.url}${inv.path}  (set HATCHABOT_PUBLIC_URL for a shareable link)`);
      console.log(`single-use, expires ${inv.expiresAt}`);
      if (a.deepLink) console.log(`no-Tailscale path: send them ${a.deepLink} and run \`hatchabot pairing\` when they message it`);
      return;
    }
    case 'pairing': {
      const targets = rest[0]
        ? [await resolveAgent(ctx, rest[0])]
        : pairingTargets(await agents(ctx));
      let any = false;
      for (const a of targets) {
        let reqs: any[];
        try { reqs = await (await api(ctx, `/v1/agents/${a.id}/pairing`)).json() as any[]; }
        catch (e) {
          // Its chat app went since the list was read: the rest are still asked.
          if (!rest[0] && (e as Error).message === 'Not found') continue;
          throw e;
        }
        for (const r of reqs) {
          any = true;
          console.log(`${a.name}: ${r.meta?.firstName ?? r.meta?.username ?? r.id} wants to talk — approve with: hatchabot approve "${a.name}" ${r.code}`);
        }
      }
      if (!any) console.log('no pending requests');
      return;
    }
    case 'approve': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot approve <agent> <code>'));
      const code = rest[1] ?? fail('give the pairing code (see: hatchabot pairing)');
      const res: any = await (await jsonPost(`/v1/agents/${a.id}/pairing/approve`, { code, ...(flags.get('kind') ? { kind: flags.get('kind') } : {}) })).json();
      console.log(res.member?.alreadyMember
        ? `${res.member.displayName} is already a member — access restored`
        : `${res.member?.displayName ?? 'Guest'} is in — now a member`);
      return;
    }
    case 'deny': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot deny <agent> <code>'));
      const code = rest[1] ?? fail('give the pairing code (see: hatchabot pairing)');
      await confirmOr(`Turn away request ${code} on "${a.name}"?`);
      await jsonPost(`/v1/agents/${a.id}/pairing/deny`, { code, ...(flags.get('kind') ? { kind: flags.get('kind') } : {}) });
      console.log('turned away — not a ban; they can ask again by messaging the bot');
      return;
    }
    case 'checkpoint': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot checkpoint <agent>'));
      const r = (await (await jsonPost(`/v1/agents/${a.id}/checkpoint`, {})).json().catch(() => undefined)) as { ok?: boolean; saved?: boolean; note?: string; error?: string } | undefined;
      // The turn ran but its memory files did not change: not a failure, not a save (2026-09-30).
      if (r?.ok && r.saved === false) { console.log(r.note ?? 'it found nothing new to save'); return; }
      if (r && r.saved === false) fail(r.error ?? 'nothing was saved');
      console.log("saved — the conversation's key facts are in its memory");
      return;
    }
    case 'env': {
      const usage = 'usage: hatchabot env <agent> [set <NAME> [<value>] | rm <NAME>]';
      const a = await resolveAgent(ctx, rest[0] ?? fail(usage));
      const sub = rest[1];
      const envOf = async () =>
        ((await (await api(ctx, `/v1/agents/${a.id}`)).json()) as any).envVars ?? [];
      if (!sub) {
        const vars = await envOf();
        if (!vars.length) return console.log('no env vars set');
        for (const e of vars) console.log(`${e.name.padEnd(32)} set ${e.createdAt ? localTime(e.createdAt).slice(0, 10) : ''}${e.note ? `\n  ${e.note}` : ''}`);
        return;
      }
      if (sub === 'set') {
        const name = rest[2] ?? fail(usage);
        // Value from argv, or stdin when omitted — argv lands in shell
        // history and `ps`, which is no place for a secret.
        let value = rest[3];
        if (value === undefined) {
          if (process.stdin.isTTY) console.error(`enter the value for ${name} (end with Ctrl-D):`);
          value = readFileSync(0, 'utf8').replace(/\n$/, '');
        }
        if (!value) fail('empty value');
        const saved: any = await (await jsonPost(`/v1/agents/${a.id}/env`, { name, value })).json();
        console.log([`${name} set — applies on the next rebuild`, saved.envVars?.find((v: any) => v.name === name)?.note].filter(Boolean).join('\n'));
        return;
      }
      if (sub === 'rm') {
        const name = rest[2] ?? fail(usage);
        const e = (await envOf()).find((v: any) => v.name === name) ?? fail(`no env var "${name}" (see: hatchabot env "${a.name}")`);
        await confirmOr(`Remove ${name} from "${a.name}"? (its value cannot be shown again)`);
        await api(ctx, `/v1/agents/${a.id}/env/${e.id}`, { method: 'DELETE' });
        console.log(`${name} removed — applies on the next rebuild`);
        return;
      }
      return fail(usage);
    }
    case 'members': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot members <agent>'));
      const ms: any[] = await (await api(ctx, `/v1/agents/${a.id}/members`)).json() as any[];
      for (const m of ms) {
        const apps = [...(m.channelUserId ? ['telegram'] : []), ...Object.keys(m.identities ?? {})];
        console.log(`${(m.displayName ?? m.userId).padEnd(24)} ${m.role.padEnd(6)} ${apps.length ? `linked on ${apps.join(', ')}` : 'not linked'}  ${m.userId}`);
      }
      return;
    }
    case 'kick': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot kick <agent> <userId>'));
      const userId = rest[1] ?? fail('give the member userId (see: hatchabot members)');
      await confirmOr(`Revoke ${userId} from "${a.name}"? They lose access at once.`);
      await api(ctx, `/v1/agents/${a.id}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' });
      console.log('member revoked');
      return;
    }
    case 'bots': {
      // Consolidated across registered servers, so you see every slot in one
      // place. --check adds a live Telegram getMe/poll probe per bot.
      const live = flags.has('check');
      const { hosts } = (await (
        await api(ctx, `/v1/bots?consolidated=1&live=${live ? 1 : 0}`)
      ).json()) as { hosts: any[] };
      for (const line of fmtBots(hosts, live)) console.log(line);
      return;
    }
    case 'migrate-source': {
      // Host-owner admin: the CLI twin of "↪ Migrate all off…" in the app. Shows
      // exactly which agents (and whose) will move before doing anything.
      const fromArg = rest[0] ?? fail('usage: hatchabot migrate-source <from> --to <target> [--no-checkpoint] [--recover] [--yes]');
      const toArg = flags.get('to') ?? fail('--to <target source> is required');
      const profiles = (await (await api(ctx, '/v1/ai-profiles')).json()) as any[];
      const pick = (q: string, what: string) => {
        const m = profiles.filter((p) => p.id === q || p.name.toLowerCase() === q.toLowerCase());
        if (m.length === 1) return m[0];
        fail(m.length ? `"${q}" matches several ${what} sources — use the id (hatchabot sources)` : `no AI source named "${q}" (hatchabot sources lists them)`);
      };
      const from = pick(fromArg, 'from'); const to = pick(toArg, 'target');
      if (from.id === to.id) fail('from and target are the same source');
      if (!to.shared) fail(`"${to.name}" is not shared — other accounts' agents can only move to a shared source. Share it in the app first, or pick one of: ${profiles.filter((p) => p.shared && p.id !== from.id).map((p) => p.name).join(', ') || '(none shared)'}`);
      const agents = ((await (await api(ctx, '/v1/agents?all=1')).json()) as any[]).filter((a) => a.aiProfileId === from.id);
      if (!agents.length) return console.log(`no agents on "${from.name}" — nothing to move (delete it in the app if you're done with it)`);
      const w = Math.max(...agents.map((a) => a.name.length));
      console.log(`Agents on "${from.name}" → "${to.name}":`);
      for (const a of agents) console.log(`  ${a.name.padEnd(w)}  ${String(a.state).padEnd(10)} owner ${a.ownerId ?? '-'}`);
      const others = new Set(agents.map((a) => a.ownerId)).size;
      console.log(`${agents.length} agent(s) across ${others} account(s); each is rebuilt on the new source (memory kept, chat restarts)${flags.has('no-checkpoint') ? ', WITHOUT saving chats to memory first' : ', after Chat → Memory'}.`);
      if (!flags.has('yes')) {
        const { createInterface } = await import('node:readline');
        const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
        process.stderr.write('Proceed? [y/N] ');
        // Closed stdin (a script) answers "" and says so, never a silent exit 0 (night review).
        const ans = await new Promise<string>((r) => { let got = false; rl.once('line', (l) => { got = true; rl.close(); r(l.trim().toLowerCase()); }); rl.once('close', () => { if (!got) r(''); }); });
        if (ans !== 'y' && ans !== 'yes') { if (!process.stdin.isTTY) fail('aborted: no answer on stdin — pass --yes to proceed'); return console.log('aborted'); }
      }
      const res = await api(ctx, `/v1/ai-profiles/${from.id}/migrate-agents`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ toProfileId: to.id, rebuild: true, checkpoint: !flags.has('no-checkpoint'), recoverAfter: flags.has('recover') }),
      });
      const r = (await res.json()) as any;
      console.log(`moved ${r.switched} of ${r.agents}; rebuilding ${r.rebuilding}${r.atNextStart ? `; ${r.atNextStart} stopped or asleep stay so, and take it when they next start` : ''}${r.notRecovered ? ` (${r.notRecovered} not recovered: once up, each agent's owner can press Recover context on its Personality tab in the app${r.notRecoveredOthers ? `; ${r.notRecoveredOthers} of them on other accounts` : ''})` : ''}${(r.skipped ?? []).length ? '; skipped: ' + r.skipped.map((s: any) => s.name).join(', ') : ''}`);
      console.log(`watch: hatchabot list --all   ·  then delete "${from.name}" in the app once none remain on it`);
      return;
    }
    case 'users': {
      // Who talks to your agents, and when they were last heard from. --all
      // (host owner) widens to every account's agents.
      const all = flags.has('all');
      const res = await api(ctx, `/v1/users${all ? '?all=1' : ''}`);
      const { users } = (await res.json()) as {
        users: Array<{
          channelUserId?: string;
          displayName?: string;
          memberships: Array<{ agentName: string; agentState: string; role: string; joinedAt?: string }>;
          lastSeen?: { at: string; agentName: string; thread: string };
        }>;
      };
      if (!users.length) return console.log('no members on any agent');
      console.log(`${users.length} Telegram user(s) across your agents\n`);
      for (const u of users) {
        const id = u.channelUserId ? `telegram:${u.channelUserId}` : '(not linked — invited, never messaged)';
        const who = u.displayName ? `${u.displayName}  ${id}` : id;
        const seen = u.lastSeen
          ? `last exchange ${ago(u.lastSeen.at)} (${u.lastSeen.agentName}${u.lastSeen.thread === 'group' ? ', group chat' : ''})`
          : 'no activity recorded';
        console.log(`${who}`);
        console.log(`  ${seen}`);
        for (const m of u.memberships.sort((a2, b2) => a2.agentName.localeCompare(b2.agentName))) {
          const joined = m.joinedAt ? `, joined ${localTime(m.joinedAt).slice(0, 10)}` : '';
          const state = m.agentState === 'RUNNING' ? '' : ` [${m.agentState.toLowerCase()}]`;
          console.log(`  - ${m.agentName}${state} (${m.role}${joined})`);
        }
        console.log('');
      }
      console.log('note: "last exchange" is per agent thread — in a shared thread only the most recent speaker is recorded, so an earlier speaker shows their older reading.');
      return;
    }
    case 'list': {
      // --all (host owner): every user's agents, with the owner id — the
      // admin view for finding another login's leftovers.
      const all = flags.has('all');
      const res = await api(ctx, `/v1/agents${all ? '?all=1' : ''}`);
      const list = (await res.json()) as any[];
      if (flags.has('json')) return console.log(JSON.stringify(list.map((a) => ({
        id: a.id, name: a.name, slug: a.slug, state: a.state, asleep: !!a.hibernatedAt, archiving: !!a.archiving, model: a.model ?? null,
        webOnly: !!a.webOnly, lastActiveAt: a.lastActiveAt ?? null, notAnsweringSince: a.notAnsweringSince ?? null, outOfReach: !!a.hostUnreachable, ...(all ? { ownerId: a.ownerId } : {}),
      })), null, 2));
      if (!list.length) return console.log('no agents');
      const w = Math.max(...list.map((a) => a.name.length));
      for (const a of list) {
        const owner = all ? `  ${String(a.ownerId ?? '-').padEnd(34)}` : '';
        console.log(
          // ARCHIVING: saving its conversation, then stopping — the state flips only at the end. NO ANSWER: running, and it hangs (HB-2147).
          // OUT OF REACH: its machine, or Docker on it, does not answer (HB-2148).
          `${a.name.padEnd(w)}  ${String(a.archiving ? 'ARCHIVING' : a.hibernatedAt ? 'ASLEEP' : a.hostUnreachable ? 'OUT OF REACH' : a.notAnsweringSince ? 'NO ANSWER' : a.state).padEnd(12)} ${(a.model ?? '-').padEnd(20)}${owner} active ${ago(a.lastActiveAt)}`,
        );
      }
      return;
    }
    case 'download':
    case 'backup': { // 'backup' kept as an alias
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot download <agent> [-o file] [--run-elsewhere]'));
      // A Discord or Slack bot does not travel (its token is this machine's
      // pool): say so BEFORE the export stops the agent, and ask.
      const leftBehind = ((a as { otherChannels?: Array<{ kind: string }> }).otherChannels ?? []).map((c) => c.kind);
      if (leftBehind.length) await confirmOr(`The file will not carry its ${leftBehind.join(' and ')} bot or the people linked there — they stay on this machine. Continue?`);
      // Where it goes is checked BEFORE the export stops the agent: a missing
      // folder threw after the stop, leaving it STOPPED and the copy discarded
      // (night review, 2026-09-28).
      // An existing folder there threw only after the stop too (HB-0358).
      // 0600: this archive embeds the live bot token, so it must not be
      // readable by other accounts on the machine (the note below says as much).
      const out = userPath(flags.get('out') ?? `${a.slug}.hatchabot`);
      const save = await saveTarget(out, 'nothing was stopped');
      const elsewhere = flags.has('run-elsewhere');
      let confirmed: boolean, droppedHeader: string | null, leftOut: string;
      try {
        const res = await api(ctx, `/v1/agents/${a.id}/backup${elsewhere ? '?purpose=run-elsewhere' : ''}`);
        confirmed = res.headers.get('x-hatchabot-copy-purpose') === (elsewhere ? 'run-elsewhere' : 'keep');
        droppedHeader = res.headers.get('x-hatchabot-dropped');
        leftOut = decodeURIComponent(res.headers.get('x-hatchabot-left-out') ?? '');
        await save.receive(res);
      } finally { await save.close(); }
      save.status(`backed up to ${out}`);
      if (!confirmed) save.status('note: the server did not confirm the copy purpose. This file may contain the original bot.');
      if (droppedHeader) save.status(`note: channels left out of this file: ${droppedHeader.split(',').join(', ')}.`);
      if (leftOut) save.status(`note: also left out of this file: ${leftOut}.`);
      if (budgetSwitchNote(a)) save.status(budgetSwitchNote(a));
      save.status('note: the file contains private settings and memory. Treat it like a password.');
      save.status(`note: "${a.name}" is now STOPPED here.${elsewhere || !confirmed ? ' Once the copy runs elsewhere, keep it stopped here.' : ''}`);
      return;
    }
    case 'restore': {
      const file = rest[0] ?? fail('usage: hatchabot restore <file> [--profile <aiProfileId>]');
      const source = userPath(file);
      const params = new URLSearchParams();
      if (flags.has('profile')) params.set('aiProfileId', flags.get('profile')!);
      if (flags.has('host')) params.set('hostId', flags.get('host')!);
      // In the background (an older server ignores it and answers when done).
      params.set('async', '1');
      const agent = await withUploadCopy(source, copy => uploadAgentFile(ctx, '/v1/agents/restore', params, copy, flags, askLine));
      const started = startedOperation(agent);
      if (started) {
        const op = await followOperation(ctx, started, flags, agent.agent?.name);
        if (op.status !== 'succeeded') return;
        const now = op.agentId ? (await (await api(ctx, `/v1/agents/${op.agentId}`)).json()) as any : agent.agent;
        console.log(`restored "${now?.name ?? 'the agent'}" (${now?.state ?? 'RUNNING'})`);
        for (const line of [...foldersAskedLines(now), ...googleToAttachLines(now)]) console.log(line);
        return;
      }
      console.log(`restored "${agent.name}" (${agent.state})`);
      for (const line of [...foldersAskedLines(agent), ...googleToAttachLines(agent)]) console.log(line);
      return;
    }
    case 'share':
    case 'export': { // template — a trained copy for someone else. ('export' alias)
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot share <agent> [-o file]'));
      // MEMORY.md is what the agent was TOLD — often personal. The export route
      // includes it unless asked not to, so a bare call shipped memory while the
      // line below promised it hadn't. Default to excluding it; opt in loudly.
      const withMemory = flags.has('include-memory');
      const res = await api(ctx, `/v1/agents/${a.id}/export${withMemory ? '' : '?excludeMemory=1'}`);
      const out = userPath(flags.get('out') ?? `${a.slug}.template.hatchabot`);
      await writeFile(out, Buffer.from(await res.arrayBuffer()), { mode: 0o600 });
      // `mode` only applies when the file is CREATED: writing over an existing,
      // world-readable file kept its old mode. Set it explicitly (CLI audit).
      await chmod(out, 0o600);
      console.log(`exported template to ${out}`);
      console.log(withMemory
        ? 'a copy of its instructions, scheduled tasks and MEMORY.md (its summary notes; may contain personal facts), without its bot, members or conversations.'
        : 'a copy of its instructions and scheduled tasks, without its bot, members or conversations.');
      console.log('Read it before you send it: an agent may have written names or addresses into its instructions.');
      // What the server found in it (2026-09-30): the count, then where.
      try {
        const p = JSON.parse(decodeURIComponent(res.headers.get('x-hatchabot-personal') ?? '')) as import('./domain/personalData.js').PersonalScan & { filesNotCopied?: string[] };
        if (p.filesNotCopied?.length) console.log(`Files left out: ${p.filesNotCopied.join(', ')}.`);
        const { personalSummary } = await import('./domain/personalData.js');
        const what = personalSummary(p);
        if (what) {
          console.log(`\nThis copy mentions ${what} — read it before you send it:`);
          for (const h of p.hits ?? []) console.log(`  ${h.where}, line ${h.line}: ${h.sample}`);
          if (p.more) console.log(`  …and ${p.more} more`);
        }
      } catch { /* an older server sends no scan */ }
      return;
    }
    case 'import': { // template
      const file = rest[0] ?? fail('usage: hatchabot import <file> [--name <name>] [--profile <aiProfileId>] [--values <json>]');
      const source = userPath(file);
      const params = new URLSearchParams();
      if (flags.has('name')) params.set('name', flags.get('name')!);
      if (flags.has('profile')) params.set('aiProfileId', flags.get('profile')!);
      if (flags.has('host')) params.set('hostId', flags.get('host')!);
      const j = await withUploadCopy(source, async copy => {
        // Setup fields (sharing Phase 2a): the template may declare {{key}}
        // fields the importer fills. Peek the file LOCALLY (it's right here) and
        // prompt for each; --values '{"key":"v"}' skips prompting for scripts.
        let values: Record<string, string> | undefined;
        if (flags.has('values')) {
          values = JSON.parse(flags.get('values')!);
        } else if (process.stdin.isTTY) {
          const fields = await templateSetupFields(copy);
          if (fields.length) {
            console.log('This template has setup fields:');
            values = {};
            for (const p of fields) {
              const hints = [
                p.options?.length ? `one of: ${p.options.join(', ')}` : '',
                p.default !== undefined ? `default: ${p.default}` : '',
                p.required ? 'required' : 'optional — Enter to skip',
              ].filter(Boolean).join('; ');
              if (p.help) console.log(`  ${p.help}`);
              const v = await askLine(`  ${p.label}${hints ? ` (${hints})` : ''}: `);
              if (v) values[p.key] = v;
            }
          }
        }
        if (flags.has('no-telegram')) params.set('telegram', '0');
        return uploadAgentFile(ctx, '/v1/agents/import', params, copy, flags, askLine,
          values && Object.keys(values).length ? values : undefined);
      });
      if (j.kind === 'agent') {
        // A full copy goes on in the background (v2.156.0): follow it.
        const started = startedOperation(j);
        if (started) {
          const op = await followOperation(ctx, started, flags, j.agent?.name);
          if (op.status !== 'succeeded') return;
          const now = op.agentId ? (await (await api(ctx, `/v1/agents/${op.agentId}`)).json()) as any : j.agent;
          console.log(`restored "${now?.name ?? 'the agent'}" (${now?.state ?? 'RUNNING'})`);
          for (const line of [...foldersAskedLines(now), ...googleToAttachLines(now)]) console.log(line);
          return;
        }
        console.log(`restored "${j.name}" (${j.state})`);
        for (const line of [...foldersAskedLines(j), ...googleToAttachLines(j)]) console.log(line);
        return;
      }
      console.log(`imported "${j.name}" (${j.state})${flags.has('no-telegram') ? ' — no Telegram: talk to it in the web app.' : ' — connect its Telegram bot to finish.'}`);
      const ds = (j.needs?.dataSources ?? []).map((d: any) => `${d.kind} ${d.mountName}`);
      const env = j.needs?.envVars ?? [];
      if (ds.length || env.length) {
        console.log('it still needs setting up:');
        for (const d of ds) console.log(`  data: ${d}`);
        for (const e of env) console.log(`  env:  ${e}`);
      }
      return;
    }
    case 'clone': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot clone <agent> [new name]'));
      const name = rest.slice(1).join(' ').trim() || copyName(a.name);
      const res: any = await (await jsonPost(`/v1/agents/${a.id}/clone`, { name, ...(flags.has('no-telegram') ? { telegram: false } : {}) })).json();
      console.log(`cloned "${a.name}" → "${res.name}" (${res.state})${flags.has('no-telegram') ? ' — no Telegram: talk to it in the web app.' : ' — connect its Telegram bot to finish.'}`);
      if (res.memoryCopyFailed) console.log("note: its daily notes (memory/) and USER.md couldn't be read.");
      if (res.memoryNotCopied?.length) console.log(`Files left out: ${res.memoryNotCopied.join(', ')}`);
      if (res.notCopied?.length) console.log(`note: its data sources (${res.notCopied.join(', ')}) did not come along — add them again.`);
      return;
    }
    case 'archive': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot archive <agent> [--yes]'));
      if (!flags.has('yes')) {
        const ok = await askLine(
          `Archive "${a.name}"? It keeps its memory and members, stops, and hands its\n` +
            `Telegram bot back for another agent. Members are told in the chat, and on\n` +
            `restore it gets a DIFFERENT bot — its current link stops working. [y/N] `,
        );
        if (!/^y(es)?$/i.test(ok.trim())) fail('nothing archived');
      }
      const done = (await (await jsonPost(`/v1/agents/${a.id}/archive`, {})).json().catch(() => ({}))) as ArchiveAnswer;
      console.log(`"${a.name}" archived${archivedBotLine(done)}.`);
      return;
    }
    // NOT `restore` — that verb already means "restore from a downloaded
    // .hatchabot file" and has since before archiving existed. The web app can
    // call its button Restore because context makes it unambiguous; a CLI verb
    // cannot. `unarchive` pairs with `archive` and leaves the older command's
    // meaning (and anyone's scripts) alone.
    case 'unarchive': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot unarchive <agent>'));
      await confirmOr(`Bring "${a.name}" back? It starts running again, on a NEW bot if it had one.`);
      await jsonPost(`/v1/agents/${a.id}/restore`, {});
      console.log(
        `restoring "${a.name}"${flags.has('wait') ? '' : ' — add --wait to wait until it is running'}\n` +
          `It comes back on a NEW bot; send members the new link (hatchabot invite).\n` +
          `If no pool bot is free it comes back without Telegram (web app only): attach a bot later in the app (its Telegram tab).`,
      );
      if (flags.has('wait')) await waitFor(a, 'RUNNING');
      return;
    }
    case 'start':
    case 'stop':
    case 'hibernate':
    case 'wake':
    case 'rebuild': {
      if (cmd === 'rebuild' && flags.has('outdated')) {
        // Every agent the app says needs one — the Rebuild button, in bulk,
        // through the server's own queue (a few at a time).
        const outdated = (await agents(ctx)).filter((x) => x.rebuild && (!flags.has('required') || x.rebuild.level === 'required'));
        // A rebuild STARTS an agent; a stopped one gets its rebuild when it is next started.
        const all = outdated.filter((x) => x.state === 'RUNNING');
        const parked = outdated.length - all.length;
        if (parked) console.log(`(${parked} stopped agent${parked > 1 ? 's' : ''} left alone — rebuilt when started)`);
        if (!all.length) { console.log(`No running agent needs a${flags.has('required') ? ' required' : ''} rebuild.`); return; }
        // Counted as the server answered: every one refused (busy, held) still
        // said "2 rebuild(s) queued" and exited 0, so a script went on as if the
        // fleet was rebuilt (audit #051).
        let queued = 0;
        for (const x of all) {
          console.log(`${x.rebuild.level === 'required' ? '!' : '-'} ${x.name}: ${x.rebuild.reasons.join('; ')}`);
          if (flags.has('dry-run')) continue;
          await api(ctx, `/v1/agents/${x.id}/rebuild`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
            .then(() => { queued++; }, (e: Error) => console.log(`  not started: ${e.message}`));
        }
        if (flags.has('dry-run')) { console.log(`${all.length} would be rebuilt.`); return; }
        const refused = all.length - queued;
        console.log(`${queued} rebuild(s) queued${queued ? '; they run a few at a time' : ''}.${refused ? ` ${refused} not started — see above; run it again to retry them.` : ''}`);
        if (refused) process.exitCode = 1;
        return;
      }
      const a = await resolveAgent(ctx, rest[0] ?? fail(`usage: hatchabot ${cmd} <agent>`));
      const res = await api(ctx, `/v1/agents/${a.id}/${cmd}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!flags.has('wait')) {
        console.log(`${cmd} requested for "${a.name}"${cmd === 'stop' ? '' : ' — add --wait to wait until it is running'}`);
        return;
      }
      await waitFor(a, cmd === 'stop' || cmd === 'hibernate' ? 'STOPPED' : 'RUNNING', cmd === 'rebuild' ? res : undefined);
      return;
    }
    case 'top': {
      const r: any = await (await api(ctx, '/v1/resources')).json();
      const mb = (b: number) => `${Math.round(b / 1048576)}M`;
      for (const h of r.hosts) {
        console.log(`\n${h.name}${h.error ? `  (${h.error})` : `  ·  ${h.totals.cpuPct}% CPU  ·  ${mb(h.totals.memBytes)} in ${h.containers.length} container(s)`}`);
        const by = flags.get('sort') ?? 'mem';
        const who0 = (c: any) => c.agentName ?? c.role ?? c.name;
        const rows = [...h.containers].sort((a: any, b: any) =>
          by === 'name' ? who0(a).localeCompare(who0(b)) : by === 'cpu' ? b.cpuPct - a.cpuPct : b.memBytes - a.memBytes);
        for (const c of rows) {
          const who = c.agentName ?? ({ embedder: 'memory search service', 'embed-door': 'memory search door', doorman: 'doorman' } as any)[c.role] ?? c.name;
          const peak = c.memPeakBytes ? `  peak ${mb(c.memPeakBytes)}` : '';
          const cap = c.memCapHits ? `  hit cap ${c.memCapHits}×${c.memOomKills ? ` (killed ${c.memOomKills}×)` : ''}` : '';
          console.log(`  ${String(c.cpuPct.toFixed(1)).padStart(6)}%  ${mb(c.memBytes).padStart(7)} / ${mb(c.memLimitBytes).padEnd(6)}  ${who}${peak}${cap}`);
        }
        if (h.containers.some((c: any) => c.memCapHits)) console.log('  ⚠ containers that hit their memory cap need a bigger one (HATCHABOT_AGENT_MEMORY, then Rebuild) or their heavy work moved out.');
      }
      return;
    }
    case 'telegram': {
      const sub = rest[0];
      if (sub !== 'remove') fail('usage: hatchabot telegram remove <agent> [--yes]');
      const a = await resolveAgent(ctx, rest[1] ?? fail('usage: hatchabot telegram remove <agent> [--yes]'));
      if (!a.botUsername) fail(`"${a.name}" has no Telegram bot.`);
      if (!flags.has('yes')) {
        // The server leaves the bot to whatever may be answering on it elsewhere, as for a delete (HB-2200).
        const left = a.dockerHold && !a.dockerHold.emptyHere ? 'Its container may still answer on the bot from the other Docker, so it is not saved in its pool: stop that container there first (docker --context <it> stop <its container>).'
          : a.exportedAt && !a.botStayed && a.state !== 'RUNNING' ? `A copy of it was downloaded, which may answer on the bot: it is left to that copy, not saved in its pool, and nobody is told. If no copy runs, start the agent here first: then its bot is saved.` : '';
        const typed = await askLine(`Detach @${a.botUsername} from "${a.name}"?\n${left || 'People lose Telegram access. Hatchabot tries to send a goodbye and save the bot in its pool.'} All outstanding invites expire, including web-chat invites.\nType y to confirm: `);
        if (!/^y(es)?$/i.test(typed.trim())) fail('not confirmed — nothing changed');
      }
      const r: any = await (await api(ctx, `/v1/agents/${a.id}/telegram`, { method: 'DELETE' })).json();
      console.log(`${telegramDetachOutcome(r, a.botUsername)} ${r.rebuildMessage ?? `"${a.name}" ${r.atNextStart ? 'stays down until its next start' : 'is rebuilding'}.`} You can still talk to it in the app.`);
      return;
    }
    case 'discord':
    case 'slack': {
      const app_ = cmd, Label = app_ === 'slack' ? 'Slack' : 'Discord', poolPath = app_ === 'slack' ? '/v1/slack-apps' : '/v1/discord-bots';
      const sub = rest[0];
      if (sub === 'bots' || sub === 'apps') {
        const r: any = await (await api(ctx, poolPath)).json();
        const spare = r.bots ?? [], used = r.inUse ?? [];
        if (!spare.length && !used.length) { console.log(`No ${Label} bots: none parked, none in use.`); return; }
        for (const b of spare) console.log(`spare  ${b.botName ?? b.applicationId}${b.shared ? '  (shared)' : ''}${b.archivedFor ? `  (kept for an archived agent${b.restoreOnly ? ': its restore alone' : ''})` : ''}${b.servers?.length ? `  in ${b.servers.map((g: any) => g.name || g.id).join(', ')}` : `  not in any ${app_ === 'slack' ? 'channel' : 'server'}`}${b.warnings?.length ? `  ⚠ ${b.warnings.length}` : ''}`);
        for (const b of used) console.log(`in use ${b.botName ?? b.applicationId}  → ${b.agentName}${b.shared ? '  (house bot)' : ''}`);
        return;
      }
      if (sub !== 'remove' && sub !== 'add') fail(`usage: hatchabot ${app_} add|remove <agent> [--yes] | ${app_} ${app_ === 'slack' ? 'apps' : 'bots'}`);
      const a = await resolveAgent(ctx, rest[1] ?? fail(`usage: hatchabot ${app_} ${sub} <agent> [--yes]`));
      if (sub === 'add') {
        const r: any = await (await api(ctx, `/v1/agents/${a.id}/channels/${app_}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pooled: 'first' }) })).json();
        if (r.error) fail(r.error);
        console.log(`"${a.name}" is now “${r.botName ?? r.displayName ?? `a ${Label} bot`}” on ${Label} — ${r.rebuildMessage ?? (r.atNextStart ? 'it stays stopped, and answers there once it next starts (memory kept).' : 'rebuilding so it answers there (memory kept).')}`);
        return;
      }
      if (!flags.has('yes')) {
        const typed = await askLine(`Detach ${Label} from "${a.name}"?\nIt keeps everything it knows; people who reach it on ${Label} lose access. Hatchabot tries to save it as a spare under Settings → Messaging. It restarts to apply this. [y/N] `);
        if (!/^y(es)?$/i.test(typed.trim())) fail('not confirmed — nothing changed');
      }
      const r: any = await (await api(ctx, `/v1/agents/${a.id}/channels/${app_}`, { method: 'DELETE' })).json();
      if (r.error) fail(r.error);
      console.log([`"${a.name}" is off ${Label}.`, spareDetachOutcome(r),
        r.rebuildMessage ?? (r.atNextStart ? 'It stays down, and this applies when it next starts.' : 'It is rebuilding.')].filter(Boolean).join(' '));
      return;
    }
    case 'skip-telegram': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot skip-telegram <agent>'));
      await jsonPost(`/v1/agents/${a.id}/channel-token`, { webOnly: true });
      console.log(`"${a.name}" is finishing without Telegram — talk to it in the web app; a bot can be attached later.`);
      return;
    }
    case 'embedder': {
      const sub = rest[0] ?? 'status';
      if (sub === 'use') {
        const a = await resolveAgent(ctx, rest[1] ?? fail('usage: hatchabot embedder use <agent> shared|baked'));
        const mode = rest[2];
        if (mode !== 'shared' && mode !== 'baked') fail('usage: hatchabot embedder use <agent> shared|baked');
        await api(ctx, `/v1/agents/${a.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ embedMode: mode }) });
        console.log(`"${a.name}" will use the ${mode === 'shared' ? 'shared memory search service' : "image's own engine"} from its next rebuild: hatchabot rebuild ${JSON.stringify(a.name)}`);
        return;
      }
      if (sub === 'default') {
        const r: any = rest[1]
          ? await (await api(ctx, '/v1/embed-default', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ default: rest[1] }) })).json()
          : await (await api(ctx, '/v1/embed-default')).json();
        console.log(`new agents use: ${r.default === 'shared' ? 'the shared service' : "the image's own engine"} · ${r.shared} of ${r.total} agents on the shared service${r.pending ? ` · ${r.pending} waiting for a rebuild` : ''}`);
        return;
      }
      if (sub === 'guests') {
        const r: any = await (await api(ctx, '/v1/embedder/guests')).json();
        if (flags.has('json')) return console.log(JSON.stringify(r.guests));
        if (!r.guests.length) return console.log('No guests. hatchabot embedder guest-add <name> mints a key for another Hatchabot on this host.');
        for (const g of r.guests) console.log(`  ${g.name.padEnd(24)} since ${localTime(g.addedAt).slice(0, 10)}`);
        return;
      }
      if (sub === 'guest-add') {
        const name = rest[1] ?? fail('usage: hatchabot embedder guest-add <name> [--json]');
        const r: any = await (await jsonPost('/v1/embedder/guests', { name })).json();
        if (flags.has('json')) return console.log(JSON.stringify(r));
        console.log(`Guest "${r.name}" — its key is shown once. In that Hatchabot's .env (then restart it):\n${r.env}`);
        return;
      }
      if (sub === 'guest-rm') {
        const name = rest[1] ?? fail('usage: hatchabot embedder guest-rm <name>');
        await confirmOr(`Remove guest "${name}"? Its Hatchabot loses memory search until it gets a new key.`);
        await api(ctx, `/v1/embedder/guests/${encodeURIComponent(name)}`, { method: 'DELETE' });
        console.log(`Guest "${name}" removed — its key stops working at the door within seconds.`);
        return;
      }
      if (sub === 'move-all') {
        const mode = rest[1];
        if (mode !== 'shared' && mode !== 'baked') fail('usage: hatchabot embedder move-all shared|baked [--now]');
        const r: any = await (await jsonPost('/v1/embed/move-all', { mode, when: flags.has('now') ? 'now' : 'quiet' })).json();
        console.log(`${r.switched} agent(s) switched; ${r.queued} rebuilding now, ${r.deferred} in the quiet hours. ${r.shared} of ${r.total} on the shared service.`);
        return;
      }
      if (!['status', 'start', 'stop', 'restart'].includes(sub)) fail('usage: hatchabot embedder [status|start|stop|restart [--host <runner>]|use <agent> shared|baked|default [shared|baked]|move-all shared|baked [--now]]');
      // --host: a runner's own service (each runner has one since 2.147), by name or id.
      let hostId: string | undefined;
      let hostName = 'this machine';
      const want = flags.get('host');
      if (typeof want === 'string' && want) {
        const hosts: any[] = await (await api(ctx, '/v1/hosts')).json() as any[];
        const { hit: h, problem } = matchMachine(hosts, want);
        if (problem) fail(problem);
        if (!h) fail(`no machine called "${want}" (Settings → Hosts lists them)`);
        if (h.kind !== 'local') { hostId = h.id; hostName = h.name; }
      }
      const q = hostId ? `?host=${encodeURIComponent(hostId)}` : '';
      const r: any = sub === 'status'
        ? await (await api(ctx, `/v1/embedder${q}`)).json()
        : await (await api(ctx, `/v1/embedder/${sub}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(hostId ? { host: hostId } : {}) })).json();
      if (r.external) console.log(`embedding: an external server is used — ${r.external}`);
      console.log(`memory search on ${hostName}: ${r.enabled ? 'on' : 'off'} · engine ${r.embedder} · door ${r.door}${r.doorAddress ? ` at ${r.doorAddress}` : ''} · model ${r.modelPresent ? 'present' : 'not fetched yet'}`);
      return;
    }
    case 'rebuild-policy': {
      // The age at which an agent is rebuilt on its own, in the quiet hours; 0 for never (HB-1611).
      if (flags.has('max-age')) {
        const res = await api(ctx, '/v1/rebuild-policy', {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ maxAgeDays: Number(flags.get('max-age')) }),
        });
        const r: any = await res.json();
        if (!res.ok) fail(r.error ?? 'could not set it');
        console.log(r.maxAgeDays > 0 ? `agents are rebuilt every ${r.maxAgeDays} days, in the quiet hours` : 'agents are not rebuilt for their age');
        if (!rest[0] && !flags.has('at-once')) return;
      }
      if (flags.has('at-once')) {
        const res = await api(ctx, '/v1/rebuild-concurrency', {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ atOnce: Number(flags.get('at-once')) }),
        });
        const r: any = await res.json();
        if (!res.ok) fail(r.error ?? 'could not set it');
        console.log(`rebuilds at once: ${r.atOnce}`);
        if (!rest[0]) return;
      }
      if (rest[0]) {
        const res = await api(ctx, '/v1/rebuild-policy', {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ policy: rest[0] }),
        });
        console.log(`rebuild policy: ${((await res.json()) as any).policy}`);
        return;
      }
      const r: any = await (await api(ctx, '/v1/rebuild-policy')).json();
      console.log(`rebuild policy: ${r.policy}  (choices: ${r.policies.join(', ')}; quiet hours ${r.quietHours}${r.quietZone ? `, ${r.quietZone} time` : ''})`);
      if (typeof r.maxAgeDays === 'number') console.log(r.maxAgeDays > 0 ? `rebuilt on its own every: ${r.maxAgeDays} days, in the quiet hours (--max-age <days> to change; 0 for never)` : 'rebuilt for its age: never (--max-age <days> to change)');
      const c: any = await (await api(ctx, '/v1/rebuild-concurrency')).json().catch(() => null);
      if (c) console.log(`rebuilds at once: ${c.atOnce} (1–${c.max}; --at-once N to change)${c.queued ? ` · ${c.queued} waiting` : ''}${c.running ? ` · ${c.running} running` : ''}`);
      return;
    }
    case 'snapshot': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot snapshot <agent> [--label text]'));
      const s: any = await (await jsonPost(`/v1/agents/${a.id}/snapshots`, { label: flags.get('label') })).json();
      console.log(`saved "${s.label}" (${s.files.join(', ')})`);
      console.log(s.id);
      return;
    }
    case 'snapshots': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot snapshots <agent>'));
      const list: any[] = await (await api(ctx, `/v1/agents/${a.id}/snapshots`)).json() as any[];
      if (!list.length) return console.log('no snapshots yet');
      for (const s of list) {
        console.log(`${s.id}  ${ago(s.createdAt).padEnd(10)} ${s.reason.padEnd(12)} ${s.label}`);
      }
      return;
    }
    case 'revert': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot revert <agent> <snapshotId>'));
      const snapId = rest[1] ?? fail('give the snapshot id (see: hatchabot snapshots)');
      await confirmOr(`Roll "${a.name}"'s files back to snapshot ${snapId}? (its current files are snapshotted first)`);
      let res: any = await (await jsonPost(`/v1/agents/${a.id}/snapshots/${snapId}/restore`, {})).json();
      const started = startedOperation(res);
      if (started) {
        const op = await followOperation(ctx, started, flags, a.name);
        if (op.status !== 'succeeded') return;
        res = { restored: op.result?.restored ?? [], safetySnapshotId: op.result?.safetySnapshotId };
      }
      console.log(`reverted ${res.restored.join(', ')}`);
      if (res.safetySnapshotId) console.log(`undo with: hatchabot revert "${a.name}" ${res.safetySnapshotId}`);
      console.log('applies to new conversations — send /new in Telegram');
      return;
    }
    case 'token': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot token <agent>'));
      const t = (await (await api(ctx, `/v1/agents/${a.id}/bot-token`)).json()) as any;
      console.log(`bot: @${t.accountId}${t.pooled ? ' (pool — recycles automatically)' : ''}`);
      console.log(t.botToken);
      return;
    }
    case 'logs': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot logs <agent> [-n lines]'));
      const lines = flags.get('lines') ?? '80';
      if (!/^\d{1,5}$/.test(lines)) fail('-n takes a number of lines');
      const { text } = (await (await api(ctx, `/v1/agents/${a.id}/logs?lines=${lines}`)).json()) as any;
      console.log(text || '(no recent output)');
      return;
    }
    case 'events':
    case 'setup-log': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot events <agent> [-n count]'));
      const n = flags.get('lines') ?? '40';
      if (!/^\d{1,3}$/.test(n)) fail('-n takes a number');
      const r: any = await (await api(ctx, `/v1/agents/${a.id}/events?limit=${n}`)).json();
      if (flags.has('json')) { console.log(JSON.stringify(r)); return; }
      console.log(`${r.agent} (${r.state}) — setup log, newest first`);
      for (const e of r.events) console.log(`  ${localTime(e.at, { seconds: true })}  ${e.label}${e.note ? ` — ${String(e.note).slice(0, 160)}` : ''}`);
      if (!r.events.length) console.log('  (nothing recorded yet)');
      return;
    }
    case 'browser': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot browser <agent> [on|off|forget]'));
      const want = rest[1];
      if (want !== undefined && want !== 'on' && want !== 'off' && want !== 'forget') fail('usage: hatchabot browser <agent> [on|off|forget]');
      // Forget logins (HB-0680): the owner's own sign-in, as in the app. Keeping
      // them is switched on in the app only, where its warning names who can steer it.
      if (want === 'forget') {
        const r: any = await (await api(ctx, `/v1/agents/${a.id}/browser/logins`, { method: 'DELETE' })).json();
        console.log(`"${a.name}": ${r.message}`);
        return;
      }
      if (want) {
        // Already so: the server changes nothing and starts no rebuild.
        if (a.role === 'owner' && !!a.browser === (want === 'on')) { console.log(`"${a.name}" ${want === 'on' ? 'already has its own browser' : 'has no browser'}: nothing to change.`); return; }
        const r: any = await (await api(ctx, `/v1/agents/${a.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ browser: want === 'on' }) })).json().catch(() => null);
        // A rebuild already under way, or an agent stopped or asleep (HB-0420):
        // saved, but no rebuild of its own started — say so, not "rebuilding" (HB-0357).
        if (r?.browserPending) { console.log(`"${a.name}": ${r.browserPending}`); return; }
        // The server rebuilds only a running agent; archived, failed or not
        // yet made, the switch waits for its next build, and no rebuild was started.
        if (!a.runtimeRef || (a.state !== 'RUNNING' && a.state !== 'STOPPED')) {
          console.log(`"${a.name}": saved. No rebuild was started while it is ${a.state ?? 'not built'}; its next build ${want === 'on' ? 'gives it its own browser' : 'removes its browser'}.`);
          return;
        }
        console.log(want === 'on'
          ? `"${a.name}" gets its own browser: rebuilding now; the browser starts within a minute of it.`
          : `"${a.name}" no longer has a browser: rebuilding now.`);
        return;
      }
      const b: any = await (await api(ctx, `/v1/agents/${a.id}/browser`)).json();
      console.log(`"${a.name}": browser ${b.on ? (b.running ? 'on, running' : 'on, not running yet') : 'off'}${b.chromium ? ` (Chromium ${b.chromium})` : ''}${b.keepsLogins ? `, keeps its logins${b.profileMB ? ` (${b.profileMB} MB)` : ''}` : ''}`);
      if (b.keepsLogins && b.sites?.length) console.log(`  signed in through its panel at: ${b.sites.slice(0, 10).map((x: { site: string }) => x.site).join(', ')}`);
      return;
    }
    case 'memory': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot memory <agent> [<cap>|default]'));
      if (rest[1]) {
        const cap = rest[1] === 'default' ? null : rest[1];
        const res = await api(ctx, `/v1/agents/${a.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memoryCap: cap }) });
        const r: any = await res.json();
        // The PATCH answer does not carry the effective cap; the list does.
        r.memoryCapEffective = ((await agents(ctx)).find((x: any) => x.id === a.id) as any)?.memoryCapEffective;
        console.log(`${a.name}: memory cap ${cap ? `set to ${cap}` : 'back to the default'} → its container runs with ${r.memoryCapEffective ?? cap ?? 'the default'}${r.state === 'RUNNING' ? ' (applied live)' : ''}`);
        return;
      }
      const list = await agents(ctx);
      const cur: any = list.find((x: any) => x.id === a.id) ?? a;
      const mb = (b: number) => b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.round(b / 1048576)} MB`;
      const cap = cur.memoryCap ? `own cap ${cur.memoryCap}` : 'no cap of its own (class or fleet default)';
      let swap = `allowance ${cur.swapAllowanceEffective}`;
      if (cur.role === 'owner') swap = cur.swapWithheld ? `${cur.swapAllowanceEffective} allowed, withheld (no compressed swap here)` : `up to ${cur.swapAllowanceEffective}`;
      console.log(`${cur.name}: ${cur.role === 'owner' ? cap + ' · ' : ''}container runs with ${cur.memoryCapEffective ?? '?'}`
        + (cur.memoryPeakBytes ? ` · peak ${mb(cur.memoryPeakBytes)}` : '')
        + (cur.memoryCapHits ? ` · hit its cap ${cur.memoryCapHits}×` : '')
        + (cur.memoryKills ? ` · ${cur.memoryKills} process${cur.memoryKills === 1 ? '' : 'es'} killed for memory` : '')
        + (cur.swapAllowanceEffective && cur.swapAllowanceEffective !== 'off' ? ` · swap ${swap}` : '')
        + (cur.swapBytes ? ` · ${mb(cur.swapBytes)} in swap` : ''));
      return;
    }
    case 'swap': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot swap <agent> [<size>|off|default]'));
      const mb = (b: number) => b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.round(b / 1048576)} MB`;
      if (rest[1]) {
        const v = rest[1] === 'default' ? null : rest[1];
        const res = await api(ctx, `/v1/agents/${a.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ swapAllowance: v }) });
        const r: any = await res.json();
        const cur: any = ((await agents(ctx)).find((x: any) => x.id === a.id) as any) ?? {};
        console.log(`${a.name}: swap ${v === null ? 'back to the default' : v === 'off' ? 'off' : `allowance set to ${v}`} → ${cur.swapAllowanceEffective && cur.swapAllowanceEffective !== 'off' ? `up to ${cur.swapAllowanceEffective} on top of its ${cur.memoryCapEffective ?? 'cap'}` : 'no swap'}${r.state === 'RUNNING' ? ' (applied live)' : ''}`);
        if (cur.swapWithheld) console.log(`  ⚠ withheld: ${cur.swapWithheld}\n  Fix (the machine's owner): ${cur.swapFix}`);
        return;
      }
      const cur: any = ((await agents(ctx)).find((x: any) => x.id === a.id) as any) ?? a;
      if (flags.has('json')) { console.log(JSON.stringify({ swapAllowance: cur.role === 'owner' ? cur.swapAllowance ?? null : undefined, effective: cur.swapAllowanceEffective, inEffect: cur.swapInEffect, swapBytes: cur.swapBytes, withheld: cur.swapWithheld })); return; }
      const setting = cur.swapAllowance ? `own setting ${cur.swapAllowance}` : 'no setting of its own (class or machine)';
      console.log(`${cur.name}: ${cur.role === 'owner' ? setting + ' · ' : ''}allowance ${cur.swapAllowanceEffective ?? 'unknown'}`
        + (cur.swapInEffect ? ` · container runs with ${cur.swapInEffect === 'off' ? 'no swap' : `${cur.swapInEffect} of swap`}` : '')
        + (cur.swapBytes !== undefined ? ` · ${mb(cur.swapBytes)} in swap now` : ''));
      if (cur.swapWithheld) console.log(`  ⚠ withheld: ${cur.swapWithheld}\n  Fix (the machine's owner): ${cur.swapFix}`);
      return;
    }
    case 'console': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot console <agent> [--check]'));
      const prefix = `/v1/agents/${a.id}/console-ui`;
      console.log(`${ctx.url}/#console=${encodeURIComponent(a.id)}`);
      if (!flags.has('check')) return;
      // What a browser does: load the document, then the module script it
      // names — through the proxy, on the same path the browser would use.
      // 2026.9 writes root-absolute links that only work once the proxy has
      // moved them under its prefix; a 401/404 here is the "Control UI did
      // not start" page.
      const doc = await api(ctx, `${prefix}/`);
      const html = await doc.text();
      if (!/text\/html/i.test(doc.headers.get('content-type') ?? '')) fail(`the console answered with ${doc.headers.get('content-type') ?? 'no content type'}, not a page`);
      const script = /<script[^>]*\ssrc="([^"]+)"/i.exec(html)?.[1];
      if (!script) fail('the console page names no app script');
      const scriptPath = script.startsWith('/') ? script : `${prefix}/${script.replace(/^\.\//, '')}`;
      const problems: string[] = [];
      if (!scriptPath.startsWith(`${prefix}/`)) problems.push(`app script points outside the console: ${script}`);
      const base = /data-openclaw-control-ui-base-path="([^"]*)"/.exec(html)?.[1];
      if (base !== undefined && base !== prefix) problems.push(`base path is "${base}", expected ${prefix}`);
      const js = await installRequest(`${ctx.url}${scriptPath}`, { headers: ctx.bearer ? { authorization: `Bearer ${ctx.bearer}` } : { cookie: ctx.cookie } });
      if (!js.ok) problems.push(`app script ${scriptPath} → HTTP ${js.status}`);
      else if (!/javascript/i.test(js.headers.get('content-type') ?? '')) problems.push(`app script served as ${js.headers.get('content-type')}`);
      // Hatchabot authenticates the settings read on behalf of this caller.
      const cfg = await installRequest(`${ctx.url}${prefix}/control-ui-config.json`, { headers: ctx.bearer ? { authorization: `Bearer ${ctx.bearer}` } : { cookie: ctx.cookie } });
      if (!cfg.ok) problems.push(`control-ui-config.json → HTTP ${cfg.status}`);
      if (problems.length) fail(`the console would not start in a browser:\n  ${problems.join('\n  ')}`);
      console.log(`ok: page, app script (${scriptPath.slice(prefix.length)}) and config all load through the proxy`);
      return;
    }
    case 'files':
    case 'ls': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot files <agent> [path]'));
      const path = rest.slice(1).join(' ');
      const r: any = await (await api(ctx, `/v1/agents/${a.id}/fs?path=${encodeURIComponent(path)}`)).json();
      const entries: any[] = r.entries ?? [];
      if (flags.has('json')) { console.log(JSON.stringify(r)); return; }
      console.log(`${a.name}: ~/${r.path || ''}  (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'})`);
      const size = (n: number) => { const u = ['B', 'KB', 'MB', 'GB']; let i = 0; let v = n; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return `${i ? v.toFixed(1) : v} ${u[i]}`; };
      for (const e of entries) {
        const when = e.mtime ? localTime(e.mtime) : '';
        console.log(`  ${e.type === 'dir' ? 'd' : e.type === 'link' ? 'l' : '-'}  ${(e.type === 'dir' ? '' : size(e.size)).padStart(9)}  ${when}  ${e.name}${e.type === 'dir' ? '/' : ''}`);
      }
      return;
    }
    case 'get': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot get <agent> <path> [-o file]'));
      const path = rest.slice(1).join(' ').trim() || fail('give the path inside the agent (see: hatchabot files <agent>)');
      // A folder comes as .tar.gz; a file as itself. Ask which it is first.
      // Its parts as the server reads them (cleanRelPath): `.` and `/` are
      // the home folder itself, not a file named "." (HB-0359).
      const parts = path.split('/').filter((s) => s !== '' && s !== '.');
      const parent = parts.slice(0, -1).join('/');
      const leaf = parts.at(-1) ?? '';
      let isDir = !leaf;
      if (leaf) {
        const listing: any = await (await api(ctx, `/v1/agents/${a.id}/fs?path=${encodeURIComponent(parent)}`)).json();
        isDir = (listing.entries ?? []).find((e: any) => e.name === leaf)?.type === 'dir';
      }
      const out = userPath(flags.get('out') ?? ((leaf || a.slug) + (isDir ? '.tar.gz' : '')));
      // A new 0600 file (the agent's files may hold its tokens), put in place
      // only once complete (saveTarget).
      const save = await saveTarget(out, 'nothing was downloaded');
      try {
        const res = await api(ctx, `/v1/agents/${a.id}/fs/${isDir ? 'archive' : 'file'}?path=${encodeURIComponent(parts.join('/'))}`);
        await save.receive(res);
      } finally { await save.close(); }
      save.status(`saved ${out}${isDir ? ' (folder as .tar.gz)' : ''}`);
      return;
    }
    case 'put': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot put <agent> <file> [dir] [--overwrite]'));
      const file = rest[1] ?? fail('give the file to upload');
      const dir = rest[2] ?? `.openclaw/agents/${a.slug}/agent`;
      const data = await readFile(userPath(file));
      const { basename: base } = await import('node:path');
      const name = base(file);
      const res = await api(ctx, `/v1/agents/${a.id}/fs/file?path=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}${flags.has('overwrite') ? '&overwrite=1' : ''}`,
        { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: data });
      const r: any = await res.json();
      if (!res.ok) fail(r.error ?? `upload failed (${res.status})`);
      console.log(`put ${name} (${r.size} bytes) into ~/${r.path || ''} of "${a.name}"`);
      return;
    }
    case 'ask': {
      const a = await resolveAgent(ctx, rest[0] ?? fail('usage: hatchabot ask <agent> <message>   (or pipe the message in)'));
      let text = rest.slice(1).join(' ').trim();
      if (!text || text === '-') {
        if (process.stdin.isTTY) console.error('type the message (end with Ctrl-D):');
        text = readFileSync(0, 'utf8').trim();
      }
      if (!text) fail('nothing to say');
      const r: any = await (await jsonPost(`/v1/agents/${a.id}/ask`, { text })).json();
      if (flags.has('json')) console.log(JSON.stringify({ agent: a.name, reply: r.reply }));
      else console.log(r.reply);
      return;
    }
    case 'tasks':
    case 'task': {
      const usage = 'usage: hatchabot tasks <agent> [add <name> (--every 30m | --cron "<expr>") [--message <text>] | run <task> [--wait] | runs <task> | pause <task> | resume <task> | rm <task>]';
      const a = await resolveAgent(ctx, rest[0] ?? fail(usage));
      const sub = rest[1];
      const base = `/v1/agents/${a.id}/crons`;
      const listTasks = async (): Promise<any[]> => ((await (await api(ctx, base)).json()) as any).crons ?? [];
      const pick = async (ref?: string): Promise<any> => {
        const { hit, problem } = matchTask(await listTasks(), ref ?? fail(usage));
        return hit ?? fail(problem!);
      };
      /** With `deadline` (a wait's): [] once it is over, the look cut off with it (HB-1068). */
      const runsOf = async (id: string, n: number, deadline?: number): Promise<any[]> => {
        const path = `${base}/${encodeURIComponent(id)}/runs?limit=${n}`;
        const got: any = deadline === undefined ? await (await api(ctx, path)).json() : await pollJson(ctx, path, deadline);
        return got?.runs ?? [];
      };
      const whenAgo = (ms?: number) => (ms ? ago(new Date(ms).toISOString()) : '-');
      const whenIn = (ms?: number) => {
        if (!ms) return '-';
        const m = Math.round((ms - Date.now()) / 60_000);
        return m <= 0 ? 'due now' : m < 90 ? `in ${m}m` : m < 2880 ? `in ${Math.round(m / 60)}h` : `in ${Math.round(m / 1440)}d`;
      };
      const schedule = (t: any) =>
        t.scheduleKind === 'every' && t.everyMs ? `every ${t.everyMs % 3_600_000 === 0 ? `${t.everyMs / 3_600_000}h` : t.everyMs % 60_000 === 0 ? `${t.everyMs / 60_000}m` : `${Math.round(t.everyMs / 1000)}s`}`
        : t.scheduleKind === 'cron' ? `${t.scheduleExpr}${t.scheduleTz ? ` ${t.scheduleTz}` : ''}`
        : t.scheduleKind === 'at' && t.atMs ? `once ${localTime(t.atMs, { zone: true })}`
        : String(t.scheduleKind ?? '?');
      const printRun = (r: any) => {
        console.log(`${localTime(r.runAtMs, { seconds: true, zone: true })}  ${r.status}${r.durationMs ? ` in ${Math.round(r.durationMs / 1000)}s` : ''}${r.delivered === false ? ' (not delivered)' : ''}`);
        if (r.error) console.log(`  error: ${r.error}`);
        if (r.summary) console.log(r.summary.split('\n').map((l: string) => `  ${l}`).join('\n'));
      };

      if (!sub) {
        const list = await listTasks();
        if (flags.has('json')) return console.log(JSON.stringify(list, null, 2));
        if (!list.some((t) => !t.system)) console.log(`"${a.name}" has no scheduled tasks of its own. Add one: hatchabot tasks "${a.name}" add <name> --every 1h --message "…"`);
        if (!list.length) return;
        const w = Math.max(4, ...list.map((t) => (t.name ?? '').length));
        for (const t of list) {
          console.log(`${t.id.slice(0, 8)}  ${(t.name ?? '').padEnd(w)}  ${schedule(t).padEnd(26)} ${t.enabled ? 'on ' : 'off'}  ${t.system ? 'built into OpenClaw  ' : ''}last: ${t.lastStatus ?? 'never'} ${t.lastRunAtMs ? whenAgo(t.lastRunAtMs) : ''}${t.consecutiveErrors ? ` (${t.consecutiveErrors} failing)` : ''}  next: ${t.enabled ? whenIn(t.nextRunAtMs) : 'paused'}`);
        }
        return;
      }
      if (sub === 'add') {
        const name = rest.slice(2).join(' ').trim() || fail(usage);
        const every = flags.get('every');
        const cron = flags.get('cron');
        if (!!every === !!cron) fail('give exactly one of --every <90s|30m|2h|1d> or --cron "<expr>"');
        const everyMinutes = every !== undefined
          ? durationMinutes(every) ?? fail(`--every "${every}" is not a duration like 90s, 30m, 2h or 1d`)
          : undefined;
        let message = flags.get('message');
        if (!message) {
          if (process.stdin.isTTY) console.error('what should it do each time? (end with Ctrl-D):');
          message = readFileSync(0, 'utf8').trim();
        }
        if (!message) fail('the task needs a message: what the agent is told each time it runs');
        const r: any = await (await jsonPost(base, {
          name, message, cron, everyMinutes, tz: flags.get('tz'), announce: !flags.has('quiet'),
        })).json();
        if (flags.has('json')) return console.log(JSON.stringify(r));
        console.log(`task "${name}" added${r.id ? ` (${String(r.id).slice(0, 8)})` : ''}${r.tz ? `, its times in ${r.tz}` : ''} — ${flags.has('quiet') ? 'runs without posting to its chat' : 'each result is posted to its chat'}.`);
        return;
      }
      if (sub === 'run') {
        const t = await pick(rest[2]);
        // A history that can't be read now still has the list's last run to go by.
        const before = Math.max(t.lastRunAtMs ?? 0, ...(await runsOf(t.id, 1).catch(() => [])).map((r) => r.runAtMs));
        await jsonPost(`${base}/${encodeURIComponent(t.id)}/run`, {});
        if (!flags.has('wait')) return console.log(`"${t.name}" is running. How it went: hatchabot tasks "${a.name}" runs ${t.id.slice(0, 8)}`);
        const limit = minutesFlag(10);
        const deadline = Date.now() + limit * 60_000;
        for (;;) {
          const [latest] = await runsOf(t.id, 1, deadline).catch(() => []); // a read that failed: ask again
          if (latest && latest.runAtMs > before) {
            if (flags.has('json')) console.log(JSON.stringify(latest));
            else printRun(latest);
            if (latest.status !== 'ok') process.exitCode = 1;
            return;
          }
          if (Date.now() > deadline) fail(`no finished run of "${t.name}" within ${limit} min`);
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
      if (sub === 'runs') {
        const t = await pick(rest[2]);
        const n = Math.min(Math.max(Number(flags.get('limit') ?? 5) || 5, 1), 50);
        const runs = await runsOf(t.id, n);
        if (flags.has('json')) return console.log(JSON.stringify(runs, null, 2));
        if (!runs.length) return console.log(`"${t.name}" has not run yet.`);
        for (const r of runs) printRun(r);
        return;
      }
      if (sub === 'pause' || sub === 'resume') {
        const t = await pick(rest[2]);
        await jsonPost(`${base}/${encodeURIComponent(t.id)}`, { enabled: sub === 'resume' }, 'PATCH');
        console.log(`"${t.name}" ${sub === 'resume' ? 'resumed' : 'paused'}.`);
        return;
      }
      if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
        const t = await pick(rest[2]);
        if (!flags.has('yes')) {
          const ok = await askLine(`Remove the task "${t.name}" from "${a.name}"? [y/N] `);
          if (!/^y(es)?$/i.test(ok.trim())) fail('nothing removed');
        }
        await api(ctx, `${base}/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
        console.log(`task "${t.name}" removed.`);
        return;
      }
      fail(usage);
    }
    default:
      fail(`unknown command "${cmd}"\n\n${USAGE}`);
  }
}

// Run only when invoked as the CLI, not when a test imports this module for its
// exported helpers (runFolders, …). realpath BOTH sides: the `hatchabot` bin is
// a symlink, so a raw path compare left main() unrun and every command silent.
function invokedAsCli(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (invokedAsCli()) {
  main().catch((err) => fail(String(err?.message ?? err)));
}
