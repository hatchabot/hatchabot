import { envSettings } from './envCatalog.js';

/**
 * The fleet's default runtime image: HATCHABOT_IMAGE, else
 * hatchabot-runtime:latest (the embedding service runs it too). Read as the
 * services are built; registerRoutes held it as a constant of its own until
 * HB-1619. A caller's own settings (`env`) are read alone.
 */
export function fleetDefaultImage(env?: NodeJS.ProcessEnv): string {
  return envSettings.image.read(env);
}
