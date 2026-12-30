/**
 * Invented household fleet for the screenshots on hatchabot.com and in the
 * deck. No real names, tokens, agents or usage figures — the shots are the
 * real web/index.html driven by this stubbed `window.fetch`.
 *
 * Regenerate with: node scripts/screenshots.mjs
 */
export const STUB = `(() => {
  window.HATCHABOT_VERSION = '__VERSION__';
  const now = new Date().toISOString();
  // Set by scripts/screenshots.mjs only: the pictures also show weekly cost
  // chips and one agent stuck in a loop. The click-through (which shares this
  // stub) sets its own costs and incidents per scenario, so it gets neither.
  const SHOT = !!window.__HB_SHOT;
  const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
  let n = 0;
  const A = (name, group, icon, color, extra = {}) => ({
    id: 'a' + (++n), name, group, icon, iconColor: color,
    slug: name.toLowerCase().replace(/\\W+/g, '-'), state: 'RUNNING', role: 'owner',
    ownerId: 'o1', aiProfileId: 'p1', hostId: 'h1', model: 'claude-sonnet-5',
    createdAt: now, updatedAt: now, runtimeRef: 'docker://x', hasGateway: true,
    botUsername: name.replace(/\\W+/g, '') + 'Bot',
    deepLink: 'https://t.me/x', sharedMemory: true, otherChannels: [],
    persona: 'Helps with ' + name.toLowerCase() + '.', dataSources: [], envVars: [], ...extra,
  });
  const AGENTS = [
    A('Homework Helper', 'Family', '🎓', '#5a7fd6'),
    A('Soccer Schedule', 'Family', '⚽', '#3aa36b', { otherChannels: [{ kind: 'discord', displayName: '@soccer in Rivergate FC' }] }),
    A('Piano Practice', 'Family', '🎵', '#8a6fd0', { webOnly: true, botUsername: undefined, deepLink: undefined }),
    A('Meal Planner', 'Household', '🥗', '#3aa36b'),
    A('Grocery Runner', 'Household', '🛒', '#e0a13a', { state: 'REBUILDING' }),
    A('Home Maintenance', 'Household', '🔧', '#7a8a9a'),
    A('Travel Planner', 'Household', '🧭', '#d0703a', { otherChannels: [{ kind: 'slack', displayName: '@travel in Family HQ' }] }),
    A('Budget Tracker', 'Money', '💰', '#c9b03a'),
    A('Stock Watcher', 'Money', '📈', '#2f9e8f'),
    A('Tax Filing', 'Money', '🧾', '#d05a5a', { state: 'STOPPED' }),
    A('To Do', 'Household', '☑️', '#3a8fd0', !SHOT ? {} : { stuck: [{ id: 'i1', signal: 'task-failing', text: 'Stuck: the morning reminder task failed 3 runs in a row', fix: 'ask your Hatchabot agent to look at it' }] }),
    A('Garden Notes', 'Household', '🌱', '#3aa36b', { webOnly: true, botUsername: undefined, deepLink: undefined }),
    A('Car Upkeep', 'Money', '🚗', '#d05a5a'),
    A('Hatchabot', '', '🐣', '#e0a13a', { ops: true, slug: 'hatchabot', webOnly: true, botUsername: undefined, deepLink: undefined }),
  ];
  const PROFILE = { id: 'p1', name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key', credential: 'api-key', mine: true, inUse: { mine: AGENTS.length, others: 0 },
    ownerId: 'o1', model: 'claude-sonnet-5', models: [], shared: true, defaultSource: true };
  // 168 hourly buckets (a week), oldest first — the shape /v1/ai-profiles/usage returns.
  const shape = [0,0,1,2,5,9,12,14,13,10,7,5,3,2,1,1,0,0,1,3,6,10,13,14,12,9,6,4,2,1,1,0];
  const hourly = Array.from({ length: 168 }, (_, i) => {
    const at = new Date(Date.now() - (167 - i) * 3600000);
    const ok = Math.max(0, Math.round(shape[i % shape.length] * (1 + ((i * 7) % 5) / 10)));
    return { hour: at.toISOString().slice(0, 13), ok, limited: i === 119 ? 3 : 0 };
  });
  const USAGE = { sampledAt: now, sampling: false, sources: [{
    id: 'p1', name: PROFILE.name, agents: 15, status: 'ok',
    lastOkAt: ago(3), lastLimitAt: ago(1180), limitHits7d: 4, tokensSince: ago(60 * 24 * 7),
    window5h: { requests: 214, limited: 0, failed: 0, tokens: 1_900_000 },
    window7d: { requests: 1_900, limited: 4, failed: 0, tokens: 25_000_000 },
    topAgents: [
      { name: 'Meal Planner', requests: 486, tokens: 6_100_000, limited: 0 },
      { name: 'Budget Tracker', requests: 402, tokens: 5_200_000, limited: 0 },
      { name: 'Homework Helper', requests: 351, tokens: 4_400_000, limited: 2 },
      { name: 'Stock Watcher', requests: 288, tokens: 3_600_000, limited: 0 },
      { name: 'Grocery Runner', requests: 174, tokens: 2_100_000, limited: 0 },
    ],
    hourly,
    others: { agents: 3, requests5h: 46, requests7d: 388 },
  }] };
  // A week at API prices per agent — the shape /v1/costs returns. Made-up figures.
  const c = (weekly, extra = {}) => ({ cost: weekly, weekly, monthly: Math.round(weekly * 30 / 7 * 100) / 100,
    tier: weekly >= 100 ? 4 : weekly >= 50 ? 3 : weekly >= 10 ? 2 : 1, priced: true, ...extra });
  const COSTS = { days: 7, at: now, bands: [10, 50, 100], agents: {
    a1: c(6), a2: c(2), a3: c(0.5), a4: c(9), a5: c(4), a6: c(0.3), a7: c(12),
    a8: c(18), a9: { ...c(0), tier: 1, local: true }, a10: { ...c(0), tier: 0 }, a11: c(3), a12: c(0.4), a13: c(1.5), a14: c(5),
  } };
  // Usage (GET /v1/usage/periods and /v1/usage/spend): a week in 3-hour slices at
  // API prices, a day of requests, by part, by model and by agent. Made-up figures.
  const named = AGENTS.filter((a) => !a.ops);
  const weekly = { a1: 6, a2: 2, a3: 0.5, a4: 9, a5: 4, a6: 0.3, a7: 12, a8: 18, a10: 0, a11: 3, a12: 0.4, a13: 1.5 };
  const wave = (i) => 0.35 + 0.65 * Math.max(0, Math.sin(((i % 8) - 1.5) / 8 * Math.PI * 2)) * (1 + ((i * 5) % 7) / 14);
  const slices = Array.from({ length: 56 }, (_, i) => {
    const k = wave(i) * 1.02;
    return { at: new Date(Date.now() - (55 - i) * 3 * 3600000).toISOString(), input: Math.round(k * 0.031 * 1e4) / 1e4,
      cacheWrite: Math.round(k * 0.24 * 1e4) / 1e4, cacheRead: Math.round(k * 0.52 * 1e4) / 1e4, output: Math.round(k * 0.34 * 1e4) / 1e4,
      tokens: Math.round(k * 410000), ...(i === 38 ? { refused: 3 } : {}) };
  });
  const sum = (k) => Math.round(slices.reduce((t, b) => t + b[k], 0) * 100) / 100;
  const SPEND = { range: 'week', bucketHours: 3, buckets: slices,
    totals: { input: sum('input'), cacheWrite: sum('cacheWrite'), cacheRead: sum('cacheRead'), output: sum('output'),
      cost: Math.round((sum('input') + sum('cacheWrite') + sum('cacheRead') + sum('output')) * 100) / 100, tokens: slices.reduce((t, b) => t + b.tokens, 0) },
    planShare: 0, refused: 3, monthly: 0, models: [],
    choices: named.map((a) => ({ id: a.id, name: a.name, cost: weekly[a.id] ?? 0 })).sort((x, y) => y.cost - x.cost) };
  SPEND.monthly = Math.round(SPEND.totals.cost * 720 / 168 * 100) / 100;
  // By model: shares of the same total, so the pie adds up.
  SPEND.models = [['claude-sonnet-5', 0.71], ['claude-haiku-4-5', 0.17], ['claude-opus-4-8', 0.12]]
    .map(([model, f]) => ({ model, cost: Math.round(SPEND.totals.cost * f * 100) / 100 }));
  const dayHours = Array.from({ length: 24 }, (_, i) => ({ at: new Date(Date.now() - (23 - i) * 3600000).toISOString(),
    tokens: Math.round(wave(i) * 140000), requests: Math.round(wave(i) * 12), limited: 0 }));
  const PERIODS = { period: 'day', from: ago(1440), to: now, bucketMinutes: 60, buckets: dayHours,
    agents: named.map((a) => ({ id: a.id, name: a.name, state: a.state, tokens: Math.round((weekly[a.id] ?? 0) * 60000), requests: Math.round((weekly[a.id] ?? 0) * 6),
      limited: 0, failed: 0, billing: 'api', profileName: PROFILE.name, model: a.model, cost: null })),
    totals: { tokens: dayHours.reduce((t, b) => t + b.tokens, 0), requests: dayHours.reduce((t, b) => t + b.requests, 0), limited: 0, failed: 0 },
    byBilling: { included: 0, api: dayHours.reduce((t, b) => t + b.tokens, 0), local: 0 }, cost: null, sampledAt: now, alerts: [],
    rightSize: { line: 'Saved by cheaper models this month: about $11 at API prices', savingUSD: 11.2, apiUSD: 11.2, planUSD: 0, month: now.slice(0, 7), rows: [] },
    pricing: { hours: 24, total: 8.1, monthly: 243, parts: { input: 0.25, cacheWrite: 1.9, cacheRead: 4.1, output: 1.85 }, billing: { api: 8.1, plan: 0 },
      models: SPEND.models.map((m) => ({ model: m.model, cost: Math.round(m.cost / 7 * 100) / 100 })),
      agents: Object.fromEntries(named.map((a) => [a.id, { cost: Math.round((weekly[a.id] ?? 0) / 7 * 100) / 100, parts: {} }])) } };
  const searchMonth = new Date(now.slice(0, 7) + '-01T00:00:00.000Z');
  const nextMonth = new Date(searchMonth);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const searchPeriod = { start: searchMonth.toISOString(), end: nextMonth.toISOString(), basis: 'calendar',
    elapsedDays: (Date.now() - searchMonth.getTime()) / 86400000, days: (nextMonth - searchMonth) / 86400000 };
  const access = a => ({
    agentId: a.id, name: a.name, state: a.state, checkedAt: null,
    groups: [{ key: 'ai', title: 'AI source', rows: [{ kind: 'ai', subject: PROFILE.id, label: PROFILE.name,
      intended: true, managed: true, verified: { status: 'unknown' }, note: 'Set at build time.' }] }],
    notChecked: ['Accounts saved in the workspace'], summary: { mismatches: 0, missing: 0, pending: 0, rows: 1 },
  });
  const modelList = { models: ['claude-opus-4-8', 'claude-sonnet-5', 'claude-haiku-4-5', 'claude-fable-5'], source: 'curated' };
  const R = {
    '/v1/costs': SHOT ? COSTS : { ...COSTS, agents: {} },
    '/v1/usage/spend': SPEND,
    '/v1/usage/periods': PERIODS,
    '/v1/web-search': { mode: 'auto', active: 'brave', moving: false, keySet: true },
    '/v1/web-search/usage': { period: searchPeriod, brave: 0, other: 0, cached: 0, failed: 0,
      byDay: [{ day: now.slice(0, 10), brave: 0, other: 0 }], byAgent: [], allowance: { kind: 'credit', free: 1000, used: 0, left: 1000 },
      price: { per1000: 5, monthlyCredit: 5 }, cost: { gross: 0, net: 0, projectedNet: 0 }, projected: 0, active: 'brave', keySet: true },
    '/v1/openclaw/agents': { agents: [] },
    '/v1/runtime/capabilities': { image: 'hatchabot-runtime:latest', tools: { openclaw: 'OpenClaw 2026.7.1-2' }, missing: [], probedAt: now },
    '/v1/embed-default': { default: 'baked', total: AGENTS.length, shared: 0, pending: 0 },
    '/v1/embedder': { embedder: 'absent', door: 'absent', enabled: false, modelPresent: false },
    '/v1/operator-profile': { content: '' },
    '/v1/second-factor': { factors: [], backupCodes: 0, need: 'missing', ownerRights: true, methods: [], publicAddress: false,
      localAccount: false, passkeyAddress: null, passkeyHere: false },
    '/v1/accounts': { accounts: [] },
    '/v1/machine-defaults': { defaults: [{ key: 'newBudget', label: 'Monthly budget for new agents', help: 'US dollars per month',
      applies: 'to agents created from now on', value: 'off', fallback: 'off', set: false }] },
    '/v1/cli-tokens': [],
    '/v1/public-access': { on: false, serving: false, listening: false, provider: 'funnel', url: null, port: 8444, funnelPort: 8443,
      invitedOnly: true, guestsWithoutSecondFactor: false, withoutSecondFactor: [], safeguards: [], failing: [], checkedAt: now,
      guestsConfirmText: 'Chat guests can sign in with a password.', confirmText: 'This makes your sign-in page reachable from the internet.' },
    '/v1/slack-apps': { kind: 'slack', bots: [], inUse: [], availableBots: 0 },
    '/v1/discord-bots': { kind: 'discord', bots: [], inUse: [], availableBots: 0 },
    '/v1/google-oauth/client': { configured: false, redirectUri: 'https://household.example.org/v1/connections/google/callback' },
    '/v1/access': { agents: AGENTS.map(access) },
    '/v1/security/posture': { report: { install: [], agents: [], limits: { agentCap: 0, liveAgents: AGENTS.filter(a => a.ownerId === 'o1' && a.state !== 'ARCHIVED').length, remainingAgents: null, accountCapExempt: true, diskWarnGB: 10, overDisk: [] } },
      changes: { added: [], removed: [] }, comparedToPrior: false },
    '/v1/hosts/h1/ping': { reachable: true, serverVersion: 'local' },
    '/v1/resources': { at: now, hosts: [{ id: 'h1', name: 'This machine', kind: 'local', containers: [],
      totals: { cpuPct: 0, memBytes: 0, memPeakBytes: 0, memCapBytes: 0, swapBytes: 0 } }] },
    '/v1/config': { authMode: 'identity', localAccounts: false, maxAgentsPerAccount: 50 },
    '/v1/agents': AGENTS,
    '/v1/ai-profiles': [PROFILE],
    '/v1/ai-profiles/usage': USAGE,
    '/v1/hosts': [{ id: 'h1', name: 'This machine', hostname: 'home-server', kind: 'local', agentCount: AGENTS.length, online: true, status: 'online' }],
    '/v1/pool': { availableBots: 3, bots: [] },
    '/v1/inbox': { shares: [], total: 0 },
    '/v1/events': [
      { at: ago(4), agentName: 'Meal Planner', event: 'agent.online', text: 'came online' },
      { at: ago(26), agentName: 'Homework Helper', event: 'member.admitted', text: 'let someone in' },
      { at: ago(48), agentName: 'Budget Tracker', event: 'snapshot.saved', text: 'snapshot saved' },
      { at: ago(120), agentName: 'Grocery Runner', event: 'agent.rebuilt', text: 'rebuilt' },
      { at: ago(140), agentName: 'Stock Watcher', event: 'member.linked', text: 'owner linked on Telegram' },
    ],
    '/v1/account': { ownerId: 'o1', email: 'you@example.com', hostOwner: true, prefs: {} },
    '/v1/me': { ownerId: 'o1', hostOwner: true },
    '/v1/mgmt/status': { running: true },
    '/v1/agent-todos': { todos: [] },
    '/v1/proposals': { pending: [], recent: [] },
    '/v1/ops-agent': { agent: AGENTS[AGENTS.length - 1] },
    '/v1/mgmt/chat': { available: true, llm: { model: 'claude-sonnet-5', profileName: PROFILE.name }, mode: 'read-only', transcript: [] },
    '/v1/runtime': { imageVersion: '2026.7.1-2', npmLatest: '2026.9.4', upgradeAvailable: true, upgradeBuildable: false, upgradeNeedsSharedEmbedder: true },
    '/v1/runtime/build': { running: false },
    '/v1/media-key': { set: false },
    '/v1/search-key': { set: true },
    '/v1/connections': { connections: [], ending: [] },
    '/v1/images': { images: [] },
    '/v1/runtime/images': { default: 'hatchabot-runtime:latest', tags: [], unpinned: [] },
    '/v1/agent-classes': { classes: [] },
    '/v1/rebuild-policy': { policy: 'required-only', policies: ['auto', 'required-only', 'manual'], quietHours: '3-5', maxAgeDays: 30, maxAgeMost: 365 },
    '/v1/rebuild-concurrency': { atOnce: 1, queued: 0, running: 0, max: 12 },
    '/v1/recommendations': { items: [] },
    '/v1/peers': [],
    '/v1/budgets': { month: now.slice(0, 7), tz: 'UTC', agents: [] },
    '/v1/backups/readiness': { agents: [], newestSet: now.slice(0, 10), newestFresh: true, staleDays: 2, canRestore: true },
    '/v1/recent': { cap: 8, total: 0, items: [] },
    '/v1/conversations/search': { agents: [], searched: 14, missed: [] },
    '/v1/security/notices': { notices: [], canSignOutOthers: true },
    '/v1/tailscale': { installed: false, running: false, serving: false },
    // A healthy machine: last night's complete set. (The old { sets: [] } read
    // as "no backups yet" and put the manager under Alerts whenever the page
    // reloaded the machine's status mid-run, 2026-10-09.)
    '/v1/backups': { dir: '/backups', run: { status: 'idle' }, backups: [{ date: now.slice(0, 10), hasKey: true, hasDb: true, complete: true,
      sizeBytes: 8192, volumes: [{ name: 'Homework Helper', agentId: 'a1', file: 'homework-helper.tgz', sizeBytes: 4096 }] }], keepDays: 14, missing: [] },
    '/v1/security': { checks: [] },
    // Screenshots show conversation readings. Scenarios supply their own when testing them.
    '/v1/token-health': { generatedAt: now, omitted: 0, actions: [], notes: ['From the latest transcript readings.'],
      thresholds: { largeConversation: 150000, compactNow: 250000, suggestedCap: 150000, capMin: 50000, capMax: 1000000,
        firstTurnHitLow: 0.5, minCacheCalls: 10, instructionChars: 40000, bootstrapMaxChars: 20000, bootstrapTotalMaxChars: 60000,
        thinkingShare: 0.5, channelRetryLoop: 3, channelActiveMs: 900000, compactionFailLoop: 3, compactionFailWindowMs: 21600000,
        taskFailStreak: 3, taskRerunWindowMs: 900000, taskRerunLoop: 3, pingPongMin: 6, pingPongGapMs: 600000,
        toolLoopTurn: 80, failStreak: 5, limitStreak: 5, activeMs: 21600000, lookbackMs: 604800000, taskActiveMs: 172800000, keepLines: 200 },
      rows: SHOT ? [
      { agent: 'Budget Tracker', model: 'anthropic/claude-sonnet-5', state: 'running', conversation: { mainNowK: 118, windowK: 200, mainAt: ago(22), ctxK: { p50: 64, p90: 112 }, calls: 402 } },
      { agent: 'Meal Planner', model: 'anthropic/claude-sonnet-5', state: 'running', conversation: { mainNowK: 71, windowK: 200, mainAt: ago(4), ctxK: { p50: 52, p90: 83 }, calls: 486 } },
      { agent: 'Homework Helper', model: 'anthropic/claude-sonnet-5', state: 'running', conversation: { mainNowK: 46, windowK: 200, mainAt: ago(58), ctxK: { p50: 31, p90: 57 }, calls: 351 } },
      { agent: 'Stock Watcher', model: 'anthropic/claude-haiku-4-5', state: 'running', conversation: { mainNowK: 24, windowK: 200, mainAt: ago(130), ctxK: { p50: 19, p90: 33 }, calls: 288 } },
      { agent: 'Grocery Runner', model: 'anthropic/claude-haiku-4-5', state: 'running', conversation: { mainNowK: 9, windowK: 200, mainAt: ago(310), ctxK: { p50: 8, p90: 14 }, calls: 174 } },
      ] : AGENTS.map(a => ({ id: a.id, agent: a.name, state: a.state === 'RUNNING' ? 'awake' : a.state.toLowerCase(),
        model: a.model, billing: 'api', loops: [], incidents: [], flags: [] })) },
  };
  // The same household answers its sheet's reads. A new path still reaches the
  // click-through's missing-request check, even when it contains a known agent id.
  for (const a of AGENTS) {
    const base = '/v1/agents/' + a.id;
    R[base] = a;
    R[base + '/app'] = { app: null, pending: null, canChange: true };
    R[base + '/voice'] = { status: 'unavailable' };
    R[base + '/skills'] = { skills: [{ id: 'gog', name: 'Google Workspace', description: 'Work with a connected Google account.',
      requirements: ['A connected Google account'], setup: ['Connect a Google account.'], examples: ['Summarize unread messages.'],
      version: '1.0.0', trial: { title: 'Draft a reply', prompt: 'Draft a reply to sample mail.', timeoutSeconds: 60,
        maxOutputTokensPerResponse: 512, scope: 'practice' }, selected: true, applied: null }],
      selected: ['gog'], applied: null, pending: false, managed: false, canEdit: true, message: 'The current selection has not been checked.' };
    R[base + '/access'] = access(a);
    R[base + '/usage'] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, calls: 0, sessions: 0, byModel: [], alerts: [] };
    R[base + '/console/access'] = { role: 'owner', console: 'token' };
    R[base + '/gateway'] = { port: 1234, token: 'made-up-gateway' };
    const channel = { warnings: [], createdAt: now, youAreLinked: false, people: [] };
    R[base + '/channels'] = {
      channels: [...(a.botUsername ? [{ ...channel, kind: 'telegram', accountId: a.botUsername, deepLink: a.deepLink,
        displayName: a.name, botName: a.name, rooms: { mode: 'members' }, pooled: false, richMessages: true, filesMb: 50 }] : []),
        ...a.otherChannels.map(c => ({ ...channel, ...c, accountId: a.id + '-' + c.kind, rooms: { mode: 'off' }, servers: [], filesMb: 10 }))],
      imageSupports: ['telegram', 'slack', 'discord'], allowKnocks: false, spare: { telegram: 3, discord: 0, slack: 0 },
    };
    R[base + '/export/scan'] = { emails: 0, phones: 0, tokens: 0, hits: [], more: 0, edited: [] };
    R[base + '/browser'] = { on: false, running: false };
    R[base + '/recommendations'] = { items: [] };
    R[base + '/web-chat/people'] = { people: [] };
    R[base + '/known-people'] = [];
    R[base + '/connections'] = { accounts: [] };
    R[base + '/console/pending'] = { pending: 0 };
    for (const name of ['SOUL.md', 'MEMORY.md', 'AGENTS.md']) {
      R[base + '/files/' + name] = { name, content: name === 'SOUL.md' ? a.persona : '', revision: 'a'.repeat(64) };
    }
  }
  window.fetch = async (input) => {
    const [path, query] = String(typeof input === 'string' ? input : input.url).split('?');
    const agents = window.__override?.['/v1/agents'] ?? AGENTS;
    const agentId = path.startsWith('/v1/agents/') && path.split('/')[3];
    let body = agentId && !agents.some(a => a.id === agentId) ? undefined : R[path];
    if (path === '/v1/backups' && new URLSearchParams(query).get('latest') === '1') {
      body = { backups: body.backups.slice(0, 1).map(set => ({ ...set, volumes: [] })), missing: body.missing };
    }
    // A scenario can replace the household's sources. Only a source in its list
    // has a catalog, and an explicit scenario override is handled by the recorder first.
    const sources = window.__override?.['/v1/ai-profiles'] ?? R['/v1/ai-profiles'];
    const profile = path.endsWith('/available-models') && sources.find(p => path === '/v1/ai-profiles/' + p.id + '/available-models');
    if (profile) body = profile.vendor === 'anthropic' ? modelList : { models: [...new Set([profile.model, ...(profile.models ?? [])].filter(Boolean))] };
    if (body === undefined) {
      // A runner's image copy: none under way, as the server says it (an empty answer was taken for one that never
      // ends, and its follower read every 3 s through every later check: HB-1295).
      const hosts = window.__override?.['/v1/hosts'] ?? R['/v1/hosts'];
      const agentRead = agents.map(a => '/v1/agents/' + a.id + '/').find(base => path.startsWith(base));
      const part = agentRead && path.slice(agentRead.length);
      if (path === '/v1/pending' || ['pairing', 'members', 'snapshots'].includes(part)) body = [];
      else if (hosts.some(h => path === '/v1/hosts/' + h.id + '/install-image')) body = { idle: true };
      else if (part === 'crons') body = { crons: [] };
      else if (part === 'peers') body = { peers: [], candidates: [] };
      else body = window.__missingShotRead ? window.__missingShotRead(path) : {};
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
})();`;

/** One entry per image: where it goes, the viewport, and what to open. */
export const SHOTS = [
  { file: 'screenshot.png', width: 1500, height: 900, open: null },
  { file: 'screenshot-usage.png', width: 900, height: 860, open: "openFleetUsage()" },
  { file: 'screenshot-agent.png', width: 1400, height: 800, open: "openV2Agent('a2','overview')" },
  { file: 'screenshot-cost.png', width: 1500, height: 900, open: "v2SetView('cost')" },
];
