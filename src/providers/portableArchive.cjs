// Runs in the source runtime's Node with its read-only volume, and in a private mock volume.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function archive() {
  const [root, operation, settings, ...excludes] = process.argv.slice(1);
  const { slug, workspace, registrationOnly, telegram, telegramDigest, selector, standardEnv, allowedEnv } = JSON.parse(settings);
  const volume = fs.realpathSync(root);
  const stage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'portable-'));
  try {
    const modern = '.openclaw/openclaw.json', legacy = 'openclaw.json';
    if (fs.lstatSync(path.join(volume, '.openclaw'), { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('The OpenClaw directory is a symbolic link.');
    const configs = new Map();
    const omitted = new Set();
    const hidden = new Set([modern, legacy]);
    const selectedName = value => {
      // An outside path, pattern or parent traversal cannot identify a config in this archive.
      const name = value.replace(/^(?:\/home\/node\/|~\/|\.\/)/, '');
      if (!name || name.split('/').some(part => !/^[\w .-]+$/.test(part) || part === '..' || part === '.')) {
        throw Error('The selected OpenClaw configuration must be a file inside the agent home.');
      }
      return name;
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
    const primary = modernConfig ?? legacyConfig;
    // Restore provisions the conventional config. Put the selected settings there and leave
    // the selector and raw alternate behind. Inspect both primary files for their aliases.
    const selectors = new Set([selector]);
    for (const config of configs.values()) {
      for (const env of [config.env, config.env?.vars]) if (env?.OPENCLAW_CONFIG_PATH) selectors.add(env.OPENCLAW_CONFIG_PATH);
    }
    let selected;
    for (const value of selectors) {
      if (!value) continue;
      const config = read(selectedName(value));
      if (!config) throw Error('The selected OpenClaw configuration could not be found in the agent home.');
      selected ??= config;
    }
    for (const config of configs.values()) {
      inspect(config);
      for (const env of [config.env, config.env?.vars]) {
        const dir = env?.OPENCLAW_STATE_DIR;
        if (dir && path.resolve('/home/node', dir.replace(/^~\//, '')) !== '/home/node/.openclaw') {
          throw Error('This agent uses a nonstandard OpenClaw state directory. Its portable copy requires the standard agent home.');
        }
      }
      inspect(config.channels?.slack, omitted);
      inspect(config.channels?.discord, omitted);
      const tg = config.channels?.telegram;
      if (!telegram) inspect(tg, omitted);
      else if (tg) {
        const carried = new Set();
        for (const key of ['botToken', 'tokenFile', 'webhookSecret']) inspect(tg[key], carried);
        for (const [id, account] of Object.entries(tg.accounts ?? {})) {
          if (id === telegram) {
            for (const key of ['botToken', 'tokenFile', 'webhookSecret']) inspect(account?.[key], carried);
          } else inspect(account, omitted);
        }
        carried.delete('TELEGRAM_BOT_TOKEN');
        for (const name of carried) omitted.add(name);
      }
    }
    // A config can change between preflight and the stopped snapshot.
    if (allowedEnv?.some(name => omitted.has(name))) throw Error('Channel environment references changed. Download a new copy.');
    const active = selected ?? primary;
    const token = active?.env?.vars?.TELEGRAM_BOT_TOKEN ?? active?.env?.TELEGRAM_BOT_TOKEN;
    const telegramEnv = telegram && typeof token === 'string' && require('node:crypto').createHash('sha256').update(token).digest('hex') === telegramDigest;
    const files = [];
    const destinations = [legacy, modern].filter(name => configs.has(name));
    if (!primary && selected) destinations.push(fs.existsSync(path.join(volume, '.openclaw')) ? modern : legacy);
    for (const name of destinations) {
      let config = structuredClone(selected ?? configs.get(name));
      if (registrationOnly) {
        const entry = { workspace };
        config = { agents: config.agents?.entries ? { entries: { [slug]: entry } } : { list: [{ id: slug, ...entry }] } };
      } else {
        for (const kind of ['discord', 'slack']) delete config.channels?.[kind];
        if (telegram && config.channels?.telegram) {
          // Restore recreates the sole account. Carry its effective settings as
          // channel defaults so replacing the accounts table preserves them.
          const tg = config.channels.telegram;
          const settings = { ...tg, ...tg.accounts?.[telegram] };
          for (const key of ['accounts', 'botToken', 'tokenFile', 'webhookSecret']) delete settings[key];
          config.channels.telegram = settings;
        } else delete config.channels?.telegram;
        if (Array.isArray(config.bindings)) config.bindings = config.bindings.filter(b =>
          !['slack', 'discord', 'telegram'].includes(b?.match?.channel) ||
          (telegram && b.match.channel === 'telegram' && (!b.match.accountId || b.match.accountId === telegram)));
        for (const env of [config.env, config.env?.vars]) {
          for (const key of [...standardEnv, ...omitted, 'OPENCLAW_CONFIG_PATH']) delete env?.[key];
        }
      }
      const file = path.join(stage, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
      fs.utimesSync(file, 0, 0);
      files.push(name);
    }
    const args = ['cz', ...excludes, '--exclude=./.env', '--exclude=./.openclaw/.env'];
    for (const name of hidden) {
      if (name === legacy || name === modern) args.push('--exclude=./' + name + '*');
      else args.push('--exclude=./' + name, '--exclude=./' + name + '.bak*');
    }
    args.push('-C', volume, '.');
    if (files.length) args.push('-C', stage, ...files);
    const measuring = operation === 'measure';
    const tar = spawn('tar', args, { stdio: ['ignore', measuring ? 'pipe' : 'inherit', 'inherit'] });
    let bytes = 0;
    if (measuring) tar.stdout.on('data', chunk => { bytes += chunk.length; });
    await new Promise((resolve, reject) => {
      tar.once('error', reject);
      tar.once('close', code => code === 0 ? resolve() : reject(Error('Could not read the complete volume archive.')));
    });
    if (measuring) fs.writeFileSync(1, JSON.stringify({ bytes, omittedEnv: [...omitted], telegramEnv: !!telegramEnv }));
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}
archive().catch(err => { fs.writeSync(2, err.message); process.exitCode = 1; });
