import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Install the same dependency-free pin tool a build or gate gets in a checkout. */
export function copyRuntimePins(app: string, linkedSource = false) {
  copyFileSync('scripts/runtime-pins.mjs', join(app, 'scripts', 'runtime-pins.mjs'));
  if (!linkedSource) {
    mkdirSync(join(app, 'src', 'openclaw'), { recursive: true });
    const file = 'src/openclaw/releaseLabel.mjs';
    copyFileSync(file, join(app, file));
  }
}

/** The candidate gate imports the registry parser even for its search-only check. */
export function copyCoreLiveHelpers(app: string, linkedSource = false) {
  // Keep the candidate's fleet read inside the fixture, including suites that only test image labels.
  writeFileSync(join(app, 'scripts/live-lib.mjs'), `
    import { readFileSync } from 'node:fs';
    export async function api(path) {
      if (path !== '/v1/web-search') throw new Error('unexpected API path');
      return { status: 200, json: JSON.parse(readFileSync(new URL('./fleet.json', import.meta.url))) };
    }
  `);
  writeFileSync(join(app, 'scripts/fleet.json'), JSON.stringify({ active: 'duckduckgo', keySet: false }));
  const script = 'scripts/core-live-helpers.mjs';
  copyFileSync(script, join(app, script));
  if (!linkedSource) {
    const parser = 'src/openclaw/capabilityProbe.cjs';
    mkdirSync(join(app, 'src/openclaw'), { recursive: true });
    copyFileSync(parser, join(app, parser));
  }
}
