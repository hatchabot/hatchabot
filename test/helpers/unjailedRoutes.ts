/**
 * The app's routes on a made-up store and a mock provider, owner 'o', with
 * the management agent allowed to run unjailed: what a route's own refusal
 * needs and nothing more.
 */
export async function routeWorld() {
  const { testWorld } = await import('./testWorld.js');
  const { store, f, register } = testWorld({ localOwner: 'o' });
  await register({ allowUnjailedOps: true });
  const as = (owner = 'o') => ({ 'x-hatchabot-owner': owner });
  return { store, f, as };
}
