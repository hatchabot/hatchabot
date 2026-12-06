import type Database from 'better-sqlite3';

/**
 * Who owns this machine: the one answer (HB-1686). Every place that asks (the
 * guard on a machine route, who manages accounts, who must hold a second
 * factor, whose bots may carry a recovery link, whom the health report is
 * for) asks here: through `Store.machineOwners` and `Store.isMachineOwner`,
 * or straight from the file, as `hatchabot doctor` does.
 *
 * An owner is whoever the row for this machine belongs to (the account the
 * install was handed to: `dev-owner` with one shared password, the Google
 * account that took it over, account #1), and every local account made as
 * its owner (account #1, or `hatchabot accounts create --host-owner`). The
 * row's owner comes first: the one a notice goes to.
 *
 * It was worked out in nine places, three ways, and they parted in two
 * states: an owner made from the command line beside a Google owner, and
 * account #1 on a database a Google account had set up. Each could manage
 * the accounts and was refused every machine route.
 *
 * Whether an account may act at all (a disabled one may not) is not asked
 * here: the sign-in refuses it before any of these is reached.
 */
export function machineOwners(db: Database.Database): string[] {
  // A database from before a table (the doctor opens any): nobody.
  const ids = (sql: string): string[] => {
    try { return (db.prepare(sql).all() as Array<{ id: string }>).map((r) => r.id); } catch { return []; }
  };
  return [...new Set([
    ...ids(`SELECT owner_id AS id FROM hosts WHERE kind = 'local' ORDER BY created_at`),
    ...ids(`SELECT id FROM local_accounts WHERE host_owner = 1 ORDER BY created_at`),
  ])];
}
