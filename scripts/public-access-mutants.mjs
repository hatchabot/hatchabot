#!/usr/bin/env node
/**
 * Mutant check for the public-access safeguards (docs/public-access.md).
 *
 * A test that passes with the guard in place proves little unless it also
 * FAILS with the guard taken out. Each mutant below removes one guard (one
 * exact piece of source text, replaced by text that disables it) and runs the
 * tests that are supposed to notice. A mutant the tests still pass on is
 * "survived": a guard nothing is watching. This script exits 1 on any.
 *
 *   node scripts/public-access-mutants.mjs            # all mutants
 *   node scripts/public-access-mutants.mjs --jobs 4   # up to four isolated workers
 *   node scripts/public-access-mutants.mjs pass idle  # only those whose name contains a word
 *   node scripts/public-access-mutants.mjs --check    # only that every entry is well formed (its text there once)
 *
 * It works on a COPY of the tree in a temp directory (node_modules linked),
 * so the checkout is never touched and a crash cannot leave a mutant behind.
 * It is not part of `npm test` (about a minute per ten mutants); run it when
 * the gate, the trust rules or the route table change.
 */
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GATE = 'test/publicGate.test.ts';
const TRUST = 'test/publicTrust.test.ts';
const SF = 'test/secondFactorApi.test.ts';
const NOTICES = 'test/publicNotices.test.ts';
const REACH = 'test/reach.test.ts';
const GUARDS = 'test/safeguards.test.ts';
const ROUTES = 'test/publicRoutes.test.ts';
const SESSIONS = 'test/publicSessions.test.ts';
// The owner's decisions after the second review (2026-10-01), a file per subject so a mutant runs only what watches it.
const DEFAULT2FA = 'test/publicSecondFactorDefault.test.ts';
const RECOVERY = 'test/publicRecovery.test.ts';
const NOTICE_LIMITS = 'test/publicNoticeLimits.test.ts';
const CRASH = 'test/publicCrash.test.ts';
const SMALLER = 'test/publicSmaller.test.ts';
/** The sign-in limits' buckets (HB-1434). */
const NIGHT = 'test/signIn.test.ts';
/** Account #1 and the accounts after it (src/orchestrator/accounts/localAccounts.ts, HB-1621). */
const ACCOUNTS = 'test/accountsAuth.test.ts';
const PROXY = 'test/proxyListener.test.ts';
const REACH_SERVICE = 'test/reachService.test.ts';
const PEER_USER = 'test/peerUser.test.ts';
/** A guest console's door (HB-0645): ConsoleAccess.admitGuest, and the upgrade handler that calls it. */
const GUEST_DOOR = 'test/guestAdmission.test.ts';
const CONSOLE_GUESTS = 'test/consoleGuests.test.ts';
/** A door held for one person: the @handle an invite or a Reopen is for (HB-1439 review). */
const HANDLES = 'test/accessPromises.test.ts';
/** The checks a by-id route makes before it acts on an agent (src/api/agentChecks.ts, HB-1619). */
const CHECKS = 'test/agentChecks.test.ts';
/** Who owns this machine: one answer, asked in each state of an install (src/store/machineOwner.ts, HB-1686). */
const OWNER = 'test/machineOwner.test.ts';
/** The consult service, and the agents' call tokens and consult grants across two connections (src/store/agentCallStore.ts). */
const CONSULTS = 'test/consultService.test.ts';
const AGENT_CALLS = 'test/agentCallStore.test.ts';
/** Deleting an account takes what is only theirs, by each table's own store, and nobody else's (src/store/ownerCleanup.ts, HB-1742). */
const OWNER_CLEANUP = 'test/ownerCleanup.test.ts';

/**
 * name, file, the guard's exact text, what replaces it, the tests that must then fail,
 * and optionally: a note ('equivalent': expected to survive), and a pattern
 * of test names (vitest -t) when only part of a slow file watches the guard.
 */
const ADOPTION = 'test/adoptionBarrier.test.ts';
const ADOPTION_CREDENTIALS = 'test/adoptionCredentials.test.ts';
const MEMBER_ACCESS = 'test/memberAccessAcrossRestart.test.ts';
/** The management agents' door: who may present a key there by address (HB-1641), and the door's own order. */
const DOORMEN = 'src/orchestrator/ops/doormen.ts';
const DOORMEN_TEST = 'test/doormen.test.ts';
const DOOR_TEST = 'test/opsDoorPreamble.test.ts';
/** A runner console's tunnel: its ssh never outlives the service, at any moment of its start (HB-0525 review, HB-1979). */
const TUNNEL_LIFE = 'test/runnerConsoleTunnelLife.test.ts';
const MUTANTS = [
  ["sharing: an oversized live edit blocks a bounded original", "src/orchestrator/transfer/template.ts",
    "if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_FILE_BYTES)", "if (true)",
    ["test/templateParams.test.ts"], undefined, "reports an oversized regular SOUL.md edit"],
  ["member access: manual approval treats a status refresh as a replacement", "src/orchestrator/members/members.ts",
    "() => watchChannel(store.getChannelForAgent(agentId, kind))", "() => JSON.stringify(store.getChannelForAgent(agentId, kind))",
    [MEMBER_ACCESS], undefined, "manual approval accepts a status refresh"],
  ["member access: Add known treats a status refresh as a replacement", "src/orchestrator/members/roster.ts",
    ".map(watchChannel).sort()", ".map(ch => JSON.stringify(ch)).sort()", [MEMBER_ACCESS], undefined, "Add known accepts a status refresh"],
  ["member access: upgrade loses the owner watch from the notice", "src/orchestrator/members/claim.ts",
    "retired.push(watch.forUserId);", "", [MEMBER_ACCESS], undefined, "boot tells the owner once about both legacy"],
  ["member access: rollback reactivation fails to advance the seat generation", "src/store/schemaVersion.ts",
    "SET admission_generation = OLD.admission_generation + 1", "SET admission_generation = OLD.admission_generation",
    [MEMBER_ACCESS], undefined, "HB-1935 preserves a replacement admission on older writer before restart"],
  ['sharing: a saved original overrides the live link decision', 'src/orchestrator/transfer/template.ts',
    'if (aliases.has(name)) continue;', "if (aliases.has(name) && typeof raw !== 'string') continue;",
    ['test/templateParams.test.ts'], undefined, 'Send reports an excluded instruction link'],
  // An original saved before links were checked may be another file's text (HB-1948).
  ['sharing: a verified layer text is shareable without its check', 'src/orchestrator/transfer/template.ts',
    "!ownCopy && originalState(agent, key) !== 'checked'", '!ownCopy && false',
    ['test/templateParams.test.ts'], undefined, 'saved before v2.209.0 carry neither'],
  ['sharing: an accepted share is checked without its sender\'s stamp', 'src/orchestrator/transfer/template.ts',
    'opts.share && manifest.originalsChecked !== true ? {} : { ...hashes }', '{ ...hashes }',
    ['test/templateParams.test.ts'], undefined, 'a share accepted is checked only when the app that sent it stamped it'],
  ['sharing: an own copy marks an original checked that is not', 'src/orchestrator/transfer/template.ts',
    "|| originalState(agent, key) === 'checked')) checkedNames.add(name)", '|| true)) checkedNames.add(name)',
    ['test/templateParams.test.ts'], undefined, "the owner's own Clone carries it, marked not looked at"],
  ['sharing: an agent-made link earns an own copy the mark its target lacks', 'src/orchestrator/transfer/template.ts',
    '&& checkedNames.has(target)) checkedNames.add(name)', ') checkedNames.add(name)',
    ['test/templateParams.test.ts'], undefined, 'made a link to AGENTS.md takes'],
  ["member access: forgets an unavailable scrub if its apply row disappeared", "src/store/memberStore.ts", "if (!changed && dispatched) this.saveAccess({ ...dispatched, phase: 'scrub' });", "",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "missing apply row is remembered"],
  ["member access: commits a moved host with pending unlink", "src/orchestrator/transfer/moveHost.ts", "  requireSettledMemberAccess(store, agentId);\n  op.step('settled');", "  op.step('settled');",
    ["test/moveHost.test.ts"], undefined, "host commit refuses unlink"],
  ["member access: snapshot rollback changes busy to a transfer error", "src/orchestrator/transfer/moveHost.ts", "    if (err instanceof AgentBusyError) { op.rolledBack(err.userMessage); throw err; }\n    const e = new TransferError(\n      isDiskFull(err)", "    const e = new TransferError(\n      isDiskFull(err)",
    ["test/moveHost.test.ts"], undefined, "host stop refuses unlink"],
  ["member access: takes the approval epoch after channel discovery", "src/orchestrator/channels/pairingChanges.ts", "asSelf, epochs, reservation,", "asSelf, epochs: undefined, reservation,",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "a delayed owner approval skips dispatch"],
  ["member access: binds Discord during a live scrub", "src/store/store.ts", "    if (this.members.scrubbingTarget(agentId, kind, channelUserId)) return false;", "",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "compensated Discord target cannot be rebound"],
  ["member access: inserts bound seat during scrub", "src/store/store.ts", "if (m.channelUserId && this.members.scrubbingTarget", "if (false && m.channelUserId && this.members.scrubbingTarget",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "owner linking waits"],
  ["member access: commits Telegram binding during scrub", "src/store/store.ts", "    if (this.members.scrubbingTarget(agentId, 'telegram', channelUserId)) return false;", "",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "owner linking waits"],
  ["member access: discards a retryable first message after scrub", "src/orchestrator/members/members.ts", "if (pending && retry.keep()) {", "if (false && pending && retry.keep()) {",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "answered join retries"],
  ["member access: a failed first-message join disappears silently", "src/orchestrator/members/claim.ts", "await opts.onJoinFailed?.(settling);", "",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "answered join reports"],
  ["member access: starts peer preflight while unlink pending", "src/orchestrator/transfer/migrate.ts", "  requireSettledMemberAccess(store, agentId);\n  requireSettledClass", "  requireSettledClass",
    ["test/migrate.test.ts"], undefined, "peer preflight refuses pending unlink"],
  ["member access: hands peer a copy after a late unlink", "src/orchestrator/transfer/migrate.ts", "    requireSettledMemberAccess(deps.store, agentId);\n    sent = true;", "    sent = true;",
    ["test/migrate.test.ts"], undefined, "peer delivery refuses late unlink"],
  ["member access: permits backup delivery after a late unlink", "src/orchestrator/transfer/transfer.ts", "      requireSettledMemberAccess(store, agentId);\n      if (!registrationOnly", "      if (!registrationOnly",
    ["test/moveHost.test.ts"], undefined, "backup volume copy refuses unlink"],
  ["member access: revokes a seat with its own Slack binding", "src/store/memberStore.ts", "AND channel_user_id IS NULL AND NOT EXISTS (SELECT 1 FROM member_identities WHERE agent_id = @agent_id AND user_id = @user_id)", "AND channel_user_id IS NULL",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "independent slack binding"],
  ["member access: revokes a seat with its own Telegram binding", "src/store/memberStore.ts", "AND channel_user_id IS NULL AND NOT EXISTS", "AND NOT EXISTS",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "independent telegram binding"],
  ["member access: joins another seat with the same generation", "src/orchestrator/members/invitations.ts", "now?.seat_id === token.seat_id && now.generation === token.generation", "now?.generation === token.generation",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "generation-zero replacement seat"],
  ["member access: omits the supplier on an in-flight Add known", "src/orchestrator/members/roster.ts", "source_user_id: ch.kind === 'discord' && source !== userId ? source : null", "source_user_id: null",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "unlink by the pending supplier"],
  ["member access: status refresh changes the watch identity", "src/orchestrator/members/members.ts", "channel.settings?.botUserId, channel.settings?.appId", "channel.settings, channel.settings?.appId",
    ["test/firstContactAcrossRestart.test.ts"], undefined, "status refresh keeps"],
  ["member access: reopens a saved watch on a replaced bot", "src/orchestrator/members/claim.ts", " && w.channel === watchChannel(channel)", "",
    ["test/firstContactAcrossRestart.test.ts"], undefined, "replaced bot closes"],
  ["member access: cross-agent owner absorption ignores pending scrub", "src/store/memberStore.ts", "AND i.id != ? AND a.owner_id = ? LIMIT 1", "AND i.id != ? AND a.owner_id = ? AND 0 LIMIT 1",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "owner linking waits"],
  ["member access: retains an undispatched Add known reservation", "src/orchestrator/members/roster.ts", "try { for (const row of rows.slice(dispatched)) store.members.forgetAccess(row.id); }", "try {}",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "undispatched second target"],
  ["member access: reserves non-Discord adds", "src/orchestrator/members/roster.ts", "const rows = discord ? store.transact", "const rows = true ? store.transact",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "Telegram-only Add known"],
  ["member access: reserves a malformed Add known target", "src/orchestrator/members/roster.ts", "if (targets.some(t => !validAccessTarget", "if (false && targets.some(t => !validAccessTarget",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "malformed Add known"],
  ["member access: malformed join spends invitation", "src/orchestrator/members/invitations.ts", "if (channelRow && (!botAccount", "if (false && channelRow && (!botAccount",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "malformed legacy join"],
  ["member access: owner seed reads outside its bind transaction", "src/orchestrator/channels/botChanges.ts", "    const ownerKnown = store.transact(() => {\n      if (store.memberIdentities(agent.id, agent.ownerId)[kind]) return true;\n      const elsewhere = store.identityOfUserAnywhere(agent.ownerId, kind);\n      return !!elsewhere && store.bindMemberIdentity(agent.id, agent.ownerId, kind, elsewhere);\n    }, 'immediate');", "    let ownerKnown = !!store.memberIdentities(agent.id, agent.ownerId)[kind];\n    if (!ownerKnown) {\n      const elsewhere = store.identityOfUserAnywhere(agent.ownerId, kind);\n      if (elsewhere) ownerKnown = store.bindMemberIdentity(agent.id, agent.ownerId, kind, elsewhere);\n    }",
    ["test/channelChanges.test.ts"], undefined, "owner seed excludes a completed unlink"],
  ["member access: skips cross-agent sender attribution", "src/orchestrator/members/members.ts", "if (kind === 'discord' && epochs && (epochs.attributions", "if (false && kind === 'discord' && epochs && (epochs.attributions",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "retained sender"],
  ["member access: a failed phase update prevents a volume scrub", "src/orchestrator/members/members.ts", "catch (err) { deps.log?.('member.scrub_phase_failed', { agentId, error: String(err) }); }", "catch (err) { throw err; }",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "SQLite stays read-only"],
  ["member access: dispatched writer treats a missing row as settled", "src/orchestrator/members/members.ts", "if (!liveRef && !store.members.accessIntents", "if (!store.members.accessIntents",
    ["test/memberAccessAcrossRestart.test.ts"], undefined, "dispatched writer compensates"],
  ["member access: approval dispatched before its cleanup is durable", "src/orchestrator/members/members.ts",
    "      dispatched = true;", "      store.members.forgetAccess(row.id);\n      dispatched = true;",
    [MEMBER_ACCESS], undefined, "HB-1921 restarts a manual admission before DM"],
  ["member access: failed scrub forgets its target", "src/orchestrator/members/members.ts",
    "if (res?.code !== 0) return 'failed';", "if (res?.code !== 0) { store.members.forgetAccess(row.id); return 'failed'; }",
    [MEMBER_ACCESS], undefined, "HB-1934 retries the saved"],
  ["member access: scrubs another active holder", "src/orchestrator/members/members.ts",
    "if (!holder || (unlink && holder.userId === user && exactBinding())) {", "if (true) {",
    [MEMBER_ACCESS], undefined, "preserves an independent holder"],
  ["member access: binds another admission generation", "src/orchestrator/members/invitations.ts",
    "now?.seat_id === token.seat_id && now.generation === token.generation", "now?.seat_id === token.seat_id",
    [MEMBER_ACCESS], undefined, "HB-1935 preserves a replacement admission on release"],
  ["member access: failed redemption keeps its unusable seat", "src/store/memberStore.ts",
    "if (!row.id.startsWith('join/')) return;", "return;",
    [MEMBER_ACCESS], undefined, "HB-1936 gives the same account a working retry, independent web chat false"],
  ["member access: failed redemption revokes web chat", "src/store/memberStore.ts",
    "AND status = 'active' AND role = 'user' AND web_chat = 0", "AND status = 'active' AND role = 'user'",
    [MEMBER_ACCESS], undefined, "HB-1936 gives the same account a working retry, independent web chat true"],
  ["member access: dispatch accepts a pending unlink", "src/store/memberStore.ts",
    "epoch % 2 === 0 && this.discordEpoch(userId) === epoch", "this.discordEpoch(userId) === epoch",
    [MEMBER_ACCESS], undefined, "a pending unlink rejects a fresh selection"],
  ["member access: dispatch accepts a completed unlink after selection", "src/store/memberStore.ts",
    "epoch % 2 === 0 && this.discordEpoch(userId) === epoch", "epoch % 2 === 0",
    [MEMBER_ACCESS], undefined, "a delayed owner approval skips dispatch"],
  ["member access: binding ignores cancellation during dispatch", "src/orchestrator/members/members.ts",
    "        check();\n        const result = bind();", "        const result = bind();",
    [MEMBER_ACCESS], undefined, "a cancelled apply cannot commit"],
  ["member access: unlink overlooks a committed alias supplier", "src/store/memberStore.ts",
    "i.kind = 'discord' AND (i.user_id = ? OR i.source_user_id = ?)", "i.kind = 'discord' AND (i.user_id = ? OR (0 AND i.source_user_id = ?))",
    [MEMBER_ACCESS], undefined, "unlink by the supplier removes"],
  ["member access: unlink finishes with outstanding grants", "src/store/memberStore.ts",
    "if (this.discordWork(userId).length) return false;", "",
    [MEMBER_ACCESS], undefined, "unlink covers an in-flight grant"],
  ["member access: an owner seed binds during unlink", "src/store/store.ts",
    "AND user_id IN (?, ?) AND epoch % 2 = 1", "AND user_id IN (?, ?) AND 0",
    [MEMBER_ACCESS], undefined, "unlink covers an in-flight grant"],
  // One revocation inside the common transaction. Exercise its removal through each entry point independently.
  ...['bootstrap', 'family switch', 'identity exchange', 'CLI host-owner creation'].map(path => [
    `adoption: ${path} retains the shared personal bearer`, 'src/store/store.ts',
    'const revokedCliTokens = this.accounts.revokePersonalCliTokens(localOwner);', 'const revokedCliTokens = 0;',
    [path.startsWith('CLI') ? 'test/adoptionCli.test.ts' : ADOPTION_CREDENTIALS], undefined, path,
  ]),
  ['adoption: a queued bearer falls back to its cookie after revocation', 'src/api/appShutdown.ts',
    'if (!accounts.hasPersonalCliToken(LOCAL_OWNER, token))', 'if (false)', [ADOPTION_CREDENTIALS], undefined, 'waiting at the barrier'],
  ['adoption: a retired explicit bearer falls through to its cookie', 'src/api/signIn/auth.ts',
    "if (!resolved) throw Object.assign(new Error('auth required'), { statusCode: 401 });", 'if (!resolved) return undefined;',
    [ADOPTION_CREDENTIALS], undefined, 'waiting at the barrier'],
  ['adoption: a transferred peer bearer has full rights', 'src/api/signIn/auth.ts',
    "if (scope === 'rehost')", 'if (false)', ['test/cliTokens.test.ts'], undefined, 'opens the move routes'],
  ['adoption: an inherited chat receives a reset before confirmation', 'src/orchestrator/accounts/telegramRecovery.ts',
    "support.adoptionRecovery.forDelivery(account.id, 'discord', support.identityOfUserAnywhere(account.id, 'discord'))",
    "support.identityOfUserAnywhere(account.id, 'discord')", ['test/accountsService.test.ts'], undefined, 'withholds inherited'],
  ['adoption: a fallback seat can still be pending', 'src/store/adoptionRecovery.ts',
    'WHERE r.owner_id = @owner AND r.kind = @kind AND r.destination = s.id',
    'WHERE 0 AND r.owner_id = @owner AND r.kind = @kind AND r.destination = s.id',
    ['test/accountsService.test.ts'], undefined, 'withholds inherited'],
  ['adoption: recovery answers wait for confirmed delivery', 'src/api/signIn/accountsRoutes.ts',
    'void trackedWork(() => recovery.ask(username, asker))', 'await trackedWork(() => recovery.ask(username, asker))',
    ['test/signInComposition.test.ts'], undefined, 'confirmed recovery requests'],
  ['adoption: a revoked Discord seat counts as trusted before handover', 'src/store/adoptionRecovery.ts',
    "m.user_id = member_identities.user_id AND m.status = 'active'", 'm.user_id = member_identities.user_id',
    ['test/accountsService.test.ts'], undefined, 'withholds inherited'],
  ['adoption: a held Telegram link receives new-device alerts', 'src/api/machine/reachRoutes.ts',
    "store.adoptionRecovery.forDelivery(ownerId, 'telegram', store.knownChannelUserId(ownerId))", 'store.knownChannelUserId(ownerId)',
    ['test/signInComposition.test.ts'], undefined, 'public recovery confirmation'],
  ['adoption: a stale public session confirms a recovery destination', 'src/api/publicRoutes.ts',
    "recovery-destination$/, 'step-up'", "recovery-destination$/, 'signed-in'",
    ['test/signInComposition.test.ts'], undefined, 'public recovery confirmation'],
  ['adoption: internal owner pairing can authorize a recovery destination', 'src/api/chat/channelRoutes.ts',
    "if (internalPrincipal(req)) return reply.code(403).send({ error: 'Sign in to your own account to link its recovery destination.' });", '',
    ['test/signInComposition.test.ts'], undefined, 'public recovery confirmation'],
  ['apps: expanded instructions survive expired step-up', 'src/api/data/appRoutes.ts',
    'appView(a, canChange && !refusal)', 'appView(a, canChange)',
    ['test/publicGate.test.ts'], undefined, 'keeps App notice metadata'],
  ['adoption: explicit owner pairing skips fresh proof', 'src/api/chat/channelRoutes.ts',
    'const refusal = gate.stepUpRefusal(req);', 'const refusal = undefined;',
    ['test/signInComposition.test.ts'], undefined, 'public recovery confirmation'],
  ['pairing: named invitation accepts a known sender', 'src/orchestrator/members/members.ts',
    'if (!agent || store.getActiveMembershipByChannelUser(agentId, channelUserId) || store.knownChannelUserId(agent.ownerId) === channelUserId) return [];',
    'if (!agent) return [];', ['test/members.test.ts'], undefined, 'cannot be offered or approved'],
  ['pairing: named invitation accepts a linked Slack or Discord sender', 'src/orchestrator/members/members.ts',
    'else if (store.members.getMemberByIdentity(agentId, kind, channelUserId)) return [];', '',
    ['test/members.test.ts'], undefined, 'linked sender is never offered'],
  ['pairing: Slack or Discord approves before checking the named seat', 'src/orchestrator/members/members.ts',
    'if (opts.asMember) requireInvitee(store, opts, req.id);', '',
    ['test/members.test.ts'], undefined, 'linked sender is never offered'],
  ['account identity: another owner’s guest seat seeds a Slack or Discord attachment', 'src/store/store.ts',
    "JOIN agents a ON a.id = i.agent_id AND a.owner_id = i.user_id\n        WHERE i.user_id = ? AND i.kind = ? AND m.status = 'active' AND m.role = 'owner' ORDER BY i.bound_at",
    "WHERE i.user_id = ? AND i.kind = ? AND m.status = 'active' ORDER BY i.bound_at",
    ['test/channelChanges.test.ts'], undefined, 'never seeds its owner from a guest seat'],
  ['account identity: another owner’s guest seat seeds Telegram', 'src/store/store.ts',
    "FROM memberships m JOIN agents a ON a.id = m.agent_id AND a.owner_id = m.user_id\n         WHERE user_id = ? AND channel_user_id IS NOT NULL AND status = 'active' AND role = 'owner'",
    "FROM memberships WHERE user_id = ? AND channel_user_id IS NOT NULL AND status = 'active'",
    ['test/channelChanges.test.ts'], undefined, 'selects one of two waiting'],
  ['pairing: offers seats with the same expected handle', 'src/orchestrator/members/members.ts',
    'return found.filter(p => !found.some(q => p !== q && p.handle === q.handle));',
    'return found;', ['test/members.test.ts'], undefined, 'withholds seats named'],
  ['invitation: a Telegram handle matches on the joiner’s chosen app', 'src/orchestrator/members/invitations.ts',
    'if (invite?.expectHandle && invite.expectApp !== joinKind)', 'if (false)',
    ['test/membersService.test.ts'], undefined, 'a Telegram handle cannot redeem'],
  ['pairing: selects any eligible seat in place of the requested one', 'src/orchestrator/members/members.ts',
    'person.userId === opts.asMember && person.generation === opts.generation', 'person.generation === opts.generation',
    ['test/channelChanges.test.ts'], undefined, 'selects one of two waiting'],
  ['pairing: binds a replacement generation after room setup', 'src/orchestrator/members/members.ts',
    'const person = requireInvitee(store, opts, id);', "const person = waitingInvitees(store, opts.agentId, opts.kind ?? 'telegram', id).find(p => p.userId === opts.asMember)!;",
    ['test/members.test.ts'], undefined, 'rechecks a chosen Slack seat'],
  ['adoption: automatic Telegram binding confirms the inherited destination', 'src/orchestrator/members/members.ts',
    'if (opts.asSelf) {\n          // Link and absorb', 'if (true) {\n          // Link and absorb',
    ['test/members.test.ts'], undefined, 'automatic Telegram owner binding'],
  ['adoption: a partial Discord unlink releases the remaining hold', 'src/store/memberStore.ts',
    'AND NOT EXISTS (SELECT 1 FROM member_identities i WHERE i.user_id = adoption_recovery.owner_id',
    'AND NOT EXISTS (SELECT 1 FROM member_identities i WHERE 0 AND i.user_id = adoption_recovery.owner_id',
    ['test/routeGaps2.test.ts'], undefined, 'a failed scrub keeps that agent'],
  ["schema: dump recovery requires future bootstrap tables", "src/store/schemaVersion.ts",
    "structure(fresh).filter(item => (TABLE_FIRST_STEP[item.split(':')[1]!] ?? 0) <= at)", "structure(fresh)",
    ["test/schemaVersion.test.ts"], undefined, "recovers the v2.208.0 dump only when complete"],
  ['adoption: an inherited token console never gets its credential checked', 'src/store/schemaVersion.ts',
    "BEGIN UPDATE agents SET gateway_handover = 'check' WHERE id = NEW.id", 'BEGIN UPDATE agents SET gateway_handover = NULL WHERE id = NEW.id', ['test/adoptedGateway.test.ts'], undefined, 'shows only the inherited token console'],
  ['restore: reapplied identity settings hide an inherited bearer', 'src/orchestrator/backups/backupFiles.ts',
    "await classifyAdoptedGateway(store, deps.provider, agent, 'before-restore');", '', ['test/curatedSkillsRestore.test.ts'], undefined, 'when Restore reapplies identity settings'],
  ['adoption: a retry publishes seed output containing an unrecognized disk credential', 'src/providers/localDockerProvider.ts',
    "spec.omitSeedOutput ? { stdout: '', stderr: '' } : res", 'res', ['test/adoptedGateway.test.ts'], undefined, 'masks both seed'],
  ['adoption: the default saved config overrides the file selected by the gateway', 'src/providers/gatewayConfigPath.ts',
    "env.OPENCLAW_CONFIG_PATH || (state && state + '/openclaw.json')", "'/home/node/.openclaw/openclaw.json'", ['test/gatewayHealth.test.ts'], undefined, 'selects the config mounted'],
  ['adoption: a lost seed reply publishes the candidate even if the volume still has the old token', 'src/orchestrator/provisioning/adoptedGateway.ts',
    'const installed = hash === digest(pending);', 'const installed = true;', ['test/adoptedGateway.test.ts'], undefined, 'reopens SQLite before seed'],
  ['adoption: recovery settles a pending gateway key on another daemon', 'src/orchestrator/provisioning/adoptedGateway.ts',
    'if (!daemon || daemon !== await gatewaySeedDaemon(provider, a, pending))', 'if (false)',
    ['test/adoptedGateway.test.ts'], undefined, 'restart with a changed endpoint'],
  ['adoption: a public health reply clears the notice without an authenticated gateway', 'src/orchestrator/provisioning/rebuild.ts',
    '&& actual.gatewayAuthenticated;', ';', ['test/adoptedGateway.test.ts'], undefined, 'keeps the notice and stops a replacement'],
  ['adoption: the final check ignores a config changed by the hook', 'src/orchestrator/provisioning/rebuild.ts',
    '!authenticated || !await savedGatewayMatches(provider, runtimeRef, credential.value, credential.mode)', '!authenticated',
    ['test/adoptedGateway.test.ts'], undefined, 'keeps renewal owed if the rebuild hook'],
  // A restore or a move to another Hatchabot begun under a pending rebuild called it off at its turn, and its change was lost (HB-0489).
  ['restore: begins under a pending rebuild, which calls itself off and loses its change', 'src/orchestrator/backups/backupFiles.ts',
    "if (deps.rebuildWaiting?.()) throw new RestoreError('A rebuild of this agent is not over yet. Restore it once that is done.', 'rebuild_waiting');", '',
    ['test/handoverRaces.test.ts'], undefined, 'waiting its turn none begins'],
  ['moves: a move to another Hatchabot begins under a pending rebuild, which calls itself off', 'src/orchestrator/transfer/migrate.ts',
    "if (deps.rebuildWaiting?.()) throw new MigrateError('A rebuild of this agent is not over yet. Move it once that is done.');", '',
    ['test/handoverRaces.test.ts'], undefined, 'waiting its turn none begins'],
  ['restore: the restored volume can restart with its old credential', 'src/orchestrator/backups/backupFiles.ts',
    'if (!await currentGatewayOnVolume(deps, agentId, runtimeRef))', 'if (false)',
    ['test/curatedSkillsRestore.test.ts'], undefined, 'rolls back a pre-renewal backup'],
  ['adoption: restart publishes a decision before its seed has been fenced', 'src/orchestrator/provisioning/adoptedGateway.ts',
    'if (busy) throw', 'if (false) throw', ['test/adoptedGateway.test.ts'], undefined, 'reopens SQLite before seed'],
  ['adoption: missing gateway files dismiss the inherited credential', 'src/orchestrator/provisioning/adoptedGateway.ts',
    'nonBearer ? null : owed', "nonBearer || saved?.mode === 'missing' ? null : owed", ['test/adoptedGateway.test.ts'], undefined, 'with missing config'],
  ['agent container retains Docker’s default capabilities', 'src/providers/localDockerProvider.ts',
    "'--cap-drop', 'ALL',\n      // Older ping", '// Older ping', ['test/localDockerProvider.test.ts'], undefined, 'drops all capabilities'],
  ['adoption: sends the new credential to an unidentified container', 'src/providers/localDockerProvider.ts',
    'if (!instanceRef || instanceRef !== credential.instanceRef)', 'if (!instanceRef)', ['test/localDockerProvider.test.ts'], undefined, 'checks a replacement credential over stdin'],
  ['adoption: the handover forgets which recovery destinations are inherited', 'src/store/adoptOwnerColumns.ts',
    'recovery.markInherited(owner, existing, shared);', '', ['test/ownerAdoption.test.ts'], undefined, 'keeps its chat approvals'],
  ['adoption: Settings confirms a destination for a stale account page', 'src/api/signIn/accountsRoutes.ts',
    'internalPrincipal(req) || confirm.owner !== me', 'internalPrincipal(req)',
    [ADOPTION_CREDENTIALS], undefined, 'Settings confirms only'],
  ['adoption: an internal read principal confirms a recovery destination', 'src/api/signIn/accountsRoutes.ts',
    'internalPrincipal(req) || confirm.owner !== me', 'confirm.owner !== me',
    [ADOPTION_CREDENTIALS], undefined, 'Settings confirms only'],
  ['adoption: Settings accepts an unrecognized recovery destination', 'src/orchestrator/accounts/telegramRecovery.ts',
    'if (!pendingDestinations(owner).some(d => d.kind === destination.kind && d.id === destination.id)) return false;', '',
    [ADOPTION_CREDENTIALS], undefined, 'Settings confirms only'],
  ['adoption: the former owner can finish a pairing window', 'src/store/adoptOwnerColumns.ts',
    'WHERE (opened_for IS NULL OR opened_for = ?)', 'WHERE (opened_for IS NULL OR (0 AND opened_for = ?))',
    ['test/ownerAdoption.test.ts'], undefined, 'keeps its chat approvals'],
  ["adoption: startup loses the adoption promise", "src/index.ts", "return adoptForFirstAccount(principal);", "adoptForFirstAccount(principal);", ["test/start.test.ts"], undefined, "production sign-in callback"],
  ["adoption: a refused recovery has already spent its code", "src/api/signIn/accountsAuth.ts", "await deps.onAuthenticated?.({ ownerId: account.id, via: 'password' });\n    // \u2026and", "/* skipped */\n    // \u2026and", ["test/accountsAuth.test.ts"], undefined, "recovery refused during handover"],
  ["adoption: a listening mount waits for sockets before starting the deadline", "src/api/appShutdown.ts", "app.addHook('preClose',", "app.addHook('onClose',", ["test/instanceLock.test.ts"], undefined, "closing a listening standalone"],
  ["adoption: a partial sign-in keeps its serving lease", "src/api/appShutdown.ts", "      mount.release?.();", "      /* leaked lease */", ["test/instanceLock.test.ts"], undefined, "failed standalone sign-in"],
  ["adoption: a partial sign-in serves its routes", "src/api/appShutdown.ts", "      mount.failed = true;", "      mount.failed = false;", ["test/instanceLock.test.ts"], undefined, "failed standalone sign-in"],
  ["adoption: socket admission ends before the response stream", "src/api/appShutdown.ts", "admissions.get(req)?.sent?.(); return payload;", "admissions.get(req)?.sent?.(); admissions.get(req)?.leaveParsing(); return payload;", ["test/publicRoutes.test.ts"], undefined, "every registered route and caller class"],
  ["adoption: the old summary wait survives its service deadline", "src/orchestrator/memory/compaction.ts", "const signal = currentShutdown()?.deadlineSignal;", "const signal = undefined as AbortSignal | undefined;", ["test/adoptionRoutes.test.ts"], undefined, "cannot dispatch after restart"],
  ["adoption: a delayed push uses the expired service's chat", "src/ops/push.ts", "!deadline?.aborted && (opts?.beforeSend?.() ?? true)", "opts?.beforeSend?.() ?? true", ["test/opsPush.test.ts"], undefined, "cannot send to the old chat"],
  ["adoption: the invite notification drops its reader before delivery", "src/orchestrator/members/invitations.ts", "await opsPush.waiting(\n        agent.ownerId,", "void opsPush.waiting(\n        agent.ownerId,", ["test/pendingJoins.test.ts"], undefined, "resumed watch sends"],
  ["adoption: a standalone handover outlives its service", "src/util/adoptionBarrier.ts", "const commit = this.#bindMount(change);", "const commit = change;", ["test/instanceLock.test.ts"], undefined, "standalone handover still waiting"],
  ["adoption: previously prepared writes outlive the mount", "src/util/servingWriteFence.ts", "for (const method of ['run', 'get', 'all']) guardCall(statement, method);", "", ["test/instanceLock.test.ts"], undefined, "timed-out shutdown lets"],
  ["adoption: local recovery spends its code before admission", "src/api/signIn/accountsAuth.ts", "await deps.onAuthenticated?.({ ownerId: account.id, via: 'password' });\n    // …and", "deps.onAuthenticated?.({ ownerId: account.id, via: 'password' });\n    // …and", ["test/accountsAuth.test.ts"], undefined, "local recovery waits|recovery refused during handover"],
  ["adoption: local cookie skips handover", "src/api/signIn/auth.ts", "upgradeSessionCookie(req, reply, TTL_MS / 1000);\n      await opts.onAuthenticated", "upgradeSessionCookie(req, reply, TTL_MS / 1000);\n      opts.onAuthenticated", ["test/accountsAuth.test.ts"], undefined, "local cookie waits"],
  ["adoption: identity cookie skips handover", "src/api/signIn/auth.ts", "upgradeSessionCookie(req, reply, sessionTtlMs() / 1000);\n      await opts.onAuthenticated", "upgradeSessionCookie(req, reply, sessionTtlMs() / 1000);\n      opts.onAuthenticated", ["test/adoptionBarrier.test.ts"], undefined, "identity cookie in identity mode"],
  ["adoption: local cookie in identity mode skips handover", "src/api/signIn/auth.ts", "upgradeSessionCookie(req, reply, TTL_MS / 1000);\n          await opts.onAuthenticated", "upgradeSessionCookie(req, reply, TTL_MS / 1000);\n          opts.onAuthenticated", ["test/adoptionBarrier.test.ts"], undefined, "local cookie in identity mode"],
  ["adoption: identity exchange skips handover", "src/api/signIn/auth.ts", "await opts.onAuthenticated?.(principal);", "opts.onAuthenticated?.(principal);", ["test/adoptionBarrier.test.ts"], undefined, "exchange in identity mode"],
  ["adoption: Google link redirects before handover", "src/api/signIn/auth.ts", "await opts.onAuthenticated?.({ ownerId, via: 'identity'", "opts.onAuthenticated?.({ ownerId, via: 'identity'", ["test/signinLink.test.ts"], undefined, "an identity sign-in link waits"],
  ["adoption: local link redirects before handover", "src/api/signIn/accountsAuth.ts", "await onAuthenticated?.({ ownerId: account.id, via: 'password' })", "onAuthenticated?.({ ownerId: account.id, via: 'password' })", ["test/signinLink.test.ts"], undefined, "a local sign-in link"],
  ["adoption: identity local link omits its callback", "src/api/signIn/auth.ts", "changes!.localAccounts, opts.secret, req, reply, account, opts.onAuthenticated);", "changes!.localAccounts, opts.secret, req, reply, account);", ["test/signinLink.test.ts"], undefined, "local sign-in link in identity mode"],
  ["adoption: a second verified identity dispatches before the first", "src/api/signIn/firstAccount.ts", "if (pinned === undefined || pinned === principal.ownerId) throw new AdoptionBusyError();", "", ["test/adoptionBarrier.test.ts"], undefined, "second verification"],
  ["adoption: elapsed drain ignores its deadline", "src/util/adoptionBarrier.ts", "if (performance.now() >= expires) throw new AdoptionBusyError();", "", ["test/adoptionBarrier.test.ts"], undefined, "elapsed drain"],
  ["adoption: a management body waits on an already closed peer", "src/ops/opsServer.ts", "if (closed || req.destroyed) { resolve(undefined); return; }", "", ["test/opsListener.test.ts"], undefined, "disconnected management request"],
  ["adoption: an unauthenticated upload holds the reader while parsing", "src/api/appShutdown.ts", "      admission.leaveParsing();", "", ["test/adoptionBarrier.test.ts"], undefined, "unfinished sign-in"],
  ["adoption: an upgrade splits an unrelated member chat", "src/orchestrator/conversation/webChat.ts", "transferred && userId === LOCAL_OWNER", "userId === LOCAL_OWNER", ["test/adoptionRoutes.test.ts"], undefined, "fixed historical transcript"],
  ["adoption: unparsed sign-in is never readmitted", "src/api/appShutdown.ts", "try { admission.enter(() => enterRequest(req, reply, next)); }", "try { next(); }", ["test/adoptionBarrier.test.ts"], undefined, "unfinished sign-in"],
  ["adoption: nested local requests lose their parent's reader", "src/api/appShutdown.ts", "isInjection(req.raw) && !!shutdown.adoption?.activeReader", "false", ["test/templateParams.test.ts"], undefined, "distill parks a proposal"],
  ["adoption: a serving store accepts a lock for another database", "src/store/store.ts", "if (options.instanceLock && !options.instanceLock.holds(db.name))", "if (false)", ["test/instanceLock.test.ts"], undefined, "serving leases validate"],
  ["adoption: serving stores sharing a lock use separate barriers", "src/store/store.ts", "options.instanceLock?.adoption ?? new AdoptionBarrier()", "new AdoptionBarrier()", ["test/instanceLock.test.ts"], undefined, "serving leases validate"],
  ["adoption: releasing the original handle unlocks a serving database", "src/store/store.ts", "this.#instanceLock?.retain(this.db.name)", "this.#instanceLock", ["test/instanceLock.test.ts"], undefined, "serving leases validate"],
  ["adoption: shutdown skips standalone readers", "src/util/appShutdown.ts", "if (barrier) waits.push(new Promise<void>(resolve => barrier.whenIdle(resolve)));", "", ["test/instanceLock.test.ts"], undefined, "standalone work that drains"],
  ["adoption: a stopped guest setting can replace the settings file", "src/config/envFile.ts", "currentShutdown()?.deadlineSignal.throwIfAborted();", "", ["test/start.test.ts"], undefined, "guest setting staged"],
  ["adoption: a stopped serving connection can still write", "src/util/servingWriteFence.ts", "currentShutdown()?.deadlineSignal.throwIfAborted();", "", ["test/instanceLock.test.ts"], undefined, "timed-out shutdown lets"],
  ["adoption: the stopped transport can publish a delayed reply", "src/api/appShutdown.ts", "addAbortSignal(shutdown.deadlineSignal, reply.raw);", "", ["test/instanceLock.test.ts"], undefined, "timed-out shutdown lets"],
  ["adoption: standalone routes skip the service lock", "src/api/appShutdown.ts", "const unlock = store.holdServingLock();", "const unlock = () => {};", ["test/adoptionRoutes.test.ts"], undefined, "database connections"],
  ["adoption: an acknowledged compaction loses its reader", "src/orchestrator/memory/compaction.ts", "void ownerJob(store.adoption, async () => {", "void Promise.resolve().then(async () => {", ["test/adoptionRoutes.test.ts"], undefined, "acknowledged summary"],
  ["adoption: a sampler runs outside adoption", "src/orchestrator/usage/usageSampler.ts", "() => ownerJob(store.adoption, sample, deps.shutdown)", "sample", ["test/usageAlerts.test.ts"], undefined, "service usage sampler"],
  ["adoption: a one-shot pairing close drops during a drain", "src/util/appShutdown.ts", "barrier.reader(run, true)", "barrier.admit(run)", ["test/accessPromises.test.ts"], undefined, "pairing close retries"],
  ['adoption: another request enters during the handover', 'src/util/adoptionBarrier.ts', 'if (this.#writer) throw new AdoptionBusyError();\n    return this.#request.run', 'return this.#request.run', [ADOPTION], undefined, 'accepted work'],
  ['adoption: a second writer enters', 'src/util/adoptionBarrier.ts', 'if (this.#writer) throw new AdoptionBusyError();\n    const permit', 'const permit', [ADOPTION], undefined, 'second writer'],
  ['adoption: the writer admits a new detached child', 'src/util/adoptionBarrier.ts', 'if (parent === this.#upgrading) throw new AdoptionBusyError();', '', [ADOPTION], undefined, 'own detached work'],
  ['adoption: completed requests can spawn after handover', 'src/util/adoptionBarrier.ts', 'if (parent.finished && (this.#writer || parent.generation !== this.#generation)) throw new AdoptionBusyError();', '', [ADOPTION], undefined, 'obsolete admission'],
  ['adoption: an expired handler can reenter', 'src/util/adoptionBarrier.ts', 'if (request.finished && (this.#writer || request.generation !== this.#generation)) throw new AdoptionBusyError();', '', [ADOPTION], undefined, 'obsolete admission'],
  ['adoption: a console upgrade skips admission', 'src/api/appShutdown.ts', 'void shutdown.request(async () => {', 'void shutdown.run(async () => {', ['test/appShutdown.test.ts'], undefined, 'an open console delays handover'],
  ['adoption: a management tool skips admission', 'src/ops/opsServer.ts', 'handlers.shutdown.request(handle)', 'handlers.shutdown.run(handle)', ['test/opsListener.test.ts'], undefined, 'management request observes adoption'],
  // A stop in the middle of a console's handshake (HB-1698).
  ['stop: a console handshake under way outlives the stop', 'src/orchestrator/console/consoleGate.ts', '      for (const pending of pendingConsoleSessions) if (pending.end) endHandshake(pending);\n', '', [CONSOLE_GUESTS], undefined, 'HB-1698'],
  ['stop: a console handshake is not one the stop can end', 'src/api/console/consoleRoutes.ts', 'watchConsoleSession(rawReq, principal.ownerId, deny)', 'watchConsoleSession(rawReq, principal.ownerId)', [CONSOLE_GUESTS], undefined, 'HB-1698'],
  ['stop: a console handshake leaves its gateway request open', 'src/api/console/consoleRoutes.ts', 'const deny = () => { socket.destroy(); if (!answered) upReq?.destroy(); };', 'const deny = () => { socket.destroy(); };', [CONSOLE_GUESTS], undefined, 'never answers|browser that leaves'],
  ['stop: a browser that ends its half is not seen leaving a handshake', 'src/api/console/consoleRoutes.ts', "    socket.once('end', () => { if (!answered) deny(); });\n", '', [CONSOLE_GUESTS], undefined, 'browser that leaves'],
  ['stop: a console request prepared across the stop asks the gateway', 'src/api/console/consoleRoutes.ts', '    if (stopped()) return stoppingNow(reply);\n', '', [CONSOLE_GUESTS], undefined, 'waiting on readiness when the stop begins'],
  ['stop: a console page read across the stop asks the gateway for its settings', 'src/api/console/consoleRoutes.ts', "        if (stopped()) return { status: 'stopping' as const };\n", '', [CONSOLE_GUESTS], undefined, 'image is being read'],
  ['stop: the console gate never says it stopped', 'src/orchestrator/console/consoleGate.ts', '      stopped = true;\n', '', [CONSOLE_GUESTS], undefined, 'when the stop begins|image is being read'],
  ['stop: readiness writes the gateway after the stop', 'src/orchestrator/console/consoleAccess.ts', '      if (this.#stopped) return false;\n', '', [CONSOLE_GUESTS], undefined, 'readiness itself sees the stop'],
  // The management agents' door: who may present a key there, and when (HB-1641). One test each.
  ['management door: on Docker Desktop a loopback peer is let in before a look has ended', DOORMEN, "    if (!ip) return false;\n    if (fresh(last) && named(ip, last)) return true;", "    if (!ip) return false;\n    if (loopbackDoorman(ip)) return true;\n    if (fresh(last) && named(ip, last)) return true;", [DOORMEN_TEST], undefined, 'told to try again while the first look is held, or after it failed'],
  ['management door: on Docker Desktop a loopback peer is let in though no look found a doorman', DOORMEN, '(look.ips.size > 0 && loopbackDoorman(ip))', 'loopbackDoorman(ip)', [DOORMEN_TEST], undefined, 'refused once a look has found no doorman'],
  ['management door: an address named long ago is let in without a fresh look', DOORMEN, 'if (fresh(last) && named(ip, last)) return true;', 'if (last && named(ip, last)) return true;', [DOORMEN_TEST], undefined, 'needs a fresh look'],
  ['management door: a knock waits for a look as long as it takes', DOORMEN, 'look = await by(asked + DOORMEN_LOOK_MS, refresh());', 'look = await refresh();', [DOORMEN_TEST], undefined, 'waits at most a second for a look that has not ended'],
  ['management door: a doorman read that never answers holds the look', DOORMEN, 'await by(readBy, jails.doormanAddresses(a.id))', 'await jails.doormanAddresses(a.id)', [DOORMEN_TEST], undefined, 'ends at its bound'],
  ['management door: a doorman read that runs out of time counts as no doormen', DOORMEN, ": unread('time', `no answer in ${DOORMAN_READ_MS} ms`)", ": { kind: 'read', ips: [] }", [DOORMEN_TEST], undefined, 'runs out of time leaves its manager unread'],
  ['management door: a doorman read that fails counts as no doormen', DOORMEN, "} catch (err) { return unread('read', err); }", "} catch { return { kind: 'read', ips: [] }; }", [DOORMEN_TEST], undefined, 'a doorman read that fails leaves its manager unread'],
  ['management door: an address nobody named is turned away while a manager is unread', DOORMEN, "if (look.unread) throw new OpsPeerUnread('a manager’s doormen could not be read');", '', [DOORMEN_TEST], undefined, 'while one manager is unread'],
  ['management door: a host row that cannot be read counts as a removed machine', DOORMEN, "catch (err) { return unread('host', err); }", "catch { return { kind: 'gone' }; }", [DOORMEN_TEST], undefined, 'host row cannot be read'],
  ['management door: a runtime that cannot be reached counts as a removed machine', DOORMEN, "catch (err) { return unread('runtime', err); }", "catch { return { kind: 'gone' }; }", [DOORMEN_TEST], undefined, 'runtime cannot be reached'],
  ['management door: a removed machine counts as an unread one', DOORMEN, "if (!host) return { kind: 'gone' };", "if (!host) return { kind: 'unread' };", [DOORMEN_TEST], undefined, 'with every machine gone'],
  ['management door: with no manager at all anyone is let in', DOORMEN, 'return look.unjailed && !look.jailed && unjailedOk();', 'return !look.jailed;', [DOORMEN_TEST], undefined, 'with no manager at all, nobody is let in'],
  ['management door: a runtime with no jail lets anyone in where that is not allowed', DOORMEN, 'return look.unjailed && !look.jailed && unjailedOk();', 'return look.unjailed && !look.jailed;', [DOORMEN_TEST], undefined, 'lets anyone in only where that is allowed'],
  // A look is dated from its start by both clocks, no answer is taken past its deadline, and an address the last look named waits for a fresh one to its reads' bound (HB-1980).
  ["management door: a look's age goes by the wall clock alone, which a clock set back keeps fresh", DOORMEN, 'return wall < 0 ? Infinity : Math.max(performance.now() - s.mono, wall);', 'return wall < 0 ? Infinity : wall;', [DOORMEN_TEST], undefined, 'a wall clock set back neither keeps a look fresh nor holds back the next'],
  ["management door: a look's age goes by the monotonic clock alone, which a suspend does not move", DOORMEN, 'return wall < 0 ? Infinity : Math.max(performance.now() - s.mono, wall);', 'return performance.now() - s.mono;', [DOORMEN_TEST], undefined, 'leaves no look fresh'],
  ['management door: a wall clock gone back past a look leaves it fresh', DOORMEN, 'return wall < 0 ? Infinity :', 'return wall < 0 ? performance.now() - s.mono :', [DOORMEN_TEST], undefined, 'a wall clock set back neither keeps a look fresh nor holds back the next'],
  ['management door: a look is dated from when it ended, its slowest read', DOORMEN, '        at: started,\n        ips:', '        at: stamp(),\n        ips:', [DOORMEN_TEST], undefined, 'a look is dated from when it started'],
  ['management door: an answer past its deadline is taken while the timer that ends the wait is held back', DOORMEN, 'resolve(performance.now() <= deadline ? v : undefined)', 'resolve(v)', [DOORMEN_TEST], undefined, 'no answer is taken past its deadline'],
  ["management door: a knock's deadline is set once the look's first work is done", DOORMEN, 'look = await by(asked + DOORMEN_LOOK_MS, refresh());', '{ const p = refresh(); look = await by(performance.now() + DOORMEN_LOOK_MS, p); }', [DOORMEN_TEST], undefined, 'no answer is taken past its deadline'],
  ['management door: a stranger past a stale look is told to try again with no look', DOORMEN, 'look = await by(asked + DOORMEN_LOOK_MS, refresh());', "throw new OpsPeerUnread('no look');", [DOORMEN_TEST], undefined, 'past 15 s it starts a look'],
  ['management door: a doorman read Docker could not make counts as no doormen', 'src/providers/dockerOpsJails.ts', '      if (NO_SUCH_CONTAINER.test(res.stderr)) return [];\n', '      return [];\n', [DOORMEN_TEST], undefined, 'Docker failing at once to read a doorman'],
  ['management door: a doorman named before waits only the second for a slow look', DOORMEN, 'look = await by(asked + DOORMEN_KNOWN_WAIT_MS, refresh());', 'look = await by(asked + DOORMEN_LOOK_MS, refresh());', [DOORMEN_TEST], undefined, 'a slow Docker lets it in'],
  ['management door: any address waits for a look as a known doorman does, and starts one each knock', DOORMEN, 'if (last && named(ip, last)) {', 'if (last) {', [DOORMEN_TEST], undefined, 'an address no look named still waits at most a second'],
  ['management door: a tunnel reads its key before the peer is let in', 'src/ops/opsServer.ts', "    if (!handlers.peerOk || (sock as SignedSocket).hbSigned === true) {\n      try { authorizeAndOpen(); }", "    handlers.allowedHosts(proxyToken(req.headers['proxy-authorization']));\n    if (!handlers.peerOk || (sock as SignedSocket).hbSigned === true) {\n      try { authorizeAndOpen(); }", [DOOR_TEST], undefined, 'a tunnel from a peer the door does not let in has no key read'],
  ['management door: a tool call reads its key before the peer is let in', 'src/ops/opsServer.ts', 'const signed = (req.socket as SignedSocket).hbSigned === true;', 'const signed = (req.socket as SignedSocket).hbSigned === true; bearer(req.headers.authorization);', [DOOR_TEST], undefined, 'a tool call from a peer the door does not let in has no key read'],
  ['management door: a doorman key check that throws escapes its connection', 'src/ops/opsServer.ts', 'try { signedBy = keyOk(key); } catch { signedBy = false; }', 'signedBy = keyOk(key);', [DOOR_TEST], undefined, 'a doorman key check that throws'],
  ['management door: a proxy key check that throws escapes its tunnel', 'src/ops/opsServer.ts', 'try { allowed = handlers.allowedHosts(key); } catch (err) {', 'allowed = handlers.allowedHosts(key); if (false) {', [DOOR_TEST], undefined, 'a proxy key check that throws'],
  ["runner console tunnel: its ssh is not in a process group of its own, so the watch's TERM to that group misses it", 'src/providers/localDockerProvider.ts',
    "stdio: ['pipe', 'ignore', 'pipe'], detached: true });", "stdio: ['pipe', 'ignore', 'pipe'] });", [TUNNEL_LIFE], undefined, "a service killed outright takes its tunnels' ssh with it"],
  ['runner console tunnel: ssh starts before its trap and its watch (the order before HB-1979)', 'src/providers/localDockerProvider.ts',
    `  '( while read -r _ <&3; do :; done; kill -s TERM -- "-$$" 2>/dev/null ) &',\n  'exec 3<&-',\n  'exec "$@"',`,
    `  '"$@" &',\n  'p=$!',\n  'trap \\'kill "$p" 2>/dev/null\\' TERM INT HUP',\n  '( read -r _ <&3; kill "$p" 2>/dev/null ) &',\n  'w=$!',\n  'exec 3<&-',\n  'wait "$p"',\n  's=$?',\n  'kill "$w" 2>/dev/null',\n  'exit "$s"',`,
    [TUNNEL_LIFE], undefined, 'a TERM that reaches it before any one of its lines.*: /bin/sh$'],
  // The watch ends the whole group, ssh's children too; the end of its pipe ends its loop, never the watch, under errexit too; ssh never leaves the group (HB-1979 review).
  ["runner console tunnel: the watch ends only its ssh, and a child of ssh's lives on", 'src/providers/localDockerProvider.ts',
    `kill -s TERM -- "-$$" 2>/dev/null ) &',`, `kill -s TERM "$$" 2>/dev/null ) &',`, [TUNNEL_LIFE], undefined, "the service's end of its pipe closing before any one of its lines.*: /bin/sh$"],
  ['runner console tunnel: the watch ends on the end of its pipe, under errexit before it sends its TERM', 'src/providers/localDockerProvider.ts',
    `'( while read -r _ <&3; do :; done; kill`, `'( read -r _ <&3; kill`, [TUNNEL_LIFE], undefined, "the service's end of its pipe closing before any one of its lines.*: bash with errexit from SHELLOPTS"],
  ["runner console tunnel: its ssh may share a connection, or be the master others share, as the ssh config says", 'src/providers/localDockerProvider.ts',
    "    '-o', 'ControlMaster=no', '-o', 'ControlPath=none',\n", '', ['test/runnerConsoleTunnel.test.ts'], undefined, 'never shares a connection or becomes a master'],
  ['runner console tunnel: its ssh may go to the background after it connects, as the ssh config says', 'src/providers/localDockerProvider.ts',
    "    ...(noFork ? ['-o', 'ForkAfterAuthentication=no'] : []),\n", '', ['test/runnerConsoleTunnel.test.ts'], undefined, 'never shares a connection or becomes a master'],
  ['runner console tunnel: an ssh that knows the option is never told not to fork', 'src/providers/localDockerProvider.ts',
    '(err) => resolve(!err)', '() => resolve(false)', ['test/runnerConsoleTunnel.test.ts'], undefined, 'never shares a connection or becomes a master'],
  ['runner console tunnel: an ssh before 8.7 is told an option it refuses, and no console opens', 'src/providers/localDockerProvider.ts',
    '(err) => resolve(!err)', '() => resolve(true)', ['test/runnerConsoleTunnel.test.ts'], undefined, 'never shares a connection or becomes a master'],
  ["images: rebuild always looks up the tag after acceptance", "src/cli.ts",
    "res.tag || await toTag(name)", "await toTag(name)",
    ["test/imageBuildFollow.test.ts"], undefined, "rebuild follows after disconnect immediately after acceptance"],
  ['adoption: CLI host-owner creation opens the database before locking', 'src/cli.ts', "    using instanceLock = (sub === 'create' || sub === 'add') && flags.has('host-owner') ? offlineAdoptionLock(dbPath) : undefined;\n    const store = new Store(new Database(dbPath), undefined, { instanceLock });", "    const store = new Store(new Database(dbPath));\n    using instanceLock = (sub === 'create' || sub === 'add') && flags.has('host-owner') ? offlineAdoptionLock(dbPath) : undefined;", ['test/adoptionCli.test.ts']],
  ['adoption: local login answers before handover', 'src/api/signIn/accountsAuth.ts', "await deps.onAuthenticated?.({ ownerId: account.id, via: 'password' });\n    return { ok: true, id:", "deps.onAuthenticated?.({ ownerId: account.id, via: 'password' });\n    return { ok: true, id:", [ADOPTION], undefined, 'local sign-in waits'],
  ['adoption: readers are ignored', 'src/util/adoptionBarrier.ts', 'if (ready()) {', 'if (true) {', [ADOPTION], undefined, 'accepted work'],
  ['adoption: direct store writes skip admission', 'src/store/store.ts', 'this.adoption.assertWritable();', '', [ADOPTION], undefined, 'direct store adoption'],
  ['adoption: offline writers skip the instance lock', 'src/store/store.ts', 'undefined : holdInstanceLock(this.db.name, 0)', 'undefined : { release() {} }', ['test/adoptionRoutes.test.ts'], undefined, 'database connections'],
  ['adoption: bootstrap skips the drain', 'src/orchestrator/accounts/localAccounts.ts', 'return support.adoption.exclusive(() => support.transact', 'return Promise.resolve().then(() => support.transact', [ADOPTION], undefined, 'bootstrap drains'],
  ['adoption: family switch skips the drain', 'src/orchestrator/accounts/familyAccounts.ts', 'return await support.adoption.exclusive(async (): Promise<FamilySwitch>', 'return await Promise.resolve().then(async (): Promise<FamilySwitch>', ['test/accountsService.test.ts'], undefined, 'drains before writing'],
  ['adoption: a family switch keeps stale machine authority', 'src/orchestrator/accounts/familyAccounts.ts', "        if (!caller.ownsMachine()) return { ok: false, why: 'machine-owner' };", '', ['test/accountsService.test.ts'], undefined, 'drains before writing'],
  ['adoption: first sign-in skips the drain', 'src/api/signIn/firstAccount.ts', 'const result = store.adoption.exclusive(change);', 'const result = Promise.resolve(change());', [ADOPTION], undefined, 'accepted work'],
  ['adoption: identity handler starts before ownership settles', 'src/api/signIn/auth.ts', 'req.principal = admittedPrincipal(token);\n        await opts.onAuthenticated', 'req.principal = admittedPrincipal(token);\n        opts.onAuthenticated', [ADOPTION], undefined, 'authenticated data handler'],
  ['adoption: member reads the shared owner transcript', 'src/orchestrator/conversation/webChat.ts', "userId === LOCAL_OWNER && rights === 'member'", 'false', ['test/adoptionRoutes.test.ts'], undefined, 'late runtime chat'],

  ['bot credentials: orphan claimed during the read stays visible', 'src/api/chat/channelRoutes.ts', 'current?.secretRef !== row.secretRef || current.ownerId !== row.ownerId || !ownsLocalHost(req)', 'false', ['test/telegramPoolRaces.test.ts'], undefined, 'rechecks orphan inventory ownership'],
  ['bot credentials: moved source reveals its token', 'src/api/chat/channelRoutes.ts', 'if (ctx.movedAway(current, reply)) return;', '', ['test/telegramPoolRaces.test.ts'], undefined, 'retired house credential|source moves during'],
  ['bot credentials: retired house token becomes the borrower’s', 'src/channels/telegramSpare.ts', 'if (channel.settings?.pooledShared === true) return null;', '', ['test/telegramPoolRaces.test.ts'], undefined, 'retired house credential'],
  ['bot credentials: inventory offers a row-owned orphan', 'src/orchestrator/channels/chatBots.ts', ' || rowNamesChatSecret(store.rawDb(), ref)', '', ['test/channelService.test.ts'], undefined, 'lists every bot'],
  ['bot credentials: inventory offers a retiring orphan', 'src/orchestrator/channels/chatBots.ts', ' || heldChatSecret(store.rawDb(), ref)', '', ['test/channelService.test.ts'], undefined, 'lists every bot'],
  ['bot credentials: legacy handle ownership ignored', 'src/channels/telegramSpare.ts', ' || row.username.toLowerCase() === channel.accountId.toLowerCase()', '', ['test/telegramPoolRaces.test.ts'], undefined, 'legacy house handle'],
  ['bot credentials: borrower carries the house bot config', 'src/providers/portableArchive.cjs', 'if (registrationOnly)', 'if (false)', ['test/fullCopy.test.ts'], undefined, 'with Telegram house'],
  ['bot credentials: portable copy carries the original pairing files', 'src/providers/portableArchive.cjs', "'*-pairing.json*'", "'*-unused.json*'", ['test/fullCopy.test.ts'], undefined, 'keep with Telegram own exports the selected modern'],
  ['bot credentials: portable copy carries omitted pairing rows', 'src/providers/portableArchive.cjs', "db.exec('DELETE FROM ' + table);", "db.exec('SELECT 1');", ['test/fullCopy.test.ts'], undefined, 'keep with Telegram own exports the selected modern'],
  ['bot credentials: omitted channel retains its environment binding in the manifest', 'src/orchestrator/transfer/transfer.ts', 'envVars.filter(e => !omittedEnv.has(e.name))', 'envVars', ['test/fullCopy.test.ts'], undefined, 'with Telegram own exports'],
  ['bot credentials: omitted channel retains its environment binding in the config', 'src/providers/portableArchive.cjs', "[...standardEnv, ...omitted, 'OPENCLAW_CONFIG_PATH']", "[...standardEnv, 'OPENCLAW_CONFIG_PATH']", ['test/fullCopy.test.ts'], undefined, 'with Telegram own exports'],
  // A copy is made only of the settings file Hatchabot can account for (HB-1855). The image's ENV check is the helper's
  // alone only behind a Hatchabot setting naming the same file: with no setting, the provider refuses first.
  ['bot credentials: a copy filters the settings file its image chooses behind a matching Hatchabot setting', 'src/providers/portableArchive.cjs', 'if (imageChoosesConfig()) {', 'if (false) {', ['test/fullCopy.test.ts'], undefined, 'hidden behind a Hatchabot setting'],
  ["bot credentials: a copy takes Hatchabot's setting over the file its gateway reads", 'src/providers/gatewayConfigPath.ts', 'const gatewayReads = paths.config;', 'const gatewayReads = chosen;', ['test/fullCopy.test.ts'], undefined, 'is refused with the one message'],
  ['bot credentials: a copy checks its image only on a Download, not on a move', 'src/providers/portableArchive.cjs', 'if (imageChoosesConfig()) {', "if (process.argv[2] === 'inspect' && imageChoosesConfig()) {", ['test/fullCopy.test.ts'], undefined, 'nothing carried|when it writes'],
  ["bot credentials: a copy waits for a Rebuild to refuse Hatchabot's setting off the volume", 'src/providers/gatewayConfigPath.ts', "  if (!chosen) return { refused: 'outside' };\n", '', ['test/fullCopy.test.ts'], undefined, 'not built yet'],
  ['bot credentials: a selector a config declares leaves the volume through ..', 'src/providers/portableArchive.cjs', "|| part === '..' || part === '.')) throw outside();", "|| part === '.')) throw outside();", ['test/fullCopy.test.ts'], undefined, 'that is not on the volume is refused before the stop'],
  ['bot credentials: a legacy mount reads a selector a config declares one folder off', 'src/providers/portableArchive.cjs', "const home = stateRoot === '/home/node' ? '/home/node/.openclaw/' : '/home/node/';", "const home = '/home/node/';", ['test/fullCopy.test.ts'], undefined, 'selector declared in the legacy config'],
  ['bot credentials: a copy runs its helper on the default image when Docker names none', 'src/providers/localDockerProvider.ts', 'if (!imageId) throw new ProviderError(PORTABLE_IMAGE_UNKNOWN, PORTABLE_IMAGE_UNKNOWN);', 'if (!imageId) return this.image;', ['test/fullCopy.test.ts'], undefined, 'whose image Docker cannot name'],
  ['bot credentials: a copy runs its helper on the default image when Docker does not answer', 'src/providers/localDockerProvider.ts', 'if (imageId === undefined) throw new ProviderError(PORTABLE_IMAGE_UNANSWERED, PORTABLE_IMAGE_UNANSWERED);', 'if (imageId === undefined) return this.image;', ['test/fullCopy.test.ts'], undefined, 'does not answer for'],
  // An imported copy's folders wait for its owner (HB-1999): the manifest is unsigned, so the import lists them and mounts none.
  ['import: a copy\'s folder is given to the agent as a data source, unasked', 'src/orchestrator/transfer/transfer.ts',
    'askedFolders.push({ path: f.path, access: f.access, ...(f.atHostPath ? { atHostPath: true as const } : {}) });',
    "store.insertDataSource({ id: randomUUID(), agentId: agent.id, kind: 'folder', access: f.access, mountName: share.mountName, hostPath: f.path, mountAtHostPath: f.atHostPath, createdAt: now });",
    ['test/importFolders.test.ts']],
  // A folder asked for and not added travels in a field of its own: a release from before HB-1999 mounts every folder data source whose path it has.
  ['export: a folder asked for and not added is written as a data source an older release mounts', 'src/orchestrator/transfer/transfer.ts',
    '...(foldersAsked.length ? { foldersAsked } : {}),',
    "...(foldersAsked.length ? { dataSources: [...dataSources, ...foldersAsked.map((f) => ({ kind: 'folder', access: f.access, mountName: 'asked', hostPath: f.path }))] } : {}),",
    ['test/importFolders.test.ts']],
  ['import: a member importing is shown folders of this machine', 'src/orchestrator/transfer/transfer.ts',
    'const share = hostLocal && f.path ? folderShare(f.path, f.atHostPath) : undefined;', 'const share = f.path ? folderShare(f.path, f.atHostPath) : undefined;',
    ['test/transfer.test.ts'], undefined, 'a member importing a file that names a folder'],
  ['bot credentials: borrower receives house token in exports', 'src/orchestrator/transfer/transfer.ts', "const omitBot = !!channel && (purpose === 'keep' || registrationOnly);", "const omitBot = !!channel && purpose === 'keep';", ['test/transferService.test.ts'], undefined, 'only the machine owner can include'],
  ['bot credentials: a changed spare owner is ignored at removal', 'src/channels/telegramPool.ts', 'row.owner_id !== (opts.authorized.ownerId ?? null) || ', '', ['test/telegramPoolRaces.test.ts'], undefined, 'authorized spelling'],
  ['consult: a revoked grant or token is accepted after reading unread state', 'src/orchestrator/consult/consults.ts', "if (!dispatchAllowed) return refused(403, 'Not allowed to consult that agent.');", '', [CONSULTS, AGENT_CALLS], undefined, 'HB-1616|while the peer reads its unread state'],
  // The check after the wake (B042): a caller whose grant went while the peer woke takes no hold, drops no session and reads nothing of the peer's.
  ['consult: the check after the wake is gone', 'src/orchestrator/consult/consults.ts', "    if (!callerNow || callerNow.agentId !== caller.agentId || !targetNow || targetNow.state === 'DELETED' || targetNow.ops\n      || targetNow.ownerId !== callerNow.ownerId || !calls.agentMayCall(caller.agentId, target.id)) {\n      return refused(403, 'Not allowed to consult that agent.');\n    }\n", '', [CONSULTS], undefined, 'checks the grant, the token and the target again after the wake'],
  ['consult: the grant is not checked again after the wake', 'src/orchestrator/consult/consults.ts', '      || targetNow.ownerId !== callerNow.ownerId || !calls.agentMayCall(caller.agentId, target.id)) {', '      || targetNow.ownerId !== callerNow.ownerId) {', [CONSULTS], undefined, 'checks the grant, the token and the target again after the wake'],
  // The agents' call tokens and consult grants (src/store/agentCallStore.ts): what the checks above read.
  ["consult: a deleting or archived agent's call token still calls", 'src/store/agentCallStore.ts', "a.state NOT IN ('DELETED', 'DELETING', 'ARCHIVED')", "a.state NOT IN ('DELETED')", [CONSULTS, AGENT_CALLS], undefined, 'deleted, archived or moved away calls no one|starts deleting the caller'],
  ["consult: a moved agent's call token still calls", 'src/store/agentCallStore.ts', ' AND a.migrated_to IS NULL', '', [CONSULTS, AGENT_CALLS], undefined, 'deleted, archived or moved away calls no one|moves the caller away'],
  ['consult: any grant of the caller lets it call any peer', 'src/store/agentCallStore.ts', 'WHERE agent_id = ? AND peer_id = ?`).get(agentId, peerId)', 'WHERE agent_id = ? OR peer_id = ?`).get(agentId, peerId)', [CONSULTS, AGENT_CALLS], undefined, 'without a grant, and to the Hatchabot agent|takes the grant away'],
  ['consult: the reverse grant lets an agent call', 'src/store/agentCallStore.ts', 'peer_id = ?`).get(agentId, peerId)', 'peer_id = ?`).get(peerId, agentId)', [CONSULTS], undefined, 'is answered under a grant'],
  ['consult: a mint leaves the old call token live', 'src/store/agentCallStore.ts', '      this.db.prepare(`DELETE FROM cli_tokens WHERE agent_id = ?`).run(agentId);\n', '', [CONSULTS, AGENT_CALLS], undefined, "rechecks call token after reading unread state|mints the caller's call token again"],
  ['consult: a mint refused part-way leaves the agent with no call token', 'src/store/agentCallStore.ts', '    this.db.transaction(() => {\n      this.db.prepare(`DELETE FROM cli_tokens WHERE agent_id = ?`)', '    ((f: () => void) => f)(() => {\n      this.db.prepare(`DELETE FROM cli_tokens WHERE agent_id = ?`)', [AGENT_CALLS], undefined, 'a mint is written whole or not at all'],
  ["consult: a restart clears an archived agent's grants and call token", 'src/store/agentCleanup.ts', "const states = 'clear' in e && e.alsoArchived ? `'DELETED', 'ARCHIVED'` : `'DELETED'`;", "const states = `'DELETED', 'ARCHIVED'`;", [AGENT_CALLS], undefined, 'a restart clears the grants'],
  // A delete the restart cut off is retried, and needs the agent's channel and keys to release its bot and delete its tokens (HB-1661 review 1 #4).
  ["agents: a restart sweeps a delete it cut off, whose retry then leaves its bot leased and its keys live", 'src/store/agentCleanup.ts', "const states = 'clear' in e && e.alsoArchived ? `'DELETED', 'ARCHIVED'` : `'DELETED'`;", "const states = 'clear' in e && e.alsoArchived ? `'DELETED', 'ARCHIVED'` : `'DELETED', 'DELETING'`;", ['test/agentCleanup.test.ts'], undefined, 'one mid-delete'],
  ["agents: the start prunes an archived or mid-delete agent's price per token, model profile and old operations", 'src/store/agentCleanup.ts', "const deleted = `${e.column} IN (SELECT id FROM agents WHERE state = 'DELETED')`;", "const deleted = `${e.column} IN (SELECT id FROM agents WHERE state IN ('DELETED', 'ARCHIVED', 'DELETING'))`;", ['test/agentCleanup.test.ts'], undefined, 'keeps an archived or mid-delete agent'],
  // The other half of a call token's limits: it calls on the consult route only, and is no owner's bearer anywhere else (auth.ts).
  ["trust: an agent's call token signs in as its owner", 'src/store/accountStore.ts', 'WHERE token_hash = ? AND agent_id IS NULL AND (expires_at', 'WHERE token_hash = ? AND (expires_at', ['test/a2a.test.ts'], undefined, 'cannot act as a general owner bearer'],
  ['trust: nothing is ever public', 'src/api/trust.ts', "if (socket && publicSockets.has(socket)) return true;", '', [GATE, TRUST]],
  ['trust: a replay of a public request is private', 'src/api/ops/mgmtChat.ts', 'Object.assign(headers, publicReplayHeaders(req));', '', [TRUST]],
  ['trust: public traffic counts as "on this machine"', 'src/api/signIn/accountsAuth.ts', "  if (isPublic(req)) return false;\n  // Nor anything on the proxy's listener", "  // Nor anything on the proxy's listener", [TRUST]],
  ['trust: the in-process secret works publicly', 'src/api/principal.ts', "  if (isPublic(req)) return undefined;\n", '', [TRUST]],
  ['trust: the owner header works publicly', 'src/api/principal.ts', "typeof raw === 'string' && raw && !isPublic(req)", "typeof raw === 'string' && raw", [TRUST]],
  ['trust: any authorization scheme selects CLI tokens', 'src/api/principal.ts',
    '/^Bearer[ \\t]+/i.exec(header)', '/^[^ \\t]+[ \\t]+/.exec(header)', ['test/cliTokenFromHeader.test.ts'], undefined, 'only under the Bearer scheme'],
  ['trust: command-line tokens work publicly', 'src/api/signIn/auth.ts', "  if (isPublic(req)) return undefined;\n  const token = cliTokenFromHeader(req.headers.authorization);", "  const token = cliTokenFromHeader(req.headers.authorization);", [TRUST]],
  ['trust: Google bearer tokens work publicly', 'src/api/signIn/auth.ts', "!CONSOLE_PATH.test(path) && !isPublic(req)", "!CONSOLE_PATH.test(path)", [NOTICES]],
  ['trust: https decided by a header publicly', 'src/api/signIn/sessionCookie.ts', "  if (isPublic(req)) return true;\n", '', [GATE, TRUST]],
  ['trust: the first forwarded address is believed', 'src/api/trust.ts', "return s?.split(',').pop()?.trim() || undefined;", "return s?.split(',')[0]?.trim() || undefined;", [TRUST]],
  // tailscale serve's own listener (HB-1239, HB-1435): the only place a forwarded address is the client's.
  ['proxy: a forwarded address is believed on any socket', 'src/api/trust.ts', "  if (!viaProxy(req)) return undefined;\n  // Its peer's user is Hatchabot's own, or was not found: the header is not believed.\n  if (proxySockets.get((req as Rawish).raw?.socket ?? (req as Rawish).socket!) !== true) return undefined;\n  const a = last(", "  const a = last(", [PROXY]],
  ['proxy: the listener\'s sockets are not marked', 'src/api/trust.ts', "  proxySockets.set(socket, believed);\n", '', [PROXY]],
  ['proxy: the client\'s own first address is believed there', 'src/api/trust.ts', "!== true) return undefined;\n  const a = last(req.headers['x-forwarded-for']);", "!== true) return undefined;\n  const a = String(req.headers['x-forwarded-for'] ?? '').split(',')[0]?.trim();", [PROXY]],
  ['proxy: any text there is an address', 'src/api/trust.ts', "  const a = last(req.headers['x-forwarded-for']);\n  return a && /^[0-9a-fA-F:.]{2,45}$/.test(a) ? a : 'unknown';\n}\n\n/**\n * The visitor's address", "  const a = last(req.headers['x-forwarded-for']);\n  return a || 'unknown';\n}\n\n/**\n * The visitor's address", [PROXY, NIGHT]],
  ['first account: containers on loopback count as "on this machine"', 'src/api/signIn/signInGuards.ts', "return env.HATCHABOT_CONTAINERS_ON_LOOPBACK === '1' || dockerDesktop(env);", 'return dockerDesktop(env);', [ACCOUNTS]],
  ['first account: Docker Desktop counts as "on this machine"', 'src/api/signIn/signInGuards.ts', "return env.HATCHABOT_CONTAINERS_ON_LOOPBACK === '1' || dockerDesktop(env);", "return env.HATCHABOT_CONTAINERS_ON_LOOPBACK === '1';", [ACCOUNTS]],
  // Before Docker has said whether its containers are loopback peers (HB-1720): a start before Docker Desktop on Linux.
  ['first account: loopback counts as "on this machine" before Docker answers', 'src/api/signIn/signInGuards.ts', "remote: () => !known || loopbackIsRemote(env),", "remote: () => loopbackIsRemote(env),", [ACCOUNTS]],
  ['first account: a Docker that did not answer is read as neither', 'src/api/signIn/signInGuards.ts', "catch (err) { failed = String((err as Error)?.message ?? err); return false; }", "catch (err) { failed = String((err as Error)?.message ?? err); said = { rootless: false, desktop: false }; }", [ACCOUNTS]],
  ['first account: Docker Desktop that answered late counts as "on this machine"', 'src/api/signIn/signInGuards.ts', "        env.HATCHABOT_DOCKER_DESKTOP = '1';\n", '', [ACCOUNTS]],
  ['first account: rootless Docker that answered late counts as "on this machine"', 'src/api/signIn/signInGuards.ts', "        env.HATCHABOT_CONTAINERS_ON_LOOPBACK = '1';\n", '', [ACCOUNTS]],
  ['first account: one setting skips Docker\'s answer for the other', 'src/api/signIn/signInGuards.ts', "if (peers && !(env.HATCHABOT_CONTAINERS_ON_LOOPBACK && env.HATCHABOT_DOCKER_DESKTOP)) {", "if (peers && !(env.HATCHABOT_CONTAINERS_ON_LOOPBACK || env.HATCHABOT_DOCKER_DESKTOP)) {", [ACCOUNTS]],
  ['first account: a setting that makes loopback remote still waits for Docker', 'src/api/signIn/signInGuards.ts', "const settled = () => known || loopbackIsRemote(env);", "const settled = () => known;", [ACCOUNTS]],
  ['first account: HATCHABOT_DOCKER_ROOTLESS=1 skips Docker\'s Desktop answer though HATCHABOT_CONTAINERS_ON_LOOPBACK is set otherwise', 'src/api/signIn/signInGuards.ts', "if (rootlessSaid(env) && (!env.HATCHABOT_CONTAINERS_ON_LOOPBACK || env.HATCHABOT_CONTAINERS_ON_LOOPBACK === '1')) {", "if (rootlessSaid(env)) {", [ACCOUNTS], undefined, 'HB-1725'],
  ['first account: HATCHABOT_DOCKER_ROOTLESS=1 alone counts as "on this machine"', 'src/api/signIn/signInGuards.ts', "env.HATCHABOT_CONTAINERS_ON_LOOPBACK = '1'; log('rootless docker", "log('rootless docker", [ACCOUNTS], undefined, 'HB-1725'],
  // The daemon's own read (HB-1720's first review): a docker CLI before 28.1 exits 0 when the daemon is down.
  ['first account: exit 0 with an empty server field counts as an answer', 'src/providers/daemonKind.ts', "if (code !== 0 || !server) {", "if (code !== 0) {", ['test/rootless.test.ts', 'test/start.test.ts'], undefined, 'HB-1720'],
  ['first account: the boot takes loopback for this machine before Docker answers', 'src/index.ts', "const isRemoteLoopback = () => loopback.remote();", "const isRemoteLoopback = () => loopback.known() && loopback.remote();", ['test/start.test.ts'], undefined, 'a start before Docker answers takes no loopback peer'],
  ['sign-in off: a start goes ahead while Docker has not answered', 'src/index.ts', "noSignInRefusal(mode, env.HATCHABOT_PASSWORD, dockerEnv, loopback.remote());", "noSignInRefusal(mode, env.HATCHABOT_PASSWORD, dockerEnv, loopback.known() && loopback.remote());", ['test/start.test.ts'], undefined, 'a setting that already makes loopback remote'],
  ['sign-in off: a start before Docker answers marks the confirmed changes interrupted before it waits', 'src/index.ts', "startPhase('loopback-trust', [], async () => {", "startPhase('loopback-trust', [], async () => {\n      interruptedConfirms = markInterruptedConfirms(store);", ['test/start.test.ts'], undefined, 'holds an unsigned-in start'],
  // The wait's own handle: with none, Node ends a start that waits with exit 13, and systemd starts it again (HB-1720's second review).
  // The hold is the shared wait's since HB-1725 (src/util/backoffWait.ts), which the sign-in's readUntilKnown asks for.
  ['sign-in off: a start that waits for Docker holds nothing open', 'src/util/backoffWait.ts', "const hold = wait.holding && owner ? owner.timer(setInterval(() => {}, 60_000)) : undefined;", "const hold = undefined as NodeJS.Timeout | undefined;", ['test/loopbackWaitHolds.test.ts'], undefined, 'keeps its process alive'],
  ['sign-in off: a start before Docker answers is marked and resumed before it waits', 'src/index.ts', "    if (!(await loopback.read()) && !loopback.settled()) {", "    markInterrupted(createOperationRecorder(store, operationJournal));\n    if (!(await loopback.read()) && !loopback.settled()) {", ['test/start.test.ts'], undefined, 'holds an unsigned-in start'],
  // The daemon the boot judged is the one every later docker call goes to (HB-1724): Docker Desktop opened on Linux moved them.
  ['first account: a context switched after the start moves the docker calls to another daemon', 'src/providers/dockerContext.ts', "    setLiveSetting('DOCKER_CONTEXT', named);\n", '', ['test/start.test.ts'], undefined, 'a docker context switched after the start'],
  ['first account: the boot judges whichever daemon is current when Docker first answers', 'src/index.ts', "(volumeEventForHost(LOCAL_HOST_ID), providerEnv, contextPin.pin);", "(volumeEventForHost(LOCAL_HOST_ID), env, contextPin.pin);", ['test/start.test.ts'], undefined, 'a Docker that had not answered when the context switched'],
  // A start whose client named no context pins it when Docker is next asked what it is (HB-1728): it pinned nothing for its run.
  ['first account: a start whose client named no context never pins one, and a context switched later moves its calls', 'src/index.ts', "(volumeEventForHost(LOCAL_HOST_ID), providerEnv, contextPin.pin);", "(volumeEventForHost(LOCAL_HOST_ID), providerEnv);", ['test/start.test.ts'], undefined, 'a start whose client named no context pins'],
  // The pin is asked for around the daemon read, in daemonKind.ts's readPinned (HB-1728 review): before it, and
  // again after an answer read while none was held, which is then dropped for a read on the context pinned.
  ['first account: the daemon read does not ask for the pin first, so a pin made later may name another daemon', 'src/providers/daemonKind.ts', "  const before = await pin().catch((): PinState => 'unknown');\n", "  const before: PinState = 'unknown';\n", ['test/start.test.ts'], undefined, 'the context is pinned before the read that answers'],
  ['first account: the pin is asked for after the daemon read, so it may name a context made current as the daemon answered', 'src/providers/daemonKind.ts', "  const before = await pin().catch((): PinState => 'unknown');\n  const kind = await read();\n", "  const kind = await read();\n  const before = await pin().catch((): PinState => 'unknown');\n", ['test/start.test.ts'], undefined, 'the context is pinned before the read that answers'],
  ['first account: an answer read while no context was held is kept after the client names one, so the daemon judged is not the one the calls go to', 'src/providers/daemonKind.ts', "  if (after === 'held') return read();\n", "  if (after === 'held') return kind;\n", ['test/start.test.ts'], undefined, 'an answer read while no context was held'],
  // Kept only on the client's own refusal (HB-1728 review 2): a kill at the time limit learnt nothing, and the trust waits.
  ['first account: an answer read while the client was killed naming its context is kept, and loopback is judged by a daemon the calls may not go to', 'src/providers/daemonKind.ts', "  if (after === 'refused') return kind;\n", "  if (after !== 'held') return kind;\n", ['test/start.test.ts'], undefined, 'an answer read while the client was too slow'],
  ['first account: a kill at the time limit counts as the client\'s own refusal, and the answer read while unpinned is kept', 'src/providers/dockerContext.ts', "      return { error, state: typeof e.code === 'number' && !e.killed && !e.signal ? 'refused' : 'unknown' };\n", "      return { error, state: 'refused' };\n", ['test/start.test.ts'], undefined, 'an answer read while the client was too slow'],
  ['first account: a client from before contexts never keeps an answer, and loopback is never this machine (fails closed for good)', 'src/providers/daemonKind.ts', "  if (after === 'refused') return kind;\n", '', ['test/start.test.ts'], undefined, 'a docker client from before contexts'],
  // A record that could not be written takes the previous start's with it (HB-1728 review): it named another context.
  ['first account: a start whose record cannot be written leaves the previous start\'s, naming another context, for its commands', 'src/providers/dockerContext.ts', "    dropRecord(record, log, err);\n", '', ['test/dockerContext.test.ts'], undefined, 'a record that cannot be written takes the previous start'],
  ['first account: a context pinned late leaves the daemon read on whichever is current', 'src/providers/dockerContext.ts', "    settings.DOCKER_CONTEXT = named;\n", '', ['test/start.test.ts'], undefined, 'a context pinned when Docker is next asked'],
  // A restart stays on the context its last start wrote down, where the agents are (HB-1732): after Docker Desktop opened
  // on Linux it pinned Desktop's, judged and called a Docker with none of them, and the nightly backup followed it there.
  ['first account: a restart pins the docker CLI\'s current context over the one its agents are on', 'src/providers/dockerContext.ts', "  let recorded = record && !preset ? recordedContext(record, log) : undefined;\n", "  let recorded: string | undefined;\n", ['test/start.test.ts'], undefined, 'stays on the Docker its agents are on'],
  // Only the client's own word that it lacks the record's context moves a start off it (HB-1732 review): a starved
  // boot's killed ask judged and called Docker Desktop, with none of the agents; that word in docker 20.10's wording too.
  ['first account: a record\'s context the client is too slow to confirm is dropped for the current one, and the daemon judged has none of the agents', 'src/providers/dockerContext.ts', "      if ('name' in kept || !contextNotFound(recorded, kept.error)) {\n", "      if ('name' in kept) {\n", ['test/start.test.ts'], undefined, 'too slow to confirm'],
  ['first account: docker 20.10\'s word that it lacks the record\'s context is not heard, and the start pins a context that fails every call', 'src/providers/dockerContext.ts', " || error.includes(`${said} does not exist`);", ";", ['test/dockerContext.test.ts'], undefined, 'docker CLI 20.10'],
  // A record's context gone for now (Colima stopped, a Docker app not yet started) is kept for the next start (HB-1732
  // review): rewritten, a short absence moved Hatchabot off its agents for good.
  ['first account: a record whose context is missing for now is rewritten with the current one, and later starts stay off the agents', 'src/providers/dockerContext.ts', "      missing = recorded;\n      away = true;\n", "      missing = recorded;\n", ['test/dockerContext.test.ts', 'test/start.test.ts'], undefined, 'keeps the record|the record is kept'],
  // HB-1734: a run that pinned nothing (the record's context missing, the client naming no current one) looks for the
  // record's first at each later ask (S14 review 1 #6): forgotten, it went to a context made current meanwhile.
  ['first account: a run that pinned nothing forgets the record whose context was missing, and a later ask takes whichever context is current', 'src/providers/dockerContext.ts', "      away = true;\n      // Kept: while nothing", "      away = true;\n      recorded = undefined;\n      // Kept: while nothing", ['test/dockerContext.test.ts'], undefined, 'looks for the record'],
  // DOCKER_CONTEXT in .env is written down as the record (HB-1732 review): dropped, a later start without it went to whatever was current.
  // HB-1733: a first start on a Docker with none of the agents the database names writes no record, so the next start looks again.
  ['first account: a first start on a Docker with none of this machine\'s agents writes it down, and every later start stays off them', 'src/providers/dockerContext.ts', "      const none = first ? await noneOfTheAgents(now.name) : undefined;\n", "      const none = undefined as number | undefined;\n", ['test/dockerContext.test.ts', 'test/start.test.ts'], undefined, 'writes no record|writes none down'],
  // A late pin (the first ask killed at the start's time limit) is judged as a first start's is (HB-1733 review 1): judged
  // at the first ask only, it wrote down a Docker with none of the agents, and every later start stayed off them.
  ['first account: a late pin onto a Docker with none of this machine\'s agents writes it down, and every later start stays off them', 'src/providers/dockerContext.ts', "      const none = first ? await noneOfTheAgents(now.name) : undefined;\n", "      const none = firstAsk ? await noneOfTheAgents(now.name) : undefined;\n", ['test/dockerContext.test.ts'], undefined, 'a late pin \\(the first ask killed'],
  ['first account: a Docker with only some of the agents\' volumes is not written down either, and every start after looks again', 'src/providers/dockerContext.ts', "    return names.some((n) => there.has(n)) ? undefined : names.length;\n", "    return names.every((n) => there.has(n)) ? undefined : names.length;\n", ['test/dockerContext.test.ts'], undefined, 'writes its record as before'],
  ['first account: DOCKER_CONTEXT set at a start is not written down, and a later start without it goes to the current context', 'src/providers/dockerContext.ts', "    if (!host && named && CONTEXT_NAME.test(named)) writeRecord(record, named, log);\n    else dropRecord(record, log);\n", "    dropRecord(record, log);\n", ['test/dockerContext.test.ts', 'test/start.test.ts'], undefined, 'a context it names is written down as the record|is set already has its daemon pinned'],
  // A record's context pinned unconfirmed is asked once more after a read on it does not answer (HB-1732 review): gone by then, every call failed until a restart.
  ['first account: a read that does not answer on an unconfirmed record\'s context never asks again, and a context removed since fails every call', 'src/providers/daemonKind.ts', "  if (before === 'held' && kind.unanswered !== undefined) {\n", "  if (false) {\n", ['test/dockerContext.test.ts'], undefined, 'is asked once more after a read on it does not answer'],
  // The commands follow the start's rule (HB-1732 review): only the client's word that it lacks the record's context moves one off it.
  // A recheck killed too keeps the record's context unconfirmed, asked again at the next unanswered read (HB-1732 review 2):
  // a context removed since then failed every call until a restart.
  ['first account: a recheck the client is too slow for marks the record\'s context confirmed, and a context removed since fails every call', 'src/providers/dockerContext.ts', "      unchecked = true;\n", '', ['test/dockerContext.test.ts'], undefined, 'too slow to confirm at the start and again'],
  // A run moved off its record's missing context goes back once the client has it again (HB-1732 review 2), and only
  // after a read on the one it took goes unanswered: Colima started after the service left every call failing.
  ['first account: a run moved off its record\'s missing context never goes back to it, and every call fails on the one it took', 'src/providers/dockerContext.ts', "    if (after && missing) return asking.run('current', back);\n", '', ['test/dockerContext.test.ts'], undefined, 'asks for it again after a read on the one it took'],
  ['first account: a command whose client is too slow to confirm the record\'s context goes to the current one, a Docker the service is not on', 'src/providers/dockerContext.ts', "  return { env: { ...env, DOCKER_CONTEXT: named }, context: named, unchecked: { why, record } };\n", "  return { env, unusable: { context: named, why, record } };\n", ['test/dockerContext.test.ts'], undefined, 'a command whose client does not say it lacks the recorded context'],
  // The doctor asks the Docker the service pinned (HB-1728): after Docker Desktop opened on Linux it reported on Desktop's.
  ['doctor: the doctor reports on the docker CLI\'s current context, not the Docker the service pinned', 'src/doctor.ts', "  const dockerEnv = serviceContext.env;", "  const dockerEnv = serviceDockerEnv(env);", ['test/doctorServiceTargets.test.ts'], undefined, 'every docker call goes to the one the service pinned'],
  // The record says where the service stays, not where the agents are (HB-1732 review): the doctor looks for them there.
  // An agent whose first setup failed has no volume by design, as the nightly backup knows (HB-1732 review 2); one
  // reconcile marked FAILED because its runtime is missing is still looked for.
  ['doctor: an agent whose first setup failed is said to be on another Docker', 'src/doctor.ts', "      const counted = mine.filter((a) => !a.failed || have.has(a.volume));\n", "      const counted = mine;\n", ['test/doctorServiceTargets.test.ts'], undefined, 'an agent whose first setup failed'],
  ['doctor: agents reconcile found missing on the wrong Docker go unsaid, taken for failed first setups', 'src/doctor.ts', "failed: ((r.state === 'FAILED' && r.state_reason !== RUNTIME_MISSING_REASON) || purged.has(String(r.id))) && !held.has(String(r.id)) }", "failed: ((r.state === 'FAILED') || purged.has(String(r.id))) && !held.has(String(r.id)) }", ['test/doctorServiceTargets.test.ts'], undefined, 'an agent whose first setup failed'],
  // HB-1733: an agent held while the Docker had none of this machine's agents, shown FAILED with the hold's words.
  ['doctor: agents held while the service\'s Docker has none of them go unsaid when they are FAILED, taken for failed first setups', 'src/doctor.ts', "failed: ((r.state === 'FAILED' && r.state_reason !== RUNTIME_MISSING_REASON) || purged.has(String(r.id))) && !held.has(String(r.id)) }", "failed: ((r.state === 'FAILED' && r.state_reason !== RUNTIME_MISSING_REASON) || purged.has(String(r.id))) }", ['test/doctorServiceTargets.test.ts'], undefined, 'an agent held while the Docker had none'],
  // HB-1733 review 1: an agent whose own failed first setup purged its volume has none by design through its Retry too
  // (PROVISIONING, waiting for its bot), as the nightly backup knows (agent_holds `setup-purged`).
  ['doctor: an agent whose own failed first setup purged its volume is said to be on another Docker while its Retry waits for its bot', 'src/doctor.ts', " || purged.has(String(r.id))) && !held.has(String(r.id)) }", ") && !held.has(String(r.id)) }", ['test/doctorServiceTargets.test.ts'], undefined, 'own failed first setup purged its volume'],
  ['doctor: with no context written down, a current one that has none of the agents goes unsaid', 'src/doctor.ts', "  const unrecorded = !dockerContext && !pinnedBy.DOCKER_HOST?.trim() && !pinnedBy.DOCKER_CONTEXT?.trim();", "  const unrecorded = false;", ['test/doctorServiceTargets.test.ts'], undefined, 'with no record yet, a current context'],
  ['doctor: agents with no volume on the context the service stays on go unsaid, and the doctor reports all is well', 'src/doctor.ts', "  if (agents?.missing) {", "  if (false) {", ['test/doctorServiceTargets.test.ts'], undefined, 'the doctor looks for this machine'],
  // Some of the agents' volumes there, others not: the others named, each held by itself, its Retry refused (HB-1739).
  ['doctor: the agents whose volumes are missing, while others\' are there, go unnamed', 'src/doctor.ts', "      const names = gone.length && gone.length < counted.length ? { names: gone.map((a) => a.name ?? a.volume) } : {};", "      const names = {};", ['test/doctorServiceTargets.test.ts'], undefined, 'it names the others and says each is held by itself'],
  ['doctor: with some of the agents\' volumes there, the warning says the rest are held as if none were', 'src/doctor.ts', "    const until = !some\n", "    const until = true\n", ['test/doctorServiceTargets.test.ts'], undefined, 'it names the others and says each is held by itself'],
  // The stop signals are connected before the boot's first await, the pin (HB-1724): one during it met Node's default.
  ['crash: a stop signal while the start reads the docker context ends it without the orderly stop', 'src/index.ts', "  const schedules = registerBootSchedules(shutdown, deps.signals, (code) => {\n    if (!startupFailed) deps.exit?.(code);\n  }, env);\n  // The first record is written only on a Docker that has one of this machine's agents' volumes (HB-1733).\n  const agentVolumes = () => store.listAllActiveAgents()\n    .filter((a) => { const host = store.getHost(a.hostId); return !!host && isThisMachine(host) && liveForHold(store, a); })\n    .map((a) => dockerNames(a.runtimeRef!, envSettings.prefix.read(env)).volume);\n  const contextPin = await pinDockerContext(env, app.log, { record: contextRecordPath(dbPath), agentVolumes, ...(deps.contextAskMs ? { timeoutMs: deps.contextAskMs } : {}) });\n", "  // The first record is written only on a Docker that has one of this machine's agents' volumes (HB-1733).\n  const agentVolumes = () => store.listAllActiveAgents()\n    .filter((a) => { const host = store.getHost(a.hostId); return !!host && isThisMachine(host) && liveForHold(store, a); })\n    .map((a) => dockerNames(a.runtimeRef!, envSettings.prefix.read(env)).volume);\n  const contextPin = await pinDockerContext(env, app.log, { record: contextRecordPath(dbPath), agentVolumes, ...(deps.contextAskMs ? { timeoutMs: deps.contextAskMs } : {}) });\n  const schedules = registerBootSchedules(shutdown, deps.signals, (code) => {\n    if (!startupFailed) deps.exit?.(code);\n  }, env);\n", ['test/start.test.ts'], undefined, 'a stop signal while the start reads the docker context'],
  ['proxy: its listener counts as "on this machine"', 'src/api/signIn/accountsAuth.ts', "  if (viaProxy(req)) return false;\n", '', [PROXY]],
  ['proxy: Funnel may publish its port', 'src/ops/tailnet.ts', "  const onPrivate = (e: FunnelEntry) => targetsPort(e, privatePort) || (proxyPort !== undefined && targetsPort(e, proxyPort));", "  const onPrivate = (e: FunnelEntry) => targetsPort(e, privatePort);", [PROXY]],
  ['proxy: the doctor misses Funnel on its port', 'src/doctor.ts', "toPrivatePort: fs.entries.some((e) => mayReachPrivateListener(e, appBindings)) }", "toPrivatePort: fs.entries.some((e) => mayReachPrivateListener(e, appBindings.slice(0, 1))) }", [PROXY]],
  // Never onto a listener that did not open (the owner's call, 2026-11-24): the tailnet address would stop answering.
  ['proxy: serve is moved at the start onto a listener that did not open', 'src/ops/tailnet.ts', "  if (!listener.listening) return said({ moved: [], left: serveLeftOnMainPort(", "  if (false) return said({ moved: [], left: serveLeftOnMainPort(", [PROXY]],
  ['proxy: the setup guide moves or turns on serve with its listener closed', 'src/orchestrator/reach/tailscaleSetup.ts', "      if (!listener.listening) {\n        const error = listenerNotOpen(", "      if (false) {\n        const error = listenerNotOpen(", [REACH_SERVICE]],
  ['proxy: the doctor offers the move with its listener closed', 'src/doctor.ts', "        fix: f.proxyListener?.ok === true\n", "        fix: true\n", [PROXY]],
  ['proxy: the doctor does not say the listener is closed', 'src/doctor.ts', "  } else if (f.proxyListener && !f.proxyListener.ok && !f.proxyListener.held) {", "  } else if (false) {", [PROXY]],
  ['proxy: the doctor asks a port the listener refuses, and finds the app there', 'src/doctor.ts', "  if (clash) return { port, ok: false, clash };", "  if (false) return { port, ok: false, clash };", [PROXY]],
  // X-Forwarded-For only from a peer of another user (the owner's call, 2026-11-24).
  ['proxy: the peer\'s user is not checked', 'src/api/trust.ts', "  if (proxySockets.get((req as Rawish).raw?.socket ?? (req as Rawish).socket!) !== true) return undefined;", "  // unchecked", [PROXY]],
  ['proxy: Hatchabot\'s own user is believed', 'src/ops/peerUser.ts', "  if (own === undefined || peer === own) return false;", "  if (own === undefined) return false;", [PROXY, PEER_USER]],
  ['proxy: a peer that was not found is believed', 'src/ops/peerUser.ts', "  if (peer === undefined) return false;\n  if (trusted.includes(peer)) return true;", "  if (peer === undefined) return true;\n  if (trusted.includes(peer)) return true;", [PROXY, PEER_USER]],
  ['proxy: a client lsof shows under two users is believed', 'src/ops/peerUser.ts', "      return uids?.size === 1 ? [...uids][0] : undefined;", "      return uids ? [...uids][0] : undefined;", [PEER_USER]],
  ['proxy: a closed client socket (listed under uid 0) is believed', 'src/ops/peerUser.ts', "  return ends.length === 1 && ends[0]!.state === ESTABLISHED ? ends[0]!.uid : undefined;", "  return ends.length === 1 ? ends[0]!.uid : undefined;", [PEER_USER]],
  ['proxy: one of two entries for the same ends is believed', 'src/ops/peerUser.ts', "  return ends.length === 1 && ends[0]!.state === ESTABLISHED ? ends[0]!.uid : undefined;", "  return ends.length >= 1 && ends[0]!.state === ESTABLISHED ? ends[0]!.uid : undefined;", [PEER_USER]],
  // The client's socket read first, then Hatchabot's own end of it, by inode, still open: no other connection had those ends between.
  ['proxy: the client\'s socket is believed without its own end still open after', 'src/ops/peerUser.ts', "    return holdsOwnEnd(await read(), peer, listener, inode) ? uid : undefined;", "    return uid;", [PEER_USER]],
  ['proxy: its own end is found by its addresses alone, not its inode', 'src/ops/peerUser.ts', "  return table.ends(listener, peer).some((e) => e.inode === inode);", "  return table.ends(listener, peer).length > 0;", [PEER_USER]],
  ['proxy: the lookup is not told its own end', 'src/api/proxyListener.ts', "retrying: false, inode: socketInode(socket) };", "retrying: false, inode: undefined };", [PROXY]],
  // A flood of connections costs a bounded number of reads and lookups (the review of HB-1239).
  ['proxy: every lookup reads the tables itself', 'src/ops/peerUser.ts', "    if (next) return next;\n    const mine = last.then(", "    if (false) return next;\n    const mine = last.then(", [PEER_USER]],
  ['proxy: a lookup is given a read already under way', 'src/ops/peerUser.ts', "      next = undefined;\n      const r = read();", "      const r = read();", [PEER_USER]],
  ['proxy: lookups waiting at once have no cap', 'src/ops/peerUser.ts', "    if (waiting.total >= max) return undefined;", "    if (false) return undefined;", [PEER_USER, PROXY]],
  ['proxy: a socket handed to upgrade has no error listener (a reset ends the process)', 'src/api/proxyListener.ts', "    socket.on('error', () => socket.destroy());\n", "", [PROXY]],
  ['proxy: lsof runs on a Mac for every connection, though nothing it finds is believed unlisted', 'src/ops/peerUser.ts', "    if (o.own === undefined || !o.trusted.includes(o.own)) return async () => undefined;", "", [PEER_USER]],
  ['proxy: a connection left "cannot tell" is never asked again (a flood keeps tailscaled\'s in one bucket)', 'src/api/proxyListener.ts', "      if (d && afterAnswer && d.peer === undefined && !d.retrying) {", "      if (false) {", [PROXY]],
  ['proxy: a connection is asked again while it is being asked', 'src/api/proxyListener.ts', "      if (d && afterAnswer && d.peer === undefined && !d.retrying) {", "      if (d && afterAnswer && d.peer === undefined) {", [PROXY]],
  // The alert for a proxy still on the app's port (the review of HB-1239): only true sightings.
  ['alert: a proxy on the app\'s port counted before serve has left it', 'src/api/proxyListener.ts', "    if (!armed || asking.has() || req.headers['x-forwarded-for'] === undefined) return;", "    if (asking.has() || req.headers['x-forwarded-for'] === undefined) return;", [PROXY]],
  ['alert: counted when serve\'s configuration could not be read', 'src/api/proxyListener.ts', "!r.left.length && !r.error;", "!r.left.length;", [PROXY]],
  ['alert: counted from a peer the listener would not believe (a container)', 'src/api/proxyListener.ts', "        if (!believePeer(peer, own, trusted)) return;\n", "", [PROXY]],
  ['alert: counted from the public listener', 'src/api/proxyListener.ts', "    if (viaProxy(req) || isPublic(req) || !LOOPBACK", "    if (viaProxy(req) || !LOOPBACK", [PROXY]],
  ['alert: counted from a peer not on loopback', 'src/api/proxyListener.ts', " || !LOOPBACK.test(req.socket?.remoteAddress ?? '')) return;\n    const socket = req.raw.socket;", ") return;\n    const socket = req.raw.socket;", [PROXY]],
  ['alert: shown however long ago it was seen', 'src/api/proxyListener.ts', "  onAppPort && now - onAppPort.lastSeen < ON_APP_PORT_SHOWN_MS\n", "  onAppPort\n", [PROXY]],
  ['proxy: doctor misses a tailscaled without a TUN device, which lets the tailnet reach the listener itself', 'src/ops/tailnet.ts', "    userspace = st.TUN === false;", "    userspace = false;", [PROXY]],
  ['proxy: the listener for serve opens on every interface', 'src/api/proxyListener.ts', "      s.listen(port, '127.0.0.1', () => {", "      s.listen(port, () => {", [PROXY]],
  ['proxy: the running gate misses Funnel on the listener for serve', 'src/api/machine/reachRoutes.ts', "  return st.readable ? st.entries.some((e) => targetsPort(e, privatePort) || targetsPort(e, proxyPort())) : undefined;", "  return st.readable ? st.entries.some((e) => targetsPort(e, privatePort)) : undefined;", [PROXY]],
  ['proxy: a Funnel entry on the app\'s own port is moved to the listener for serve', 'src/ops/tailnet.ts', "  const stale = mine.filter((h) => !h.funnel && !h.foreground && loopbackTarget(h.proxy, mainPort));", "  const stale = mine.filter((h) => !h.foreground && loopbackTarget(h.proxy, mainPort));", [PROXY]],
  // Only a serve entry that reaches an address the app's listener holds now is moved (HB-2057): with HATCHABOT_BIND a LAN address, 127.0.0.1:PORT is another program's.
  ["serve: an entry that reaches no address the app's listener holds is moved", 'src/ops/tailnet.ts', "  const ours = (handlers: ServeHandler[]) => handlers.filter((h) => reachesHeld(h.proxy, mainPort, held));", "  const ours = (handlers: ServeHandler[]) => handlers;", [PROXY], undefined, 'HB-2057'],
  ["serve: localhost reaches a listener on a LAN address", 'src/ops/tailnet.ts', "    if (host === 'localhost') return bound === '0.0.0.0' || bound === '127.0.0.1' || bound === '::1';", "    if (host === 'localhost') return true;", [PROXY], undefined, 'HB-2057'],
  ["serve: the IPv4 wildcard takes IPv6 loopback", 'src/ops/tailnet.ts', "    if (bound === '0.0.0.0') return isIP(host) === 4;", "    if (bound === '0.0.0.0') return true;", [PROXY], undefined, 'HB-2057'],
  ["serve: any loopback address reaches a listener on one", 'src/ops/tailnet.ts', "    return bound === host;", "    return true;", [PROXY], undefined, 'HB-2057'],
  ["serve: an address held at another port is the app's port", 'src/ops/tailnet.ts', "    if (port !== mainPort) return false;\n", "", [PROXY], undefined, 'HB-2057'],
  ["serve: the dual-stack wildcard is not the app's for IPv4 loopback", 'src/ops/tailnet.ts', "    if (bound === '::') return true;", "    if (bound === '::') return false;", [PROXY], undefined, 'HB-2057'],
  ["serve: the start hands the move addresses its private port does not hold", 'src/api/bootListeners.ts', "void repointServe(ports.main, proxy, app.addresses())", "void repointServe(ports.main, proxy, [{ address: '0.0.0.0', port: ports.main }])", ['test/start.test.ts'], undefined, 'HB-2057'],
  ["serve: the setup guide hands the move addresses the app's listener does not hold", 'src/orchestrator/reach/tailscaleSetup.ts', "const r = await repoint(deps.port(), listener, deps.mainAddresses());", "const r = await repoint(deps.port(), listener, [{ address: '0.0.0.0', port: deps.port() }]);", [REACH_SERVICE]],
  // S109 review 1: what the move leaves and says is Hatchabot's alone; two held addresses each count; none known is said.
  ["serve: after a move, another program's entry is left with a command that takes it", 'src/ops/tailnet.ts', "left: serveLeftOnMainPort(ours(after.handlers), mainPort, proxyPort)", "left: serveLeftOnMainPort(after.handlers, mainPort, proxyPort)", [PROXY], undefined, 'HB-2057'],
  ["serve: localhost does not reach a listener on IPv6 loopback", 'src/ops/tailnet.ts', "    if (host === 'localhost') return bound === '0.0.0.0' || bound === '127.0.0.1' || bound === '::1';", "    if (host === 'localhost') return bound === '0.0.0.0' || bound === '127.0.0.1';", [PROXY], undefined, 'HB-2057'],
  ["serve: a listener on two addresses must hold an entry's at each", 'src/ops/tailnet.ts', "  return held.some(({ address, port }) => {", "  return held.every(({ address, port }) => {", [PROXY], undefined, 'HB-2057'],
  ["serve: with the listener closed, another program's entry is left with a command that takes it", 'src/ops/tailnet.ts', "  if (!listener.listening) return said({ moved: [], left: serveLeftOnMainPort(mine, mainPort, proxyPort),", "  if (!listener.listening) return said({ moved: [], left: serveLeftOnMainPort(before.handlers, mainPort, proxyPort),", [PROXY], undefined, 'HB-2057'],
  ["serve: no address known reads as nothing Hatchabot's, in silence", 'src/ops/tailnet.ts', "  if (!held.length) return { moved: [], left: [], error: 'Hatchabot could not tell which addresses its listener holds, so Tailscale serve was left as it is.' };\n", "", [PROXY], undefined, 'HB-2057'],
  ["serve: the move does not say another program's entries", 'src/ops/tailnet.ts', "  const said = (r: RepointResult): RepointResult => others.length ? { ...r, others } : r;", "  const said = (r: RepointResult): RepointResult => r;", [PROXY, REACH_SERVICE], undefined, 'HB-2057'],
  // The setup guide's probe, the start's words and the doctor's commands judge by the same rule (S109 review 1, #1).
  ["serve: the guide's probe takes another program's entry at the app's port as Hatchabot's", 'src/ops/tailnet.ts', "    p !== mainPort ? reachesHeld(target, p, [{ address: '127.0.0.1', port: p }]) : !judged || reachesHeld(target, p, held!);", "    p !== mainPort ? reachesHeld(target, p, [{ address: '127.0.0.1', port: p }]) : true;", [PROXY], undefined, 'HB-2057'],
  ["serve: the guide's probe asks the bare name wherever Hatchabot's entry listens", 'src/ops/tailnet.ts', "    base = root ? `https://${dns}${root.port === 443 ? '' : `:${root.port}`}` : undefined;", "    base = root ? `https://${dns}` : undefined;", [PROXY], undefined, 'HB-2057'],
  ["serve: the guide's probe asks the bare name with Hatchabot under a path alone", 'src/ops/tailnet.ts', "    base = root ? `https://${dns}${root.port === 443 ? '' : `:${root.port}`}` : undefined;", "    base = `https://${dns}${root && root.port !== 443 ? `:${root.port}` : ''}`;", [PROXY], undefined, 'HB-2057'],
  ["serve: the closed-listener words count another program's entry at the app's port", 'src/ops/tailnet.ts', " && (p !== mainPort || !held?.length || reachesHeld(h.proxy, p, held)));", ");", [PROXY], undefined, 'HB-2057'],
  ["serve: the doctor's commands take another program's entry", 'src/ops/tailnet.ts', " && (!held || reachesHeld(h.proxy, mainPort, held))).map((h) => ({", ").map((h) => ({", [PROXY], undefined, 'HB-2057'],
  ["serve: the start's closed-listener words are not handed the private port's addresses", 'src/api/bootListeners.ts', "listenerDownWords(handlers, ports.main, proxy.port, proxy.error, app.addresses())", "listenerDownWords(handlers, ports.main, proxy.port, proxy.error)", ['test/start.test.ts'], undefined, 'HB-2057'],
  ["serve: the start reads its addresses before the private port binds", 'src/api/bootListeners.ts', "name: 'tailnet-proxy', needs: ['public-switch']", "name: 'tailnet-proxy', needs: []", ['test/start.test.ts'], undefined, 'HB-2057'],
  ["serve: the routes hand the setup guide no address", 'src/api/routes.ts', "    mainAddresses: () => app.addresses(),", "    mainAddresses: () => [],", [REACH], undefined, 'HB-2057'],
  ["serve: the routes hand the setup guide the addresses as they were before the listener opened", 'src/api/routes.ts', "    mainAddresses: () => app.addresses(),", "    mainAddresses: ((held) => () => held)(app.addresses()),", [REACH], undefined, 'HB-2057'],
  ["serve: the setup guide reads the listener's addresses once, when it is made", 'src/orchestrator/reach/tailscaleSetup.ts', "export function createTailscaleSetup(deps: TailscaleSetupDeps): TailscaleSetup {\n", "export function createTailscaleSetup(deps: TailscaleSetupDeps): TailscaleSetup {\n  const early = deps.mainAddresses(); deps = { ...deps, mainAddresses: () => early };\n", [REACH_SERVICE], undefined, 'HB-2057'],
  ["serve: the setup guide's probe is not handed the listener's addresses", 'src/orchestrator/reach/tailscaleSetup.ts', "(deps.proxyPort(), deps.port(), deps.mainAddresses());", "(deps.proxyPort(), deps.port());", [REACH_SERVICE], undefined, 'HB-2057'],
  ["serve: Turn on takes another program's address", 'src/orchestrator/reach/tailscaleSetup.ts', "      if (!before.serving && atRoot.length) {", "      if (false) {", [REACH_SERVICE], undefined, 'HB-2057'],
  // S109 release review B: the port advised beside another program is one Funnel cannot publish, so public access
  // never touches it; only an entry at the tailnet address itself stops Turn on; serve unreadable gives no address.
  ["serve: the command beside another program advises a port Funnel may publish", 'src/ops/tailnet.ts', "export const SERVE_BESIDE_PORT = 8444;", "export const SERVE_BESIDE_PORT = 8443;", [PROXY, REACH], undefined, 'S109 release review B'],
  ["serve: Turn on refuses another program's entry wherever it listens", 'src/ops/tailnet.ts', "=> !o.where || /:443$/.test(o.where);", "=> true;", [REACH_SERVICE], undefined, 'HB-2057'],
  ["serve: an entry of another program's whose place is not known leaves 443 free", 'src/ops/tailnet.ts', "=> !o.where || /:443$/.test(o.where);", "=> !!o.where && /:443$/.test(o.where);", [REACH_SERVICE], undefined, 'HB-2057'],
  ["serve: the setup guide offers the command beside another program with 443 free", 'src/orchestrator/reach/tailscaleSetup.ts', "      const elsewhere = atRoot.length > 0 && !found.serving;", "      const elsewhere = !!found.others?.length && !found.serving;", [REACH_SERVICE], undefined, 'HB-2057'],
  ["serve: the words send a person to another port with 443 free", 'src/ops/tailnet.ts', "  const way = others.some(takesTailnetRoot) ?", "  const way = true ?", [PROXY], undefined, 'HB-2057'],
  ["serve: serve unreadable, the probe gives the bare name beside another program's entry", 'src/ops/tailnet.ts', "      base = undefined;\n", "", [PROXY], undefined, 'S109 release review B'],
  ["serve: the doctor takes a host-name bind as not known", 'src/doctor.ts', "  return address ? [{ address, port }] : undefined;", "  return address ? undefined : undefined;", [PROXY], undefined, 'S109 release review B'],
  ["serve: the address shown is probed with no addresses held", 'src/orchestrator/reach/appAddress.ts', "deps.port(), deps.mainAddresses?.()).catch(() => undefined);", "deps.port()).catch(() => undefined);", [REACH_SERVICE], undefined, 'HB-2057'],
  // The app's `::` is its own for IPv4 too, a mapped bound address that IPv4 address; Docker's `::` (the memory search door) is IPv6 alone (S109 review 1, #3).
  ["ownership: the app's dual-stack wildcard owns no IPv4 forward", 'src/ops/tailnet.ts', "    if (bind === '0.0.0.0' ? isIP(host) !== 4 : container && isIP(host) !== 6) return false;", "    if (bind === '0.0.0.0' ? isIP(host) !== 4 : isIP(host) !== 6) return false;", [REACH], undefined, 'dual-stack wildcard'],
  ["ownership: a container's dual-stack wildcard owns IPv4 loopback", 'src/ops/tailnet.ts', "    if (bind === '0.0.0.0' ? isIP(host) !== 4 : container && isIP(host) !== 6) return false;", "    if (bind === '0.0.0.0' ? isIP(host) !== 4 : false) return false;", [REACH], undefined, 'memory search door'],
  ["ownership: an IPv4-mapped bound address owns nothing", 'src/ops/tailnet.ts', "    const bind = plainIp(address.toLowerCase().replace(/^\\[|\\]$/g, ''));", "    const bind = address;", [REACH], undefined, 'IPv4-mapped bound address'],
  ["ownership: the memory search door is not marked as Docker's", 'src/api/machine/reachRoutes.ts', "address: envSettings.embedBind.read() ?? undefined, container: true },", "address: envSettings.embedBind.read() ?? undefined },", [REACH], undefined, 'memory search door'],
  ["words: a pending forward at a private port says the owner may keep it", 'src/api/machine/reachRoutes.ts', "While a Funnel forward reaches a port Hatchabot opens, whoever answers there, Hatchabot will not start or finish turning public access off: remove the forward. `", "If you did not publish it, remove it. `", ['test/start.test.ts'], undefined, 'held-Off start with another program'],
  ['proxy: the public listener may have its port', 'src/api/safeguards.ts', "f.ports.embed, ...(f.ports.proxy !== undefined ? [f.ports.proxy] : [])].includes(f.ports.public);", "f.ports.embed].includes(f.ports.public);", [PROXY]],
  ['gate: serves with a safeguard off', 'src/api/publicAccess.ts', "if (!serving()) return reply.code(503)", "if (false) return reply.code(503)", [GATE]],
  ['gate: failing safeguards still count as serving', 'src/api/publicAccess.ts', "opts.mode !== 'password' && failing.length === 0;", "opts.mode !== 'password';", [GATE, SF]],
  // A second lock behind safeguard a (which already fails in password mode): removing it alone changes nothing, by design.
  ['gate: password mode may serve', 'src/api/publicAccess.ts', "!!store && opts.mode !== 'password' && failing", "!!store && failing", [GATE], 'equivalent'],
  ['gate: never-routes are let through', 'src/api/publicAccess.ts', "if (!rule || rule.cls === 'never') {", "if (!rule) {", [GATE]],
  ['gate: unclassified routes are signed-in', 'src/api/publicRoutes.ts', "return publicRuleFor(method, pattern)?.cls ?? 'never';", "return publicRuleFor(method, pattern)?.cls ?? 'signed-in';", [ROUTES]],
  ['gate: unclassified routes are let through', 'src/api/publicAccess.ts', "const rule = publicRuleFor(req.method, req.routeOptions?.url);\n    if (!rule || rule.cls === 'never') {", "const rule = publicRuleFor(req.method, req.routeOptions?.url) ?? { methods: '*', pattern: /x/, cls: 'signed-in', group: 'mutant' };\n    if (rule.cls === 'never') {", [GATE]],
  ['gate: the host name is not checked', 'src/api/publicAccess.ts', "if (askedHost && mine && askedHost !== mine)", "if (false)", [TRUST]],
  ['gate: no public pass needed', 'src/api/publicAccess.ts', "      if (!pass) {\n        // A session from the private address", "      if (false) {\n        // A session from the private address", [GATE]],
  ['pass: not bound to its session', 'src/api/publicAccess.ts', "if (!safeEqual(pass.sess, want)) return undefined;", '', [GATE]],
  ['pass: the signature is not checked', 'src/api/publicAccess.ts', "if (!safeEqual(sig, want)) return undefined;", '', [GATE]],
  ['pass: never idles out', 'src/api/publicAccess.ts', "if (pass.seen > now + 60_000 || now - pass.seen > publicConfig().idleMs) return undefined;", '', [GATE]],
  ['pass: a new sign-in inherits the second factor', 'src/api/publicAccess.ts', "if (req.principal && req.routeOptions?.url === '/v1/local-accounts/:id/password') {\n      const old = passOf(req, sessionValue(req));\n      sfAt = old ? factorAt(req, old, req.principal.ownerId) : 0;\n      g = factorGen(req.principal.ownerId);\n      en = old?.en ?? 0;\n    }", "sfAt = Date.now();", [GATE]],
  ['2fa: not asked for at sign-in', 'src/api/publicAccess.ts', "if (need === 'yes' && sfAt === 0) {\n        return reply", "if (false) {\n        return reply", [GATE]],
  ['2fa: step-up never expires', 'src/api/publicAccess.ts', "if (now - sfAt > publicConfig().stepUpMs) {", "if (false) {", [GATE, SF]],
  ['2fa: step-up open to people without a factor', 'src/api/publicAccess.ts', "          if (rule.firstFactorOk) return;\n          return reply.code(403)", "          return;\n          return reply.code(403)", [DEFAULT2FA], undefined, 'Google sign-in'],
  ['2fa: the socket skips the second factor', 'src/api/publicAccess.ts', "    if (need === 'yes' && factorAt({ headers }, pass, ownerId) === 0) return 'second factor not given';\n    return undefined;\n  };\n\n  const factorRefusal", "    return undefined;\n  };\n\n  const factorRefusal", [NOTICES]],
  ['2fa: the socket needs no pass', 'src/api/publicAccess.ts', "if (!pass) return 'no public pass';", "if (!pass) return undefined;", [NOTICES]],
  ['2fa: a TOTP code works twice', 'src/api/signIn/secondFactor.ts', "if (step !== undefined && factors.useAppStep(row.id, step)) { method = 'totp'; break; }", "if (step !== undefined) { method = 'totp'; break; }", [SF]],
  ['2fa: any passkey of anyone', 'src/api/signIn/secondFactor.ts', "row.ownerId === ownerId && row.kind === 'passkey'", "row.kind === 'passkey'", [SF]],
  ['2fa: the passkey challenge can be reused', 'src/orchestrator/accounts/secondFactors.ts', "      if (sent) mine?.delete(sent);\n", '', [SF]],
  ['2fa: factors change without proof', 'src/api/signIn/secondFactor.ts', "    if (!local) return true; // a Google account: Google is its password", "    return true;", [SF]],
  ['2fa: guesses are not limited', 'src/api/signIn/secondFactor.ts', "if (api.throttle.throttled(req, bucket, '2fa')) return reply.code(429).send({ error: 'Too many failed attempts — try again later.' });\n    const body", "const body", [TRUST]],
  ['2fa: the owner may drop the last factor with public access on', 'src/api/signIn/secondFactor.ts', "return api.config().on && api.hasOwnerRights(ownerId) && usableAfter === 0;", "return false;", [SF]],
  ['2fa: anyone may reset anyone', 'src/api/signIn/secondFactor.ts', "    if (!api.hasOwnerRights(ownerId)) {", "    if (false) {", [SF]],
  ['invited: any Google account may sign in publicly', 'src/api/signIn/auth.ts', "if (isPublic(req) && !(opts.store?.identityIsInvited(token.sub, token.email) ?? false)) {", "if (false) {", [NOTICES]],
  ['invited: the owner may be claimed publicly (page)', 'src/api/signIn/accountsAuth.ts', "    if (ownerFirstClaimFromPublic(store, req, account)) return reply.code(403).send({ error: OWNER_CLAIM_PRIVATE_ONLY });\n    if (ownerRecoveryFromPublic(store, req, account)) return reply.code(403).send({ error: OWNER_RECOVERY_PRIVATE_ONLY, privateOnly: true });\n    const { hash, salt }", "    if (ownerRecoveryFromPublic(store, req, account)) return reply.code(403).send({ error: OWNER_RECOVERY_PRIVATE_ONLY, privateOnly: true });\n    const { hash, salt }", [TRUST]],
  ['limits: public failures share the private buckets', 'src/api/signIn/auth.ts', "  if (isPublic(req)) {\n    const keys = [`pub:ip:", "  if (false) {\n    const keys = [`pub:ip:", [TRUST]],
  ['limits: no ceiling on all public failures', 'src/api/signIn/auth.ts', "    keys.push('pub:all');\n", '', [TRUST]],
  ['limits: lockouts do not back off', 'src/api/signIn/auth.ts', "return Math.min(FAIL_WINDOW_MS * 2 ** (n - 1), STRIKE_MEMORY_MS);", "return FAIL_WINDOW_MS;", [TRUST]],
  ['limits: no request ceiling', 'src/api/publicAccess.ts', "return total > cfg.requestsPerMinute || n > cfg.requestsPerMinutePerAddress;", "return false;", [TRUST]],
  ['notice: no new-device notice', 'src/api/publicAccess.ts', "    tell(ownerId, mine);\n    for (const a of admins()) if (a.id !== ownerId) tell(a.id, theirs);", '', [NOTICES]],
  ['notice: the owner is not told about others', 'src/api/publicAccess.ts', "    for (const a of admins()) if (a.id !== ownerId) tell(a.id, theirs);", '', [NOTICES]],
  ['notice: every sign-in is "known"', 'src/api/publicAccess.ts', "if (device && store) isNew = store.noteDevice(ownerId, sha(device), label, source);", "isNew = false;", [NOTICES]],
  ['record: public sign-ins are not recorded', 'src/api/publicAccess.ts', "record('public.signin', ownerId, { from, device: label, newDevice: isNew });", '', [NOTICES]],
  ['record: failure bursts are not recorded', 'src/api/signIn/auth.ts', "failureBurst?.(req, k, cur.until);", '', [TRUST]],
  ['record: the switch is not recorded', 'src/api/machine/reachRoutes.ts', "security.record('public.on', req.principal?.ownerId, { url: fun.url, provider: 'funnel' });", '', [REACH]],
  ['headers: the app policy is public-only again', 'src/api/publicAccess.ts', "    // LAN and tailnet pages need the same script policy as the public address", "    if (!isPublic(req)) return payload;\n    // LAN and tailnet pages need the same script policy as the public address", ['test/appCsp.test.ts']],
  ['headers: a page-specific policy is overwritten', 'src/api/publicAccess.ts', "if (!reply.hasHeader('content-security-policy')) reply.header('content-security-policy', publicCsp(opts.mode));", "reply.header('content-security-policy', publicCsp(opts.mode));", ['test/appCsp.test.ts']],
  ['headers: app policy imposed on the console', 'src/api/publicAccess.ts', "    if (!CONSOLE_PATH.test(path)) {\n      if (!reply.hasHeader('content-security-policy'))", "    if (true) {\n      if (!reply.hasHeader('content-security-policy'))", ['test/appCsp.test.ts']],
  ['headers: no HSTS', 'src/api/publicAccess.ts', "reply.header('strict-transport-security', 'max-age=604800');", '', [GATE]],
  ['headers: no content security policy', 'src/api/publicAccess.ts', "if (!reply.hasHeader('content-security-policy')) reply.header('content-security-policy', publicCsp(opts.mode));", '', [GATE]],
  ['switch: on without the safeguards', 'src/api/machine/reachRoutes.ts', "      if (failing.length) {\n        return reply.code(409)", "      if (false) {\n        return reply.code(409)", [REACH]],
  ['switch: on without a confirmation', 'src/api/machine/reachRoutes.ts', "if (req.body?.confirm !== true) {", "if (false) {", [REACH]],
  ['switch: a member may flip it', 'src/api/machine/reachRoutes.ts', "return deps.ownsLocalHost(req) ? undefined : OWNER_ONLY;", "return undefined;", [REACH]],
  ['switch: Funnel on the private port is not noticed', 'src/api/safeguards.ts', "const listenerOk = !clash && !f.ownerHeader && f.funnelOnPrivatePort !== true && !unreadable;", "const listenerOk = !clash && !f.ownerHeader && !unreadable;", [GUARDS, REACH]],
  ['switch: unreadable Funnel passes while on', 'src/api/safeguards.ts', "const unreadable = !!f.publicOn && f.funnelOnPrivatePort === undefined;", "const unreadable = false;", [GATE]],
  ['switch: only loopback Funnel targets are seen', 'src/ops/tailnet.ts', "return Number(port) === localPort;", "return ['localhost', '127.0.0.1'].includes(url.hostname) && Number(port) === localPort;", [GATE]],
  ['review: large bodies are read before sign-in', 'src/api/publicAccess.ts', "if ((rule.cls === 'open' || rule.cls === 'second-step') && len > PRE_SIGNIN_BODY_MAX) {", "if (false) {", [GATE]],
  ['review: bodies with no length are read', 'src/api/publicAccess.ts', "if (te !== undefined || !Number.isFinite(len) || len < 0) return reply.code(411)", "if (false) return reply.code(411)", [GATE]],
  ['review: undecodable addresses reach the router', 'src/api/publicAccess.ts', "catch { res.writeHead(400,", "catch { app.routing(req, res); return; res.writeHead(400,", [GATE]],
  ['review: sockets outlive a failed safeguard', 'src/api/publicAccess.ts', "        dropUpgraded(); // open console sockets do not outlive the safeguard\n", "", [GATE]],
  ['review: off waits for open sockets', 'src/api/publicAccess.ts', "    suspendAdmission();\n    if (!s) return;\n    const closed = new Promise<void>(resolve => s.close(() => resolve()));\n    // close() stops listening synchronously. A public Off response owns its socket until it finishes.\n    for (const sock of sockets) if (sock !== answering) sock.destroy();", "    if (!s) return;\n    const closed = new Promise<void>(resolve => s.close(() => resolve()));\n    s.closeAllConnections();", [GATE]],
  ['review: a socket-only sign-in is not recorded', 'src/api/publicAccess.ts', "if (!pass.used) firstUse({ headers }, ownerId, pass);", "", [GATE]],
  ['review: usernames are throttle keys at any length', 'src/api/signIn/auth.ts', "return w.length <= 64 && !w.startsWith('*') ? w : `#${createHash('sha256').update(w).digest('hex').slice(0, 32)}`;", "return w;", [TRUST]],
  ['limits: a typed name can be a shared bucket', 'src/api/signIn/auth.ts', "w.length <= 64 && !w.startsWith('*') ? w", "w.length <= 64 ? w", [NIGHT], undefined, 'HB-1434'],
  // A second lock behind the one above (a typed name never makes a shared bucket's key): removing it alone changes nothing, by design.
  ['limits: a shared bucket is ranked with made-up names', 'src/api/signIn/auth.ts', "PUBLIC_KEY.test(k) || SHARED_KEY.test(k) ? 2", "PUBLIC_KEY.test(k) ? 2", [NIGHT], 'equivalent', 'HB-1434'],
  ['review: IPv6 addresses are their own buckets', 'src/api/signIn/auth.ts', "const keys = [`pub:ip:${addressBucket(publicClientAddress(req))}`];", "const keys = [`pub:ip:${publicClientAddress(req)}`];", [TRUST]],
  ['review: the roster lists claim codes publicly', 'src/api/signIn/accountsAuth.ts', "claimPath: pending && !isPublic(req) ?", "claimPath: pending ?", [SF]],
  ['step-up: deleting an agent is signed-in', 'src/api/publicRoutes.ts', "r(['DELETE'], /^\\/v1\\/agents\\/:id$/, 'step-up',", "r(['DELETE'], /^\\/v1\\/agents\\/:id$/, 'signed-in',", [ROUTES], undefined, 'HB-1689'],
  ['step-up: sending an agent and pushing a definition are signed-in', 'src/api/publicRoutes.ts', "r(['POST'], /^\\/v1\\/agents\\/:id\\/(send|push-definition)$/, 'step-up',", "r(['POST'], /^\\/v1\\/agents\\/:id\\/(send|push-definition)$/, 'signed-in',", [ROUTES], undefined, 'HB-1689'],
  ['step-up: giving an agent a Google connection is signed-in', 'src/api/publicRoutes.ts', "r(['POST'], /^\\/v1\\/agents\\/:id\\/connections\\/attach$/, 'step-up',", "r(['POST'], /^\\/v1\\/agents\\/:id\\/connections\\/attach$/, 'signed-in',", [ROUTES], undefined, 'HB-1689'],
  ['step-up: letting a person in is signed-in', 'src/api/publicRoutes.ts', "r(['POST'], /^\\/v1\\/agents\\/:id\\/(invites|members\\/known|web-chat\\/people)$/, 'step-up',", "r(['POST'], /^\\/v1\\/agents\\/:id\\/(invites|members\\/known|web-chat\\/people)$/, 'signed-in',", [ROUTES], undefined, 'HB-1689'],
  ['step-up: web chat for a member is signed-in', 'src/api/publicRoutes.ts', "r(['PUT'], /^\\/v1\\/agents\\/:id\\/members\\/:userId\\/web-chat$/, 'step-up',", "r(['PUT'], /^\\/v1\\/agents\\/:id\\/members\\/:userId\\/web-chat$/, 'signed-in',", [ROUTES], undefined, 'HB-1689'],
  ['step-up: reading and confirming an agent\'s saved instructions are signed-in', 'src/api/publicRoutes.ts', "r([...READ, 'POST'], /^\\/v1\\/agents\\/:id\\/params\\/originals$/, 'step-up',", "r([...READ, 'POST'], /^\\/v1\\/agents\\/:id\\/params\\/originals$/, 'signed-in',", [ROUTES, 'test/savedOriginals.test.ts'], undefined, 'HB-1948|HB-1689'],
  ['review: Files are signed-in', 'src/api/publicRoutes.ts', "r('*', /^\\/v1\\/agents\\/:id\\/fs(\\/file)?$/, 'step-up',", "r('*', /^\\/v1\\/agents\\/:id\\/fs(\\/file)?$/, 'signed-in',", [SF]],
  ['review: join accepts a session the gate has not passed', 'src/api/chat/memberRoutes.ts', "    if (fromCookie && isPublic(req)) {\n      const refused = sessions.publicAccess", "    if (false) {\n      const refused = sessions.publicAccess", [SF]],
  // HB-0457 review: a Google sign-in made on the join page is held to the account's own second factor at the public
  // address, as its session is; and a join is for the account the page joins as, not whoever signed in since.
  ['join: a Google sign-in on the join page skips its own second factor', 'src/api/chat/memberRoutes.ts', "    if (need !== 'yes' && need !== 'missing') return undefined;", "    return undefined;", ['test/publicJoinSecondFactor.test.ts'], undefined, 'Google'],
  ['join: another account\'s session gives a Google sign-in its factor', 'src/api/chat/memberRoutes.ts', "const refused = session === accountId ? gate.refuseSession(req.raw, accountId, opts)", "const refused = session ? gate.refuseSession(req.raw, session, opts)", ['test/publicJoinSecondFactor.test.ts'], undefined, 'Google'],
  ['join: a chat-app invitation joined with Google skips the factor', 'src/api/chat/memberRoutes.ts', "        if (factorFirst) return reply.code(401).send(factorFirst);\n", "", ['test/publicJoinSecondFactor.test.ts'], undefined, 'Google'],
  ['join: a web-chat join takes whoever is signed in now', 'src/api/chat/memberRoutes.ts', "    if (body.account && body.account !== accountId) return reply.code(409).send({ error: ANOTHER_ACCOUNT_NOW, accountChanged: true });\n    const joined", "    const joined", ['test/publicJoinSecondFactor.test.ts'], undefined, 'joins as'],
  ['join: a chat-app "Join as" takes whoever is signed in now', 'src/api/chat/memberRoutes.ts', "        accountId = joining.accountId;\n        if (body.account && body.account !== accountId) return reply.code(409).send({ error: ANOTHER_ACCOUNT_NOW, accountChanged: true });\n", "        accountId = joining.accountId;\n", ['test/publicJoinSecondFactor.test.ts'], undefined, 'joins as'],
  ['config: room shown before public session admission', 'src/api/machine/configRoutes.ts', '!sessions.publicAccess.refuseSession(req.raw, principal.ownerId)', 'true', ['test/appConfigSettings.test.ts'], undefined, 'public config exposes only the agent cap'],
  ['config: agent room disclosed to a declined public session', 'src/api/machine/configRoutes.ts', '(!fromPublic || signedIn)', 'true', ['test/appConfigSettings.test.ts'], undefined, 'public config exposes only the agent cap'],
  ['config: cap visible before sign-in', 'src/orchestrator/reach/appConfig.ts', 'signedIn ? { ...rest, maxAgentsPerAccount } : rest', '{ ...rest, maxAgentsPerAccount }', ['test/appConfigSettings.test.ts'], undefined, 'public config exposes only the agent cap'],
  ['review: config tells strangers the private address', 'src/orchestrator/reach/appConfig.ts', "  if (!fromPublic) return full;\n  const { appUrl", "  if (true) return full;\n  const { appUrl", [GATE]],
  ['review: the pass and device cookies go to the gateway', 'src/api/signIn/sessionCookie.ts', "_(session|pub|factor|device)$/;", "_session$/;", [GATE]],
  ['review: any factor counts as proof publicly', 'src/api/signIn/secondFactor.ts', "if (isPublic(req) && api.secondFactorNeed(ownerId) === 'yes') return true;", "if (isPublic(req) && real(ownerId).length > 0) return true;", [SF]],
  ['review: passkey origins include unserved ports', 'src/api/publicAccess.ts', "const out = new Set<string>([`https://${host}${fp === 443 ? '' : `:${fp}`}`]);", "const out = new Set<string>([`https://${host}`, `https://${host}:8443`, `https://${host}:10000`]);", [SF]],
  // The second review (its cases are in test/publicSessions.test.ts, the Funnel one in test/safeguards.test.ts).
  ['review 2: a burst of guesses outruns the sign-in limit', 'src/api/signIn/auth.ts', "    if (counted >= limitFor(k)) return undefined;\n", '', [SESSIONS]],
  ['review 2: a guess in flight is not counted', 'src/api/signIn/auth.ts', "const counted = (f && now <= f.until ? f.n : 0) + pending.count(k);", "const counted = (f && now <= f.until ? f.n : 0);", [SESSIONS]],
  ['review 2: foreground Funnel sessions are not read', 'src/ops/tailnet.ts', "  for (const fg of Object.values(cfg.Foreground ?? {})) if (fg) read(fg, true);\n", '', [GUARDS]],
  ['review 2: a signed-out pass still works', 'src/api/publicAccess.ts', "if (!evenIfSignedOut && (!readRevocations() || revoked.has(passName(pass)))) return undefined;", "if (!evenIfSignedOut && !readRevocations()) return undefined;", [SESSIONS]],
  ['review 2: signing out revokes nothing', 'src/api/publicAccess.ts', "      revoked.add(name);\n", '', [SESSIONS]],
  ['review 2: a signed-out pass is not kept across a restart', 'src/api/publicAccess.ts', "try { store?.revokePublicPass(name, until); unsaved.delete(name); }", "try { /* not kept */ unsaved.delete(name); }", [SESSIONS]],
  ['review 2: open sockets are not re-judged after a change', 'src/api/console/consoleRoutes.ts', "        if (ended) signedOut(ended);\n      }\n      revalidateConsoleSockets();", "        if (ended) signedOut(ended);\n      }", [SESSIONS]],
  ['review 2: an open socket\'s session is not checked again', 'src/orchestrator/console/consoleGate.ts', "    if (!who || who.ownerId !== s.ownerId) return 'signed out';\n", '', [SESSIONS]],
  ['review 2: an open public socket is not held to the public rules', 'src/orchestrator/console/consoleGate.ts', "      if (why) return why;\n    }\n    const now = consoleCaller", "    }\n    const now = consoleCaller", [SESSIONS]],
  ['review 2: an open public socket never idles out', 'src/api/publicAccess.ts', "    if (Date.now() - lastActive > publicConfig().idleMs) return 'idle';\n", '', [SESSIONS]],
  ['review 2: an open socket outlives the caller\'s standing on the agent', 'src/orchestrator/console/consoleGate.ts', "    if (!now || now.role !== s.role) return 'no longer allowed on this agent';\n", '', [SESSIONS]],
  ['review 2: a socket that cannot be re-judged is kept', 'src/orchestrator/console/consoleSockets.ts', "catch { why = 'could not be checked'; }", "catch { why = undefined; }", [SESSIONS]],
  ['console: supplying the public gate omits factor-change delivery', 'src/api/console/consoleRoutes.ts', "const unsubscribe = sessions.publicAccess?.subscribeConsoles(ctx.consoles.gateway);", "const unsubscribe = () => {};", ['test/signInComposition.test.ts'], undefined, 'a reset uses'],
  ['review 2: a factor reset leaves public consoles open', 'src/api/signIn/secondFactor.ts', "    deps.closePublicConsoles(target);\n", '', [SESSIONS]],
  ['review 2: removing a factor leaves public consoles open', 'src/api/signIn/secondFactor.ts', "    deps.closePublicConsoles(ownerId);\n", '', [SESSIONS]],
  // A guest's consoles at the door (HB-0645): each may hold up to its queue limit, so how many is the bound on what one guest makes this process hold.
  // Elsewhere the one more is refused as 'full' anyway: this rule tells only while one timed out is still closing, with room it gave back.
  ['console: the resolved database parent is shareable', 'src/domain/sharePaths.ts', 'dirname(database), dirname(canonical(database)), cacheDir', 'dirname(database), cacheDir', ['test/sharedPaths.test.ts'], undefined, 'protects the canonical database'],
  ['console: a page can launch immediately after removing a legacy worker', 'web/app/console-workers.js', 'if (consoleNeedsFreshPage) return', 'if (false) return', ['test/serviceWorker.test.ts'], undefined, 'removes overlapping legacy registrations'],
  ['console: bootstrap JSON outlives the runtime that was checked', 'src/api/console/consoleRoutes.ts', "const config = await readSettings();\n      if (!current()) return reply.code(404).send({ error: 'Not found' });", "const config = await readSettings();", [CONSOLE_GUESTS], undefined, 'runtime replacement during the final settings read'],
  ['console: old bookmarks redirect strangers', 'src/api/console/consoleRoutes.ts', "if (!caller) return reply.code(404).send({ error: 'Not found' });\n    const path = '/' + req.params['*'];", "if (!caller) return reply.redirect('/');\n    const path = '/' + req.params['*'];", [CONSOLE_GUESTS], undefined, 'moves old console bookmarks'],
  ['console: old bookmarks redirect guests to owner paths', 'src/api/console/consoleRoutes.ts', "caller.role === 'guest' && !guestHttpPath(req.method, path)", "false && !guestHttpPath(req.method, path)", [CONSOLE_GUESTS], undefined, 'moves old console bookmarks'],
  ['console: a gateway redirect skips the guest path check', 'src/api/console/consoleRelay.ts', "if (guest && guestHttpPath(get ? 'GET' : method, decoded) === undefined) return undefined;", '', [CONSOLE_GUESTS], undefined, 'confines gateway redirects'],
  ['console: the relay serves a fragment of unscanned text', 'src/api/console/consoleRelay.ts', 'if (rep.completeSize !== undefined && !head', 'if (false && rep.completeSize !== undefined && !head', ['test/consoleRelay.test.ts'], undefined, 'refuses incomplete text ranges'],
  ['console: multipart text fragments pass as binary media', 'src/api/console/consoleRelay.ts', "mime.startsWith('multipart/') || (!type && headers['content-type'])", "(!type && headers['content-type'])", ['test/consoleRelay.test.ts'], undefined, 'refuses multipart ranges'],
  ['console: a download filename carries an identity', 'src/api/console/consoleRelay.ts', 'simple && !localPart ? disposition : kind', 'disposition', ['test/consoleRelay.test.ts'], undefined, 'without publishing a gateway filename'],
  ['console: a simple filename publishes the identity local part', 'src/api/console/consoleRelay.ts', 'simple && !localPart ?', 'simple ?', ['test/consoleRelay.test.ts'], undefined, 'without publishing a gateway filename'],
  ['console: conflicting bytes escape the diagnostic charset scan', 'src/api/console/consoleRelay.ts', 'if (identityInConsoleBytes(body) && safe === text)', 'if (false)', ['test/consoleRelay.test.ts'], undefined, 'conflicting or missing charset'],
  ['console: markup references escape the diagnostic scan', 'src/api/console/consoleRelay.ts', '&& identityInConsoleMarkup(safe)', '&& false', ['test/consoleRelay.test.ts'], undefined, 'checks character references'],
  ['console: text sequences skip structured text checks', 'src/api/console/consoleRelay.ts', '(?:x-)?ndjson)|-seq)', '(?:x-)?ndjson))', ['test/consoleRelay.test.ts'], undefined, 'refuses incomplete text ranges for application/json-seq'],
  ['console: compressed diagnostics keep their original bytes after masking', 'src/api/console/consoleRelay.ts', 'body === decoded.buffer', 'true', ['test/consoleRelay.test.ts'], undefined, 'masks the diagnostic and keeps its refusal status'],
  ['console: compressed diagnostics carry upstream member metadata', 'src/api/console/consoleRelay.ts', "!(encoding === 'gzip' && gzipMayHaveMetadata(up.body))", 'true', ['test/consoleRelay.test.ts'], undefined, 'checked payload of a compressed attachment'],
  ['console: compressed diagnostics carry unchecked trailing bytes', 'src/api/console/consoleRelay.ts', 'decoded.engine.bytesWritten === up.body.length', 'true', ['test/consoleRelay.test.ts'], undefined, 'drops trailing bytes'],
  ['console: the decompressor accepts unbounded diagnostic text', 'src/api/console/consoleRelay.ts', 'const options = { maxOutputLength: TEXT_LIMIT, info: true };', 'const options = { info: true };', ['test/consoleRelay.test.ts'], undefined, 'decoded size exceeds the limit'],
  ['console: a permitted redirect carries an identity', 'src/domain/consoleIdentityShape.ts', 'if (consoleIdentityPattern.test(next.toLowerCase())) return true;', '', ['test/consoleRelay.test.ts'], undefined, 'omits a same-console Location'],
  ['console: wide diagnostics skip decoding', 'src/api/console/consoleRelay.ts', "new TextDecoder(diagnosticCharset(body, declared),", "new TextDecoder('utf-8',", ['test/consoleRelay.test.ts'], undefined, 'diagnostics including escaped JSON'],
  ['console: parsed bootstrap settings carry an identity', 'src/api/console/consoleRelay.ts', 'JSON.parse(redactConsoleIdentities(filtered))', 'JSON.parse(filtered)', ['test/consoleRelay.test.ts'], undefined, 'masks diagnostic fields in the filtered bootstrap'],
  ['console: representation metadata carries an identity', 'src/api/console/consoleRelay.ts', 'value !== undefined && redactConsoleIdentities(String(value)) === String(value)', 'value !== undefined', [CONSOLE_GUESTS], undefined, 'uses the same range decision on GET and HEAD'],
  ['console: a withheld redirect loses its upstream status', 'src/api/console/consoleRoutes.ts', 'if (location === null) return reply.code(upstream.status).send();', 'if (location === null) return reply.code(302).send();', [CONSOLE_GUESTS], undefined, 'confines gateway redirects'],
  ['console: a bootstrap URL publishes an encoded identity', 'src/api/console/consoleRelay.ts', "if ((url || value.includes('%')) && identityInUrl(url ? value : redactConsoleIdentities(value))) return undefined;", '', ['test/consoleRelay.test.ts'], undefined, 'masks diagnostic fields in the filtered bootstrap'],
  ['console: diagnostic bytes accumulate without a limit', 'src/api/console/consoleRelay.ts', 'limit = TEXT_LIMIT;', 'limit = Infinity;', ['test/consoleRelay.test.ts'], undefined, 'stops the upstream before end'],
  ['console: a revoked guest receives an image read in flight', 'src/api/console/consoleRoutes.ts', "const image = await read().catch(() => undefined);\n      if (!current()) return reply.code(404).send({ error: 'Not found' });", "const image = await read().catch(() => undefined);", [CONSOLE_GUESTS], undefined, 'guest access ends during image verification'],
  ['console: the gateway supplies the upgrade refusal text', 'src/api/console/consoleRoutes.ts', 'Gateway refused the upgrade', '${res.statusMessage}', [CONSOLE_GUESTS], undefined, 'status of a refused browser upgrade'],
  ['console: the owner receives raw gateway close frames', 'src/api/console/consoleRoutes.ts', "pipeline(upSocket, source => ownerGatewayFrames(source, upRes.headers['sec-websocket-extensions']), socket, err => { if (err) upSocket.destroy(); });", 'upSocket.pipe(socket);', [CONSOLE_GUESTS], undefined, 'fixed gateway close reason'],
  ['console: an unoffered extension reaches the 101 response', 'src/api/console/consoleRoutes.ts', ' || !validConsoleHandshake(offer, upRes.headers)', '', ['test/gatewayProxy.test.ts'], undefined, 'rejects an unoffered extension'],
  ['console: editable owner replies are masked on their way to the config editor', 'src/api/console/consoleProxy.ts', "message?.type === 'event' || (message?.type === 'res' && (message.ok === false || (message.ok === true && message.payload?.type === 'hello-ok')))", "message?.type === 'event' || message?.type === 'res'", ['test/consoleProxy.test.ts'], undefined, 'masks owner text across messages'],
  ['console: a guest receives the entire matching presence row', 'src/api/console/consoleProxy.ts', 'return [display];', 'return [row];', ['test/consoleProxy.test.ts'], undefined, 'presence down to the gateway'],
  ['console: a gateway close reason reaches a guest', 'src/api/console/consoleProxy.ts', 'payload ? browserGatewayClose(payload) : null', 'payload ? encodeFrame(8, payload, false) : null', ['test/consoleProxy.test.ts'], undefined, 'preserves a guest connect refusal'],
  ['console: live presence skips identity masking', 'src/api/console/consoleProxy.ts', 'const masked = redactConsoleJsonText(published);', "const masked = reply.event === 'presence' ? published : redactConsoleJsonText(published);", ['test/consoleProxy.test.ts'], undefined, 'masks the live presence envelope'],
  ['console: a guest sees the offline runner name', 'src/api/console/consoleRoutes.ts', "role === 'owner' && store.getHost(agent.hostId)?.name", "store.getHost(agent.hostId)?.name", [CONSOLE_GUESTS], undefined, 'names the offline runner'],
  ['console: a queued removal reuses pre-grant membership after a write', 'src/orchestrator/console/consoleAccess.ts',
    '        this.invalidate(agent.id);\n', '', ['test/consoleAccessSafety.test.ts'], undefined, 'guest revoked during the grant write'],
  ['console role repair accepts a gateway-supplied identity as a profile id', 'src/orchestrator/console/consoleAccess.ts',
    '    if (![mine, ...formerOwners].every(p => isGatewayProfileId(p.id))) return false;\n', '', ['test/consoleAccessSafety.test.ts'], undefined, 'invalid role target'],
  ['guest door: one more than the limit connects, on room a timed-out one gave back before its socket closed', 'src/orchestrator/console/consoleAccess.ts', "    if (seen.connecting >= door.max) return { refused: 'connecting' };\n", '', [GUEST_DOOR], undefined, 'its socket closing'],
  ['guest door: with no room to promise, one more is let in past the limit', 'src/orchestrator/console/consoleAccess.ts', "      if (!room) return { refused: 'full' };", '', [GUEST_DOOR, CONSOLE_GUESTS], undefined, 'full|refused at the door as too many'],
  ['guest door: no limit on open consoles', 'src/orchestrator/console/consoleAccess.ts', "    if (seen.open >= door.max) {", "    if (false) {", [GUEST_DOOR, CONSOLE_GUESTS], undefined, 'full|refused at the door as too many'],
  ['guest door: a console promised as room is promised again', 'src/orchestrator/console/consoleAccess.ts', "if (e.userId !== userId || e.promised) continue;", "if (e.userId !== userId) continue;", [GUEST_DOOR, CONSOLE_GUESTS], undefined, 'promised once|chats still connecting are counted first'],
  ['guest door: other people\'s consoles are counted as theirs', 'src/orchestrator/console/consoleAccess.ts', "if (e.userId !== userId || e.promised) continue;", "if (e.promised) continue;", [GUEST_DOOR, CONSOLE_GUESTS], undefined, "nobody else's"],
  ['guest door: idle tabs reconnecting close each other in turn', 'src/orchestrator/console/consoleAccess.ts', "    if (!dead && !this.#roomDue(userId, how.every)) return undefined;\n", '', [GUEST_DOOR, CONSOLE_GUESTS], undefined, 'full|do not close each other'],
  ['guest door: a chat being answered counts as idle', 'src/orchestrator/console/consoleAccess.ts', "      lastActive: () => line?.answering() ? performance.now() : usedAt,", "      lastActive: () => usedAt,", [GUEST_DOOR, CONSOLE_GUESTS], undefined, 'being answered'],
  ['guest door: a console may take forever to connect', 'src/orchestrator/console/consoleAccess.ts', "    timer = setTimeout(() => { door.timedOut?.(); drop(); }, door.connectTimeoutMs);\n    timer.unref?.();\n", '', [GUEST_DOOR, CONSOLE_GUESTS], undefined, 'connectTimeoutMs|time to connect|times out'],
  // Issue #9: a second factor given before a reset or a removal must not count again once a new factor is added.
  ['generation: a factor given before a reset counts again', 'src/api/publicAccess.ts', "return Math.max(pass.sfAt > 0 && pass.g === g ? pass.sfAt : 0, f && f.sfAt > 0 && f.g === g ? f.sfAt : 0);", "return Math.max(pass.sfAt, f?.sfAt ?? 0);", [SESSIONS], undefined, 'before a reset or a removal'],
  ['generation: a reset does not move it', 'src/api/signIn/secondFactor.ts', "    api.secondFactorsChanged(target);\n", '', [SESSIONS], undefined, 'before a reset or a removal'],
  ['generation: removing a factor does not move it', 'src/api/signIn/secondFactor.ts', "    api.secondFactorsChanged(ownerId, { req, reply });\n", '', [SESSIONS], undefined, 'before a reset or a removal'],
  ['review 2: a factor change is not on the record', 'src/api/signIn/secondFactor.ts', "try { security.record(kind, ownerId, {", "try { void ({", [SESSIONS]],
  ['review 2: a slow sign-in form is held for minutes', 'src/api/publicAccess.ts', "const slow = setTimeout(() => { if (!raw.complete) raw.destroy(); }, PRE_SIGNIN_READ_MS);", "const slow = setTimeout(() => {}, PRE_SIGNIN_READ_MS);", [SESSIONS]],
  ['review 2: no limit on public connections', 'src/api/publicAccess.ts', "    s.maxConnections = PUBLIC_MAX_CONNECTIONS;\n", '', [SESSIONS]],
  ['review 2: sockets are outside the request ceiling', 'src/api/publicAccess.ts', "      if (overCeiling(publicClientAddress(req as never))) { socket.destroy(); return; }\n", '', [SESSIONS]],
  ['review 2: client data that is not an object crashes', 'src/api/signIn/webauthn.ts', "  if (c === null || typeof c !== 'object' || Array.isArray(c)) return fail('client data is not an object');\n", '', [SESSIONS]],
  ['review 2: client data fields of any type', 'src/api/signIn/webauthn.ts', "  if (typeof c.type !== 'string' || typeof c.challenge !== 'string' || typeof c.origin !== 'string') return fail('client data is malformed');\n", '', [SESSIONS]],
  // PATCH /v1/agents/:id's checks are the agent edits service's (HB-0825); its route hands it the step-up.
  ['folders: a replacement restores a concurrently removed mount', 'src/orchestrator/lifecycle/agentEdits.ts', 'if (additions.some(p => agent.sharedPaths?.includes(p)))', 'if (false)', ['test/agentEditRefusals.test.ts'], undefined, 'retained mount'],
  ['folders: a commit keeps expired step-up for new mounts', 'src/orchestrator/lifecycle/agentEdits.ts', 'folderRefusal = caller.stepUp();', '', ['test/agentEditsService.test.ts'], undefined, 'requires folder step-up'],
  ['review 2: host folders need no step-up publicly', 'src/orchestrator/lifecycle/agentEdits.ts', "        if (again) return again;\n", '', [SESSIONS, 'test/agentEditsService.test.ts']],
  ['review 2: the route hands no step-up for host folders', 'src/api/agents/lifecycleRoutes.ts', "          if (!again) return undefined;\n", "          if (again) return undefined;\n", [SESSIONS]],
  ['review 2: a stale judgement says serving after off', 'src/api/publicAccess.ts', "  const evaluate = async (): Promise<SafeguardCheck[]> => {\n    const [autoUpgrade, funnelOnPrivatePort] = await Promise.all([\n      probes.autoUpgrade().catch((err: unknown) => ({ ok: false, why: `Check automatic upgrades (${switchErrorCode(err)}).` })),\n      probes.funnelOnPrivatePort(mainPort()).catch(() => undefined),\n    ]);\n    // Read AFTER the probes answered: a judgement that began while public\n    // access was on must not say \"serving\" once it has been turned off.\n    const cfg = publicConfig();", "  const evaluate = async (): Promise<SafeguardCheck[]> => {\n    const cfg = publicConfig();\n    const [autoUpgrade, funnelOnPrivatePort] = await Promise.all([\n      probes.autoUpgrade().catch((err: unknown) => ({ ok: false, why: `Check automatic upgrades (${switchErrorCode(err)}).` })),\n      probes.funnelOnPrivatePort(mainPort()).catch(() => undefined),\n    ]);\n    // Read AFTER the probes answered: a judgement that began while public\n    // access was on must not say \"serving\" once it has been turned off.", [SESSIONS]],
  ['review 2: a password alone adds the first factor publicly', 'src/api/publicAccess.ts', "          if (rule.firstFactorOk && rule.enrols && !(pass.en > now)) return reply.code(403).send({ error: rule.refusal ?? FIRST_FACTOR_NEEDS_LINK, secondFactor: 'enrol-link' });\n", '', [DEFAULT2FA], undefined, 'Google sign-in'],
  ['review 2: a password alone adds the first factor publicly (everyone must have one)', 'src/api/publicAccess.ts', "          if (rule.enrols && !(pass.en > now)) return reply.code(403).send({ error: rule.refusal ?? FIRST_FACTOR_NEEDS_LINK, secondFactor: 'enrol-link' });\n", '', [TRUST]],
  ['review 2: any sign-in may add the first factor publicly', 'src/api/publicAccess.ts', "let en = FIRST_FACTOR_PROOF.test(req.routeOptions?.url ?? '') ? now + FIRST_FACTOR_WINDOW_MS : 0;", "let en = now + FIRST_FACTOR_WINDOW_MS;", [SF, TRUST]],
  ['review 2: the first-factor window never closes', 'src/api/publicAccess.ts', "? now + FIRST_FACTOR_WINDOW_MS : 0;", "? now + 400 * 86_400_000 : 0;", [DEFAULT2FA], undefined, 'half an hour later'],
  ['review 2: the request ceiling counts single IPv6 addresses', 'src/api/publicAccess.ts', "const addr = addressBucket(visitor);", "const addr = visitor;", [SESSIONS]],
  // ---- The owner's decisions after the second review (2026-10-01) ----
  // A. A second factor for every password account, by default.
  ['default: a member with a password needs no second factor', 'src/api/publicAccess.ts', "    if (publicConfig().guestsWithoutSecondFactor && store.isChatOnlyGuest(ownerId)) return 'guest';\n    return 'missing';", "    if (publicConfig().guestsWithoutSecondFactor && store.isChatOnlyGuest(ownerId)) return 'guest';\n    return 'no';", [GATE, DEFAULT2FA], undefined, 'member'],
  ['default: the old setting =0 switches it off', 'src/api/publicAccess.ts', "    if (!store.localAccount(ownerId)) return 'no';", "    if (!store.localAccount(ownerId) || process.env.HATCHABOT_PUBLIC_SECOND_FACTOR_FOR_ALL === '0') return 'no';", [DEFAULT2FA], undefined, 'old setting'],
  ['default: a Google account without owner rights is not exempt', 'src/api/publicAccess.ts', "    if (!store.localAccount(ownerId)) return 'no';", "", [NOTICES]],
  ['default: =0 is not reported as ignored', 'src/api/safeguards.ts', "v.trim() !== '1' ? v.trim() : undefined))", "v.trim() === 'never' ? v.trim() : undefined))", [DEFAULT2FA], undefined, 'old setting'],
  ['default: the doctor says nothing of an ignored setting', 'src/doctor.ts', "  if (p.forAllIgnored !== undefined) {", "  if (false) {", [DEFAULT2FA], undefined, 'old setting'],
  ['default: every enrolment refusal names the account', 'src/api/publicAccess.ts', "const who = req.method === 'GET' && req.routeOptions.url === '/v1/account' ? { ownerId: principal.ownerId } : {};", "const who = { ownerId: principal.ownerId };", [DEFAULT2FA], undefined, 'a password alone cannot make a recovery code'],
  ['default: sent to enrolment without a link', 'src/api/publicAccess.ts', "        if (pass.en > now) {", "        {", [DEFAULT2FA], undefined, 'member with only a password'],
  ['guests: exempt without the owner\'s switch', 'src/api/publicAccess.ts', "if (publicConfig().guestsWithoutSecondFactor && store.isChatOnlyGuest(ownerId)) return 'guest';", "if (store.isChatOnlyGuest(ownerId)) return 'guest';", [DEFAULT2FA], undefined, 'off by default'],
  ['guests: values other than 1 turn the switch on', 'src/api/safeguards.ts', "guestsWithoutSecondFactor: readSetting('HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR', env) === '1',", "guestsWithoutSecondFactor: !!readSetting('HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR', env) && readSetting('HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR', env) !== '0',", [DEFAULT2FA], undefined, 'old setting'],
  ['guests: with the switch on everyone is exempt', 'src/api/publicAccess.ts', "if (publicConfig().guestsWithoutSecondFactor && store.isChatOnlyGuest(ownerId)) return 'guest';", "if (publicConfig().guestsWithoutSecondFactor) return 'guest';", [DEFAULT2FA], undefined, 'with the switch on'],
  ['guests: a guest may use everything signed-in', 'src/api/publicAccess.ts', "        if (need === 'guest' && guestMay(req.method, req.routeOptions?.url)) return;", "        if (need === 'guest' && rule.cls === 'signed-in') return;", [DEFAULT2FA], undefined, 'with the switch on'],
  ['guests: a guest may use step-up routes', 'src/api/publicAccess.ts', "        if (need === 'guest') return reply.code(403).send({ error: GUEST_CHAT_ONLY, secondFactor: 'guest' });", "        if (need === 'guest') return;", [DEFAULT2FA], undefined, 'with the switch on'],
  ['guests: a guest may write anything of the signed-in class', 'src/api/publicRoutes.ts', "  if ((READ as readonly string[]).includes(method.toUpperCase())) return true;\n  return GUEST_WRITES.some((re) => re.test(pattern));", "  return true;", [DEFAULT2FA], undefined, 'with the switch on'],
  ['guests: a guest may use other classes', 'src/api/publicRoutes.ts', "  if (!rule || rule.cls !== 'signed-in' || !pattern) return false;", "  if (!rule || rule.cls === 'never' || !pattern) return false;", [DEFAULT2FA], undefined, 'with the switch on'],
  ['guests: someone with an agent of their own is a guest', 'src/store/store.ts', "    if (one(`SELECT 1 FROM agents WHERE owner_id = ? AND state != 'DELETED' LIMIT 1`, userId)) return false;\n", "", [DEFAULT2FA], undefined, 'chat-only guest'],
  ['guests: someone with an AI source is a guest', 'src/store/store.ts', "    if (one(`SELECT 1 FROM ai_profiles WHERE owner_id = ? LIMIT 1`, userId)) return false;\n", "", [DEFAULT2FA], undefined, 'who is a chat-only guest'],
  ['guests: someone with a host is a guest', 'src/store/store.ts', "    if (one(`SELECT 1 FROM hosts WHERE owner_id = ? LIMIT 1`, userId)) return false;\n", "", [DEFAULT2FA], undefined, 'who is a chat-only guest'],
  ['guests: a seat without web chat counts', 'src/store/store.ts', "AND m.status = 'active' AND m.web_chat = 1\n", "AND m.status = 'active'\n", [DEFAULT2FA], undefined, 'who is a chat-only guest'],
  ['guests: a seat that was taken away counts', 'src/store/store.ts', "AND m.status = 'active' AND m.web_chat = 1\n", "AND m.web_chat = 1\n", [DEFAULT2FA], undefined, 'who is a chat-only guest'],
  ['guests: a seat on a deleted agent counts', 'src/store/store.ts', "          AND a.state != 'DELETED' AND a.owner_id != ?", "          AND a.owner_id != ?", [DEFAULT2FA], undefined, 'who is a chat-only guest'],
  ['guests: a seat on the management agent counts', 'src/store/store.ts', " AND COALESCE(a.ops, 0) = 0 LIMIT 1`, userId, userId);", " LIMIT 1`, userId, userId);", [DEFAULT2FA], undefined, 'who is a chat-only guest'],
  ['guests: an account with no seat at all is a guest', 'src/store/store.ts', "    if (!this.ownsNothing(userId)) return false;\n    return one(", "    if (!this.ownsNothing(userId)) return false;\n    return true || one(", [DEFAULT2FA], undefined, 'guest'],
  ['guests: a socket is opened without a second factor by anyone', 'src/api/publicAccess.ts', "      if (!becomesGuest) return 'no second factor';", "", [DEFAULT2FA], undefined, 'with the switch on'],
  ["guests: malformed setting changes the exemption", "src/api/machine/reachRoutes.ts", "    if (typeof req.body?.on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false.' });", "", [DEFAULT2FA], undefined, "guest switch"],
  ["sign-in: a compact name lock reloads as one miss", "src/api/signIn/auth.ts", "failures.set(key, { n: limit, until: r.until, typed: true });", "failures.set(key, { n: r.n, until: r.until, typed: true });", ["test/publicTrust.test.ts"], undefined, "store keeps a bounded number of made-up names"],
  ["sign-in: a changed limit drops a stored account lock", "src/api/signIn/auth.ts", "isLoginName(key) ? limitFor(key) : r.n", "r.n", [NIGHT], undefined, "restart with a changed limit"],
  ["sign-in: trimming forgets durable name locks", "src/api/signIn/auth.ts", "if (m === failures) trimmedFailures = true;", "", [NIGHT], undefined, "restart with a trimmed cache"],
  ["sign-in: the final compact lock slot is unavailable", "src/api/signIn/auth.ts", "const MADE_UP_NAMES_KEPT = 5_000;", "const MADE_UP_NAMES_KEPT = 4_999;", [NIGHT], undefined, "line break in it"],
  ["identity: sessions omit the in-flight reservation", "src/api/signIn/auth.ts", "const release = reserve(req);", "const release = throttled(req) ? undefined : () => {};", ["test/identity.test.ts"], undefined, "reserves identity sign-ins"],
  ["identity: a refused admission leaks its reservation", "src/api/signIn/auth.ts", "} finally { release(); }", "} finally { if (reply.statusCode < 400) release(); }", ["test/identity.test.ts"], undefined, "reserves identity sign-ins"],
  ['guests: the switch needs no confirmation', 'src/api/machine/reachRoutes.ts', "    if (on && req.body?.confirm !== true) return reply.code(400)", "    if (false) return reply.code(400)", [DEFAULT2FA], undefined, 'guest switch'],
  ['guests: the switch can be turned on from the public address', 'src/api/machine/reachRoutes.ts', "    if (on && isPublic(req)) return reply.code(403).send({ error: 'This is turned on from the private address.' });\n", "", [DEFAULT2FA], undefined, 'guest switch'],
  ['guests: a member may flip the guest switch', 'src/api/machine/reachRoutes.ts', "    if (no) return reply.code(403).send({ error: no });\n    const on = req.body?.on === true;\n    if (typeof req.body?.on", "    const on = req.body?.on === true;\n    if (typeof req.body?.on", [DEFAULT2FA], undefined, 'guest switch'],
  ['guests: the switch is not written down', 'src/api/machine/reachRoutes.ts', "    security.record('public.guests_without_second_factor', req.principal?.ownerId, { on });\n", "", [DEFAULT2FA], undefined, 'guest switch'],
  ['guests: accepting an invitation without a factor needs no switch', 'src/api/publicAccess.ts', "!!o.acceptingWebChat && publicConfig().guestsWithoutSecondFactor && ", "!!o.acceptingWebChat && ", [DEFAULT2FA], undefined, 'accepting a web-chat invitation'],
  ['guests: someone with an agent may accept an invitation without a factor', 'src/api/publicAccess.ts', " && !hasOwnerRights(ownerId) && !!store?.ownsNothing(ownerId);", " && !hasOwnerRights(ownerId);", [DEFAULT2FA], undefined, 'accepting a web-chat invitation'],
  ['guests: any session read may skip the factor, not only accepting web chat', 'src/api/publicAccess.ts', "const becomesGuest = !!o.acceptingWebChat && ", "const becomesGuest = ", [DEFAULT2FA], undefined, 'with the switch on'],
  // B1. Owner-rights recovery is refused at the public address.
  ['owner recovery: a reset link for the owner works publicly (form)', 'src/api/signIn/accountsAuth.ts', "    if (ownerRecoveryFromPublic(store, req, account)) return reply.code(403).send({ error: OWNER_RECOVERY_PRIVATE_ONLY, privateOnly: true });\n    const { hash, salt } = await hashPassword(password);", "    const { hash, salt } = await hashPassword(password);", [RECOVERY], undefined, 'reset link for the owner'],
  ['owner recovery: a reset link for the owner opens publicly (page)', 'src/api/signIn/accountsAuth.ts', "    if (ownerRecoveryFromPublic(store, req, account)) return reply.code(403).send({ error: OWNER_RECOVERY_PRIVATE_ONLY, privateOnly: true });\n    // An account that already has a password is being RESET", "    // An account that already has a password is being RESET", [RECOVERY], undefined, 'reset link for the owner'],
  ['owner recovery: the recovery code works publicly', 'src/api/signIn/accountsAuth.ts', "    // Said only to someone who gave the right code (so it tells a stranger nothing), and the code is not spent.\n    if (ownerRecoveryFromPublic(store, req, account)) return reply.code(403).send({ error: OWNER_RECOVERY_PRIVATE_ONLY, privateOnly: true });\n", "", [RECOVERY], undefined, 'recovery code'],
  ['owner recovery: only the account flag counts as owner rights', 'src/api/signIn/accountsAuth.ts', "account.pwHash !== '' && store.isMachineOwner(account.id);", "account.pwHash !== '' && account.hostOwner;", [RECOVERY], undefined, 'reset link for the owner'],
  ['owner recovery: members are refused too', 'src/api/signIn/accountsAuth.ts', "account.pwHash !== '' && store.isMachineOwner(account.id);", "account.pwHash !== '';", [RECOVERY, SF]],
  ['owner recovery: a Telegram link is made for the owner from the internet', 'src/orchestrator/accounts/telegramRecovery.ts', "const code = ownerFromPublic ? undefined : `recovery-${randomBytes(16).toString('base64url')}`;", "const code = `recovery-${randomBytes(16).toString('base64url')}`;", [RECOVERY], undefined, 'Forgot password'],
  ['owner recovery: the owner\'s link is made for the public address', 'src/orchestrator/accounts/telegramRecovery.ts', "const base = ownerRights ? appUrlFor() : linkUrlFor();", "const base = linkUrlFor();", [RECOVERY], undefined, 'Forgot password'],
  // B2. "Forgot password?" asked from the internet.
  ['public recovery: held only to the private interval', 'src/orchestrator/accounts/telegramRecovery.ts', "    if (fromPublic) {\n      if (!publicRecoveryAllowed(asker, key)) return;\n    } else {", "    {", [RECOVERY], undefined, 'held tight'],
  ['public recovery: no hour between asks', 'src/orchestrator/accounts/telegramRecovery.ts', "    if (byName.length && now - byName[byName.length - 1]! < PUBLIC_RECOVERY_EVERY_MS) return false;\n", "", [RECOVERY], undefined, 'a username'],
  ['public recovery: no limit a day', 'src/orchestrator/accounts/telegramRecovery.ts', "    if (byName.length >= PUBLIC_RECOVERY_PER_DAY) return false;\n", "", [RECOVERY], undefined, 'a username'],
  ["recovery: an owner link issued during delivery setup is overwritten", "src/store/accountStore.ts", "this.db.prepare(sql + ' AND claim_code IS ?').run(code, expires, id, expectedCode)", "this.db.prepare(sql).run(code, expires, id)", ["test/accountsService.test.ts"], undefined, "issued during delivery setup"],
  ["recovery: a late refusal erases the owner's new link", "src/orchestrator/accounts/telegramRecovery.ts", "store.setLocalAccountClaim(account.id, before.code, before.expires, code)", "store.setLocalAccountClaim(account.id, before.code, before.expires)", ["test/accountsService.test.ts"], undefined, "failed delivery keeps a newer owner link"],
  ["recovery: a public ask replaces a live self-service link", "src/orchestrator/accounts/telegramRecovery.ts", "const privateRetry = !fromPublic && ", "const privateRetry = ", ["test/accountsService.test.ts"], undefined, "a name may ask once in five minutes"],
  ["recovery: a live self-service link blocks a private retry", "src/orchestrator/accounts/telegramRecovery.ts", "if (!privateRetry && account.claimCode", "if (account.claimCode", ["test/accountsService.test.ts"], undefined, "a name may ask once in five minutes"],
  ['public recovery: a pending link is replaced', 'src/orchestrator/accounts/telegramRecovery.ts', "    if (!privateRetry && account.claimCode && account.claimExpires && Date.parse(account.claimExpires) > Date.now()) return;\n", "", [RECOVERY], undefined, 'pending link'],
  ['public recovery: an expired link counts as pending', 'src/orchestrator/accounts/telegramRecovery.ts', "account.claimExpires && Date.parse(account.claimExpires) > Date.now()) return;", "account.claimExpires) return;", [RECOVERY], undefined, 'held tight'],
  ['public recovery: no ceiling per address', 'src/orchestrator/accounts/telegramRecovery.ts', "    if (!underCeiling(byAddr, 3_600_000, PUBLIC_RECOVERY_PER_ADDRESS, now)) return false;\n", "", [RECOVERY], undefined, 'an address'],
  ['public recovery: no ceiling for everyone together', 'src/orchestrator/accounts/telegramRecovery.ts', "    if (!underCeiling(pr.all, 3_600_000, PUBLIC_RECOVERY_ALL, now)) return false;\n", "", [RECOVERY], undefined, 'an address'],
  ['public recovery: IPv6 addresses are counted singly', 'src/api/signIn/accountsRoutes.ts', "address: () => addressBucket(publicClientAddress(req))", "address: () => publicClientAddress(req)", [RECOVERY], undefined, 'an address'],
  ['public recovery: the public counts lock the private address', 'src/orchestrator/accounts/telegramRecovery.ts', "    const fromPublic = asker.fromPublic;\n    if (fromPublic) {", "    const fromPublic = asker.fromPublic;\n    if (!publicRecoveryAllowed(asker, key)) return;\n    if (fromPublic) {", [RECOVERY], undefined, 'a username'],
  // B3. New-device notices are limited.
  ['notice limits: a notice for every sign-in', 'src/api/publicAccess.ts', "    const soon = pair.last > 0 && now - pair.last < NOTICE_EVERY_MS && now >= pair.last;", "    const soon = false;", [NOTICE_LIMITS]],
  ['notice limits: one account\'s notices silence another\'s', 'src/api/publicAccess.ts', "    const key = `${to}\\n${about}`;", "    const key = to;", [NOTICE_LIMITS], undefined, 'ten minutes'],
  ['notice limits: the next notice does not say how many were left out', 'src/api/publicAccess.ts', "      const text = limit.suppressed ? ", "      const text = false ? ", [NOTICE_LIMITS], undefined, 'ten minutes'],
  ['notice limits: no ceiling a day per person', 'src/api/publicAccess.ts', "mine >= NOTICE_DAILY_PER_PERSON || ", "", [NOTICE_LIMITS], undefined, 'ceiling a day'],
  ['notice limits: no ceiling a day overall', 'src/api/publicAccess.ts', " || noticeDay.all >= NOTICE_DAILY_ALL", "", [NOTICE_LIMITS], undefined, 'ceiling a day'],
  ['notice limits: the ceiling never starts again', 'src/api/publicAccess.ts', "    if (day !== noticeDay.day) { noticeDay.day = day; noticeDay.all = 0; noticeDay.per.clear(); }\n", "", [NOTICE_LIMITS], undefined, 'ceiling a day'],
  ['notice limits: a held-back notice is still sent on Telegram', 'src/api/publicAccess.ts', "'public.notice_suppressed'); return; }", "'public.notice_suppressed'); void probes.telegram(to, said).catch(() => false); return; }", [NOTICE_LIMITS], undefined, 'ten minutes'],
  // B4. A crash while switching.
  ['crash: a marker read denial counts as an absent marker', 'src/ops/publicIntent.ts', "    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;", "    return undefined;", ['test/start.test.ts'], undefined, 'pending switch read is denied'],
  ['crash: startup advances while a prerequisite is pending', 'src/util/startPhases.ts', 'if (pending) await pending;', 'if (pending) await Promise.resolve();', ['test/startPhases.test.ts'], undefined, 'awaits each prerequisite'],
  ['crash: startup releases the switch before rollback settles', 'src/api/bootListeners.ts', "run: () => recoverPublicSwitch().then(() => releaseRequests())", "run: () => { void recoverPublicSwitch(); releaseRequests(); }", ['test/start.test.ts'], undefined, 'finishes rollback'],
  ['crash: startup changes Funnel before binding the private port', 'src/api/bootListeners.ts', "name: 'public-switch', needs: ['private-port']", "name: 'public-switch', needs: []", ['test/start.test.ts'], undefined, 'private port is in use'],
  ['crash: a private switch request skips startup recovery', 'src/api/bootListeners.ts', "        await publicSwitchReady;\n", "", ['test/start.test.ts'], undefined, 'finishes rollback'],
  ['crash: a failed startup recovery opens the public listener', 'src/api/bootListeners.ts', "if (!recoveryFailed && publicAccess.config().on)", "if (publicAccess.config().on)", ['test/start.test.ts'], undefined, 'pending switch read is denied'],
  ['crash: a healthy restart leaves the public listener closed', 'src/api/bootListeners.ts', "    let recoveryFailed = false;", "    let recoveryFailed = true;", ['test/start.test.ts'], undefined, 'healthy restart'],
  ['crash: "on" writes no note first', 'src/api/machine/reachRoutes.ts', "      try { writePublicIntent(note, envPath()); }", "      try { void 0; }", [CRASH], undefined, 'writes its note'],
  ['crash: the note is written after Funnel is on', 'src/api/machine/reachRoutes.ts', "      const fun = await funnelOn(cfg.port, cfg.funnelPort, mainPort(), proxyPort(), () => writePublicIntent(cfg, envPath(), note));", "      clearPublicIntent(envPath());\n      const fun = await funnelOn(cfg.port, cfg.funnelPort, mainPort(), proxyPort());\n      writePublicIntent(cfg, envPath());", [CRASH], undefined, 'writes its note'],
  ['crash: the note is never removed', 'src/api/machine/reachRoutes.ts', "      clearPublicIntent(envPath(), cfg);\n", "", [CRASH], undefined, 'writes its note'],
  ['crash: a failed "on" leaves its note', 'src/api/machine/reachRoutes.ts', "      try { clearPublicIntent(envPath(), expected); }", "      try { /* kept */ }", [CRASH, REACH]],
  ['crash: the start ignores the note', 'src/api/machine/reachRoutes.ts', "    if (intent || record || unkept || recheck) {\n      const held = switching.enter();", "    if (false) {\n      const held = switching.enter();", [CRASH], undefined, 'died'],
  ['crash: a look while a switch is under way takes its note back', 'src/api/machine/reachRoutes.ts', "    if (switching.has()) return {};", "    if (false) return {};", [CRASH], undefined, 'a look takes nothing back'],
  ['switch: a second switch while one is under way is not refused', 'src/api/machine/reachRoutes.ts', "    const held = switching.tryEnter();\n    if (!held) return reply.code(409).send({ error: 'Public access is being switched right now.' });\n    let switchStarted", "    const held = switching.enter();\n    if (!held) return reply.code(409).send({ error: 'Public access is being switched right now.' });\n    let switchStarted", [CRASH], undefined, 'a look takes nothing back'],
  ['switch: an "off" keeps the switch held after it', 'src/api/machine/reachRoutes.ts', "      return { on: false, serving: false, ...out, ...(out.warning ? { error: out.warning } : {}) };\n    } finally {\n      held();", "      return { on: false, serving: false, ...out, ...(out.warning ? { error: out.warning } : {}) };\n    } finally {\n", [CRASH], undefined, 'after an "off"'],
  ['switch: a switch while a look takes back one that died is not refused', 'src/api/machine/reachRoutes.ts', "      const held = switching.enter();", "      const held = () => {};", [CRASH], undefined, 'recovery never undoes'],
  ['crash: the recovery leaves Funnel\'s entry', 'src/api/machine/reachRoutes.ts', "        const left = await undo(intent, answering, bindings, tally);", "        const left = {};", [CRASH], undefined, 'died after Funnel'],
  ['crash: the recovery leaves the setting', 'src/api/machine/reachRoutes.ts', "        const wrote = await unsetEnvVar(envPath(), key);", "        const wrote = { ok: true };", [CRASH, REACH], undefined, 'died after the setting|undoes all of it'],
  ["crash: recovery ignores recorded targets", "src/api/machine/reachRoutes.ts", "const targets: CleanupTarget[] = saved ? switchTargets(saved) : [];", "const targets: CleanupTarget[] = [];", ["test/start.test.ts"], undefined, "single changed port"],
  ['crash: the note goes even when Tailscale kept its entry', 'src/api/machine/reachRoutes.ts', "    if (!issue.warning) {\n      try { clearPublicIntent", "    if (true) {\n      try { clearPublicIntent", [CRASH], undefined, 'will not let go'],
  ['crash: a step that throws leaves Funnel on', 'src/api/machine/reachRoutes.ts', "const left = switchStarted ? await rollback() : {};", "const left = {};", [CRASH], undefined, 'throws'],
  ['crash: a leftover Funnel entry is not removed', 'src/api/machine/reachRoutes.ts', "if (!st.readable || !st.entries.some((e) => targetsPort(e, cfg.port))) { foreignOnly = undefined; return {}; }", "if (true) { foreignOnly = undefined; return {}; }", [CRASH], undefined, 'pointing at the public port'],
  ['crash: the leftover check removes a live public address', 'src/api/machine/reachRoutes.ts', "    if (cfg.on || inTests) return {};", "    if (inTests) return {};", [CRASH], undefined, 'pointing at the public port'],
  ['crash: looking (reach status) does not check for leftovers', 'src/api/machine/reachRoutes.ts', "    const recovered = await recover('status', answering);", "    const recovered = {} as PublicRecovery;", [CRASH], undefined, 'pointing at the public port'],
  ['crash: a leftover removed is not on the record', 'src/api/machine/reachRoutes.ts', "        try { security.record('public.funnel_leftover', undefined, { when, port: cfg.port, removed: tally.removed > 0 }); } catch { /* best effort */ }\n", "", [CRASH], undefined, 'pointing at the public port'],
  ['crash: a recovery is not on the record', 'src/api/machine/reachRoutes.ts', "        try { security.record('public.recovered', undefined,", "        try { void ({ when } &&", [CRASH], undefined, 'died after the note'],
  // A leftover goes only where it lands on the public listener; another service at Hatchabot's HTTPS port stays (HB-1723).
  ['crash: the leftover check removes another service at Hatchabot\'s HTTPS port', 'src/api/machine/reachRoutes.ts', "      const left = await removeFunnel(cfg, { onlyTargeting: true, bindings: [publicFor(cfg.port)] }, tally);", "      const left = await removeFunnel(cfg, { bindings: [publicFor(cfg.port)] }, tally);", [CRASH], undefined, 'leftover check leaves an unidentified sibling'],
  ['crash: a note is never stale', 'src/ops/publicIntent.ts', "  return !Number.isFinite(at) || now - at > PUBLIC_INTENT_STALE_MS || at > now + 60_000;", "  return false;", [CRASH], undefined, 'doctor'],
  ['crash: an unreadable note is no note', 'src/ops/publicIntent.ts', "  throw Object.assign(new Error('Invalid switch note'), { code: 'EINVAL' });", "  return undefined;", ['test/publicIntent.test.ts'], undefined, 'rejects unreadable'],
  ["cleanup: ordinary HTTP skips the hold", "src/api/publicStartup.ts", "  holdHttp(primary);", "", ["test/publicStartup.test.ts"], undefined, "retires connections"],
  ["cleanup: additional localhost binding skips recovery", "src/api/publicStartup.ts", " holdHttp(server);", " void server;", ["test/publicStartup.test.ts"], undefined, "retires connections"],
  ["cleanup: a held request reports success at the deadline", "src/api/publicStartup.ts", "res.writeHead(503,", "res.writeHead(200,", ["test/publicStartup.test.ts"], undefined, "retires connections"],
  ['cleanup: no note blocks ordinary traffic', 'src/api/bootListeners.ts', "pending => { if (!pending) releaseRequests(true); }", "() => {}", ['test/start.test.ts'], undefined, 'no note allows ordinary'],
  ['cleanup: HTTP dispatch is restored while early connections remain', 'src/api/publicStartup.ts', "if (holding || accepted.size) return;", "if (holding) return;", ['test/publicStartup.test.ts'], undefined, 'retires connections'],
  ['cleanup: idle connections forget when they were accepted', 'src/api/publicStartup.ts', "if (!holding && !accepted.has(peer(socket)))", "if (!holding)", ['test/publicStartup.test.ts'], undefined, 'retires connections'],
  ['cleanup: held upgrades dispatch privately', 'src/api/publicStartup.ts', "  primary.on('upgrade', guarded);", "  for (const fn of upgrades) primary.on('upgrade', fn);", ['test/publicStartup.test.ts'], undefined, 'retires a paused'],
  ["cleanup: held upgrade socket errors escape recovery", "src/api/publicStartup.ts", "    socket.on('error', onError);", "", ["test/publicStartup.test.ts"], undefined, "held upgrade socket errors"],
  // A TLSSocket is not the TCP socket that was accepted: only its endpoints say it is the same connection (HB-1707).
  ['cleanup: a connection accepted before recovery is known by its socket, so its TLS handshake after recovery reaches the private side', 'src/api/publicStartup.ts', "  const peer = (s: Socket) => JSON.stringify([s.localAddress, s.localPort, s.remoteAddress, s.remotePort]);", "  const peer = (s: Socket) => s as unknown as string;", ['test/publicStartup.test.ts']],
  ["cleanup: pending recovery replays accepted connections", "src/api/publicStartup.ts", "    settle(noNote);", "    settle(true);", ["test/publicStartup.test.ts"], undefined, "retires a paused"],
  ["cleanup: the journal omits the new target before removal", "src/api/machine/reachRoutes.ts", "{ ...marked(targets[0]!), additionalTargets: targets.slice(1).map(marked), ...(untouched || neverHanded ? { beforeFunnel: true } : {}), ...(neverHanded ? { verifyPrivate: true } : {}) }", "saved ?? today", ["test/start.test.ts"], undefined, "a failed target"],
  ["cleanup: the retry forgets the failed target", "src/api/machine/reachRoutes.ts", "writePublicIntent({ ...first!, additionalTargets, ...flag }, envPath(), expected)", "writePublicIntent({ port: saved.port, funnelPort: saved.funnelPort }, envPath(), expected)", ["test/start.test.ts"], undefined, "a failed target"],
  ["cleanup: invalid additional targets are readable", "src/ops/publicIntent.ts", "Array.isArray(additional) && additional.every(validPorts)", "Array.isArray(additional)", ["test/publicIntent.test.ts"], undefined, "rejects unreadable"],
  ["cleanup: the note follows a symlink", "src/ops/publicIntent.ts", " | flags.O_NOFOLLOW", "", ["test/publicIntent.test.ts"], undefined, "dangling symlink"],
  ["cleanup: the note can block on open", "src/ops/publicIntent.ts", " | flags.O_NONBLOCK", "", ["test/publicIntent.test.ts"], undefined, "opens the note nonblocking"],
  ["cleanup: the note accepts a special file", "src/ops/publicIntent.ts", "if (!fstatSync(fd).isFile()) throw", "if (false) throw", ["test/publicIntent.test.ts"], undefined, "opens the note nonblocking"],
  ["cleanup: the On record follows note removal", "src/api/machine/reachRoutes.ts", "      security.record('public.on', req.principal?.ownerId, { url: fun.url, provider: 'funnel' });\n      deps.trace('public.on', { url: fun.url });\n      clearPublicIntent(envPath(), cfg);\n", "      clearPublicIntent(envPath(), cfg);\n      security.record('public.on', req.principal?.ownerId, { url: fun.url, provider: 'funnel' });\n      deps.trace('public.on', { url: fun.url });\n", [REACH], undefined, "record write"],
  ["cleanup: Off races startup listener synchronization", "src/api/bootListeners.ts", "run: openSavedPublicListener", "run: () => { void openSavedPublicListener(); }", ["test/start.test.ts"], undefined, "controlled bind"],
  // A target "on" never handed to Funnel is never taken from it: whatever publishes that HTTPS port is someone else's (HB-1707).
  ["cleanup: a switch that never reached Funnel claims an unidentified publication", "src/api/machine/reachRoutes.ts", "const flagged = !!untouched && same(target, untouched);", "const flagged = false;", [REACH], undefined, "unidentifiable published entry"],
  // ...but what lands on the public listener is always taken back, and only that (HB-1707 review 1, finding 1).
  ["cleanup: a target never handed to Funnel is skipped, so a forward to the public listener stays", "src/api/machine/reachRoutes.ts", "      const options = flagged || verified ?", "      if (flagged) continue;\n      const options = verified ?", [REACH], undefined, "never handed to Funnel"],
  ["cleanup: web removal drops the exact mount and turns off the port", "src/ops/tailnet.ts", ", `--set-path=${mount}`, 'off'", ", 'off'", [REACH], undefined, "removes each matching mount"],
  // Only a handler that is Hatchabot's, or that nobody answers behind, is removed (HB-1862, design S99).
  ["cleanup: removes a handler nobody can tell is Hatchabot's", "src/ops/tailnet.ts", "      if (verdict !== 'mine' && verdict !== 'nobody' && !madeHere) continue;\n", "", [REACH], undefined, "localhost cannot be told"],
  ["cleanup: the next mount is taken from the stale initial listing", "src/ops/tailnet.ts", "const e = current.entries.find(entry =>", "const e = before.entries.find(entry =>", [REACH], undefined, "checks the next mount again"],
  ["cleanup: an unknown upstream with the same port is treated as local", "src/ops/tailnet.ts", "    if (!at) return 'unknown';", "    if (!at) return 'mine';", [REACH], undefined, "upstream host is unknown"],
  ["cleanup: a foreground forward selects a background mount", "src/ops/tailnet.ts", "!!node?.dns && !e.foreground", "!!node?.dns", [REACH], undefined, "node command cannot address"],
  ["cleanup: another DNS name selects a mount on the current node", "src/ops/tailnet.ts", "e.hostPort === `${node.dns}:${e.port}`", "true", [REACH], undefined, "node command cannot address"],
  ["cleanup: rollback ignores a private forward on the recorded HTTPS port", "src/api/machine/reachRoutes.ts", "privatePorts: binds.map(b => b.port)", "privatePorts: []", [REACH], undefined, "takes back a private forward"],
  ["cleanup: Off checks private reachability only on its configured Funnel port", "src/api/machine/reachRoutes.ts", "status.entries.some(e => mayReachPrivateListener(e, binds))", "status.entries.some(e => e.port === api.config().funnelPort && mayReachPrivateListener(e, binds))", [REACH], undefined, "private publication on another port"],
  ["cleanup: a failed proxy bind still claims its address", "src/api/machine/reachRoutes.ts", "address: '127.0.0.1', ...(proxyBound ? {} : { unconfirmed: true }) }", "address: '127.0.0.1' }", [REACH], undefined, "occupying the failed proxy binding"],
  // Whose a Funnel forward is (HB-1862, HB-2047, design S99-a): Hatchabot's only while this process holds the listener, or nobody answers there.
  ["ownership: the probe's answer is ignored", "src/ops/tailnet.ts", "return answer === 'refused' ? 'nobody' : answer === 'answered' ? 'foreign' : 'unknown';", "return 'nobody';", [REACH], undefined, "failed On leaves the other program"],
  ["ownership: funnelOff's default public listener is confirmed by its address", "src/ops/tailnet.ts", "const publicListener = { port: localPort, address: '127.0.0.1', unconfirmed: true };", "const publicListener = { port: localPort, address: '127.0.0.1' };", ["test/probeListener.test.ts"], undefined, "no probe handed in"],
  ["ownership: a public listener this process does not hold is Hatchabot's", "src/api/machine/reachRoutes.ts", "return { port, address: '127.0.0.1', ...(bound?.port === port && bound.address === '127.0.0.1' ? {} : { unconfirmed: true }) };", "return { port, address: '127.0.0.1' };", [REACH], undefined, "failed On leaves the other program"],
  ["ownership: another program's forward is counted as left", "src/ops/tailnet.ts", "{ alone.add(key(e, mount)); foreign.push(ref); }", "{ foreign.push(ref); }", [REACH], undefined, "failed On leaves the other program"],
  ["ownership: a leftover look records a removal when nothing was removed", "src/api/machine/reachRoutes.ts", "      if (left.warning || tally.removed) {", "      if (true) {", [REACH], undefined, "failed On leaves the other program"],
  ["ownership: Hatchabot's own forward of a target it handed to Funnel is left when another program answers there", "src/ops/tailnet.ts", "const madeHere = verdict === 'foreign' && handedToFunnel && e.port === funnelPort && mount === '/' && upstream === `http://127.0.0.1:${localPort}`;", "const madeHere = false;", [REACH], undefined, "test 11"],
  ["ownership: another program's / at Hatchabot's HTTPS port is removed with no evidence of an On", "src/ops/tailnet.ts", "const madeHere = verdict === 'foreign' && handedToFunnel && e.port", "const madeHere = verdict === 'foreign' && e.port", [REACH], undefined, "access off and no note"],
  ["ownership: Hatchabot's own forward that reached another program is removed without saying so", "src/ops/tailnet.ts", "        if (madeHere) reachedOther.push(ref);\n", "", [REACH], undefined, "test 11"],
  ["ownership: Hatchabot's own held listener is sent to the probe", "src/ops/tailnet.ts", "    if (local(target)) return 'mine';\n", "    if (false) return 'mine';\n", [REACH], undefined, "is the same address"],
  ["ownership: a public listener this process holds is unconfirmed", "src/api/machine/reachRoutes.ts", "...(bound?.port === port && bound.address === '127.0.0.1' ? {} : { unconfirmed: true }) };", "unconfirmed: true };", [REACH], undefined, "is the same address"],
  ["cleanup: a never-handed journal forgets the private check", "src/api/machine/reachRoutes.ts", ", ...(neverHanded ? { verifyPrivate: true } : {}) };", " };", ["test/start.test.ts"], undefined, "dies after its journal"],
  ["ownership: a Funnel handler on 443 to the listener for tailscale serve is removed", "src/ops/tailnet.ts", "      if (servesTailnet(e.port, upstream)) continue;\n", "", [REACH], undefined, "listener for tailscale serve stays pending"],
  ["ownership: On binds beside a program at the public port", "src/api/machine/reachRoutes.ts", "if (api.publicBinding()?.port !== cfg.port && await probe('127.0.0.1', cfg.port).catch(() => 'unknown') === 'answered') {", "if (false) {", [REACH], undefined, "refuses before its note"],
  ["ownership: the probe connects under a test runner", "src/ops/tailnet.ts", "underTestRunner() ? Promise.resolve('unknown') : connectListener(ip, port);", "connectListener(ip, port);", ["test/probeListener.test.ts"], undefined, "never connects"],
  ["ownership: a held-Off start's final check counts the public port's forward again", "src/api/machine/reachRoutes.ts", "if (!final.readable || final.entries.some(e => mayReachPrivateListener(e, listeners))) {", "if (!final.readable || final.entries.some(e => mayReachPrivateListener(e, own ? [...listeners, own] : listeners))) {", ["test/start.test.ts", REACH], undefined, "another program on the public port|cannot tell whose the public port"],
  ["ownership: a held-Off start leaves another program's forward at a private port", "src/api/machine/reachRoutes.ts", "bindings: listeners.filter(b => b.port === port), privateTarget: true,", "bindings: listeners.filter(b => b.port === port),", ["test/start.test.ts"], undefined, "another program on the proxy port"],
  ["ownership: an unbound management door is Hatchabot's by its configured address", "src/api/machine/reachRoutes.ts", "address: readSetting('HATCHABOT_OPS_BIND'), unconfirmed: true }", "address: readSetting('HATCHABOT_OPS_BIND') }", ["test/start.test.ts"], undefined, "another program on the ops port"],
  ["ownership: no tailscale command reads as an unreadable Funnel status", "src/ops/tailnet.ts", "  if (found.absent) return { readable: true, entries: [] };", "  if (found.absent) return { readable: false, entries: [] };", [REACH], undefined, "no tailscale command"],
  ["ownership: Off with no tailscale command leaves its cleanup pending", "src/ops/tailnet.ts", "  if (found.absent) return { ok: true, removed: [], foreign: [] };", "  if (found.absent) return { ok: false, command: retry, error: 'fixture: absent' };", [REACH], undefined, "no tailscale command"],
  ["ownership: a removal Tailscale refused is counted as removed", "src/ops/tailnet.ts", "      if ((mount === undefined ? remaining?.tcpForward : remaining?.handlers[mount]?.Proxy) !== target) {\n        removed.push(ref);", "      {\n        removed.push(ref);", [REACH], undefined, "removal Tailscale refuses is not recorded"],
  ["ownership: a tailscale command that is there and fails reads as no Tailscale", "src/ops/tailnet.ts", "    if (!r.missing) missing = false;\n", "", ["test/tailscaleLookup.test.ts"], undefined, "is there and fails"],
  ["ownership: a named tailscale command that is not there reads as no Tailscale", "src/ops/tailnet.ts", "if (named) return (await answersVersion(named)).ok ? { bin: named } : {};", "if (named) return (await answersVersion(named)).ok ? { bin: named } : { absent: true };", ["test/tailscaleLookup.test.ts"], undefined, "never \"no Tailscale\""],
  ["ownership: a tailscaled socket, state folder or Mac app is not counted", "src/ops/tailnet.ts", "  return missing && !traces ? { absent: true } : {};", "  return missing ? { absent: true } : {};", ["test/tailscaleLookup.test.ts"], undefined, "cannot tell, so nothing reads as empty"],
  ["ownership: any failed connect means nobody listens", "src/ops/tailnet.ts", "done(err.code === 'ECONNREFUSED' ? 'refused' : 'unknown')", "done('refused')", ["test/probeListener.test.ts"], undefined, "only a refused connect"],
  ["ownership: an address of another machine is probed", "src/ops/tailnet.ts", "if (!ip || port === undefined || !onThisMachine(ip)) return undefined;", "if (!ip || port === undefined) return undefined;", ["test/probeListener.test.ts"], undefined, "another machine is never probed"],
  ["ownership: an IPv4-mapped address is not the bound address", "src/ops/tailnet.ts", "  const host = plainIp(named);\n  return bindings.some(", "  const host = named;\n  return bindings.some(", [REACH], undefined, "is the same address"],
  ["ownership: a forward to a private listener is left as another program's", "src/ops/tailnet.ts", "if (!privateTarget && targetMatchesPort(upstream, localPort)) { alone.add", "if (!privateTarget) { alone.add", [REACH], undefined, "occupying the failed proxy binding"],
  ["ownership: a held-Off start drops the warning for a public forward it cannot tell", "src/api/machine/reachRoutes.ts", "          ...(publicLeft.warning ? { warning: publicLeft.warning, command: publicLeft.command, funnelError: publicLeft.funnelError } : {}) };", "          };", [REACH], undefined, "cannot tell whose the public port"],
  ["ownership: Off hands every target to Funnel", "src/api/machine/reachRoutes.ts", "servePort: servePort(startup), handedToFunnel: handed(target) };", "servePort: servePort(startup), handedToFunnel: true };", [REACH], undefined, "access off and no note"],
  ["ownership: a target never handed to Funnel is journaled as handed", "src/api/machine/reachRoutes.ts", "...(untouched || neverHanded ? { beforeFunnel: true } : {}), ...(neverHanded", "...(untouched ? { beforeFunnel: true } : {}), ...(neverHanded", [REACH], undefined, "journaled as never handed"],
  ["ownership: a look remembers another program's forward after it has gone", "src/api/machine/reachRoutes.ts", "if (foreignOnly?.listing === listing && await probe('127.0.0.1', cfg.port).catch(() => 'unknown') === 'answered') return", "if (foreignOnly?.listing === listing) return", [REACH], undefined, "once that program has gone"],
  ["cleanup: only one Fastify binding is checked", "src/api/machine/reachRoutes.ts", "main.length ? main :", "main.length ? main.slice(-1) :", [REACH], undefined, "both main addresses"],
  ["cleanup: the management listener uses its configured port after binding", "src/api/machine/reachRoutes.ts", "opsBinding?.() ?? ", "", [REACH], undefined, "assigned main and management"],
  ["cleanup: a cached node identity removes a renamed node's mount", "src/ops/tailnet.ts", "      node = await identity();", "      node ??= await identity();", [REACH], undefined, "checks the next mount again"],
  ["cleanup: a surviving handler loses its explicit TCP listener", "src/ops/tailnet.ts", " || (e.hasTcpListener && !remaining.hasTcpListener)", "", [REACH], undefined, "lost TCP"],
  ["cleanup: insists every service at the recorded HTTPS port is gone", "src/ops/tailnet.ts", "!onlyTargeting && e.port === funnelPort && !e.targets.length", "!onlyTargeting && e.port === funnelPort", [REACH], undefined, "removes each matching mount"],
  // The listener for tailscale serve is held while a Funnel listing that was read shows a forward to it (HB-1861, design S99 §3, the owner's D1).
  ["held: a request waiting at its lookup when the hold begins reaches the app", 'src/api/proxyListener.ts', "      if (holding.has()) { refuse(res); return; }\n      // \"Cannot tell\"", "      // \"Cannot tell\"", [PROXY], undefined, 'waiting at its lookup'],
  ["held: an upgrade through the held listener is not refused", 'src/api/proxyListener.ts', "    if (holding.has()) { socket.end('HTTP/1.1 503 Service Unavailable\\r\\nConnection: close\\r\\nContent-Length: 0\\r\\n\\r\\n'); return; }\n", "", [PROXY], undefined, 'an upgrade is refused'],
  ["held: the connections open when the hold begins stay open", 'src/api/proxyListener.ts', "      for (const socket of sockets) if (socket !== answering) socket.destroy();\n", "", [PROXY], undefined, 'an upgrade is refused'],
  ["held: the switch's own answer is cut with the rest", 'src/api/proxyListener.ts', "if (socket !== answering) socket.destroy();", "socket.destroy();", [PROXY], undefined, 'keeps its answer'],
  ["held: let go, it stays held", 'src/api/proxyListener.ts', "      if (!holding.has()) return;\n      holding.clear();\n      delete mine.held;", "      if (!holding.has()) return;\n      delete mine.held;", [PROXY], undefined, 'serves again'],
  ["held: a listener that closed stays the one held", 'src/api/proxyListener.ts', "    if (gate === control) gate = undefined;\n", "", [PROXY], undefined, 'opens unheld'],
  ["held: a connection made while held is looked up (a flood through Funnel costs a read each)", 'src/api/proxyListener.ts', "    if (holding.has()) return;\n    const d: Decision", "    const d: Decision", [PROXY], undefined, 'is not looked up'],
  ["held: a connection made while held, still open when it is let go, stays unbelieved", 'src/api/proxyListener.ts', "      for (const socket of sockets) if (!decided.has(socket)) socket.destroy();\n", "", [PROXY], undefined, 'is not looked up'],
  ["held: the listener's state does not say it is held", 'src/api/proxyListener.ts', "      mine.held = true;\n", "", [PROXY], undefined, 'serves again'],
  ["held: any handler at the listener's port holds it ([::1], 127.0.0.2, a LAN address: against D1)", 'src/api/proxyListener.ts', "  entries.flatMap(e => handlersTo(e, to.port).filter(h => mayReachPrivateListener({ ...e, targets: [h.target] }, [to])));", "  entries.flatMap(e => handlersTo(e, to.port));", [REACH], undefined, 'Off, and the doctor'],
  ["held: only 127.0.0.1 holds it (localhost, 0.0.0.0, ::ffff:127.0.0.1 served to the internet)", 'src/api/proxyListener.ts', "  entries.flatMap(e => handlersTo(e, to.port).filter(h => mayReachPrivateListener({ ...e, targets: [h.target] }, [to])));", "  entries.flatMap(e => handlersTo(e, to.port).filter(h => h.target.includes('127.0.0.1:')));", [REACH], undefined, 'Off, and the doctor'],
  ["held: a held forward on 443 loses the command that puts serve back", 'src/api/machine/reachRoutes.ts', "handlers.some(h => h.port === 443) && port ?", "false && port ?", [REACH], undefined, 'review 1 #5'],
  ["start: a start refused for a private forward tells to run hatchabot reach off", 'src/api/machine/reachRoutes.ts', "      if (privateLeft && !issue.warning) issue = startup\n        ?", "      if (privateLeft && !issue.warning) issue = false\n        ?", [REACH], undefined, 'review 1, #6'],
  ["start: a start refused because Tailscale did not answer tells to run hatchabot reach off", 'src/api/machine/reachRoutes.ts', "    if (startup && privateLeft && !forwards.readable) issue = {", "    if (false) issue = {", [REACH], undefined, 'review 1, #6'],
  ["start: a start refused after a failed step tells to run hatchabot reach off, which needs the service", 'src/api/machine/reachRoutes.ts', "{ ...(startup ? refusedStart(issue) : issue), ...tallied(tally), blockPrivate: true }", "{ ...issue, ...tallied(tally), blockPrivate: true }", [REACH], undefined, 'release review B of wave 13, #2'],
  ["start: a start refused with a cleanup record it cannot read does not name the private check", 'src/api/machine/reachRoutes.ts', "            if (forwards.left) return { ...refusedStart(unreadable),", "            if (forwards.left) return { ...unreadable, blockPrivate: true }; if (forwards.left) return { ...refusedStart(unreadable),", [REACH], undefined, 'release review B of wave 13, #2'],
  ["start: a refused start replaces a removal's own command with hatchabot reach off", 'src/api/machine/reachRoutes.ts', "(startup ? funnelIssue.warning : funnelIssue.warning?.replace(", "(false ? funnelIssue.warning : funnelIssue.warning?.replace(", [REACH], undefined, 'release review B of wave 13, #2'],
  ["held: with a note or record it cannot read, the held words send the owner to a look", 'src/api/machine/reachRoutes.ts', "heldWords(heldNow, !(note && !('port' in note)) && !(record && !Array.isArray(record)))", "heldWords(heldNow, true)", [REACH], undefined, 'release review B of wave 13, #3'],
  ["held: a pass that finds a forward to the listener for tailscale serve does not hold it", 'src/api/machine/reachRoutes.ts', "      if (forwards.toProxy.length) { holdProxy(answering); heldNow = forwards.toProxy; }", "      if (false) { holdProxy(answering); heldNow = forwards.toProxy; }", [REACH], undefined, 'test 13'],
  ["held: the switch's own request through it loses its answer", 'src/api/machine/reachRoutes.ts', "holdProxy(answering); heldNow", "holdProxy(); heldNow", [REACH], undefined, 'test 13'],
  ["held: a listing that cannot be read lets it go", 'src/api/machine/reachRoutes.ts', "      else if (forwards.readable) releaseProxy();", "      else releaseProxy();", [REACH], undefined, 'removed by hand'],
  ["held: a pass whose listing shows none leaves it held", 'src/api/machine/reachRoutes.ts', "      else if (forwards.readable) releaseProxy();", "      else if (false) releaseProxy();", [REACH], undefined, 'removed by hand'],
  ["held: a successful On leaves it held", 'src/api/machine/reachRoutes.ts', "      releaseProxy();\n      const status = await statusBody({ evaluated: true });", "      const status = await statusBody({ evaluated: true });", [REACH], undefined, 'a successful On lets it through'],
  ["held: a look made through it loses its answer", 'src/api/machine/reachRoutes.ts', "    const answering = isPublic(req) || viaProxy(req) ? req.raw.socket : undefined;\n    if (answering) reply.header('connection', 'close');\n    const recovered", "    const answering = isPublic(req) ? req.raw.socket : undefined;\n    if (answering) reply.header('connection', 'close');\n    const recovered", [REACH], undefined, 'look made through it'],
  ["held: an Off made through it loses its answer", 'src/api/machine/reachRoutes.ts', "      const answering = isPublic(req) || viaProxy(req) ? req.raw.socket : undefined;", "      const answering = isPublic(req) ? req.raw.socket : undefined;", [REACH], undefined, 'test 13'],
  ["held: an On made through it loses its answer", 'src/api/machine/reachRoutes.ts', "    const answering = viaProxy(req) ? req.raw.socket : undefined;\n    const rollback", "    const answering = undefined;\n    const rollback", [REACH], undefined, 'test 17'],
  ["held: an On's rollback before Funnel skips the private check (the old exemption)", 'src/api/machine/reachRoutes.ts', "    if (!privateLeft) {\n      privateLeft = forwards.left;", "    if ((!untouched || saved?.verifyPrivate || record) && !privateLeft) {\n      privateLeft = forwards.left;", [REACH], undefined, 'test 17|beforeFunnel'],
  // The check a start makes for a private forward, kept by the mark when neither the note nor the record could (S40 review 2, #1; design S99 §3.6).
  ["recheck: nothing keeps a private check the note and record refused", 'src/api/machine/reachRoutes.ts', "    recheck = privateLeft && !privateNoted && !kept && !record;", "    recheck = false;", ['test/start.test.ts'], undefined, 'HB-1861'],
  ["recheck: the mark is written after the listener is held", 'src/api/machine/reachRoutes.ts', "    if (recheck && offMark && !markWritten && !inherited?.length) markWritten = markUnkeptOff(offMark);\n", "", ['test/start.test.ts'], undefined, 'HB-1861'],
  ["recheck: a look does not look again for a check only the mark kept", 'src/api/machine/reachRoutes.ts', "    if (intent || record || unkept || recheck) {\n      const held = switching.enter();", "    if (intent || record || unkept) {\n      const held = switching.enter();", [REACH], undefined, 'only the mark could keep, and lets it through'],
  ["recheck: a successful On keeps a check it made needless", 'src/api/machine/reachRoutes.ts', "    recheck = false;\n    privateUnkept = [];\n  };", "    privateUnkept = [];\n  };", [REACH], undefined, 'a successful On lets it through'],
  ["recheck: Off does not say that nothing kept the check", 'src/api/machine/reachRoutes.ts', "    const recheckLost = recheck && !markWritten && !inherited?.length;", "    const recheckLost = false;", [REACH], undefined, 'not even the mark'],
  ["recheck: a note rewritten to keep the check does not count, and a needless mark holds Off", 'src/api/machine/reachRoutes.ts', "envPath(), expected); privateNoted ||= privateLeft; }", "envPath(), expected); }", [REACH], undefined, 'review 1, #8a'],
  ["recheck: the stop does not log a check nothing could keep", 'src/api/machine/reachRoutes.ts', "    if (recheck && !markWritten && !inherited?.length) {\n      app.log.error(", "    if (false) {\n      app.log.error(", ['test/start.test.ts'], undefined, 'stop logs the forward'],
  ["recheck: a held-Off start lets go of its marks with a public-port forward left to judge", 'src/api/machine/reachRoutes.ts', "if (inherited?.length && !markIssue && !publicLeft.warning) {", "if (inherited?.length && !markIssue) {", [REACH], undefined, 'cannot tell whose the public port'],
  ["recheck: a held-Off start keeps marks that hold nothing", 'src/api/machine/reachRoutes.ts', "          try { await verifyPublicSettingsOff(envPath()); clearUnkeptOffMarks(inherited); inherited = []; }", "          try { await verifyPublicSettingsOff(envPath()); }", ['test/start.test.ts'], undefined, 'lets go of the marks only when off'],
  ["recheck: a held-Off start lets go of its marks with the saved settings on", 'src/api/machine/reachRoutes.ts', "          try { await verifyPublicSettingsOff(envPath()); clearUnkeptOffMarks(inherited); inherited = []; }", "          try { clearUnkeptOffMarks(inherited); inherited = []; }", ['test/start.test.ts'], undefined, 'lets go of the marks only when off'],
  ["doctor: the listener for tailscale serve is said to be held with no switch pending", 'src/doctor.ts', "commands: [...new Set(toServe.map(handlerOffCommand))], held: passPending,", "commands: [...new Set(toServe.map(handlerOffCommand))], held: true,", [REACH], undefined, 'test 20'],
  ["doctor: a predecessor's mark alone is said to hold the listener for tailscale serve", 'src/doctor.ts', "  let passPending = !!offHeld;", "  let passPending = !!offHeld || !!offUnkept;", [REACH], undefined, 'test 20'],
  ["doctor: another private forward's advice replaces that listener's own command", 'src/doctor.ts', "    const advice = proxy?.advice;", "    const advice = proxy?.advice ?? p.privateFunnelAdvice;", [REACH], undefined, 'test 20'],
  ["doctor: a forward to that listener on 443 loses the command that puts serve back", 'src/doctor.ts', "...(toServe.some(h => h.port === 443) ? { serveRestore:", "...(false ? { serveRestore:", [REACH], undefined, 'test 20'],
  ["doctor: the hand step says to delete a mark while tailscaled may only be stopped", 'src/doctor.ts', "Do not delete a mark while Tailscale is only stopped: tailscaled keeps its Funnel settings and restores them when it starts. ", "Delete the mark if Tailscale no longer runs. ", ['test/start.test.ts'], undefined, 'the doctor checks the closed port'],
  ["doctor: the held page reads as a listener that is not open", 'src/doctor.ts', "  const held = status === 503 && body.trim() === HELD_PAGE;", "  const held = false;", [PROXY], undefined, 'reads the held page'],
  ["doctor: a held listener is told to move HATCHABOT_PROXY_PORT", 'src/doctor.ts', "  } else if (f.proxyListener && !f.proxyListener.ok && !f.proxyListener.held) {", "  } else if (f.proxyListener && !f.proxyListener.ok) {", [PROXY], undefined, 'reads the held page'],
  ["doctor: the guess of a pending switch beats what the listener answered", 'src/doctor.ts', "    const held = listener?.held || (listener?.ok ? false : proxy?.held);", "    const held = proxy?.held;", [PROXY], undefined, 'reads the held page'],
  ["doctor: with a record it cannot read, the way back is a look", 'src/doctor.ts', " && p.offHeld !== 'unreadable';", ";", [PROXY], undefined, 'reads the held page'],
  ["doctor: a forward to the listener for tailscale serve is said to publish the app's own port", 'src/doctor.ts', "    if (!to?.proxy || to.main) out.push(", "    if (true) out.push(", [REACH], undefined, 'test 20'],
  // Review 2: the flag survives a journal that adds a target, and a removal only of what lands on the listener turns nothing off blind.
  ["cleanup: the note that adds a target forgets On never reached Funnel", "src/api/machine/reachRoutes.ts", "additionalTargets: targets.slice(1).map(marked), ...(untouched || neverHanded ? { beforeFunnel: true } : {}), ...(neverHanded ? { verifyPrivate: true } : {}) }", "additionalTargets: targets.slice(1).map(marked) }", [REACH], undefined, "adds a target"],
  ["cleanup: an unreadable listing triggers blind removal at the configured port", "src/ops/tailnet.ts", "if (!before.readable) return { ok: false, command: retry, error: 'Cannot read Funnel configuration.' };", "if (!before.readable) await runFull(bin, ['funnel', `--https=${funnelPort}`, 'off']);", [REACH], undefined, "if its listing cannot be read"],
  // Review 2: a held Off's target verified gone is removed later only where it lands on the listener; the record says which.
  ["cleanup: a note's verified mark makes it another switch, which then cannot be cleared", "src/ops/publicIntent.ts", "const portPairs = (note: PublicIntent): string => JSON.stringify(switchTargets(note).map(({ port, funnelPort }) => ({ port, funnelPort })));", "const portPairs = (note: PublicIntent): string => JSON.stringify(switchTargets(note));", ["test/publicIntent.test.ts"], undefined, "carries a note"],
  ["cleanup: a held Off's targets verified gone get the full removal again", "src/api/machine/reachRoutes.ts", "      const verified = gone.some(v => same(v, target));", "      const verified = false;", ["test/start.test.ts"], undefined, "settings folder could not keep"],
  ["cleanup: the record never says a target was verified gone", "src/api/machine/reachRoutes.ts", "        ...(gone.some(v => same(v, t)) || !remaining.some(r => same(r, t)) ? { verified: true as const } : {}) }));", "        }));", ["test/start.test.ts"], undefined, "settings folder could not keep"],
  ["cleanup: a record's mark that is not true counts as verified", "src/ops/publicIntent.ts", "  return { port, funnelPort, ...(verified === true ? { verified: true as const } : {}) };", "  return { port, funnelPort, ...(verified ? { verified: true as const } : {}) };", ["test/publicIntent.test.ts"], undefined, "verified gone"],
  ["cleanup: the note rewritten after a failed removal forgets On never reached Funnel", "src/api/machine/reachRoutes.ts", "      const flag = unhanded && same(first!, unhanded) ? { beforeFunnel: true as const } : {};", "      const flag = {};", [REACH], undefined, "never handed to Funnel"],
  // A command that took effect and then failed: the note already says Funnel was reached (finding 4).
  ["cleanup: the note says Funnel was reached only once its command succeeded", "src/ops/tailnet.ts", "  beforeChange?.();\n  const run1 = await runFull(bin, ['funnel', '--bg', `--https=${funnelPort}`, `http://127.0.0.1:${localPort}`]);\n  if (!run1.ok) {\n    return { ok: false, command, error: run1.out.split('\\n').slice(0, 6).join(' ').slice(0, 500) || 'tailscale funnel failed.', link: /https:\\/\\/\\S+/.exec(run1.out)?.[0] };\n  }\n", "  const run1 = await runFull(bin, ['funnel', '--bg', `--https=${funnelPort}`, `http://127.0.0.1:${localPort}`]);\n  if (!run1.ok) {\n    return { ok: false, command, error: run1.out.split('\\n').slice(0, 6).join(' ').slice(0, 500) || 'tailscale funnel failed.', link: /https:\\/\\/\\S+/.exec(run1.out)?.[0] };\n  }\n  beforeChange?.();\n", [REACH], undefined, "took effect and then failed"],
  ["cleanup: On's note does not say it stopped before Funnel", "src/api/machine/reachRoutes.ts", "const note: PublicIntent = { ...cfg, beforeFunnel: true,", "const note: PublicIntent = { ...cfg,", [REACH], undefined, "beforeFunnel at the refusal boundary"],
  ["cleanup: the note says Funnel was reached before funnelOn's own checks", "src/ops/tailnet.ts", "  const stray = before.entries.find(onPrivate);\n", "  beforeChange?.();\n  const stray = before.entries.find(onPrivate);\n", [REACH], undefined, "beforeFunnel at the refusal boundary"],
  ["cleanup: the note never says Funnel was reached", "src/api/machine/reachRoutes.ts", "proxyPort(), () => writePublicIntent(cfg, envPath(), note));", "proxyPort());", [REACH], undefined, "everything is taken back|took effect and then failed"],
  // An Off the settings folder could not keep is kept in the store beside the data, and the start, status and On read it (HB-1707).
  ["cleanup: the start ignores an Off the settings folder could not keep", "src/api/machine/reachRoutes.ts", "    const record = readRecord();\n    const markIssue = inspectMarks();\n    inspected?.(!!intent || !!record || !!markIssue || !!inherited?.length);", "    const record = undefined as ReturnType<typeof readRecord>;\n    const markIssue = inspectMarks();\n    inspected?.(!!intent || !!record || !!markIssue || !!inherited?.length);", ["test/start.test.ts"], undefined, "settings folder could not keep"],
  ["cleanup: an Off the note cannot keep is not kept in the store", "src/api/machine/reachRoutes.ts", "{ keepCleanupRecord(records, targets); kept = targets; }", "{ void 0; }", ["test/start.test.ts"], undefined, "settings folder could not keep|HB-1707"],
  ["cleanup: a target kept in the store is left out of the cleanup", "src/api/machine/reachRoutes.ts", "    for (const t of held) if (!targets.some(u => same(u, t))) targets.push(t);\n", "", ["test/start.test.ts"], undefined, "HB-1707"],
  ["cleanup: On goes ahead over an Off held in the store", "src/api/machine/reachRoutes.ts", "      const pending = readNote() ?? readRecord() ?? unkeptOff();", "      const pending = readNote() ?? unkeptOff();", ["test/start.test.ts"], undefined, "settings folder could not keep"],
  ["cleanup: an Off held in the store is never let go, and On stays refused", "src/api/machine/reachRoutes.ts", "      try { releaseCleanupRecord(records, kept); }", "      try { void kept; }", ["test/start.test.ts"], undefined, "settings folder could not keep|HB-1707"],
  // A record this release cannot read holds like an unreadable note (finding 2).
  ["cleanup: a cleanup record that cannot be read counts as none", "src/ops/publicIntent.ts", "  throw Object.assign(new Error('Invalid cleanup record'), { code: 'EINVAL' });", "  return undefined;", ["test/start.test.ts"], undefined, "cannot be read holds the start"],
  ["cleanup: the routes take a cleanup record they cannot read for none", "src/api/machine/reachRoutes.ts", "    catch (err) { return incomplete('Read cleanup record', switchErrorCode(err), 'Check the database beside the data. '); }", "    catch { return undefined; }", ["test/start.test.ts"], undefined, "cannot be read holds the start"],
  ["cleanup: the start lets private traffic through while a held Off is rolled back", "src/api/machine/reachRoutes.ts", "    inspected?.(!!intent || !!record || !!markIssue || !!inherited?.length);", "    inspected?.(!!intent || !!markIssue || !!inherited?.length);", ["test/start.test.ts"], undefined, "cannot be read holds the start"],
  ["cleanup: Off finishes over a cleanup record it cannot read", "src/api/machine/reachRoutes.ts", "    if (record && !Array.isArray(record) && !issue.warning) issue = record;\n", "", ["test/start.test.ts"], undefined, "cannot be read holds the start"],
  ["cleanup: the doctor takes a cleanup record it cannot read for none", "src/doctor.ts", "        catch (err) { offHeld = (err as NodeJS.ErrnoException).code === 'EINVAL' ? 'unreadable' : undefined; }", "        catch { offHeld = undefined; }", ["test/start.test.ts"], undefined, "cannot be read holds the start"],
  // The store's half of the journal comes before the settings are touched (finding 3).
  ["cleanup: the store keeps the decision only after the settings are cleared", "src/api/machine/reachRoutes.ts", "    // What the note cannot hold, the store beside the data does (HB-1707): the\n    // next start finds the decision there and keeps the public listener closed.\n    let kept = Array.isArray(record) ? held : undefined;\n    // A note on disk (readable or not) or a record already holds the decision.\n    let decisionKept = !!note || !!record || noteHoldsAll;\n    if (!noteHoldsAll && (!record || kept)) {\n      try {\n        if (targets.some(t => !held.some(h => same(h, t)))) { keepCleanupRecord(records, targets); kept = targets; }\n        unjournaled = undefined;\n        decisionKept = true;\n      } catch (err) { unjournaled ??= incomplete('Keep cleanup record', switchErrorCode(err)); }\n    }\n    if (unjournaled && !issue.warning) issue = unjournaled;\n    // Whether a restart reads public access off is the readback's to say, a failed write or not: on a\n    // full disk the write fails with nothing to clear (HB-1722 review 1).\n    let settingsOff = true;\n    for (const key of PUBLIC_SETTINGS) setLiveSetting(key, undefined);\n    for (const key of PUBLIC_SETTINGS) {\n      try {\n        const wrote = await unsetEnvVar(envPath(), key);\n        if (!wrote.ok && !issue.warning) issue = incomplete('Clear public settings', switchErrorCode(wrote));\n      } catch (err) { if (!issue.warning) issue = incomplete('Clear public settings', switchErrorCode(err)); }\n    }\n    try { await verifyPublicSettingsOff(envPath()); }\n    catch (err) { settingsOff = false; if (!issue.warning) issue = incomplete('Verify public settings', switchErrorCode(err), 'Check the saved public access settings. '); }\n", "    // Whether a restart reads public access off is the readback's to say, a failed write or not: on a\n    // full disk the write fails with nothing to clear (HB-1722 review 1).\n    let settingsOff = true;\n    for (const key of PUBLIC_SETTINGS) setLiveSetting(key, undefined);\n    for (const key of PUBLIC_SETTINGS) {\n      try {\n        const wrote = await unsetEnvVar(envPath(), key);\n        if (!wrote.ok && !issue.warning) issue = incomplete('Clear public settings', switchErrorCode(wrote));\n      } catch (err) { if (!issue.warning) issue = incomplete('Clear public settings', switchErrorCode(err)); }\n    }\n    try { await verifyPublicSettingsOff(envPath()); }\n    catch (err) { settingsOff = false; if (!issue.warning) issue = incomplete('Verify public settings', switchErrorCode(err), 'Check the saved public access settings. '); }\n    // What the note cannot hold, the store beside the data does (HB-1707): the\n    // next start finds the decision there and keeps the public listener closed.\n    let kept = Array.isArray(record) ? held : undefined;\n    // A note on disk (readable or not) or a record already holds the decision.\n    let decisionKept = !!note || !!record || noteHoldsAll;\n    if (!noteHoldsAll && (!record || kept)) {\n      try {\n        if (targets.some(t => !held.some(h => same(h, t)))) { keepCleanupRecord(records, targets); kept = targets; }\n        unjournaled = undefined;\n        decisionKept = true;\n      } catch (err) { unjournaled ??= incomplete('Keep cleanup record', switchErrorCode(err)); }\n    }\n    if (unjournaled && !issue.warning) issue = unjournaled;\n", ["test/start.test.ts"], undefined, "settings folder could not keep"],
  // When nothing kept the decision, Off says what a restart does (review 1, note 4).
  ["cleanup: an Off nothing could keep does not say a restart can reopen", "src/api/machine/reachRoutes.ts", "    if (!decisionKept && !settingsOff && issue.warning) {", "    if (false) {", ["test/start.test.ts"], undefined, "neither the note nor the store"],
  ["cleanup: an Off the store kept still says a restart can reopen", "src/api/machine/reachRoutes.ts", "        unjournaled = undefined;\n        decisionKept = true;", "        unjournaled = undefined;", ["test/start.test.ts"], undefined, "settings folder could not keep"],
  ["cleanup: the doctor calls an Off held in the store on", "src/doctor.ts", "  if (pending || p.offHeld || p.offUnkept) return", "  if (pending || p.offUnkept) return", ["test/start.test.ts"], undefined, "settings folder could not keep"],
  // An Off nothing could keep (HB-1722) is held by the process, retried at each look and kept at the stop.
  ["cleanup: an Off nothing could keep is not held by the process", "src/api/machine/reachRoutes.ts", "      unkept = next;\n", "", ["test/start.test.ts"], undefined, "HB-1722"],
  ["cleanup: an Off nothing could keep stays held after one that kept it", "src/api/machine/reachRoutes.ts", "    unkept = undefined;\n    if (!decisionKept", "    if (!decisionKept", ["test/start.test.ts"], undefined, "neither the note nor the store"],
  ["cleanup: a status look does not retry an Off nothing could keep", "src/api/machine/reachRoutes.ts", "    if (intent || record || unkept || recheck) {\n      const held = switching.enter();", "    if (intent || record || recheck) {\n      const held = switching.enter();", ["test/start.test.ts"], undefined, "HB-1722"],
  ["cleanup: the retry of an Off nothing could keep forgets its targets", "src/api/machine/reachRoutes.ts", "    for (const t of unheld) if (!targets.some(u => same(u, t))) targets.push(t);\n", "", ["test/start.test.ts"], undefined, "which were verified gone"],
  ["cleanup: the retry of an Off nothing could keep removes what it verified gone in full", "src/api/machine/reachRoutes.ts", "    const gone = [...targets, ...held, ...unheld].filter(t => t.verified);", "    const gone = [...targets, ...held].filter(t => t.verified);", ["test/start.test.ts"], undefined, "which were verified gone"],
  ["cleanup: On goes ahead over an Off nothing could keep", "src/api/machine/reachRoutes.ts", "      const pending = readNote() ?? readRecord() ?? unkeptOff();", "      const pending = readNote() ?? readRecord();", ["test/start.test.ts"], undefined, "with nothing freed"],
  ["cleanup: the stop does not keep an Off nothing could keep in the store", "src/api/machine/reachRoutes.ts", "    try { keepCleanupRecord(records, unkept); unkept = undefined; return; }", "    try { void records; }", ["test/start.test.ts"], undefined, "store has room, at the stop"],
  ["cleanup: the stop does not clear the settings for an Off nothing could keep", "src/api/machine/reachRoutes.ts", "    if (await settingsCleared(Math.min(shutdown.deadlineMs / 2, left - reserve), readLeft)) { unkept = undefined; return; }", "    if (await Promise.resolve(false)) { unkept = undefined; return; }", ["test/start.test.ts"], undefined, "only they have room"],
  ["cleanup: a stop that kept nothing says nothing", "src/api/machine/reachRoutes.ts", "    app.log.error({ targets: unkept }, `public.off_unkept:", "    app.log.info({ targets: unkept }, `public.off_unkept:", ["test/start.test.ts"], undefined, "with nothing freed"],
  ["cleanup: the stop waits on the settings for an Off nothing could keep as long as its own deadline", "src/api/machine/reachRoutes.ts", "Math.min(shutdown.deadlineMs / 2, left - reserve)", "left - reserve", ["test/start.test.ts"], undefined, "five seconds of its time"],
  ["cleanup: the stop waits on the settings for an Off nothing could keep without a bound", "src/api/machine/reachRoutes.ts", "  try { return await Promise.race([work, late]); }", "  try { return await work; }", ["test/start.test.ts"], undefined, "five seconds of its time"],
  // A readback under way when the write's share runs out is let finish, until what the stop keeps for the checkpoint (HB-1750).
  ["cleanup: the stop cuts a readback of the settings under way at the write's share, and says a restart can reopen what they read back as off", "src/api/machine/reachRoutes.ts", "    const readLeft = () => left - reserve - (performance.now() - began);", "    const readLeft = () => Math.min(shutdown.deadlineMs / 2, left - reserve) - (performance.now() - began);", ["test/start.test.ts"], undefined, "outlasts their five seconds"],
  ["cleanup: the stop's readback of the settings is cut at the reader's own four seconds", "src/api/machine/reachRoutes.ts", "verifyPublicSettingsOff(envPath(), process.platform, process.execPath, ms)", "verifyPublicSettingsOff(envPath())", ["test/start.test.ts"], undefined, "outlasts their five seconds"],
  ["cleanup: the stop waits on a readback of the settings until its own deadline, with nothing kept for the checkpoint and the database's close", "src/api/machine/reachRoutes.ts", "const stopReserveMs = (deadlineMs: number, left: number): number => Math.min(deadlineMs / 4, left / 2);", "const stopReserveMs = (deadlineMs: number, left: number): number => 0 * Math.min(deadlineMs / 4, left / 2);", ["test/start.test.ts"], undefined, "when only its reserve is left"],
  ["cleanup: the stop keeps only a second for the checkpoint and the database's close after a readback that never answers", "src/api/machine/reachRoutes.ts", "const stopReserveMs = (deadlineMs: number, left: number): number => Math.min(deadlineMs / 4, left / 2);", "const stopReserveMs = (deadlineMs: number, left: number): number => Math.min(deadlineMs / 10, left / 2);", ["test/start.test.ts"], undefined, "when only its reserve is left"],
  // The readback's time comes out of what the write took (HB-1750 review 2).
  ["cleanup: the stop gives a readback of the settings all that was left before the write, and runs past its deadline after a slow write", "src/api/machine/reachRoutes.ts", "    const readLeft = () => left - reserve - (performance.now() - began);", "    const readLeft = () => left - reserve;", ["test/start.test.ts"], undefined, "after a settings write that took two seconds"],
  // What the drain took is the stop's, not the step's (HB-1750 review 1).
  ["cleanup: the stop's last try at an Off nothing could keep takes the whole deadline, whatever the drain took", "src/api/machine/reachRoutes.ts", "Math.min(remainingCleanupMs(), shutdown.deadlineMs)", "shutdown.deadlineMs", ["test/start.test.ts"], undefined, "after a drain that took six"],
  ["cleanup: the stop's settings write takes half the deadline, whatever the drain left", "src/api/machine/reachRoutes.ts", "Math.min(shutdown.deadlineMs / 2, left - reserve)", "shutdown.deadlineMs / 2", ["test/start.test.ts"], undefined, "after a drain that took six"],
  ["cleanup: the stop's settings write keeps nothing for the checkpoint after a long drain", "src/api/machine/reachRoutes.ts", "Math.min(shutdown.deadlineMs / 2, left - reserve)", "Math.min(shutdown.deadlineMs / 2, left)", ["test/start.test.ts"], undefined, "after a drain that took six"],
  // After a long drain the settings keep half of what is left, not nothing (HB-1750 review 2).
  ["cleanup: the stop keeps a quarter of its deadline for the checkpoint after a long drain, and says a restart can reopen settings it never read", "src/api/machine/reachRoutes.ts", "const stopReserveMs = (deadlineMs: number, left: number): number => Math.min(deadlineMs / 4, left / 2);", "const stopReserveMs = (deadlineMs: number, left: number): number => Math.min(deadlineMs / 4);", ["test/start.test.ts"], undefined, "after a drain that took"],
  // The start's tidy of the settings file is part of the drain (HB-1753): one cut off by the stop left its copy beside the file.
  ["cleanup: a stop ends while the start's tidy of the settings file is still writing", "src/index.ts", "      void shutdown.run(() => syncEnvFile(envPath)).then((r) => {", "      void syncEnvFile(envPath).then((r) => {", ["test/start.test.ts"], undefined, "a stop while the start tidies the settings file"],
  // HB-1722 review 1: the readback decides at Off and at the stop, the stop keeps the marks, and the note carries them too.
  ["cleanup: the stop lets go of an Off nothing could keep on a settings edit it did not read back", "src/api/machine/reachRoutes.ts", "{ try { await verifyPublicSettingsOff(envPath(), process.platform, process.execPath, ms); return true; } catch { return false; } };", "{ try { return true; } catch { return false; } };", ["test/start.test.ts"], undefined, "settings edit says done"],
  ["cleanup: the stop is never handed an Off nothing could keep", "src/api/routes.ts", "store.publicCleanup, shutdown, opsDoor.binding, deps.listenerProbe)", "store.publicCleanup, undefined, opsDoor.binding, deps.listenerProbe)", ["test/start.test.ts"], undefined, "store has room, at the stop"],
  ["cleanup: Off counts the settings off though their readback finds them on", "src/api/machine/reachRoutes.ts", "    catch (err) { settingsOff = false; if (!issue.warning) issue = incomplete('Verify public settings'", "    catch (err) { if (!issue.warning) issue = incomplete('Verify public settings'", ["test/start.test.ts"], undefined, "neither the note nor the store"],
  ["cleanup: the stop keeps an Off nothing could keep without its verified marks", "src/api/machine/reachRoutes.ts", "    try { keepCleanupRecord(records, unkept); unkept = undefined; return; }", "    try { keepCleanupRecord(records, unkept.map(({ port, funnelPort }) => ({ port, funnelPort }))); unkept = undefined; return; }", ["test/start.test.ts"], undefined, "its Funnel entry verified gone"],
  ["cleanup: a note's verified marks are not read as gone", "src/api/machine/reachRoutes.ts", "    const gone = [...targets, ...held, ...unheld].filter(t => t.verified);", "    const gone = [...held, ...unheld].filter(t => t.verified);", ["test/start.test.ts"], undefined, "goes to the note with its verified marks|note keeps the decision while the settings refuse"],
  ["cleanup: the note is read without its first target's verified mark", "src/ops/publicIntent.ts", "      const { verified } = markedTarget(v);", "      const verified = undefined;", ["test/start.test.ts", "test/publicIntent.test.ts"], undefined, "goes to the note with its verified marks|carries a note"],
  ["cleanup: the note is rewritten only while targets remain, so a target verified gone loses its mark", "src/api/machine/reachRoutes.ts", "    if ((saved || journaled) && issue.warning) {", "    if (saved && remaining.length && issue.warning) {", ["test/start.test.ts"], undefined, "note keeps the decision while the settings refuse"],
  ["cleanup: the note that adds a target drops the verified marks", "src/api/machine/reachRoutes.ts", "  const marked = ({ port, funnelPort, verified }: CleanupTarget): CleanupTarget => ({ port, funnelPort, ...(verified === true ? { verified } : {}) });", "  const marked = ({ port, funnelPort }: CleanupTarget): CleanupTarget => ({ port, funnelPort });", ["test/start.test.ts"], undefined, "with room for one write"],
  // HB-1722 review 2: the note keeps every target with its mark while it holds the decision, and a stop with nothing held touches nothing.
  ["cleanup: the note keeps only the targets still published, so today's loses its mark while another stays", "src/api/machine/reachRoutes.ts", "      const keep = next;", "      const keep = remaining.length ? next.filter(t => remaining.some(r => same(r, t))) : next;", ["test/start.test.ts"], undefined, "keeps today's target with its mark"],
  ["cleanup: the note keeps the targets still published without their marks", "src/api/machine/reachRoutes.ts", "      const keep = next;", "      const keep = remaining.length ? remaining.map(({ port, funnelPort }) => ({ port, funnelPort })) : next;", ["test/start.test.ts"], undefined, "keeps its mark through a look whose removal fails"],
  ["cleanup: a clean stop with nothing held clears the saved settings", "src/api/machine/reachRoutes.ts", "    if (!unkept) return;\n", "", ["test/start.test.ts"], undefined, "clean stop with nothing held"],
  ["cleanup: the upgrade timer discloses installation paths", "src/ops/autoUpgrade.ts", "'The channel timer upgrades another install.'", "`The channel timer upgrades ${dir} instead of ${p.installDir}.`", [REACH], undefined, "both install paths"],
  ['cleanup: plain Off status clears an incomplete Off warning', 'web/app/signin.js', " && (offSucceeded || r.recovered?.rolledBack || r.heldOffReason)", "", ['test/reachTurnOff.test.ts'], undefined, 'keeps the 409 advice'],
  ['cleanup: different remaining forwards get only the first command', 'src/api/machine/reachRoutes.ts', "else if (issue.funnelError && issue.command !== left.command) issue = funnelFailure(issue.funnelError);", "", [REACH], undefined, 'later target'],
  ['cleanup: missing settings prevent extending the retry note', 'src/ops/publicIntent.ts', "if (!expected) statSync(envPath);", "statSync(envPath);", ['test/publicIntent.test.ts'], undefined, 'gone missing'],
  ["cleanup: advice guesses the HTTPS port", "src/ops/tailnet.ts", "const known = left.every(e => e.port === funnelPort);", "const known = true;", [REACH], undefined, "port-free retry"],
  // A save from the app looks at the settings file again before its copy goes over it (HB-1758): an Off
  // made by hand while the guest or invited-only switch saved was put back, and the next start opened.
  ['settings: a save from the app writes over a hand edit made since it read the file', 'src/ops/tailnet.ts', "await replaceEnvFile(envPath, made.text, mode, body)", "await replaceEnvFile(envPath, made.text, mode)", ['test/envWriter.test.ts'], undefined, 'HB-1758'],
  ["cleanup: a closed listener loses its note too early", "src/api/machine/reachRoutes.ts", "    await api.stopListener(publicSocket(answering));\n    if (!issue.warning) {", "    if (!issue.warning) clearPublicIntent(envPath(), expected);\n    await api.stopListener(publicSocket(answering));\n    if (!issue.warning) {", [REACH], undefined, "admission before the first"],
  ["cleanup: a single port change is ignored", "src/api/machine/reachRoutes.ts", "t.port === port && t.funnelPort === funnelPort", "t.port === port || t.funnelPort === funnelPort", ["test/start.test.ts"], undefined, "single changed port"],
  ["cleanup: first creation writes directly to the note", "src/ops/publicIntent.ts", "    writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...intent }), { mode: 0o600, flag: 'wx' });", "    if (!statSync(note, { throwIfNoEntry: false })) {\n      writeFileSync(note, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...intent }), { mode: 0o600, flag: 'wx' });\n      return;\n    }\n    writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...intent }), { mode: 0o600, flag: 'wx' });", ["test/publicIntent.test.ts"], undefined, "first partial write"],
  ["cleanup: first creation writes the note in place and removes it after a failure", "src/ops/publicIntent.ts", "    writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...intent }), { mode: 0o600, flag: 'wx' });", "    if (!statSync(note, { throwIfNoEntry: false })) {\n      try { writeFileSync(note, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...intent }), { mode: 0o600, flag: 'wx' }); }\n      catch (error) { rmSync(note, { force: true }); throw error; }\n      return;\n    }\n    writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...intent }), { mode: 0o600, flag: 'wx' });", ["test/publicIntent.test.ts"], undefined, "first partial write"],
  ['cleanup: failed recovery leaves the owner without a notice', 'src/index.ts', "store.addSecurityNotice({ id: randomUUID(), ownerId, kind: 'public.recover_failed', text: warning });", "void ownerId;", ['test/start.test.ts'], undefined, 'pending switch read is denied'],
  ['cleanup: a writer publishes invalid ports', 'src/ops/publicIntent.ts', "  if (!validIntent(intent)) throw", "  if (false) throw", ['test/publicIntent.test.ts'], undefined, 'unusable local port'],
  ['cleanup: the recorded ports can change during cleanup', 'src/ops/publicIntent.ts', "if (!current || portPairs(current) !== portPairs(expected))", "if (false)", ['test/publicIntent.test.ts'], undefined, 'ports changed during cleanup'],
  ['cleanup: bad port numbers count as a readable note', 'src/ops/publicIntent.ts', "if (validIntent(v))", "if (v && v.port !== undefined)", ['test/publicIntent.test.ts'], undefined, 'rejects unreadable'],
  ["cleanup: a partial write reaches the published note", "src/ops/publicIntent.ts", "    writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...intent }), { mode: 0o600, flag: 'wx' });", "    writeFileSync(note, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...intent }), { mode: 0o600 });", ["test/publicIntent.test.ts"], undefined, "partial write"],
  ["cleanup: Off omits the current ports", "src/api/machine/reachRoutes.ts", "if (addToday) targets.push(today);", "if (!saved) targets.push(today);", ["test/start.test.ts"], undefined, "single changed port"],
  ['cleanup: Off discards an unreadable note', 'src/api/machine/reachRoutes.ts', "note && !('port' in note) ? note : {};", "{};", ['test/start.test.ts'], undefined, 'pending switch read is denied'],
  ['cleanup: Off leaves the legacy setting active', 'src/ops/publicSettings.ts', "'AGENTCLAW_PUBLIC_ACCESS', 'AGENTCLAW_PUBLIC_ACCESS_URL'", "'AGENTCLAW_PUBLIC_ACCESS_URL'", ['test/start.test.ts'], undefined, 'Off clears current and legacy'],
  ['cleanup: Off trusts a failed settings write', 'src/api/machine/reachRoutes.ts', "if (!wrote.ok && !issue.warning) issue =", "if (false) issue =", ['test/start.test.ts'], undefined, 'after a write failure'],
  ['cleanup: Off skips settings readback', 'src/api/machine/reachRoutes.ts', "    try { await verifyPublicSettingsOff(envPath()); }", "    try { /* unchecked */ }", ['test/start.test.ts'], undefined, 'after a missed setting'],
  ['cleanup: Off admits public requests during removal', 'src/api/machine/reachRoutes.ts', "    api.suspendAdmission();\n    const { port, funnelPort }", "    const { port, funnelPort }", [REACH], undefined, 'public Off answers'],
  ['cleanup: Off closes its own response socket', 'src/api/publicAccess.ts', "if (sock !== answering) sock.destroy();", "sock.destroy();", [REACH], undefined, 'public Off answers'],
  ['cleanup: closed listener reported serving', 'src/api/publicAccess.ts', "serving: serving() && !!server?.listening", "serving: serving()", [REACH], undefined, 'closed listener is never'],
  ['cleanup: On treats a configured closed listener as already on', 'src/api/machine/reachRoutes.ts', "if (api.status().serving) return", "if (api.config().on) return", [REACH], undefined, 'closed listener is never'],
  ['cleanup: unknown error codes leave the machine', 'src/ops/publicIntent.ts', " && Object.hasOwn(constants.errno, code)", "", ['test/publicIntent.test.ts'], undefined, 'known errno only'],
  ['cleanup: On replaces a pending note', 'src/api/machine/reachRoutes.ts', "      if (pending) {", "      if (false) {", ['test/start.test.ts'], undefined, 'pending switch read is denied'],
  ['cleanup: doctor recommends On during cleanup', 'src/doctor.ts', "  if (pending || p.offHeld || p.offUnkept) return [...out, ...settings];", "", ['test/doctor.test.ts'], undefined, 'private pending-switch filename'],
  // An Off nothing could keep, held in the service's memory, is seen by the doctor through its mark beside the database (HB-1726).
  ['cleanup: the doctor calls an Off the running service holds "on", and advises On', 'src/doctor.ts', "  if (pending || p.offHeld || p.offUnkept) return", "  if (pending || p.offHeld) return", ['test/start.test.ts'], undefined, 'HB-1726'],
  ['cleanup: the doctor says a stopped process still holds its Off', 'src/ops/publicOffMark.ts', "    out.push({ pid, running: writerAlive(pid, writtenMs, bootId) });", "    out.push({ pid, running: true });", ['test/start.test.ts'], undefined, 'HB-1726'],
  ['cleanup: the doctor takes a mark written before the boot for a running process\'s', 'src/domain/processAlive.ts', "return (writtenMs === undefined || writtenMs >= Date.now() - uptime() * 1000) && processAlive(pid, keepIfUnknown);", "return processAlive(pid);", ['test/start.test.ts', 'test/processAlive.test.ts'], undefined, 'HB-1726'],
  ['cleanup: the doctor hides a mark with a live PID beside saved Off', 'src/doctor.ts', "?? marks[0]", "?? (cfg.on ? marks[0] : undefined)", ['test/start.test.ts'], undefined, 'HB-1726'],
  ['cleanup: an Off nothing could keep leaves the doctor no mark', 'src/api/machine/reachRoutes.ts', "    if ((unkept || recheck) && !markWritten && !inherited?.length) markWritten = markUnkeptOff(offMark);", "    if ((unkept || recheck) && !markWritten && !inherited?.length) markWritten = false;", ['test/start.test.ts'], undefined, 'HB-1726'],
  ['cleanup: the mark of an Off nothing could keep stays once it is kept', 'src/api/machine/reachRoutes.ts', "    else if (!unkept && !recheck && markWritten) {", "    else if (false) {", ['test/start.test.ts'], undefined, 'HB-1726'],
  ['cleanup: the start forgets the mark of a process that stopped holding an Off', 'src/api/machine/reachRoutes.ts', "  if (markWarning || inherited?.length) {", "  if (markWarning) {", ['test/start.test.ts'], undefined, 'HB-1726'],
  ['cleanup: a stop that keeps the Off leaves its mark for the doctor', 'src/api/machine/reachRoutes.ts', "  if (shutdown) shutdown.onDispose('public access off mark', () => {\n    syncMark();\n", "  if (shutdown) shutdown.onDispose('public access off mark', () => {\n", ['test/start.test.ts'], undefined, 'an Off nothing could keep'],
  // HB-1761: a surviving mark keeps the listener closed until the owner's confirmed On completes.
  ['cleanup: a recovered mark admits requests waiting on startup', 'src/api/machine/reachRoutes.ts', "inspected?.(!!intent || !!record || !!markIssue || !!inherited?.length);", "inspected?.(!!intent || !!record || !!markIssue);", ['test/start.test.ts'], undefined, 'a crash with a held-Off mark'],
  ['cleanup: On skips releasing the inherited decision', 'src/api/machine/reachRoutes.ts', "      try { releaseInheritedOff(); }", "      try { /* forgotten */ }", ['test/start.test.ts'], undefined, 'a crash with a held-Off mark'],
  ['cleanup: On leaves the listener open after a mark removal fails', 'src/api/machine/reachRoutes.ts', "catch (err) {\n        const left = await rollback();\n        return reply.code(409).send({ error: `Remove held-Off mark", "catch (err) {\n        const left = {};\n        return reply.code(409).send({ error: `Remove held-Off mark", ['test/start.test.ts'], undefined, 'a crash with a held-Off mark'],
  ['cleanup: startup opens when the held-Off directory cannot be inspected', 'src/api/machine/reachRoutes.ts', "  if (markWarning || inherited?.length) {", "  if (inherited?.length) {", ['test/start.test.ts'], undefined, 'unreadable held-Off mark directory'],
  ['cleanup: On proceeds without inspecting inherited marks', 'src/api/machine/reachRoutes.ts', "      if (markIssue) return reply.code(409).send({ error: markIssue });", "", ['test/start.test.ts'], undefined, 'unreadable held-Off mark directory'],
  ['cleanup: the doctor treats an unreadable mark directory as empty', 'src/doctor.ts', "if (code !== 'ENOENT') offUnkept = { readErrorCode: code };", "", ['test/start.test.ts'], undefined, 'unreadable held-Off mark directory'],
  ['cleanup: Reach hides an unreadable held-Off directory', 'src/api/machine/reachRoutes.ts', "    if (markIssue) return { warning: markIssue };", "", ['test/start.test.ts'], undefined, 'unreadable held-Off mark directory'],
  ['cleanup: Reach forgets why a restart stayed off', 'src/api/machine/reachRoutes.ts', "heldOffReason: heldOffReason(),", "heldOffReason: undefined,", ['test/start.test.ts'], undefined, 'a crash with a held-Off mark'],
  ['cleanup: Reach keeps On disabled after recovering a mark', 'web/app/signin.js', " || r.heldOffReason)", ")", ['test/reachTurnOff.test.ts'], undefined, 'restart with a held-Off mark'],
  ['cleanup: a mark that could not be written promises Off after restart', 'src/api/machine/reachRoutes.ts', "const restartAdvice = () => markWritten || inherited?.length", "const restartAdvice = () => true", ['test/start.test.ts'], undefined, 'no writable mark'],
  ['cleanup: the doctor dates a boot-stamped mark by the wall clock', 'src/domain/processAlive.ts', "if (writerBootId !== undefined) {", "if (false) {", ['test/processAlive.test.ts'], undefined, 'forward clock step'],
  ['cleanup: the doctor accepts a pid from another boot', 'src/domain/processAlive.ts', " && writerBootId !== boot) return false;", " && writerBootId !== boot) return processAlive(pid);", ['test/processAlive.test.ts'], undefined, 'forward clock step'],
  ['cleanup: a mark without a boot id is called stopped after a clock step', 'src/domain/processAlive.ts', " && writerBootId !== 'unknown'", "", ['test/processAlive.test.ts'], undefined, 'forward clock step'],
  ['cleanup: a schema copy keeps a part from its own prior attempt', 'src/store/schemaCopy.ts', "pid !== process.pid && writerAlive(pid, writtenMs, undefined, true)", "writerAlive(pid, writtenMs, undefined, true)", ['test/processAlive.test.ts'], undefined, 'own prior attempt'],
  ['cleanup: an inconclusive probe deletes another writer’s part', 'src/store/schemaCopy.ts', 'writerAlive(pid, writtenMs, undefined, true)', 'writerAlive(pid, writtenMs)', ['test/processAlive.test.ts'], undefined, 'own prior attempt'],
  ["cleanup: an alias writes the mark beside its symlink", "src/ops/publicOffMark.ts", "`${realPlace(dbPath)}${OFF_MARK}", "`${dbPath}${OFF_MARK}", ["test/start.test.ts"], undefined, "a crash with a held-Off mark"],
  ["cleanup: a legacy alias is ignored", "src/ops/publicOffMark.ts", "existingPlace(database) !== canonical", "database !== canonical", ["test/start.test.ts"], undefined, "a crash with a held-Off mark"],
  ["cleanup: the migrated checkout loses its mark", "src/ops/publicOffMark.ts", "folders.add(realpathSync(dirname(legacy)))", "void legacy", ["test/start.test.ts"], undefined, "migrated database opened"],
  ["cleanup: a failed mark write reports success", "src/ops/publicOffMark.ts", "catch { return false; }", "catch { return true; }", ["test/start.test.ts"], undefined, "no writable mark"],
  ["cleanup: a directory listing error looks empty", "src/ops/publicOffMark.ts", "readdirSync(folder)", "(() => { try { return readdirSync(folder); } catch { return []; } })()", ["test/start.test.ts"], undefined, "unreadable held-Off mark directory"],
  ["cleanup: a refused unlink silently releases the hold", "src/ops/publicOffMark.ts", "if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;", "void err;", ["test/start.test.ts"], undefined, "a crash with a held-Off mark"],
  ["cleanup: the service inherits its own mark", "src/api/machine/reachRoutes.ts", ".filter(path => path !== own)", ".filter(() => true)", ["test/start.test.ts"], undefined, "deferred listing excludes"],
  ["cleanup: an empty retry leaves settings masked", "src/api/machine/reachRoutes.ts", "for (const [key, value] of maskedSettings) setLiveSetting(key, value);", "", ["test/start.test.ts"], undefined, "directory-read retry"],
  ["cleanup: marked startup skips private ports", "src/api/machine/reachRoutes.ts", "const listeners = privateBindings(bindings);", "const listeners: ListenerBinding[] = [];", ["test/start.test.ts"], undefined, "marked startup verifies Funnel"],
  ["cleanup: the proxy check ignores the binding selected at startup", "src/api/machine/reachRoutes.ts", "...api.privatePorts(), ...startup", "...api.privatePorts()", ["test/start.test.ts"], undefined, "marked startup verifies Funnel"],
  ["cleanup: marked startup accepts unreadable Funnel status", "src/api/machine/reachRoutes.ts", "if (!status.readable) throw new Error('Cannot read Tailscale Funnel status.');", "", ["test/start.test.ts"], undefined, "marked startup verifies Funnel"],
  ["cleanup: marked startup ignores failed targeted cleanup", "src/api/machine/reachRoutes.ts", "if (left.warning) throw new Error(left.warning);", "", ["test/start.test.ts"], undefined, "marked startup verifies Funnel"],
  ["cleanup: marked startup accepts a changed binding after removal", "src/api/machine/reachRoutes.ts", "const final = published.length || checkedPublic ? await funnelStatus() : status;", "const final = { readable: true, entries: [] };", ["test/start.test.ts"], undefined, "changed during cleanup"],
  ["cleanup: a future dynamic binding may take a published port", "src/ops/tailnet.ts", "if (port !== 0 && !targetMatchesPort(target, port))", "if (!targetMatchesPort(target, port))", ["test/start.test.ts"], undefined, "dynamic port"],
  ["cleanup: failed verification opens the private proxy", "src/api/bootListeners.ts", "if (blockPrivate) throw new Error(warning);", "", ["test/start.test.ts"], undefined, "marked startup verifies Funnel"],
  ["cleanup: a preparing listener serves before the switch commits", "src/api/publicAccess.ts", "eligible && !admissionHeld", "eligible", ["test/reach.test.ts"], undefined, "holds admission through the final check"],
  ["cleanup: On skips holding admission", "src/api/machine/reachRoutes.ts", "const releaseAdmission = api.holdAdmission();", "const releaseAdmission = () => {};", ["test/reach.test.ts"], undefined, "holds admission through the final check"],
  ["cleanup: a successful On never admits traffic", "src/api/machine/reachRoutes.ts", "      releaseAdmission();", "", ["test/reach.test.ts"], undefined, "holds admission through the final check"],
  ["cleanup: On ignores the final safeguard result", "src/api/machine/reachRoutes.ts", "if (after.length || !api.readyToServe())", "if (!api.readyToServe())", ["test/reach.test.ts"], undefined, "holds admission through the final check"],
  ["cleanup: the last mark goes before the switch note can take its place", "src/api/machine/reachRoutes.ts", "...(publicSwitch.holdsOffMark() ? { verifyPrivate: true } : {})", "", ["test/start.test.ts"], undefined, "a crash with a held-Off mark"],
  ["cleanup: a lone marked note no longer holds private startup", "src/api/machine/reachRoutes.ts", " || markedNote))", "))", ["test/start.test.ts"], undefined, "a crash with a held-Off mark"],
  ["cleanup: reading the note forgets private verification", "src/ops/publicIntent.ts", "...(v.verifyPrivate === true ? { verifyPrivate: true } : {}), ", "", ["test/publicIntent.test.ts"], undefined, "retains private-port verification"],
  ["cleanup: rewriting the note drops private verification", "src/ops/publicIntent.ts", "if (expected?.verifyPrivate) intent = { ...intent, verifyPrivate: true };", "", ["test/publicIntent.test.ts"], undefined, "retains private-port verification"],
  ["cleanup: a linked data folder misses its migration mark", "src/ops/publicOffMark.ts", "existingPlace(join(home, 'hatchabot-data', 'hatchabot.sqlite'))", "join(home, 'hatchabot-data', 'hatchabot.sqlite')", ["test/start.test.ts"], undefined, "migrated database opened"],
  ["cleanup: an inaccessible migration link counts as absent", "src/ops/publicOffMark.ts", "if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;", "return undefined;", ["test/start.test.ts"], undefined, "migrated database opened"],
  ["cleanup: Reach checks the replacement database after an alias moves", "src/api/machine/reachRoutes.ts", "configuredDb && records.canonicalFile", "configuredDb", ["test/start.test.ts"], undefined, "configured alias is retargeted"],
  ["cleanup: a query immediately after the destination port hides a forward", "src/ops/tailnet.ts", "return Number(port) === localPort;", "return !target.includes('?') && Number(port) === localPort;", ["test/start.test.ts"], undefined, "marked startup verifies Funnel"],
  ["cleanup: empty Funnel output looks explicitly empty", "src/ops/tailnet.ts", "JSON.parse(raw ?? '')", "JSON.parse(raw?.trim() || '{}')", ["test/start.test.ts"], undefined, "marked startup verifies Funnel"],
  ["cleanup: malformed Funnel maps look empty", "src/ops/tailnet.ts", "funnelWithSessions.parse(JSON.parse(raw ?? '') ?? {})", "JSON.parse(raw ?? '') ?? {}", ["test/reach.test.ts"], undefined, "reads Funnel"],
  ["cleanup: a failed final Funnel read releases private admission", "src/api/machine/reachRoutes.ts", "if (!final.readable || final.entries.some", "if (final.entries.some", ["test/start.test.ts"], undefined, "failed final read"],
  ["cleanup: an inconclusive mark listing removes the saved public forward", "src/api/machine/reachRoutes.ts", "const publicPort = !markIssue || !resumePublic() || intent || record ? api.config().port : undefined;", "const publicPort = api.config().port;", ["test/start.test.ts"], undefined, "directory-read retry"],
  ["cleanup: a missing forward resumes the saved public listener", "src/api/machine/reachRoutes.ts", "if (resumePublic()) {", "if (false) {", ["test/start.test.ts"], undefined, "directory-read retry"],
  ["cleanup: a different HTTPS port can restore saved publication", "src/api/machine/reachRoutes.ts", "e.port === cfg.funnelPort && targetsPort(e, cfg.port)", "targetsPort(e, cfg.port)", ["test/start.test.ts"], undefined, "wrong HTTPS port"],
  ["cleanup: the doctor removes an address during its probe", "src/doctor.ts", "const on = cfg.on && !offUnkept;", "const on = cfg.on && !offUnkept;\n  if (!on && funnel?.toPublicPort) await (await import('./ops/tailnet.js')).funnelOff(cfg.port, cfg.funnelPort, { onlyTargeting: true });", ["test/start.test.ts"], undefined, "doctor checks the closed port"],
  ["cleanup: the doctor suggests On over a pending switch", "src/doctor.ts", "p.offUnkept && !pending && !p.offHeld", "p.offUnkept && !p.offHeld", ["test/start.test.ts"], undefined, "doctor checks the closed port"],
  ["cleanup: the doctor suggests On over a cleanup record", "src/doctor.ts", "p.offUnkept && !pending && !p.offHeld", "p.offUnkept && !pending", ["test/start.test.ts"], undefined, "doctor checks the closed port"],
  ["cleanup: the doctor suggests On with unreadable Funnel", "src/doctor.ts", "else if (p.offUnkept && !p.funnel)", "else if (false)", ["test/start.test.ts"], undefined, "doctor checks the closed port"],
  ["cleanup: the doctor suggests On over a private forward", "src/doctor.ts", "!p.offHeld && !p.funnel?.toPrivatePort", "!p.offHeld", ["test/start.test.ts"], undefined, "doctor checks the closed port"],
  ["cleanup: startup releases primary admission before failed startup closes", "src/api/bootListeners.ts", "recoverPublicSwitch().then(() => releaseRequests())", "recoverPublicSwitch().finally(() => releaseRequests())", ["test/start.test.ts"], undefined, "marked startup verifies Funnel"],
  ["cleanup: Off leaves deferred restoration armed", "src/api/machine/reachRoutes.ts", "    maskedSettings = undefined;\n    api.suspendAdmission();", "    api.suspendAdmission();", ["test/start.test.ts"], undefined, "deferred listing excludes"],
  ["cleanup: On accepts a listener closed during the final checks", "src/api/machine/reachRoutes.ts", "if (after.length || !api.readyToServe())", "if (after.length)", ["test/reach.test.ts"], undefined, "holds admission through the final check"],
  ["cleanup: On releases admission at unlink before recording the switch", "src/api/machine/reachRoutes.ts", "      const status = await statusBody({ evaluated: true });", "      releaseAdmission();\n      const status = await statusBody({ evaluated: true });", ["test/reach.test.ts"], undefined, "holds admission through the final check"],
  ["cleanup: On releases admission before clearing the note", "src/api/machine/reachRoutes.ts", "      clearPublicIntent(envPath(), cfg);\n      releaseAdmission();", "      releaseAdmission();\n      clearPublicIntent(envPath(), cfg);", ["test/reach.test.ts"], undefined, "holds admission through the final check"],
  ["cleanup: the doctor reports saved On while held Off", "src/doctor.ts", "const on = cfg.on && !offUnkept;", "const on = cfg.on;", ["test/start.test.ts"], undefined, "doctor checks the closed port"],
  ['cleanup: the verification reader treats an unknown verdict as clear', 'src/ops/publicSettings.ts', "if (verdict.trim() !== 'clear') throw", "if (verdict.trim() === 'set') throw", ['test/publicSettings.test.ts'], undefined, 'unknown reader verdict'],
  ['cleanup: launchd accepts settings it cannot safely evaluate', 'src/ops/publicSettings.ts', "      if (!literal) throw Object.assign(new Error(), { code: 'ENOTSUP' });", "      if (!literal) void 0;", ['test/publicSettings.test.ts'], undefined, 'launchd reader'],
  ['cleanup: launchd leaves out a saved switch setting', 'src/ops/publicSettings.ts', "stdin?.end(['set -a', settings,", "stdin?.end(['set -a', '',", ['test/publicSettings.test.ts'], undefined, 'launchd reader'],
  ['cleanup: a healthy saved URL skips opening the listener', 'src/api/bootListeners.ts', "if (!recoveryFailed && publicAccess.config().on)", "if (!recoveryFailed && publicAccess.config().on && !publicAccess.config().url)", ['test/start.test.ts'], undefined, 'healthy restart'],
  // C. The smaller ones.
  ['smaller: clearing your own second factor needs no password', 'src/api/signIn/secondFactor.ts', "    if (target === ownerId && !(await proveManage(req, reply, ownerId, req.body?.current))) return reply;\n", "", [SF]],
  ['smaller: only "me" asks for the password, not your own name', 'src/api/signIn/secondFactor.ts', "    if (target === ownerId && !(await proveManage(", "    if (req.params.id === 'me' && !(await proveManage(", [SF]],
  ['smaller: guesses at an invitation code are not counted', 'src/api/chat/memberRoutes.ts', "      if (check.reason === 'unknown') guard?.noteFailure(req, undefined, 'link');\n", "", [SMALLER], undefined, 'invitation code'],
  ['smaller: counted guesses are never refused', 'src/api/chat/memberRoutes.ts', "    if (guard?.throttled(req, undefined, 'link')) return reply.code(429).send({ valid: false, reason: 'Too many attempts — try again later.' });\n", "", [SMALLER], undefined, 'invitation code'],
  ['smaller: a used link counts as a guess', 'src/api/chat/memberRoutes.ts', "      if (check.reason === 'unknown') guard?.noteFailure(req, undefined, 'link');", "      guard?.noteFailure(req, undefined, 'link');", [SMALLER], undefined, 'invitation code'],
  ['smaller: invitation guesses lock the password form', 'src/api/chat/memberRoutes.ts', "      if (check.reason === 'unknown') guard?.noteFailure(req, undefined, 'link');", "      if (check.reason === 'unknown') guard?.noteFailure(req);", [SMALLER], undefined, 'invitation code'],
  // A handle typed that is no handle is refused, never kept as none: none is anyone (HB-1439 review).
  ['handles: a Reopen handle that is none is dropped, and the door opens to anyone', 'src/api/chat/memberRoutes.ts', "      if (handle === undefined) return reply.code(400).send({ error: NOT_A_HANDLE });\n", "", [HANDLES], undefined, 'cannot use'],
  ['handles: an invite for a handle that is none is anyone\'s', 'src/api/chat/memberRoutes.ts', "    if (forHandle === undefined) return reply.code(400).send({ error: NOT_A_HANDLE });\n", "", [HANDLES], undefined, 'names nobody is a 400'],
  ['handles: a name over 64 is taken', 'src/api/chat/memberRoutes.ts', "  return name && name.length <= HANDLE_MAX ? name : undefined;", "  return name ? name : undefined;", [HANDLES], undefined, 'cannot use|names nobody is a 400'],
  ['inbox: Accept reads a delivery whose recipient changed', 'src/orchestrator/transfer/inbox.ts', "if (!store.setShareStatus(shareId, 'pending', me.ownerId, me.email)) throw new ShareNoLongerPending();", "store.setShareStatus(shareId, 'pending', me.ownerId, me.email);", ['test/inboxStore.test.ts'], undefined, 'accept leaves a share pending'],
  ['inbox: an accepted copy is linked to a deleted master', 'src/orchestrator/transfer/inbox.ts', "parent && parent.state !== 'DELETED' && parent.state !== 'DELETING'", 'parent', ['test/inboxAcceptance.test.ts'], undefined, 'competing deletion'],
  ['inbox: stale import recovery reopens a newer acceptance', 'src/store/inboxStore.ts', 'AND accept_claim = ?', 'AND (? IS NULL OR 1)', ['test/inboxAcceptance.test.ts'], undefined, 'until rollback commits'],
  ['inbox: Accept ignores a claim lost during the template read', 'src/orchestrator/transfer/inbox.ts', "if (!store.setShareStatus(shareId, 'accepted', me.ownerId, me.email, claim)) throw new ShareNoLongerPending();", "store.setShareStatus(shareId, 'accepted', me.ownerId, me.email, claim);", ['test/inboxAcceptance.test.ts'], undefined, 'competing Accept during'],
  ['inbox: an address can settle a share bound elsewhere', 'src/store/inboxStore.ts', 'OR (to_owner IS NULL AND share_email_matches(to_email, @email))', 'OR (share_email_matches(to_email, @email))', ['test/inboxStore.test.ts'], undefined, 'account bound since lookup'],
  ['inbox: any verified address can settle an unbound share', 'src/store/inboxStore.ts', 'OR (to_owner IS NULL AND share_email_matches(to_email, @email))', 'OR (to_owner IS NULL AND @email IS NOT NULL)', ['test/inboxStore.test.ts'], undefined, 'only with its verified address'],
  ['inbox: a password username can settle an email delivery', 'src/store/inboxStore.ts', "    if (!ownerId.startsWith('user-')) return false;\n", '', ['test/inboxStore.test.ts'], undefined, 'only with its verified address'],
  ['members: known people include identities retained on removed seats', 'src/store/memberStore.ts', " AND m.status = 'active'\n          WHERE a.owner_id = ? AND i.user_id != ?", "\n          WHERE a.owner_id = ? AND i.user_id != ?", ['test/membersService.test.ts'], undefined, 'an active web-chat seat'],
  // A window's renewal writes only its own generation's row: one closed or taken over meanwhile stays so (HB-1708).
  ['members: a renewal brings back a window another watcher took over', 'src/store/memberStore.ts', "SET until = ? WHERE agent_id = ? AND seat = ? AND generation = ?`)\n      .run(until, agentId, seat, generation)", "SET until = ? WHERE agent_id = ? AND seat = ?`)\n      .run(until, agentId, seat)", ['test/memberRaces.test.ts'], undefined, 'taken over'],
  ['handles: one kept that names nobody is read as none', 'src/store/memberStore.ts', "  return normalizeHandle(v) ?? NAMES_NOBODY;", "  return normalizeHandle(v);", [HANDLES], undefined, 'older release'],
  // A dead link, or someone already on the agent on a chat app, is refused on a read, never waiting for the writer lock (HB-1708: refuseOnRead, also asked by a chat-app join before its transaction).
  ['invites: a refusal waits for the writer lock and answers 500 while another connection writes', 'src/orchestrator/members/invite.ts', "  if (!first.valid) throw new InviteInvalidError(first.reason);\n  if (!first.invite.webChat) readSeat(store, first.invite, accountId);\n", '', ['test/memberStore.test.ts'], undefined, 'refusal while another connection holds the writer lock'],
  ['handles: an invite made for a bare link can be used, and leads nowhere', 'src/orchestrator/members/invite.ts', "  if (!invite.webChat && invite.expectHandle === NAMES_NOBODY) return { valid: false, reason: 'names-nobody' };\n", "", [HANDLES], undefined, 'older release kept as typed'],
  ['handles: Reopen opens to anyone for an invite that named nobody', 'src/orchestrator/members/roster.ts', "    if (namedNobody && !expect) {", "    if (false) {", [HANDLES], undefined, 'older release kept as typed'],
  ['smaller: factors are listed before the second factor is given', 'src/api/signIn/secondFactor.ts', "    const shown = api.secondFactorGiven(req);", "    const shown = true;", [SMALLER], undefined, 'before the second factor'],
  ['smaller: "given" is true for any public pass', 'src/api/publicAccess.ts', "    return !!pass && !!ownerId && factorAt(req, pass, ownerId) > 0;", "    return !!pass;", [SMALLER], undefined, 'before the second factor'],
  ['smaller: an owner\'s passkey answer need not verify its user', 'src/api/signIn/secondFactor.ts', "            { challenge, origins: api.origins(), rpId, requireUserVerification: uvFor(ownerId) === 'required' },", "            { challenge, origins: api.origins(), rpId },", [SMALLER], undefined, 'passkey'],
  ['smaller: an owner\'s new passkey need not verify its user', 'src/api/signIn/secondFactor.ts', "        { challenge, origins: api.origins(), rpId, requireUserVerification: uvFor(ownerId) === 'required' },\n      );\n      if (store.secondFactorByCredential", "        { challenge, origins: api.origins(), rpId },\n      );\n      if (store.secondFactorByCredential", [SMALLER], undefined, 'passkey'],
  ['smaller: user verification is only preferred for owners', 'src/api/signIn/secondFactor.ts', "(api.hasOwnerRights(ownerId) ? 'required' : 'preferred');", "'preferred';", [SMALLER], undefined, 'passkey'],
  ['smaller: user verification is required of members too', 'src/api/signIn/secondFactor.ts', "(api.hasOwnerRights(ownerId) ? 'required' : 'preferred');", "'required';", [SMALLER], undefined, 'passkey'],
  ['smaller: the page puts the address in the button\'s own code', 'web/app/signin.js', "data-copy=\"${r.url}\" ${onAction('click', 'copyAndSay', [{ $: 'data', k: 'copy' }", "data-copy=\"${r.url}\" ${onAction('click', 'copyAndSay', [r.url", [SMALLER], undefined, 'data attribute'],
  ['switch: off leaves Funnel on', 'src/api/machine/reachRoutes.ts', "      const left = await removeFunnel(target, options, tally);", "      const left = {} as PublicRecovery;", [REACH], undefined, 'undoes all of it'],
  ['switch: off leaves the listener open', 'src/api/machine/reachRoutes.ts', "    await api.stopListener(publicSocket(answering));\n    if (!issue.warning) {", "    if (!issue.warning) {", [REACH]],
  ['switch: invited-only can be turned off while on', 'src/api/machine/reachRoutes.ts', "if (!on && api.config().on) return reply.code(409)", "if (false) return reply.code(409)", [REACH]],
  ['ceiling: set above the sign-in counts kept (HB-1442)', 'src/api/safeguards.ts', "failsCeiling: Math.min(num(env.HATCHABOT_PUBLIC_FAILS_CEILING, 100, 5, Number.MAX_SAFE_INTEGER), SIGNIN_COUNTS_KEPT),", "failsCeiling: num(env.HATCHABOT_PUBLIC_FAILS_CEILING, 100, 5, Number.MAX_SAFE_INTEGER),", [GUARDS]],
  ['safeguard a: password mode passes', 'src/api/safeguards.ts', "const modeOk = f.authMode === 'accounts' || f.authMode === 'identity';", "const modeOk = true;", [GUARDS]],
  ['safeguard b: an owner without a factor passes', 'src/api/safeguards.ts', "ok: claimed && without.length === 0,", "ok: claimed,", [GUARDS]],
  ['safeguard b: an unclaimed machine passes', 'src/api/safeguards.ts', "ok: claimed && without.length === 0,", "ok: without.length === 0,", [GUARDS]],
  ['safeguard c: invited-only off passes', 'src/api/safeguards.ts', "title: 'Only invited people', ok: f.invitedOnly,", "title: 'Only invited people', ok: true,", [GUARDS]],
  ['safeguard i: no automatic upgrades passes', 'src/api/safeguards.ts', "title: 'Automatic upgrades on the stable channel', ok: f.autoUpgrade.ok,", "title: 'Automatic upgrades on the stable channel', ok: true,", [GUARDS]],
  ['safeguard i: a pinned machine counts as upgrading', 'src/ops/autoUpgrade.ts', "if (pin && /^v[0-9]/.test(pin)) return", "if (false) return", [GUARDS]],
  ['accounts: two first-run requests both become account #1', 'src/orchestrator/accounts/localAccounts.ts', "        if (store.countLocalAccounts() > 0) return undefined;\n", '', [ACCOUNTS, ADOPTION], undefined, 'two first-run requests|rechecks an existing account'],
  ['accounts: a reset link used keeps the command-line tokens', 'src/orchestrator/accounts/localAccounts.ts', "      if (account.pwHash !== '') revokeCliTokensOf(account.id); // a reset, not a first claim\n", '', [NIGHT], undefined, 'claiming a reset link'],
  ['accounts: recovering with the code keeps the command-line tokens', 'src/orchestrator/accounts/localAccounts.ts', "      if (!store.recoverLocalAccount(id, spentRecoveryHash, pw, recovery)) return false;\n      revokeCliTokensOf(id);\n", "      if (!store.recoverLocalAccount(id, spentRecoveryHash, pw, recovery)) return false;\n", [NIGHT], undefined, 'recovering with the code'],
  ['accounts: a password set for someone keeps their command-line tokens', 'src/orchestrator/accounts/localAccounts.ts', "      if (!store.setLocalAccountPassword(id, pwHash, pwSalt, ifPwHash)) return false;\n      revokeCliTokensOf(id);\n", "      if (!store.setLocalAccountPassword(id, pwHash, pwSalt, ifPwHash)) return false;\n", [NIGHT], undefined, 'resetting someone'],
  ['doctor: a safeguard off is only a warning', 'src/doctor.ts', "out.push({ level: c.ok ? 'ok' : 'fail', text: `  ${c.letter}.", "out.push({ level: c.ok ? 'ok' : 'warn', text: `  ${c.letter}.", [GUARDS]],
  // The by-id routes' checks (src/api/agentChecks.ts, HB-1619): who may change, see or own, and what holds an agent.
  ['checks: another owner\'s agent is the caller\'s to change', 'src/api/agentChecks.ts', "    if (!agent || agent.ownerId !== ownerIdOf(req)) return undefined;", "    if (!agent) return undefined;", [CHECKS]],
  ['checks: any agent is visible without a role on it', 'src/api/agentChecks.ts', "return store.accessRole(agent.id, ownerIdOf(req)) ? agent : undefined;", "return agent;", [CHECKS]],
  ['checks: any account is the machine\'s owner', 'src/api/agentChecks.ts', "const ownsLocalHost = (req: FastifyRequest): boolean => store.isMachineOwner(ownerIdOf(req));", "const ownsLocalHost = (_req: FastifyRequest): boolean => true;", [CHECKS]],
  // Who owns this machine: the one answer (src/store/machineOwner.ts, HB-1686), and the places that ask it.
  ['owner: accounts starts with Google-owned data', 'src/store/machineOwner.ts', '      throw new IdentityOwnedDataError();', '      return;', ['test/start.test.ts'], undefined, 'before hand-over or listen'],
  ['owner: family accounts skips the ownership check before creating account #1', 'src/orchestrator/accounts/familyAccounts.ts', 'const made = support.transact((): boolean => {\n          store.assertAccountsModeSupported();', 'const made = support.transact((): boolean => {', ['test/start.test.ts'], undefined, 'Turn on family accounts'],
  ['owner: family accounts suggests enabling accounts on an identity-owned install', 'src/orchestrator/accounts/familyAccounts.ts', '        store.assertAccountsModeSupported();\n        let envSays', '        let envSays', ['test/start.test.ts'], undefined, 'Turn on family accounts'],
  ['owner: only whom the row for the machine belongs to', 'src/store/machineOwner.ts', "    ...ids(`SELECT id FROM local_accounts WHERE host_owner = 1 ORDER BY created_at`),\n", "", [OWNER]],
  ['owner: only an account made as the owner', 'src/store/machineOwner.ts', "    ...ids(`SELECT owner_id AS id FROM hosts WHERE kind = 'local' ORDER BY created_at`),\n", "", [OWNER]],
  ['owner: anyone signed in manages the accounts', 'src/api/signIn/accountsAuth.ts', "    if (!pid || !store.isMachineOwner(pid)) return undefined;", "    if (!pid) return undefined;", [OWNER]],
  ['owner: an owner\'s account can be removed', 'src/api/signIn/accountsAuth.ts', "if (store.isMachineOwner(target.id)) return reply.code(400).send({ error: 'The host owner account cannot be removed.' });", "", [OWNER]],
  // What a deleted account leaves (HB-1742): none of what is only theirs, and nothing of another account's.
  ["accounts: a deleted account's drafts, preferences, dismissals and proposals stay", 'src/store/accountStore.ts', '      this.forgetOwnerRows(id);\n', '', [OWNER_CLEANUP, ACCOUNTS], undefined, 'HB-1742'],
  ["accounts: a deleted account's clean-up takes every account's preferences", 'src/store/store.ts', 'DELETE FROM owner_prefs WHERE owner_id = ?`).run(ownerId).changes; }', 'DELETE FROM owner_prefs WHERE ? IS NOT NULL`).run(ownerId).changes; }', [OWNER_CLEANUP], undefined, "another account's"],
  // The one step that writes another account's rows (its agents naming the class), and a step's failure that must undo the delete.
  ["accounts: a deleted account's clean-up takes every account's class off its agents", 'src/store/classMembership.ts', 'WHERE class_id IN (SELECT id FROM agent_classes WHERE owner_id = ?)', 'WHERE class_id IN (SELECT id FROM agent_classes WHERE ? IS NOT NULL)', [OWNER_CLEANUP], undefined, 'leaves no agent naming'],
  ["accounts: a clean-up step that fails is swallowed, and the account deleted with half its rows", 'src/store/accountStore.ts', '      this.forgetOwnerRows(id);\n', '      try { this.forgetOwnerRows(id); } catch { /* mutant */ }\n', [OWNER_CLEANUP], undefined, 'fails part-way'],
  ['owner: a disabled account still has owner rights', 'src/api/safeguards.ts', "if (local) { if (!local.disabled) admins.set(id, local.username); continue; }", "if (local) { admins.set(id, local.username); continue; }", [GUARDS]],
  ['owner: the stand-in owner must hold a second factor', 'src/api/safeguards.ts', "      if (id.startsWith('user-')) admins.set(", "      admins.set(", [GUARDS]],
  ['checks: a busy agent is not refused', 'src/orchestrator/coordination/agentWork.ts', "(!(own && ownsReservation(id, own)) && isBusy(id))", "false", [CHECKS]],
  ['checks: an agent being archived is not refused', 'src/orchestrator/coordination/agentWork.ts', " || checks?.isArchiving?.(id)", "", [CHECKS]],
  ['consult: a completed turn skips the final recipient check', 'src/orchestrator/consult/consults.ts', "      if (!mayReceive()) return refused(403, 'Not allowed to consult that agent.');\n      return answer;", "      return answer;", [CONSULTS], undefined, 'before returning a delayed consult'],
  ['chat: an owner turn is returned after the agent changes hands', 'src/api/chat/webChat.ts', '      if (!canFinish(agent, me, reply)) return reply;', '', ['test/webChat.test.ts'], undefined, 'withholds an owner turn'],
  ['answers: a delayed private reply skips the current owner check', 'src/api/ownerReplies.ts', 'if (agentOwnerId(store, scope) === ownerIdOf(req)) return done(null, payload);', 'return done(null, payload);', ['test/agentView.test.ts'], undefined, 'delayed runtime diagnostic'],
  ['moves: peer receipt access allows other methods', 'src/api/signIn/auth.ts',
    "(REHOST_MOVE_RECEIPT.test(path) && (req.method === 'GET' || req.method === 'DELETE'))", 'REHOST_MOVE_RECEIPT.test(path)', ['test/moveReceipts.test.ts'], undefined, 'HB-1836'],
  ['moves: peer cancellation accepts an invalid id', 'src/api/signIn/auth.ts',
    "(REHOST_MOVE_RECEIPT.test(path) && (req.method === 'GET' || req.method === 'DELETE'))", "((REHOST_MOVE_RECEIPT.test(path) && req.method === 'GET') || req.method === 'DELETE')", ['test/moveReceipts.test.ts'], undefined, 'HB-1836'],
  ['moves: cancellation ignores the account identified at preflight', 'src/api/data/transferRoutes.ts',
    "req.headers[MOVE_OWNER_HEADER] === ownerId", 'true', ['test/moveReceipts.test.ts'], undefined, 'HB-1836'],
  ['moves: cancellation reports another account’s receipt', 'src/store/moveReceiptStore.ts',
    "if (!receipt || receipt.ownerId !== ownerId) return { state: 'unknown' };", "if (!receipt) return { state: 'unknown' };", ['test/migrate.test.ts'], undefined, 'HB-1836'],
  ['moves: destination skips its capacity preview', 'src/api/data/transferRoutes.ts',
    'const problem = ctx.lifecycle.capacity.problem(ownerId, () => ctx.ownsLocalHost(req));', 'const problem = undefined;', ['test/rehostIntegration.test.ts'], undefined, 'refuses a full destination'],
  ['moves: restore admits a delivery after the preflight account changes', 'src/api/data/transferRoutes.ts',
    'expectedOwner !== undefined && expectedOwner !== ownerId', 'false', ['test/migrate.test.ts'], undefined, 'HB-1836'],
  ['moves: an unseen move is reported cancelled but remains open', 'src/store/moveReceiptStore.ts',
    "').run(ownerId, id, now);", "').run(ownerId, id, 0);", ['test/migrate.test.ts'], undefined, 'a first restore delayed'],
  ['moves: first close keeps the old expiry', 'src/store/moveReceiptStore.ts',
    'SET closed = 1, created_at = ?, updated_at = ?', 'SET closed = 1, created_at = coalesce(created_at, ?), updated_at = ?', ['test/moveReceiptStore.test.ts'], undefined, 'HB-1837'],
  ['moves: source accepts cancellation for a different move or account', 'src/orchestrator/transfer/migrate.ts',
    "if ((cancel || answer?.state === 'failed') && !matches) return 'unknown';", '', ['test/migrate.test.ts'], undefined, 'HB-1836'],
  ['moves: a foreign delivery imports under an occupied move id', 'src/store/moveReceiptStore.ts',
    "if (receipt.ownerId !== r.ownerId) return 'closed' as const;", '', ['test/operationsBackground.test.ts'], undefined, 'a second account using the same move id'],
  ['moves: an invalid move header reaches import without a lease', 'src/orchestrator/transfer/migrate.ts',
    'if (moveHeader !== undefined && !moveId) throw new ClosedMoveError();', '', ['test/migrate.test.ts'], undefined, 'an invalid move header'],
  ['moves: a failed reply without a current retention deadline authorizes rollback', 'src/orchestrator/transfer/migrate.ts',
    "if (typeof duration !== 'number' || !(duration > 0 && duration <= MOVE_RETENTION_MS)) return 'unknown';", '', ['test/migrate.test.ts'], undefined, 'HB-1836'],
  ['moves: an expired closure survives the start intent write', 'src/orchestrator/transfer/migrate.ts',
    "typeof authority === 'object' && !currentClosure(authority)", 'false', ['test/migrate.test.ts'], undefined, 'expiry inside the start intent'],
  ['moves: recovery accepts a different move or account in its saved proof', 'src/orchestrator/transfer/migrate.ts',
    'proof.ownerId === p.destinationOwnerId && proof.move === p.moveId', 'true', ['test/operations.test.ts'], undefined, 'a cached closure'],
  ['moves: recovery reuses an expired closure to start the source', 'src/orchestrator/transfer/migrate.ts',
    'matching && currentClosure(authority)', 'matching', ['test/operations.test.ts'], undefined, 'a cached closure'],
  ['moves: a poll silently renews an expired receipt', 'src/store/moveReceiptStore.ts',
    "return { state: 'unknown' };\n      }\n      const at", "}\n      const at", ['test/migrate.test.ts'], undefined, 'original receipt deadline'],
  ['moves: recovery polls before verifying the provisional start has stopped', 'src/orchestrator/transfer/migrate.ts',
    'await stopAndConfirm(deps.provider, p.runtimeRef);', '', ['test/operations.test.ts'], undefined, 'unverified stop|legacy refusal'],
  ['moves: an owner absence report skips cancellation', 'src/orchestrator/transfer/migrate.ts',
    "if (action === 'start-here') {", 'if (false) {', ['test/operations.test.ts'], undefined, 'the owner may say it is not there'],
  ['moves: a live import offers a manual restart', 'src/orchestrator/transfer/migrate.ts',
    "if (state === 'running') {", 'if (false) {', ['test/migrate.test.ts'], undefined, 'wins admission between'],
  ['moves: an owner restart ignores a landed cancellation response', 'src/orchestrator/transfer/migrate.ts',
    "if (state === 'landed') {", 'if (false) {', ['test/migrate.test.ts'], undefined, 'wins admission between'],
  ['moves: the upgrade renews receipts still open', 'src/store/schemaVersion.ts',
    "strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE closed = 1", "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')", ['test/moveReceiptStore.test.ts'], undefined, 'upgrading retains'],
  ['moves: the destination keeps reporting an expired closure', 'src/store/moveReceiptStore.ts',
    "if (closedUntil > now) return", 'if (true) return', ['test/migrate.test.ts'], undefined, 'original receipt deadline'],
  ['moves: an unavailable cancellation releases the source on the first owner choice', 'src/orchestrator/transfer/migrate.ts',
    "if (typeof state !== 'object') {", 'if (false) {', ['test/operations.test.ts'], undefined, 'the owner may say it is not there'],
  ["moves: a refused settlement write releases Start after export", "src/orchestrator/coordination/operations.ts",
    "row.kind === 'migrate' && stepReached(row.kind, row.step, 'exported')", "false", ["test/operationsBackground.test.ts"], undefined, "a refused settlement write"],
  ["moves: a refused settlement write releases Start after a worded refusal", "src/orchestrator/coordination/operations.ts",
    "row.kind === 'migrate' && stepReached(row.kind, row.step, 'exported')", "row.kind === 'migrate' && row.step === 'exported'", ["test/operationsBackground.test.ts"], undefined, "a refused settlement write"],
  ["moves: an abandoned exported move waits for a restart", "src/orchestrator/lifecycle/operationsResume.ts",
    "op.status === 'running' ? stepReached(op.kind, op.step, 'exported')", "op.status === 'running' ? false", ["test/operationsBackground.test.ts"], undefined, "retries a running exported move"],
  ["moves: a stalled restore holds the mover after the deadline", "src/orchestrator/transfer/migrate.ts",
    "Promise.race([reply, expired])", "Promise.race([reply, expired.catch(() => reply)])", ["test/migrate.test.ts"], undefined, "a restore stalled before"],
  ["moves: an oversized peer reply supplies settlement proof", "src/orchestrator/transfer/migrate.ts",
    "bytes > 1024 * 1024", "bytes > 2 * 1024 * 1024", ["test/migrate.test.ts"], undefined, "an oversized"],
  ["moves: reconciliation waits past its per-request deadline", "src/orchestrator/transfer/migrate.ts",
    "deadlineMs = 20_000,", "deadlineMs = 40_000,", ["test/migrate.test.ts"], undefined, "each reconciliation call has its own deadline"],
  ["moves: a preview reserves a move id", "src/orchestrator/transfer/migrate.ts",
    "req.offerMove && reasons.length === 0", "reasons.length === 0", ["test/migrate.test.ts"], undefined, "only a successful preflight"],
  ["moves: a refused preflight reserves an id", "src/orchestrator/transfer/migrate.ts",
    "req.offerMove && reasons.length === 0", "req.offerMove", ["test/migrate.test.ts"], undefined, "only a successful preflight"],
  ["moves: a full account can reserve another first delivery", "src/store/moveReceiptStore.ts",
    "MAX_RECEIPTS_PER_ACCOUNT - 1", "MAX_RECEIPTS_PER_ACCOUNT", ["test/moveReceiptStore.test.ts"], undefined, "caps retained cancellations"],
  ["moves: a full account can retain another cancellation", "src/store/moveReceiptStore.ts",
    "MAX_CANCELLATIONS_PER_ACCOUNT - 1", "MAX_CANCELLATIONS_PER_ACCOUNT", ["test/moveReceiptStore.test.ts"], undefined, "caps retained cancellations"],
  ["moves: preflight allows a seventeenth open offer", "src/store/moveReceiptStore.ts",
    "const MAX_OFFERS_PER_ACCOUNT = 16", "const MAX_OFFERS_PER_ACCOUNT = 17", ["test/moveReceiptStore.test.ts"], undefined, "16 most recent open offers"],
  ["moves: a preflight evicts another account's open offer", "src/store/moveReceiptStore.ts",
    "FROM move_offers offer WHERE offer.owner_id = ?", "FROM move_offers offer WHERE ? IS NOT NULL", ["test/moveReceiptStore.test.ts"], undefined, "16 most recent open offers"],
  ["moves: an unused offer can be cancelled by another account", "src/store/moveReceiptStore.ts",
    "this.openOfferOwner(id, now) !== ownerId", "!this.openOfferOwner(id, now)", ["test/migrate.test.ts"], undefined, "a move can use a retained preflight"],
  ["moves: a foreign cancellation evicts the owner's usable offer", "src/store/moveReceiptStore.ts",
    "c.owner_id = offer.owner_id AND c.move_id = offer.id", "c.move_id = offer.id", ["test/moveReceiptStore.test.ts"], undefined, "16 most recent open offers"],
  ["moves: an expired offer can admit or cancel a move", "src/store/moveReceiptStore.ts",
    "AND issued_at > ? AND issued_at <= ?", "AND ? IS NOT NULL AND issued_at <= ?", ["test/moveReceiptStore.test.ts"], undefined, "an expired or undated"],
  ["moves: a clock correction before issue authorizes the offer", "src/store/moveReceiptStore.ts",
    "AND issued_at > ? AND issued_at <= ?", "AND issued_at > ? AND ? IS NOT NULL", ["test/moveReceiptStore.test.ts"], undefined, "an expired or undated"],
  ["moves: first admission leaves its offer open after pruning", "src/store/moveReceiptStore.ts",
    "this.db.prepare('DELETE FROM move_offers WHERE id = ?').run(r.id);", "", ["test/migrate.test.ts"], undefined, "a pruned landed receipt"],
  ["moves: an unseen cancellation overwrites missing outcome history", "src/store/moveReceiptStore.ts",
    "if (this.openOfferOwner(id, now) !== ownerId) return { state: 'unknown' };", "", ["test/migrate.test.ts"], undefined, "a pruned landed receipt"],
  ["moves: first admission consumes a different account’s offer", "src/store/moveReceiptStore.ts",
    "this.openOfferOwner(r.id, now) !== r.ownerId", "!this.openOfferOwner(r.id, now)", ["test/migrate.test.ts"], undefined, "cancelling an unseen delivery first"],
  ["moves: a delivery after pruning can import without its offer", "src/store/moveReceiptStore.ts",
    "if (isOfferedMoveId(r.id))", "if (false)", ["test/migrate.test.ts"], undefined, "a pruned landed receipt"],
  ["moves: one account’s unseen cancellation blocks another account", "src/store/moveReceiptStore.ts",
    "FROM move_cancellations WHERE owner_id = ? AND move_id = ?", "FROM move_cancellations WHERE ? IS NOT NULL AND move_id = ?", ["test/migrate.test.ts"], undefined, "cancelling an unseen delivery first"],
  ["moves: an unseen cancellation admits a late restore", "src/store/moveReceiptStore.ts",
    "if (this.cancellation(r.id, r.ownerId, now)?.state === 'failed') return 'closed' as const;", "", ["test/migrate.test.ts"], undefined, "a first restore delayed"],
  ["moves: an expired unseen cancellation reports failure", "src/store/moveReceiptStore.ts",
    "return remaining > 0 ? { state: 'failed'", "return true ? { state: 'failed'", ["test/migrate.test.ts"], undefined, "a first restore delayed"],
  ["moves: the remaining time reported on a failed import is renewed", "src/store/moveReceiptStore.ts",
    "closedForMs: closedUntil - now", "closedForMs: MOVE_RETENTION_MS", ["test/migrate.test.ts"], undefined, "original receipt deadline"],
  ["moves: a landed reply can name a different move", "src/orchestrator/transfer/migrate.ts",
    "answer.move !== undefined && answer.move !== moveId", "false", ["test/migrate.test.ts"], undefined, "explicitly mismatched landed"],
  ["moves: a landed reply can name a different account", "src/orchestrator/transfer/migrate.ts",
    "ownerId !== undefined && answer.ownerId !== undefined && answer.ownerId !== ownerId", "false", ["test/migrate.test.ts"], undefined, "explicitly mismatched landed"],
  ["moves: a monotonic deadline can survive a reboot", "src/orchestrator/transfer/migrate.ts",
    "proof.bootId === currentBootId() && ", "", ["test/operations.test.ts"], undefined, "unfinished start revalidates"],
  ["moves: a backwards clock extends an in-process closure", "src/orchestrator/transfer/migrate.ts",
    "performance.now() + 1000 < proof.monotonicDeadline", "true", ["test/migrate.test.ts"], undefined, "expiry inside the start intent"],
  ["moves: a fresh cancellation with too little time authorizes a start", "src/orchestrator/transfer/migrate.ts",
    "typeof fresh !== 'object' || !currentClosure(fresh)", "typeof fresh !== 'object'", ["test/migrate.test.ts"], undefined, "expiry inside the start intent"],
  ["moves: a legacy rollback without start intent skips runtime verification", "src/orchestrator/transfer/migrate.ts",
    "if (!handedOff) {", "if (!handedOff && row.params.undoStart) {", ["test/operations.test.ts"], undefined, "legacy refusal"],
  ["moves: file import accepts a move id", "src/api/data/transferRoutes.ts",
    "req.headers[MOVE_HEADER] !== undefined || req.headers[MOVE_OWNER_HEADER] !== undefined", "req.headers[MOVE_OWNER_HEADER] !== undefined", ["test/migrate.test.ts"], undefined, "file import refuses"],
  ["moves: file import accepts a move account header", "src/api/data/transferRoutes.ts",
    "req.headers[MOVE_HEADER] !== undefined || req.headers[MOVE_OWNER_HEADER] !== undefined", "req.headers[MOVE_HEADER] !== undefined", ["test/migrate.test.ts"], undefined, "file import refuses"],
  ["moves: an inconclusive retry discards manual confirmation", "src/orchestrator/transfer/migrate.ts",
    "if (landed === 'unknown' && manualConfirmation) return holdForBlockedDelivery(op, name, !!peer);", "", ["test/operations.test.ts"], undefined, "the owner may say it is not there"],
  ["moves: an unverified stop discards manual confirmation", "src/orchestrator/transfer/migrate.ts",
    "if (manualConfirmation && err instanceof UnconfirmedStop) return holdForBlockedDelivery(op, name, !!peer);", "", ["test/operations.test.ts"], undefined, "the owner may say it is not there"],
  ["moves: a live import leaves a pending manual restart available", "src/orchestrator/transfer/migrate.ts",
    "return active ? 'running' : 'unknown';", "return 'unknown';", ["test/operations.test.ts"], undefined, "manual confirmation is withdrawn"],
  ["moves: a returned receipt ignores time spent in transit", 'src/orchestrator/transfer/migrate.ts',
    "closedUntil <= Date.now() || started + duration <= performance.now()", "closedUntil <= Date.now()", ['test/migrate.test.ts'], undefined, "a closure that expires in transit"],
  ["moves: an explicit arrival mismatch falls back to a matching slug", 'src/orchestrator/transfer/migrate.ts',
    "if (told === 'mismatch') return 'unknown';", "", ['test/migrate.test.ts'], undefined, "explicitly mismatched landed"],
  ["moves: preflight exports after seeing an unrelated arrival", 'src/orchestrator/transfer/migrate.ts',
    "probe === undefined || probe === 'mismatch'", "probe === undefined", ['test/migrate.test.ts'], undefined, "a move probe explicitly naming"],
  ["moves: a reusable id can authorize rollback after its history expires", 'src/orchestrator/transfer/migrate.ts',
    "if (!(elapsed >= 0 && elapsed < MOVE_RETENTION_MS)) {", "if (false) {", ['test/migrate.test.ts'], undefined, "a legacy move with potentially pruned history"],
  ["moves: a reboot reuses a legacy send clock", 'src/orchestrator/transfer/migrate.ts',
    "sent?.bootId === currentBootId() ? performance.now() - sent.started : NaN", "performance.now() - (sent?.started ?? 0)", ['test/migrate.test.ts'], undefined, "a legacy move with potentially pruned history"],
  ['moves: a held legacy failure prevents checking a later arrival', 'src/orchestrator/transfer/migrate.ts',
    "row.status !== 'held' && matching", 'matching', ['test/migrate.test.ts'], undefined, 'a legacy move with potentially pruned history'],
  ['moves: a short renewal loses the pending owner confirmation', 'src/orchestrator/transfer/migrate.ts',
    "fresh !== 'running' && fresh !== 'landed' && row.recovery?.actions.some(a => a.action === 'delivery-blocked')", 'false', ['test/operations.test.ts'], undefined, 'the owner may say it is not there'],
  ['moves: an admission expires another account’s receipts', 'src/store/moveReceiptStore.ts',
    'DELETE FROM move_receipts WHERE owner_id = ? AND created_at < ?', 'DELETE FROM move_receipts WHERE ? IS NOT NULL AND created_at < ?', ['test/moveReceiptStore.test.ts'], undefined, 'HB-1831'],
  ['moves: expiry removes a delivery still reading its file', 'src/store/moveReceiptStore.ts',
    'AND NOT EXISTS (SELECT 1 FROM move_request_leases WHERE move_id = move_receipts.id AND op_id IS NULL)', '',
    ['test/operationsBackground.test.ts'], undefined, 'a refused restore by owner-b leaves an expired but unpacking import free to land'],
  ['class: a detail view names a class belonging to another account', 'src/orchestrator/lifecycle/agentView.ts', 'className: cls?.ownerId === viewerId ? cls?.name : undefined,', 'className: cls?.name,', ['test/agentView.test.ts'], undefined, 'shows the class name only'],
  ['class: a pending detach answers before the caller owns the class', 'src/api/agents/classRoutes.ts',
    "    if (!cls || cls.ownerId !== ownerIdOf(req)) return { status: 404, body: { error: 'Not found' } };\n    const refusal = ctx.settings.classes.classEditRefusal(cls);\n    if (refusal) return refusal;\n    const parsed = ClassEditBody",
    "    const refusal = ctx.settings.classes.classEditRefusal(cls);\n    if (refusal) return refusal;\n    if (!cls || cls.ownerId !== ownerIdOf(req)) return { status: 404, body: { error: 'Not found' } };\n    const parsed = ClassEditBody", ['test/start.test.ts'], undefined, 'HB-1819'],
  ['class: an assignment reads a destination outside its owner', 'src/store/classMembership.ts',
    "WHERE owner_id = ? AND id = ?').get(ownerId, id)", "WHERE id = ?').get(id)", ['test/agentClasses.test.ts'], undefined, 'HB-1829'],
  ['class: a foreign destination takes a source hold before the assignment is refused', 'src/api/agents/classRoutes.ts',
    "if (classId !== null && !seenCls) return reply.code(404).send({ error: 'No such class.' });",
    "", ['test/agentClasses.test.ts'], undefined, 'HB-1829'],
  ['class: a refused delete enters the class queue', 'src/api/agents/classRoutes.ts',
    "if (!readOwnedClass()) return reply.code(404).send({ error: 'Not found' });", '', ['test/agentClasses.test.ts'], undefined, "outside the owner's busy class queue"],
  ['class: an admitted delete skips the ownership check in its queue turn', 'src/api/agents/classRoutes.ts',
    'const cls = readOwnedClass();', 'const cls = store.getAgentClass(id);', ['test/agentClasses.test.ts'], undefined, 'an admitted delete rechecks ownership'],
  ['class: an edit answers after losing the class', 'src/orchestrator/lifecycle/classChanges.ts', 'if (current && current.ownerId !== cls.ownerId) return undefined;', '', ['test/agentClassChanges.test.ts'], undefined, 'when a class moves'],
  ['class: a deletion names another owner’s container', 'src/api/agents/classRoutes.ts', 'lines.length && agentWorkState(store, members[i]!.id)?.ownerId === cls.ownerId', 'lines.length', ['test/agentClassChanges.test.ts'], undefined, 'split-owner class'],
  ['sources: an adopted agent still counts in its former owner’s switch', 'src/orchestrator/sources/aiSources.ts', 'if (!owns(id)) continue;', '', ['test/agentClassChanges.test.ts'], undefined, 'after a sibling limit update'],
  ['sources: a default change counts adopted agents', 'src/orchestrator/sources/aiSources.ts', '[...applied].filter(([id]) => owns(id))', '[...applied]', ['test/agentClassChanges.test.ts'], undefined, 'after a sibling limit update'],
  ['sources: a switch names a foreign container diagnostic', 'src/orchestrator/sources/aiSources.ts', '!!k && owns(k.id)', '!!k', ['test/agentClassChanges.test.ts'], undefined, 'after a sibling limit update'],
  ['sources: an adoption answers after losing its target', 'src/api/usage/aiSourceRoutes.ts', 'if (now && !visible(now)) return reply.code(404)', 'if (false) return reply.code(404)', ['test/agentClassChanges.test.ts'], undefined, 'access at delivery'],
  ['sources: a default change returns a foreign profile', 'src/orchestrator/sources/aiSources.ts', 'if (source && source.ownerId !== ownerId)', 'if (false)', ['test/agentClassChanges.test.ts'], undefined, 'access at delivery'],
  ['sources: a migration answers after losing its source', 'src/orchestrator/sources/aiSources.ts', 'if (source?.ownerId !== ownerId)', 'if (false)', ['test/agentClassChanges.test.ts'], undefined, 'access at delivery'],
  ['sources: a migration answers after losing the machine', 'src/orchestrator/sources/aiSources.ts', 'if (!store.isMachineOwner(ownerId))', 'if (false)', ['test/agentClassChanges.test.ts'], undefined, 'access at delivery'],
  ['roster: the machine-wide list answers after losing the machine', 'src/orchestrator/lifecycle/agentList.ts', 'if (all && !machine) return undefined;', '', ['test/agentView.test.ts'], undefined, 'after a second machine'],
  ['roster: tiles use the agent rows from before the machine reads', 'src/orchestrator/lifecycle/agentList.ts', 'return projectTiles(viewer, visible, machine, observed);', 'return projectTiles(viewer, agents, machine, observed);', ['test/agentView.test.ts'], undefined, 'after a second machine'],
  ['answers: HTTP Start looks up work after losing the agent', 'src/api/agents/lifecycleRoutes.ts', 'refuseAgentWork(agent, reply, { ownerRequired: true })', 'refuseAgentWork(agent, reply)', [CHECKS], undefined, 'early start refusal'],
  ['roster: visibility and tile fields straddle adoption', 'src/orchestrator/lifecycle/agentList.ts', "store.transact(project, 'immediate')", 'project()', ['test/agentView.test.ts'], undefined, 'one SQLite snapshot'],
  ['recent: visibility and previews straddle adoption', 'src/orchestrator/conversation/conversations.ts', "store.transact(readRows, 'immediate')", 'readRows()', ['test/agentView.test.ts'], undefined, 'one SQLite snapshot'],
  ['answers: master and child ownership straddle adoption', 'src/orchestrator/definition/definitionPush.ts', 'store.transact(report)', 'report()', ['test/definitionService.test.ts'], undefined, 'one ownership snapshot'],
  ['sources: migration authority and report straddle adoption', 'src/orchestrator/sources/aiSources.ts', 'store.transact(project)', 'project()', ['test/agentClassChanges.test.ts'], undefined, 'migration report snapshot'],
  ['recent: a continuing member sees the former owner preview', 'src/orchestrator/conversation/conversations.ts', 'previewFor(record, recentViewerOf(a, me),', 'previewFor(record, recentViewerOf(before, me),', ['test/conversationsService.test.ts'], undefined, 'after a sibling waits'],
  ['class: membership ignores the class owner', 'src/orchestrator/lifecycle/classChanges.ts', "a.ownerId === cls.ownerId && a.state !== 'ARCHIVED'", "a.state !== 'ARCHIVED'", ['test/agentSettings.test.ts']],
  ['answers: an owner-required Start uses a foreign operation', 'src/orchestrator/coordination/agentWork.ts', "if ((starting || checks?.ownerRequired) && !owns)", "if (false)", ['test/agentBusy.test.ts'], undefined, 'one snapshot across an adoption'],
  ['answers: a finished definition child keeps its earlier result', 'src/orchestrator/definition/definitionPush.ts', 'if (agentOwnerId(store, id) !== ownerId) {', 'if (false) {', ['test/definitionService.test.ts'], undefined, 'projects a finished child'],
  ['checks: an operation on disk never refuses', 'src/api/agentChecks.ts', "sendRefusal(reply, agentWorkRefusal(agent.id, { store, requesterId: ownerIdOf(reply.request), operationOnly: true }));", "false;", [CHECKS]],
  ['checks: another account sees the private refusal details', 'src/orchestrator/coordination/agentWork.ts', "if (owns) return { message: operationWords(operation)", "if (true) return { message: operationWords(operation)", ['test/agentView.test.ts'], undefined, 'scopes backup restore replies when the agent belongs to keeper'],
  ['checks: invite refuses as the local owner', 'src/api/chat/memberRoutes.ts', "refuseAgentWork(joiningAgent, reply, { audience: 'invitee' })", "refuseAgentWork(joiningAgent, reply)", ['test/invite.test.ts'], undefined, 'exact invitee refusal'],
  ['checks: a copied reservation admits work under a later holder', 'src/orchestrator/coordination/reservations.ts', "return reservations.get(agentId) === reservation;", "return reservation.agentId === agentId && reservation.held;", ['test/agentBusy.test.ts'], undefined, 'live reservation'],
  // Since HB-1816 two checks cover it, each with a mutant of its own: the work guard two lines on reads the owner before the operation
  // (ownerRequired), and the owner-only reply answers 404 to a caller who no longer owns the agent. The guard stays as a second check.
  ['checks: attach skips ownership after checking a pasted token', 'src/orchestrator/channels/botChanges.ts', "if (now?.ownerId !== caller.me) return refuse(404, 'Not found');", "", ['test/channelChanges.test.ts'], 'equivalent', 'adoption during verification'],
  ['checks: attach skips ownership after provisioning', 'src/orchestrator/channels/botChanges.ts', "if (latest?.ownerId !== caller.me) {", "if (false) {", ['test/channelChanges.test.ts'], undefined, 'adoption during provisioning'],
  ['checks: a busy check skips the operation on disk', 'src/orchestrator/coordination/agentWork.ts', "if (operation && !(checks?.deleting && holdDeleteEnds(operation)))", "if (false)", [CHECKS]],
  // A wake once "Rebuild here, empty" is chosen, before a rebuild has made its volume, is refused (HB-1733 review 2): wakeAgent wakes no held agent, so it was answered as done.
  ['checks: a wake of an agent whose "Rebuild here, empty" has not made its volume is answered as done, and wakes nothing', 'src/api/agentChecks.ts', "asked === 'wake' ? wakeRefusal(store, agent.id) : dockerHoldRefusal(store, agent.id)", "dockerHoldRefusal(store, agent.id)", ['test/dockerHold.test.ts'], undefined, 'review 2 #4'],
  // An agent that had a volume, whose own volume is not on this Docker, is held by itself (HB-1739): the routes refuse it with its words.
  ['checks: Retry, Start, Rebuild and Restore of an agent held by itself are taken, not refused with words of its own volume', 'src/api/agentChecks.ts', "    if (!held) return false;\n", "    return false;\n", ['test/dockerHold.test.ts'], undefined, 'refused with its words, a message wakes no sleeping one'],
];

/**
 * What is wrong with each malformed entry, checked before anything runs. An
 * entry whose tests were not a list of test files ran `vitest run` with none
 * named, the whole suite: "killed" by any failure anywhere, or by the time
 * limit (HB-0867 review). test/publicAccessMutants.test.ts runs `--check`.
 */
const malformed = MUTANTS.flatMap((m) => {
  const [name, file, find, replace, tests, note, named] = m;
  const why = [];
  if (m.length < 5 || m.length > 7) why.push(`${m.length} fields, not 5 to 7`);
  if (typeof name !== 'string' || !name) why.push('no name');
  const there = typeof file === 'string' && existsSync(join(root, file));
  if (!there) why.push(`no file ${JSON.stringify(file)}`);
  if (typeof find !== 'string' || !find) why.push('no text to find');
  // Exactly once: the run changes the first place it is, which was another
  // line than the one meant when the text was also part of a longer line, or
  // was there twice (HB-0867 review).
  else if (there) {
    const times = readFileSync(join(root, file), 'utf8').split(find).length - 1;
    if (times !== 1) why.push(times ? `its text is there ${times} times, not once` : 'its text is not there');
  }
  if (typeof replace !== 'string') why.push(`what replaces the text is ${JSON.stringify(replace)}, not text`);
  if (!Array.isArray(tests) || !tests.length) why.push(`its tests are ${JSON.stringify(tests)}, not a list of test files`);
  else for (const t of tests) if (typeof t !== 'string' || !/^test\/.+\.test\.(?:ts|tsx|mjs)$/.test(t) || !existsSync(join(root, t))) why.push(`no test file ${JSON.stringify(t)}`);
  if (note !== undefined && note !== 'equivalent') why.push(`its note is ${JSON.stringify(note)}, not 'equivalent'`);
  if (named !== undefined && (typeof named !== 'string' || !named)) why.push(`its test names are ${JSON.stringify(named)}, not a pattern`);
  return why.length ? [`${typeof name === 'string' && name ? name : JSON.stringify(name)}: ${why.join('; ')}`] : [];
});
const names = MUTANTS.map((m) => m[0]);
for (const n of new Set(names.filter((n, i) => names.indexOf(n) !== i))) malformed.push(`${n}: the name is used twice`);
if (malformed.length) {
  for (const line of malformed) console.log(`✗ malformed: ${line}`);
  console.log(`${malformed.length} of ${MUTANTS.length} entries malformed: nothing was run (update this script)`);
  process.exit(2);
}
/** What the unmutated copy must pass: each test file any mutant runs, once. */
const BASE_TESTS = [...new Set(MUTANTS.flatMap((m) => m[4]))];
let jobs = 1, jobsGiven = false, check = false;
const only = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--jobs' && !jobsGiven && /^[1-4]$/.test(args[i + 1] ?? '')) {
    jobs = Number(args[++i]); jobsGiven = true;
  } else if (arg === '--check' && !check) check = true;
  else if (arg && !arg.startsWith('-')) only.push(arg);
  else {
    console.error(`Invalid argument ${JSON.stringify(arg)}. Use --jobs 1..4, --check, or name filters.`);
    process.exit(2);
  }
}
if (check) {
  console.log(`${MUTANTS.length} mutants, each well formed`);
  process.exit(0);
}

const selected = MUTANTS.filter(([name]) => !only.length || only.some((word) => name.includes(word)));
if (!selected.length) {
  console.error('No mutants match the name filters: nothing was run.');
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), 'hb-mutants-'));
let survived = 0, killed = 0, skipped = 0;
const copy = (name, source = root) => {
  const dir = join(work, name);
  mkdirSync(dir);
  // deploy/: doctor's tests run the real service installer, which reads its unit template.
  for (const d of ['src', 'test', 'web', 'docs', 'scripts', 'deploy']) cpSync(join(source, d), join(dir, d), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'channels.json', '.env.example']) cpSync(join(source, f), join(dir, f));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  return dir;
};
// No mutant below touches src/ops/tailnet.ts's rule that, under a test
// runner, nothing changes Tailscale unless the test names its own shim: a
// mutant of THAT rule would let a test run the real `tailscale funnel`.
const env = { ...process.env };
delete env.HATCHABOT_TAILSCALE_BIN;
const run = (cwd, files, { named, baseline = false } = {}) => new Promise((done) => {
  execFile('npx', ['vitest', 'run', ...(baseline ? [] : ['--bail=1']), ...files, ...(named ? ['-t', named] : [])],
    { cwd, env, encoding: 'utf8', timeout: baseline ? 900_000 : 300_000, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout, stderr) => done({ status: error ? Number.isInteger(error.code) && !error.signal ? error.code : null : 0,
      signal: error?.signal, error: error?.message, stdout, stderr }));
});
const mutate = async (dir, [name, file, find, replace, tests, note, named]) => {
  const path = join(dir, file);
  let original;
  try {
    original = readFileSync(path, 'utf8');
    if (original.split(find).length !== 2) throw new Error(`the guard's text was not found once in ${file} (update this script)`);
    writeFileSync(path, original.replace(find, replace));
    // One failing assertion kills this mutant; the unmutated baseline below
    // still runs every test without bail, so unrelated failures cannot pass it.
    const r = await run(dir, tests, { named });
    if (r.status === null) throw new Error(`test command did not complete${r.signal ? ` (${r.signal})` : ''}: ${r.error}`);
    // (A name pattern that matches no test runs nothing and exits 0: reported as survived, which is the truth.)
    if (r.status === 0) {
      if (note === 'equivalent') { console.log(`~ ${name} — survives, as expected (another check covers it)`); skipped++; }
      else { console.log(`✗ ${name} — SURVIVED: ${tests.join(', ')}${named ? ` (tests named "${named}")` : ''} still pass without this guard`); survived++; }
    } else { console.log(`✓ ${name}`); killed++; }
  } catch (error) {
    console.log(`✗ ${name} — could not check: ${error.message || error}`);
    survived++;
  } finally {
    if (original !== undefined) writeFileSync(path, original);
  }
};
try {
  // Only the worker that owns a copy ever mutates it; restore before it takes
  // another entry, even after a failed child process. No worker shares files
  // with another worker or with the untouched baseline.
  const baseline = copy('baseline');
  const workers = Array.from({ length: Math.min(jobs, selected.length) }, (_, i) => copy(`worker-${i + 1}`, baseline));
  let next = 0;
  const completed = await Promise.allSettled(workers.map(async (dir) => {
    while (next < selected.length) await mutate(dir, selected[next++]);
  }));
  for (const result of completed) if (result.status === 'rejected') {
    console.log(`✗ worker failed: ${result.reason?.message || result.reason}`); survived++;
  }
  // The copy must pass untouched, or "killed" means nothing: every file a
  // mutant runs, whole, taken from the list so none is left out (HB-0645:
  // five were, among them the guest door's).
  const base = await run(baseline, BASE_TESTS, { baseline: true });
  if (base.status !== 0) {
    console.log('✗ the unmutated copy does not pass its own tests: every result above is void');
    // Which ones, so it can be told from a slow machine (status null: the time limit).
    console.log(`  (exit ${base.status}${base.signal ? `, ${base.signal}` : ''})`);
    for (const line of `${base.stdout}\n${base.stderr}`.split('\n').filter((l) => /×|FAIL|AssertionError|Error:|Test Files|Tests  /.test(l)).slice(0, 40)) console.log(`  ${line.trim()}`);
    survived++;
  }
  console.log(`${killed} killed, ${survived} survived, ${skipped} not counted`);
  process.exitCode = survived ? 1 : 0;
} finally {
  rmSync(work, { recursive: true, force: true });
}
