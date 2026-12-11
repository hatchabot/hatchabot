import { renderSeedScript } from '../../src/openclaw/seedScript.js';
import type { RuntimeProvider, RuntimeSpec } from '../../src/providers/provider.js';

/** A fixture for work that runs in a live container. Provision on its own leaves the container stopped. */
export async function provisionRunning(provider: RuntimeProvider, spec: RuntimeSpec) {
  const made = await provider.provision({ ...spec, renderSeedScript });
  await provider.start(made.runtimeRef);
  return made;
}
