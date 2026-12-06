/**
 * The fleet's default runtime image: HATCHABOT_IMAGE, else
 * hatchabot-runtime:latest (the embedding service runs it too). Read as the
 * services are built; registerRoutes held it as a constant of its own until
 * HB-1619.
 */
export function fleetDefaultImage(env: NodeJS.ProcessEnv = process.env): string {
  return env.HATCHABOT_IMAGE ?? 'hatchabot-runtime:latest';
}
