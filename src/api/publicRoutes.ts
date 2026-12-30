/**
 * What the PUBLIC address may be asked for (docs/public-access.md has the
 * table this file is the source of).
 *
 * Every route has one class. The gate (publicAccess.ts) reads it for each
 * request that arrives on the public listener, by the route's registered
 * pattern, before the handler runs:
 *
 *   open         no sign-in: the page, the sign-in forms, an invitation.
 *                The route checks its own credential (a password, a code).
 *   second-step  signed in, second factor not yet given: only what the
 *                second-factor screen needs.
 *   signed-in    signed in, and the second factor given (everyone with a
 *                password must have one; Google is a Google account's): the
 *                app as invited people use it.
 *   step-up      as signed-in, and the second factor given again in the last
 *                few minutes: machine-level and dangerous actions.
 *   never        refused at the public address whoever asks.
 *
 * A route no rule names is `never`: closed to the internet until someone
 * classifies it here. A route under a group's pattern (`(/.*)?`) takes the
 * group's class. Either way test/publicRoutes.test.ts fails until the route
 * has its line, with its class, in test/fixtures/public-route-classes.txt:
 * no route's class is one nobody chose (HB-1689).
 */
export type PublicClass = 'open' | 'second-step' | 'signed-in' | 'step-up' | 'never';

export interface PublicRule {
  /** HTTP methods, or '*' for all. */
  methods: readonly string[] | '*';
  /** Matched against the route's registered pattern (e.g. /v1/agents/:id/env). */
  pattern: RegExp;
  cls: PublicClass;
  /** The row of the documentation table this rule belongs to. */
  group: string;
  /**
   * step-up only: a person with no second factor at all passes through to
   * the route, which then asks for its own proof (the current password). For
   * enrolling the first factor, which nothing could otherwise step up to.
   */
  firstFactorOk?: boolean;
  /**
   * With firstFactorOk: this route ADDS a factor, or makes something that can.
   * A password alone is not enough for that at the public address (whoever has
   * the password would enrol their own phone); the sign-in must also have just
   * come from a link or a code sent out of band (publicAccess.ts, the pass's `en`).
   */
  enrols?: boolean;
  /** With enrols: what to say when that proof is missing, if not the words about adding a factor. */
  refusal?: string;
  /**
   * step-up, without firstFactorOk: refused to anyone with no second factor at
   * all (a member, or a chat-only guest), and this says what to do instead,
   * rather than the words about adding a factor. Someone with owner rights and
   * no factor is told to add one at the private address, as everywhere.
   */
  noFactor?: string;
}

const READ = ['GET', 'HEAD'] as const;

/** The refusal of a password change at the public address to someone with no second factor (the page shows the same words). */
export const PASSWORD_NEEDS_FACTOR = 'Your account has no second factor, so its password cannot be changed at this address: whoever had only your password could otherwise lock you out. Change it at the private address (at home), or ask whoever runs this Hatchabot for a reset link.';
const r = (methods: PublicRule['methods'], pattern: RegExp, cls: PublicClass, group: string, extra: Partial<PublicRule> = {}): PublicRule =>
  ({ methods, pattern, cls, group, ...extra });

