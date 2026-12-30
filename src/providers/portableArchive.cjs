// Runs in the source runtime's Node with its read-only volume, and in a private mock volume.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function snapshotDatabase(sourceFile, file) {
  const { DatabaseSync, backup } = require('node:sqlite');
  const source = new DatabaseSync(sourceFile, { readOnly: true });
  try {
    await backup(source, file);
    return;
  } catch (err) {
    // An idle WAL database may have neither sidecar. SQLite cannot initialize
    // them on the read-only mount (SQLITE_READONLY or SQLITE_CANTOPEN).
    if (![8, 14].includes(err.errcode & 255)) throw err;
  } finally { source.close(); }

  // With no journal, the main file is the complete committed database.
  // Accept its private copy only if it remained the same file, unchanged,
  // across the copy. Refuse a writer starting or checkpointing in between.
  function closedFile() {
    for (const suffix of ['-wal', '-journal']) {
      if (fs.lstatSync(sourceFile + suffix, { throwIfNoEntry: false })) throw Error('Pairing database is in use');
    }
    return fs.statSync(sourceFile, { bigint: true });
  }
  const before = closedFile();
  fs.copyFileSync(sourceFile, file);
  fs.chmodSync(file, 0o600);
  const after = closedFile();
  if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => before[key] !== after[key])) throw Error('Pairing database changed');
}

// Apply the same exclusions to the live size estimate and the stopped snapshot.
// Only staged replacements may enter the tar under one of the excluded names.
async function stagePairing(volume, stage, stateRoot, carried, approvalStems, args, files, measuring) {
  function regular(name) {
    const file = path.join(volume, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile()) throw Error('Invalid pairing file');
    return true;
  }
  function destination(name) {
    const file = path.join(stage, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return file;
  }
  const migrated = stateRoot !== '/home/node' && regular('.openclaw/.agentclaw-home-v2');
  for (const prefix of migrated ? ['.openclaw/'] : ['', '.openclaw/']) {
    const credentials = prefix + 'credentials/';
    const state = prefix + 'state/';
    for (const dir of [credentials, state]) {
      const stat = fs.lstatSync(path.join(volume, dir.slice(0, -1)), { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw Error('Invalid pairing directory');
    }
    args.push('--exclude=./' + credentials + '*-pairing.json*', '--exclude=./' + credentials + '*-allowFrom.json*');
    const directory = path.join(volume, credentials);
    if (carried.size && fs.existsSync(directory)) {
      for (const name of fs.readdirSync(directory)) {
        const pending = name.endsWith('-pairing.json');
        if (!pending && !name.endsWith('-allowFrom.json')) continue;
        const stem = name.slice(0, -(pending ? '-pairing.json' : '-allowFrom.json').length);
        if (pending ? !carried.has(stem) : !approvalStems.has(stem)) continue;
        const rel = credentials + name;
        if (!regular(rel)) continue;
        const file = destination(rel);
        const account = carried.get(stem);
        if (pending && account) {
          const data = JSON.parse(fs.readFileSync(path.join(volume, rel), 'utf8'));
          const requests = Array.isArray(data) ? data : data.requests;
          const kept = requests.filter(r => !r.meta?.accountId || r.meta.accountId.toLowerCase() === account);
          if (!Array.isArray(data)) data.requests = kept;
          fs.writeFileSync(file, JSON.stringify(Array.isArray(data) ? kept : data), { mode: 0o600 });
        } else fs.copyFileSync(path.join(volume, rel), file);
        fs.utimesSync(file, 0, 0);
        files.push(rel);
      }
    }
    const rel = state + 'openclaw.sqlite';
    args.push('--exclude=./' + rel + '*');
    if (!regular(rel)) {
      if (regular(rel + '-wal') || regular(rel + '-journal')) throw Error('Missing pairing database');
      continue;
    }
    const file = destination(rel);
    if (measuring) {
      await snapshotDatabase(path.join(volume, rel), file);
    } else {
      // A stopped source may need journal recovery even on a read-only mount.
      fs.copyFileSync(path.join(volume, rel), file);
      fs.chmodSync(file, 0o600);
      for (const suffix of ['-wal', '-journal']) {
        if (regular(rel + suffix)) fs.copyFileSync(path.join(volume, rel + suffix), file + suffix);
      }
    }
    filterPairingDatabase(file, carried);
    fs.utimesSync(file, 0, 0);
    files.push(rel);
  }
}

function filterPairingDatabase(file, carried) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON');
    for (const table of ['channel_pairing_requests', 'channel_pairing_allow_entries']) {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) continue;
      for (const stats of ['sqlite_stat1', 'sqlite_stat4']) {
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(stats)) {
          db.prepare('DELETE FROM ' + stats + ' WHERE tbl = ?').run(table);
        }
      }
      // Older versions can have an empty table with an earlier set of columns.
      if (!db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()) continue;
      if (carried.size) {
        db.prepare('DELETE FROM ' + table + ` WHERE NOT EXISTS (
          SELECT 1 FROM json_each(?) AS channel WHERE lower(channel_key) = channel.key
            AND (channel.value IS NULL OR lower(account_id) = channel.value))`).run(JSON.stringify(Object.fromEntries(carried)));
      } else {
        db.exec('DELETE FROM ' + table);
      }
    }
    // Rebuild the copy without free pages that could still hold old user IDs.
    db.exec('VACUUM');
  } finally { db.close(); }
}

