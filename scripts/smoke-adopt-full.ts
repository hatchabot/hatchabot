import { run, cleanup } from './smoke-adopt-scenario.js';

// A Ctrl-C or kill mid-run must still tear everything down.
let cleanupPromise: Promise<void> | undefined;
const cleanupOnce = () => cleanupPromise ??= cleanup();
let tearingDown = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    if (tearingDown) return;
    tearingDown = true;
    console.log(`\n(received ${sig})`);
    await cleanupOnce().catch(err => console.error(err));
    process.exit(130);
  });
}

let failed = false;
for (const phase of [run, cleanupOnce]) {
  try {
    await phase();
  } catch (error) {
    failed = true;
    console.error(`\n  \x1b[31m✗ ${error instanceof Error ? error.message : String(error)}\x1b[0m`);
  }
}
if (failed) {
  console.log('\n\x1b[1;31mSMOKE FAIL\x1b[0m');
  process.exit(1);
}
console.log('\n\x1b[1;32mSMOKE PASS\x1b[0m — adopt stood up a live container, carried the cron, and mounted the data folder.');
process.exit(0);