/** First match wins: the specific rules sit above the general ones. */
export const PUBLIC_RULES: readonly PublicRule[] = [
  // ---- never ---------------------------------------------------------------
  r('*', /^\/v1\/local-accounts\/bootstrap$/, 'never', 'First run: creating the first account'),
  r('*', /^\/v1\/auth\/family-accounts$/, 'never', 'First run: creating the first account'),
  r('*', /^\/v1\/agents\/:id\/message$/, 'never', 'Agent-to-agent calls (agents reach Hatchabot inside the machine)'),
  r('*', /^\/v1\/connections\/google\/(callback|start)$/, 'never', 'Connecting a Google account (the consent comes back to the private address)'),
  r('*', /^\/app-qr\.svg$/, 'never', 'The private address as a QR code'),
  r('*', /^\/v1\/tailscale(\/.*)?$/, 'never', 'Tailscale set-up (private address, HTTPS, links)'),
  r('*', /^\/v1\/public-access\/on$/, 'never', 'Turning public access on'),
  r('*', /^\/v1\/(agents\/preflight|agents\/restore|moves\/:id)$/, 'never', 'Another Hatchabot moving an agent here, including checking or cancelling its move receipt on the private address'),
  r('*', /^\/v1\/peers(\/.*)?$/, 'never', 'Linking another Hatchabot'),
  r('*', /^\/v1\/second-factor\/reset\/:id$/, 'never', 'Resetting someone\'s second factor'),

  // ---- open ----------------------------------------------------------------
  r(READ, /^\/$/, 'open', 'The app page and its static files'),
  r(READ, /^\/(healthz|manifest\.webmanifest|sw\.js|privacy|terms)$/, 'open', 'The app page and its static files'),
  r(READ, /^\/icons\/:name$/, 'open', 'The app page and its static files'),
  r(READ, /^\/app\/:name$/, 'open', 'The app page and its static files'),
  r(READ, /^\/v1\/config$/, 'open', 'What the sign-in screen needs'),
  r(['POST'], /^\/v1\/(login|session|logout)$/, 'open', 'Sign-in and sign-out'),
  r(READ, /^\/signin\/link$/, 'open', 'One-time sign-in links (hosted installs)'),
  r(READ, /^\/join\/:code$/, 'open', 'Invitations to an agent (the code is the credential)'),
  r(READ, /^\/v1\/invites\/:code$/, 'open', 'Invitations to an agent (the code is the credential)'),
  r(['POST'], /^\/v1\/join$/, 'open', 'Invitations to an agent (the code is the credential)'),
  r([...READ, 'POST'], /^\/v1\/local-accounts\/claim$/, 'open', 'Account invitations and password reset links (the code is the credential; never the machine owner\'s first claim)'),
  r(['POST'], /^\/v1\/local-accounts\/(recover|recover-with-code)$/, 'open', 'Forgotten password (Telegram link, recovery code)'),

  // ---- second-step ---------------------------------------------------------
  r(READ, /^\/v1\/second-factor$/, 'second-step', 'The second-factor screen'),
  r(['POST'], /^\/v1\/second-factor\/(challenge|verify)$/, 'second-step', 'The second-factor screen'),

  // ---- step-up: second-factor and account management ------------------------
  r('*', /^\/v1\/second-factor\/(totp|totp\/confirm|passkey\/options|passkey|backup-codes)$/, 'step-up', 'Adding or replacing a second factor', { firstFactorOk: true, enrols: true }),
  r(['DELETE'], /^\/v1\/second-factor\/:id$/, 'step-up', 'Removing a second factor'),
  r(['POST'], /^\/v1\/local-accounts$/, 'step-up', 'Managing accounts (add, remove, reset links)'),
  // Your own password: the route asks for the current one itself. With no
  // second factor it is refused here (HB-0453): whoever held only the password
  // could change it and lock the real person out until the owner sent a reset
  // link. At the private address it works, and so does a reset link (the
  // claim route, above). The owner resetting SOMEONE ELSE's password always
  // has a factor.
  r(['POST'], /^\/v1\/local-accounts\/:id\/password$/, 'step-up', 'Changing a password (your own needs your current password as well; with no second factor, only at the private address or by a reset link)', { noFactor: PASSWORD_NEEDS_FACTOR }),
  // A recovery code is itself proof enough to add a first factor, so making one
  // needs the same proof as adding one: a password alone would mint its own (HB-0399).
  r(['POST'], /^\/v1\/local-accounts\/me\/recovery-code$/, 'step-up', 'Making a recovery code (needs your current password as well; with no second factor yet, also a sign-in from a link or code sent to you)', { firstFactorOk: true, enrols: true, refusal: 'Your password alone cannot make a recovery code at this address. Make it at the private address, or ask whoever runs this Hatchabot for a reset link and make it right after using the link.' }),
  r(['DELETE', 'POST'], /^\/v1\/local-accounts\/:id(\/reset-link)?$/, 'step-up', 'Managing accounts (add, remove, reset links)'),
  r(['POST'], /^\/v1\/security\/sign-out\/:ownerId$/, 'step-up', 'Signing someone else out everywhere'),
  r('*', /^\/v1\/public-access(\/(off|invited-only|guests|qr\.svg))?$/, 'step-up', 'Public access: status, its address, and turning it off'),
  r(READ, /^\/v1\/security\/log$/, 'step-up', 'The security record'),

  // ---- step-up: credentials ------------------------------------------------
  r(['PATCH'], /^\/v1\/account\/recovery-destination$/, 'step-up', 'Confirming a password recovery destination'),
  r(['POST'], /^\/v1\/cli-tokens$/, 'step-up', 'Minting a command-line token'),
  r(READ, /^\/v1\/ai-profiles\/:id\/credential$/, 'step-up', 'Revealing a stored credential (AI source, bot token, search and media keys)'),
  r(READ, /^\/v1\/agents\/:id\/bot-token$/, 'step-up', 'Revealing a stored credential (AI source, bot token, search and media keys)'),
  r(READ, /^\/v1\/bots\/:username\/token$/, 'step-up', 'Revealing a stored credential (AI source, bot token, search and media keys)'),
  r(READ, /^\/v1\/(media|search)-key\/reveal$/, 'step-up', 'Revealing a stored credential (AI source, bot token, search and media keys)'),
  r(READ, /^\/v1\/agents\/:id\/gateway$/, 'step-up', 'Revealing a stored credential (AI source, bot token, search and media keys)'),
  r(['POST', 'PATCH', 'DELETE'], /^\/v1\/ai-profiles(\/:id(\/(adopt-agents|migrate-agents|apply-default-model|move))?)?$/, 'step-up', 'Changing AI sources (they hold credentials)'),
  r(['PUT', 'DELETE'], /^\/v1\/(media|search)-key$/, 'step-up', 'Changing the search and media keys'),
  r(['PUT', 'DELETE'], /^\/v1\/google-oauth\/client$/, 'step-up', 'Changing the Google OAuth client'),

  // ---- step-up: the machine ------------------------------------------------
  r(['POST', 'DELETE', 'PUT', 'PATCH'], /^\/v1\/hosts(\/.*)?$/, 'step-up', 'Hosts and runners (add, remove, drain, install an image)'),
  r(READ, /^\/v1\/hosts\/:id\/(ping|install-image)$/, 'step-up', 'Hosts and runners (add, remove, drain, install an image)'),
  r('*', /^\/v1\/runner-setup$/, 'step-up', 'Runner set-up script'),
  r(['POST', 'DELETE', 'PUT', 'PATCH'], /^\/v1\/images(\/.*)?$/, 'step-up', 'Images (build, rebuild, delete, promote)'),
  r(['POST', 'DELETE', 'PUT', 'PATCH'], /^\/v1\/runtime(\/.*)?$/, 'step-up', 'Images (build, rebuild, delete, promote)'),
  r(['PUT'], /^\/v1\/(machine-defaults|rebuild-policy|rebuild-concurrency|embed-default|web-search)$/, 'step-up', 'Machine settings (defaults, rebuild policy, memory search)'),
  r(['PUT'], /^\/v1\/budgets\/machine$/, 'step-up', 'Machine settings (defaults, rebuild policy, memory search)'),
  r(['PUT'], /^\/v1\/spend-alert\/machine$/, 'step-up', 'Machine settings (defaults, rebuild policy, memory search)'),
  r(['POST', 'DELETE'], /^\/v1\/(embedder|embed)\/.*$/, 'step-up', 'Machine settings (defaults, rebuild policy, memory search)'),
  r(['POST', 'DELETE', 'PUT'], /^\/v1\/backups(\/.*)?$/, 'step-up', 'Backups (run, restore, delete, restore drills) and downloads of an agent'),
  r(READ, /^\/v1\/agents\/:id\/(backup|export|fs\/archive)$/, 'step-up', 'Backups (run, restore, delete, restore drills) and downloads of an agent'),
  r(['POST'], /^\/v1\/agents\/(import|:id\/restore|:id\/snapshots\/:snapId\/restore)$/, 'step-up', 'Backups (run, restore, delete, restore drills) and downloads of an agent'),
  // What setup saved of SOUL.md and AGENTS.md, whole (HB-1948): one saved before links were checked may be
  // whatever its link led to, the agent's settings and tokens among them. Confirming one lets it out in a Download or Send.
  r([...READ, 'POST'], /^\/v1\/agents\/:id\/params\/originals$/, 'step-up', "An agent's saved instructions from setup: reading them whole, and confirming them for a Download or Send (one may hold another file's text)"),
  r(['POST', 'DELETE'], /^\/v1\/agents\/:id\/env(\/:envId)?$/, 'step-up', 'An agent\'s environment variables'),
  // The Files tab reads and writes the agent's whole home: its config and tokens are there.
  r('*', /^\/v1\/agents\/:id\/fs(\/file)?$/, 'step-up', 'An agent\'s Files tab (its home holds its config and tokens)'),
  r([...READ, 'POST'], /^\/v1\/agents\/:id\/skills\/:skill\/file$/, 'step-up', 'Skill instruction previews, updates and rollback (owner only)'),
  r(['POST'], /^\/v1\/agents\/:id\/skills\/:skill\/try$/, 'step-up', 'Skill practice tasks using installed instructions (owner only; metered AI)'),
  r(['POST', 'PATCH', 'DELETE'], /^\/v1\/agents\/:id\/data-sources(\/:dsId)?$/, 'step-up', 'Folders of this machine given to an agent, and bringing in workspaces'),
  r(['POST'], /^\/v1\/agents\/:id\/data-sources\/:dsId\/check$/, 'step-up', 'Folders of this machine given to an agent, and bringing in workspaces'),
  r(['GET'], /^\/v1\/agents\/:id\/app$/, 'signed-in', 'Apps in agents: which app an agent runs'),
  r(['POST', 'DELETE'], /^\/v1\/(apps\/inspect|apps\/shared-check|agents\/:id\/app(\/update|\/rollback|\/pending)?)$/, 'step-up', 'Apps in agents: install, cancel a waiting install, update, roll back or remove (reads this machine\'s folders and git login)'),
  r('*', /^\/v1\/(workspaces\/(inspect|scan-paths)|openclaw\/(agents|quiesce)|agents\/:id\/adopt-workspace)$/, 'step-up', 'Folders of this machine given to an agent, and bringing in workspaces'),
  r(['POST'], /^\/v1\/agents\/:id\/(move-host|rehost)$/, 'step-up', 'Moving an agent to another machine'),
  // The panel's other routes (its stream, input, close) need the id this one hands back: signed-in, below.
  r(['POST'], /^\/v1\/agents\/:id\/browser\/panel$/, 'step-up', 'Opening the sign-in panel on an agent\'s browser (what is typed there is a password)'),
  r(['PUT'], /^\/v1\/agents\/:id\/browser\/logins$/, 'step-up', 'Keep its logins on an agent\'s browser, on or off (its sign-ins then outlive a restart)'),
  r(['POST'], /^\/v1\/operations\/:id\/recover$/, 'step-up', 'Choosing how an interrupted move or import ends (put it back, try again, it arrived)'),
  r(['POST'], /^\/v1\/ops-agent$/, 'step-up', 'Creating the management agent'),
  r(['POST', 'DELETE'], /^\/v1\/pool(\/.*)?$/, 'step-up', 'Bot pools (they hold bot tokens)'),
  r(['POST', 'DELETE'], /^\/v1\/(discord-bots|slack-apps)(\/.*)?$/, 'step-up', 'Bot pools (they hold bot tokens)'),
  r(['POST'], /^\/v1\/agents\/:id\/(channel-token|channel\/swap|channels\/:kind\/swap|telegram)$/, 'step-up', 'Bot pools (they hold bot tokens)'),
  r(['POST', 'PATCH'], /^\/v1\/agents\/:id\/channels\/:kind$/, 'step-up', 'Bot pools (they hold bot tokens)'),

  // ---- step-up: what lets someone in, sends an agent out, or is not undone -----
  // The owner chose these one by one (2026-12-05, HB-1689): rare, and what a borrowed
  // session should not reach. Approving a knock, an agent's skills, its instructions and
  // its schedules stay signed-in: chat is, and an agent told to in chat changes those itself.
  r(['DELETE'], /^\/v1\/agents\/:id$/, 'step-up', 'Deleting an agent'),
  r(['POST'], /^\/v1\/agents\/:id\/(send|push-definition)$/, 'step-up', "Sending an agent to someone here, and pushing a master's definition to its copies"),
  r(['POST'], /^\/v1\/agents\/:id\/connections\/attach$/, 'step-up', 'Giving an agent a Google connection'),
  r(['POST'], /^\/v1\/agents\/:id\/(invites|members\/known|web-chat\/people)$/, 'step-up', 'Letting a person into an agent (an invitation, someone already here, web chat)'),
  r(['PUT'], /^\/v1\/agents\/:id\/members\/:userId\/web-chat$/, 'step-up', 'Letting a person into an agent (an invitation, someone already here, web chat)'),

  // The management agent's change cards: confirming one executes it, and it may be machine-level.
  r(['POST'], /^\/v1\/proposals\/:id\/:verb$/, 'step-up', 'Confirming a change the management agent proposed'),

  // ---- signed-in -----------------------------------------------------------
  // It only files a card: confirming that card is the step-up above.
  r(['POST'], /^\/v1\/proposals\/:id\/again$/, 'signed-in', 'Filing again a change a restart cut off (the new card waits for Confirm)'),
  r(['POST'], /^\/v1\/logout\/everywhere$/, 'signed-in', 'Your own account (who am I, sign out everywhere, security notices)'),
  r('*', /^\/v1\/account(\/(telegram|discord|prefs))?$/, 'signed-in', 'Your own account (who am I, sign out everywhere, security notices)'),
  r(READ, /^\/v1\/(accounts|users|local-accounts|local-accounts\/me)$/, 'signed-in', 'Your own account (who am I, sign out everywhere, security notices)'),
  r('*', /^\/v1\/security\/(notices|notices\/:id\/seen|devices|posture)$/, 'signed-in', 'Your own account (who am I, sign out everywhere, security notices)'),
  r(READ, /^\/v1\/cli-tokens$/, 'signed-in', 'Command-line tokens: list and revoke'),
  r(['DELETE'], /^\/v1\/cli-tokens\/:id$/, 'signed-in', 'Command-line tokens: list and revoke'),
  r('*', /^\/v1\/agents\/:id\/(?:ui|console-ui)(\/.*)?$/, 'signed-in', 'An agent\'s OpenClaw console and its legacy bookmarks (the owner, or a web-chat guest in their own conversation)'),
  r('*', /^\/v1\/agents\/:id\/chat$/, 'signed-in', 'Web chat'),
  r(READ, /^\/v1\/agents\/:id\/voice$/, 'signed-in', 'An agent\'s voice configuration status (owner only; no audio or credentials)'),
  r(['POST'], /^\/v1\/agents\/:id\/voice$/, 'signed-in', 'Set up Talk and fixed manager voice-provider network access (owner only; no audio or credentials granted)'),
  r([...READ, 'PUT'], /^\/v1\/agents\/:id\/skills$/, 'signed-in', 'Curated skill choices (owner only; no tools or credentials granted)'),
  r(READ, /^\/v1\/agents\/:id\/skills\/status$/, 'signed-in', 'Skill availability checks (owner only; no AI tasks or credentials returned)'),
  r('*', /^\/v1\/(problem-reports(\/:id(\/sent)?)?|diagnostics|known-problems|source(\/search)?)$/, 'signed-in', 'Report a problem: your drafts, the diagnostics, the installed source and docs'),
  // "Rebuild here, empty" (HB-1733) makes a volume where there is none, as a Retry or a Rebuild may: signed-in as they are, named here as the choice it is.
  r(['POST'], /^\/v1\/agents\/:id\/rebuild-empty$/, 'signed-in', 'Your agents: list, create, settings, files, schedules, members, start and stop'),
  r('*', /^\/v1\/agents(\/.*)?$/, 'signed-in', 'Your agents: list, create, settings, files, schedules, members, start and stop'),
  r(READ, /^\/v1\/(recent|costs|conversations\/search)$/, 'signed-in', 'Your agents: list, create, settings, files, schedules, members, start and stop'),
  r(READ, /^\/v1\/operations(\/:id)?$/, 'signed-in', 'Your agents: list, create, settings, files, schedules, members, start and stop'),
  r('*', /^\/v1\/(agent-classes|agent-todos|agent-peers|groups|inbox|proposals|pending|events|resources|usage|operator-profile|recommendations)(\/.*)?$/, 'signed-in', 'Your agents: list, create, settings, files, schedules, members, start and stop'),
  r(READ, /^\/v1\/release-notes$/, 'signed-in', 'Reading the installed release notes (GET /v1/release-notes)'),
  r(READ, /^\/v1\/(ai-profiles|ai-profiles\/usage|ai-profiles\/:id\/available-models)$/, 'signed-in', 'Reading lists and settings (no credential is shown)'),
  r(['POST'], /^\/v1\/ai-profiles\/usage\/sample$/, 'signed-in', 'Reading lists and settings (no credential is shown)'),
  r(READ, /^\/v1\/web-search(\/usage)?$/, 'signed-in', 'Reading lists and settings (no credential is shown)'),
  r(['POST'], /^\/v1\/(web-search\/check|agents\/:id\/search-test|agents\/:id\/connections\/:email\/test)$/, 'signed-in', 'Reading lists and settings (no credential is shown)'),
  r(READ, /^\/v1\/(model-scorecard|model-options|model-changes|model-prices|token-health|token-incidents|budgets)$/, 'signed-in', 'Reading lists and settings (no credential is shown)'),
  r(READ, /^\/v1\/(hosts|images|images\/:name\/log|runtime|runtime\/build|runtime\/build\/check|runtime\/capabilities|runtime\/images|runtime\/images\/:tag\/history|backups|backups\/readiness|bots|bot-inventory|pool|discord-bots|slack-apps|connections|channels\/connectors|channels\/slack\/manifest|machine-defaults|rebuild-policy|rebuild-concurrency|embed-default|embedder|embedder\/guests|media-key|search-key|google-oauth\/client|ops-agent|access)$/, 'signed-in', 'Reading lists and settings (no credential is shown)'),
  r(['POST'], /^\/v1\/ops-agent\/suggest$/, 'signed-in', 'Reading lists and settings (no credential is shown)'),
  r(['DELETE'], /^\/v1\/connections\/:id$/, 'signed-in', 'Removing a Google connection'),
  r(['DELETE'], /^\/v1\/connections\/ending\/:id$/, 'signed-in', 'Removing a Google connection'),
];