// A key file OpenClaw reads beside its settings (dotenv), less the lines that
// stay behind. Null when line by line nothing can say what it holds: it is not
// UTF-8 text (UTF-16, say), or a value is not on the line of its name, or runs on.
function keyLines(bytes, stays) {
  if (bytes.includes(0)) return null;
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  const kept = [];
  let bare = false;
  for (const line of bytes.toString('latin1').split(/(?<=\r\n|\n|\r(?!\n))/)) {
    if (bare && /^\s*['"`]/.test(line)) return null;
    const [, name, value = ''] = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=|:(?=\s))[ \t]*([^\r\n]*)/.exec(line) ?? [];
    if (/^['"`]/.test(value) && !/^(['"`])(?:\\\1|(?!\1).)*\1\s*(?:#.*)?$/.test(value)) return null;
    if (line.trim()) bare = !!name && !value.trim();
    if (!stays(line, name, /^(['"`]?)(.*)\1\s*(?:#.*)?$/.exec(value)?.[2].trim())) kept.push(line);
  }
  return kept.join('');
}

// The apps OpenClaw talks through, as its variables begin. What one of them
// keeps its token in stays behind with it.
const CHAT_APPS = ['telegram', 'discord', 'slack', 'matrix', 'mattermost', 'msteams', 'googlechat', 'signal', 'whatsapp', 'irc', 'line', 'feishu', 'zalo', 'twitch', 'nostr', 'nextcloud_talk', 'synology_chat', 'tlon', 'bluebubbles'];
const appOf = name => /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY)$/.test(name) ? CHAT_APPS.find(app => name.startsWith(app.toUpperCase() + '_')) : undefined;
// A bot's token by its look, whoever's: Telegram's, Slack's, Discord's.
const BOT_TOKEN = /\d{6,}:[\w-]{30,}|\bx(?:ox[a-z]|app)-[\w-]{10,}|\b[\w-]{23,28}\.[\w-]{6,7}\.[\w-]{27,}\b/;

function stagingFull(err) {
  // SQLite reports SQLITE_FULL (13), including during backup or VACUUM.
  return err.code === 'ENOSPC' || err.code === 'EDQUOT' || (err.errcode & 255) === 13;
}

// This helper runs on the agent's own image with no -e, so its environment is
// that image's ENV. An image that chooses its own settings file reopens it after
// a restore that filtered another (HB-1855), even behind a Hatchabot setting
// naming the same file, which a copy does not carry: refused in every mode.
function imageChoosesConfig() {
  let value = process.env.OPENCLAW_CONFIG_PATH;
  if (!value) return false;
  if (value.startsWith('~/')) {
    if (!process.env.HOME) return true;
    value = process.env.HOME + value.slice(1);
  }
  return !value.startsWith('/') || path.posix.normalize(value) !== '/home/node/.openclaw/openclaw.json';
}

async function archive() {
  if (imageChoosesConfig()) {
    throw Error('Its image chooses its own OpenClaw settings file (OPENCLAW_CONFIG_PATH), which a copy cannot carry. Take OPENCLAW_CONFIG_PATH out of its image and keep its settings in openclaw.json, then Rebuild it and try again.');
  }
  const [root, operation, settings, ...excludes] = process.argv.slice(1);
  const { slug, purpose, stateRoot, workspace, registrationOnly, telegram, telegramDigest, selector, standardEnv, allowedEnv, appDigests = [] } = JSON.parse(settings);
  const volume = fs.realpathSync(root);
  const temp = require('node:os').tmpdir();
  let stage, staged = false;
  try {
    stage = fs.mkdtempSync(path.join(temp, 'portable-'));
    const modern = '.openclaw/openclaw.json', legacy = 'openclaw.json';
    if (fs.lstatSync(path.join(volume, '.openclaw'), { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('The OpenClaw directory is a symbolic link.');
    const configs = new Map();
    const omitted = new Set();
    const hidden = new Set([modern, legacy]);
    const outside = () => Error('The selected OpenClaw configuration must be a file inside the agent home.');
    const volumeName = name => {
      // A pattern or parent traversal cannot identify a config in this archive.
      if (!name || name.split('/').some(part => !/^[\w .-]+$/.test(part) || part === '..' || part === '.')) throw outside();
      return name;
    };
    // Hatchabot's own selector comes as the provider found it on the volume, mounted at /home/node.
    const selectedName = value => {
      if (!value.startsWith('/home/node/')) throw outside();
      return volumeName(value.slice('/home/node/'.length));
    };
    // A config's own selector is a path in the gateway's container, whose volume a legacy
    // mount puts at /home/node/.openclaw. A relative path is not resolved: refused.
    const declaredName = value => {
      const full = typeof value === 'string' && value.startsWith('~/') ? '/home/node/' + value.slice(2) : value;
      const home = stateRoot === '/home/node' ? '/home/node/.openclaw/' : '/home/node/';
      if (typeof full !== 'string' || !full.startsWith(home)) throw outside();
      return volumeName(full.slice(home.length));
    };
    function read(name) {
      if (configs.has(name)) return configs.get(name);
      const file = path.join(volume, name);
      if (!fs.existsSync(file)) return;
      if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) throw Error('The OpenClaw configuration must be a regular file.');
      let config;
      try {
        const input = fs.readFileSync(file, 'utf8');
        try { config = JSON.parse(input); }
        catch {
          const fromRuntime = require('node:module').createRequire('/usr/local/lib/node_modules/openclaw/package.json');
          config = fromRuntime('json5').parse(input);
        }
      } catch { throw Error('The OpenClaw configuration could not be read for the portable copy.'); }
      configs.set(name, config);
      hidden.add(name);
      return config;
    }
    // Collect references before modifying either layout, including OpenClaw SecretRefs.
    function inspect(value, references) {
      if (typeof value === 'string' && references) {
        for (const match of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) references.add(match[1]);
      } else if (value && typeof value === 'object') {
        if (Object.hasOwn(value, '$include')) throw Error('Inline the OpenClaw $include files before making a portable copy.');
        if (references && value.source === 'env' && typeof value.id === 'string') references.add(value.id);
        for (const child of Object.values(value)) inspect(child, references);
      }
    }
    const modernConfig = read(modern), legacyConfig = read(legacy);
    const primary = stateRoot === '/home/node' ? legacyConfig ?? modernConfig : modernConfig ?? legacyConfig;
    // Restore provisions the conventional config. Put the selected settings there and leave
    // the selector and raw alternate behind. Inspect both primary files for their aliases.
    const selectors = new Set(selector ? [selectedName(selector)] : []);
    for (const config of configs.values()) {
      for (const env of [config.env, config.env?.vars]) if (env?.OPENCLAW_CONFIG_PATH) selectors.add(declaredName(env.OPENCLAW_CONFIG_PATH));
    }
    let selected;
    for (const name of selectors) {
      const config = read(name);
      if (!config) throw Error('The selected OpenClaw configuration could not be found in the agent home.');
      selected ??= config;
    }
    const active = selected ?? primary;
    // The selected configuration supplies custom channels. Hatchabot restores
    // Telegram from the manifest even if its channel defaults are missing.
    const carried = new Map();
    const approvalStems = new Set();
    if (purpose === 'run-elsewhere' && !registrationOnly) {
      for (const [name, config] of Object.entries(active?.channels ?? {})) {
        const kind = name.toLowerCase();
        if (['slack', 'discord', 'telegram'].includes(kind)) continue;
        carried.set(kind, null);
        approvalStems.add(kind);
        const accounts = Object.keys(config?.accounts ?? {});
        for (const id of accounts.length ? accounts : ['default']) approvalStems.add(kind + '-' + id.toLowerCase());
      }
      if (telegram) {
        carried.set('telegram', telegram.toLowerCase());
        approvalStems.add('telegram');
        approvalStems.add('telegram-' + telegram.toLowerCase());
      }
    }
    const carriesOwner = id => typeof id === 'string' && id.includes(':') && carried.has(id.split(':')[0]);
    for (const config of configs.values()) {
      inspect(config);
      for (const env of [config.env, config.env?.vars]) {
        const dir = env?.OPENCLAW_STATE_DIR;
        if (dir && path.resolve('/home/node', dir.replace(/^~\//, '')) !== '/home/node/.openclaw') {
          throw Error('This agent uses a nonstandard OpenClaw state directory. Its portable copy requires the standard agent home.');
        }
      }
      for (const [kind, channel] of Object.entries(config.channels ?? {})) {
        if (!carried.has(kind.toLowerCase())) inspect(channel, omitted);
      }
      if (Array.isArray(config.commands?.ownerAllowFrom)) {
        for (const owner of config.commands.ownerAllowFrom) if (!carriesOwner(owner)) inspect(owner, omitted);
      }
      const tg = config.channels?.telegram;
      if (carried.has('telegram') && tg) {
        const tokenRefs = new Set();
        for (const key of ['botToken', 'tokenFile', 'webhookSecret']) inspect(tg[key], tokenRefs);
        for (const [id, account] of Object.entries(tg.accounts ?? {})) {
          if (id === telegram) {
            for (const key of ['botToken', 'tokenFile', 'webhookSecret']) inspect(account?.[key], tokenRefs);
          } else inspect(account, omitted);
        }
        tokenRefs.delete('TELEGRAM_BOT_TOKEN');
        for (const name of tokenRefs) omitted.add(name);
      }
    }
    // A config can change between preflight and the stopped snapshot.
    if (allowedEnv?.some(name => omitted.has(name))) throw Error('Channel environment references changed. Download a new copy.');
    const token = active?.env?.vars?.TELEGRAM_BOT_TOKEN ?? active?.env?.TELEGRAM_BOT_TOKEN;
    const telegramEnv = telegram && typeof token === 'string' && require('node:crypto').createHash('sha256').update(token).digest('hex') === telegramDigest;
    // What a chat app's variable is called, or holds its token, stays behind
    // (HB-1782). One of another value, for a script of the agent's own say,
    // stays with them, and is named for its owner (HB-2133).
    const staying = new Set([...standardEnv, ...omitted, 'OPENCLAW_CONFIG_PATH']);
    const isAppToken = value => typeof value === 'string' && [...appDigests, telegramDigest].includes(require('node:crypto').createHash('sha256').update(value).digest('hex'));
    // In a longer text too: https://api.telegram.org/bot<token>/sendMessage, or a comment that ends with it.
    const holdsToken = text => typeof text === 'string' && (BOT_TOKEN.test(text) ||
      text.split(/[^\w.:-]+/).some(word => [word, word.replace(/^bot/, '')].some(w => isAppToken(w) || isAppToken(w.replace(/^[.:-]+|[.:-]+$/g, '')))));
    const staysBehind = name => { const app = appOf(name); return staying.has(name) || (!!app && !carried.has(app.replaceAll('_', '-'))); };
    const left = { names: new Set(), files: [], apps: new Set() };
    const files = [];
    const destinations = [legacy, modern].filter(name => configs.has(name));
    if (!primary && selected) destinations.push(fs.existsSync(path.join(volume, '.openclaw')) ? modern : legacy);
    for (const name of destinations) {
      let config = structuredClone(selected ?? configs.get(name));
      if (registrationOnly) {
        const entry = { workspace };
        config = { agents: config.agents?.entries ? { entries: { [slug]: entry } } : { list: [{ id: slug, ...entry }] } };
      } else {
        for (const kind of Object.keys(config.channels ?? {})) {
          if (carried.has(kind.toLowerCase())) continue;
          delete config.channels[kind];
          // Hatchabot's own three are said to stay where they are listed.
          if (!['telegram', 'slack', 'discord', 'defaults'].includes(kind.toLowerCase())) left.apps.add(kind);
        }
        if (carried.has('telegram') && config.channels?.telegram) {
          // Restore recreates the sole account. Carry its effective settings as
          // channel defaults so replacing the accounts table preserves them.
          const tg = config.channels.telegram;
          const settings = { ...tg, ...tg.accounts?.[telegram] };
          for (const key of ['accounts', 'botToken', 'tokenFile', 'webhookSecret']) delete settings[key];
          config.channels.telegram = settings;
        }
        if (Array.isArray(config.commands?.ownerAllowFrom)) {
          const owners = config.commands.ownerAllowFrom.filter(carriesOwner);
          config.commands.ownerAllowFrom = owners.length ? owners : ['telegram:0'];
        }
        if (Array.isArray(config.bindings)) config.bindings = config.bindings.filter(b => {
          const kind = b?.match?.channel?.toLowerCase();
          return !kind || (carried.has(kind) && (kind !== 'telegram' || !b.match.accountId || b.match.accountId === telegram));
        });
        for (const env of [config.env, config.env?.vars]) {
          for (const key of Object.keys(env ?? {})) {
            if (!staysBehind(key) && !holdsToken(env[key])) continue;
            // Its settings file is the one in the copy, wherever it was.
            if (key !== 'OPENCLAW_CONFIG_PATH' && !isAppToken(env[key])) left.names.add(key);
            delete env[key];
          }
        }
      }
      const file = path.join(stage, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
      fs.utimesSync(file, 0, 0);
      files.push(name);
    }
    const keyFiles = ['.env', '.openclaw/.env', '.config/openclaw/gateway.env'];
    for (const name of keyFiles) {
      const stat = fs.lstatSync(path.join(volume, name), { throwIfNoEntry: false });
      if (!stat) continue;
      const named = new Set();
      const kept = !stat.isFile() || stat.size > 2 ** 20 ? null : keyLines(fs.readFileSync(path.join(volume, name)), (line, variable, value) => {
        if (!holdsToken(line) && !(variable && staysBehind(variable)) && !line.split(/[^\w.:-]+/).some(word => staying.has(word))) return false;
        if (variable && !isAppToken(value)) named.add(variable);
        return true;
      });
      if (kept === null) { left.files.push((stateRoot === '/home/node' ? '~/.openclaw/' : '~/') + name); continue; }
      for (const variable of named) left.names.add(variable);
      const file = path.join(stage, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, kept, { encoding: 'latin1', mode: 0o600 });
      fs.utimesSync(file, 0, 0);
      files.push(name);
    }
    const args = ['cz', ...excludes, ...keyFiles.map(name => '--exclude=./' + name)];
    const measuring = operation !== 'write';
    try { await stagePairing(volume, stage, stateRoot, carried, approvalStems, args, files, measuring); }
    catch (err) {
      if (stagingFull(err)) throw err;
      throw Error('The channel pairing data could not be read for the portable copy.');
    }
    staged = true;
    const report = bytes => fs.writeFileSync(1, JSON.stringify({ bytes, omittedEnv: [...omitted], telegramEnv: !!telegramEnv, leftOut: { names: [...left.names], files: left.files, apps: [...left.apps] } }));
    if (operation === 'inspect') {
      report(0);
      return;
    }
    for (const name of hidden) {
      if (name === legacy || name === modern) args.push('--exclude=./' + name + '*');
      else for (const suffix of ['', '.bak*', '.agentclaw-bak', '.hatchabot-*.tmp']) args.push('--exclude=./' + name + suffix);
    }
    args.push('-C', volume, '.');
    if (files.length) args.push('-C', stage, ...files);
    const tar = spawn('tar', args, { stdio: ['ignore', measuring ? 'pipe' : 'inherit', 'inherit'] });
    let bytes = 0;
    if (measuring) tar.stdout.on('data', chunk => { bytes += chunk.length; });
    await new Promise((resolve, reject) => {
      tar.once('error', reject);
      // Measured while the agent works, 1 says a file changed as it was read: the size is an estimate then anyway (HB-2136).
      tar.once('close', code => code === 0 || (measuring && code === 1) ? resolve() : reject(Error('Could not read the complete volume archive.')));
    });
    if (measuring) report(bytes);
  } catch (err) {
    if (!staged && stagingFull(err)) {
      throw Error(`The archive helper's temporary disk (${temp}) is full. It needs space to stage the portable copy.`);
    }
    throw err;
  } finally { if (stage) fs.rmSync(stage, { recursive: true, force: true }); }
}
archive().catch(err => { fs.writeSync(2, err.message); process.exitCode = 1; });
