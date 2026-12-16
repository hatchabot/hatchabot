import { copyFileSync, mkdirSync } from 'node:fs';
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
  const script = 'scripts/core-live-helpers.mjs';
  copyFileSync(script, join(app, script));
  if (!linkedSource) {
    const parser = 'src/openclaw/capabilityProbe.cjs';
    mkdirSync(join(app, 'src/openclaw'), { recursive: true });
    copyFileSync(parser, join(app, parser));
  }
}