/** The rule that names this route, if any. `pattern` is the route's registered URL. */
export function publicRuleFor(method: string, pattern: string | undefined): PublicRule | undefined {
  if (!pattern) return undefined;
  const m = method.toUpperCase();
  return PUBLIC_RULES.find((rule) => (rule.methods === '*' || rule.methods.includes(m)) && rule.pattern.test(pattern));
}

/**
 * What a CHAT-ONLY GUEST let in without a second factor may ask for (the
 * owner's switch HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR; the
 * definition is store.isChatOnlyGuest). Reads of the signed-in class (each
 * route still shows only what is theirs, which is nothing but the agents they
 * chat with), and these writes: the chat itself, signing out, and dismissing
 * a notice. Nothing that makes or changes anything: with a password alone
 * they cannot create an agent (whose console is a shell on this machine),
 * link a Telegram account (where a password reset would then be sent), or
 * touch a step-up route.
 */
const GUEST_WRITES: readonly RegExp[] = [
  /^\/v1\/agents\/:id\/(?:ui|console-ui)(\/.*)?$/,
  /^\/v1\/agents\/:id\/chat$/,
  /^\/v1\/logout\/everywhere$/,
  /^\/v1\/security\/notices\/:id\/seen$/,
];
export function guestMay(method: string, pattern: string | undefined): boolean {
  const rule = publicRuleFor(method, pattern);
  if (!rule || rule.cls !== 'signed-in' || !pattern) return false;
  if ((READ as readonly string[]).includes(method.toUpperCase())) return true;
  return GUEST_WRITES.some((re) => re.test(pattern));
}

/** The class the gate enforces: the rule's, or `never` when no rule names the route. */
export function publicClassFor(method: string, pattern: string | undefined): PublicClass {
  return publicRuleFor(method, pattern)?.cls ?? 'never';
}

/** The documentation table's rows: class, what it covers. Generated, so the doc cannot drift from the code. */
export function publicClassTable(): Array<{ cls: PublicClass; group: string }> {
  const seen = new Set<string>();
  const rows: Array<{ cls: PublicClass; group: string }> = [];
  for (const rule of PUBLIC_RULES) {
    const k = `${rule.cls}|${rule.group}`;
    if (seen.has(k)) continue;
    seen.add(k);
    rows.push({ cls: rule.cls, group: rule.group });
  }
  const order: PublicClass[] = ['open', 'second-step', 'signed-in', 'step-up', 'never'];
  return rows.sort((a, b) => order.indexOf(a.cls) - order.indexOf(b.cls));
}
