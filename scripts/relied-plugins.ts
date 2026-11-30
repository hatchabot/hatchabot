/**
 * Prints RELIED_PLUGINS (src/openclaw/configWriter.ts) as JSON, for
 * scripts/candidate-gate.sh, which holds a candidate image's agent to it.
 *   node_modules/.bin/tsx scripts/relied-plugins.ts
 */
import { RELIED_PLUGINS } from '../src/openclaw/configWriter.js';

process.stdout.write(`${JSON.stringify(RELIED_PLUGINS)}\n`);
