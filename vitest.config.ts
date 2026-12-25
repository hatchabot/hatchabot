import { configDefaults, defineConfig } from 'vitest/config';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default defineConfig({
  test: {
    // Only this checkout's tests. Claude Code's agent worktrees live under
    // .claude/worktrees inside the repo, each a full copy with its own test/:
    // a run from here found four of them and ran 17,836 tests, theirs mid-edit
    // (2026-10-23). review-artifacts holds audit probes, not tests.
    exclude: [...configDefaults.exclude, '.claude/**', 'review-artifacts/**'],
    // No test reaches the real Telegram (test/support/noTelegram.ts, HB-1437),
    // and each starts with no agent held (test/support/freshReservations.ts, HB-0873).
    // First, before anything reads it: a temp folder that is one PATH entry,
    // absolute and with no `:` (test/support/tempFolder.ts, HB-1915).
    setupFiles: ['test/support/tempFolder.ts', 'test/support/ownDataFolder.ts', 'test/support/noTelegram.ts', 'test/support/freshReservations.ts', 'test/support/freshSettings.ts'],
    // A run that leaves a new file in the checkout fails, naming it (HB-1550).
    globalSetup: ['test/support/checkoutStaysClean.ts'],
    // Thirty seconds for every test, not Vitest's five. CI's runners share this
    // machine with other projects' jobs (load average 40 to 80), and a test
    // that loads src/api/routes.ts or runs real scripts then takes 6 to 9 s.
    // Given file by file (HB-0800, HB-0801, then 31 files), the next file timed
    // out instead (HB-0816). A test that measures speed asserts its own budget;
    // a longer allowance on one test still applies.
    testTimeout: 30_000,
    // The same for a beforeEach or afterAll, not Vitest's ten: they start and
    // close whole apps and remove folders of git repositories, and at load 60
    // test/backupKeyLine.test.ts's afterEach ran past ten seconds (HB-1631).
    // A hook whose work grows with its file's tests is split up instead, as
    // test/apps.test.ts's clean-up was (HB-0383).
    hookTimeout: 30_000,
    // No worker limit: Vitest's own, one fewer than the cores (19 here).
    // Measured 2026-12-04, the whole suite with the machine at load 40 to 105:
    // 19 workers 322, 366, 501, 506 and 601 s; 10 workers 544, 821 and 870 s;
    // 6 workers 778 s. Fewer were slower and no steadier (a failure in 1 of 5
    // runs at 19, 2 of 3 at 10, 1 of 1 at 6, each a wait on the wall clock:
    // the apps clean-up, a build log's), and the whole run must fit in the dev
    // repo's CI test job (twenty minutes since then: .github/workflows/ci.yml)
    // (HB-1631). GitHub's four-vCPU runners, three workers each, run it in four
    // shards (HB-1640).
    // Each run's results stay in test-results/junit.xml (git ignores the
    // folder) beside what it prints, so a failed test's name and message
    // outlive a log cut to its last lines (HB-0383 and HB-0802 lost them).
    reporters: ['default', 'junit'],
    outputFile: { junit: 'test-results/junit.xml' },
    // Route tests assert authorization by asserting *as* a given owner. The
    // header that allows that is off in production (see src/api/principal.ts).
    env: {
      HATCHABOT_ALLOW_OWNER_HEADER: '1',
      // Any free port: the tests must never collide with a Hatchabot running
      // on the same machine (it holds the real one).
      HATCHABOT_OPS_PORT: '0',
      // Never this machine's real backups: a move and a restore keep their copy
      // of a volume in folders beside them. A test of a real set sets its own.
      HATCHABOT_BACKUP_DIR: join(tmpdir(), `hatchabot-test-backups-${process.pid}`),
      // One time zone wherever the tests run, and one far from UTC: CI's
      // hosted runners are on UTC and this machine is not, so a day or month
      // worked out in two zones agreed on one and not the other (HB-1610).
      // UTC+14, with no daylight saving: from 10:00 UTC on it is already the
      // next day here, so a day taken from toISOString() where the machine's
      // own was meant fails in the tests for 14 hours of every day; under UTC,
      // where the two always agree, it never would (HB-1631). A test of
      // another zone sets TZ itself (test/usagePeriods.test.ts,
      // test/doctor.test.ts).
      TZ: 'Pacific/Kiritimati',
    },
  },
});
