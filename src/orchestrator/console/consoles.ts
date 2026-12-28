import { dirname, join } from 'node:path';
import { databasePath } from '../../envCompat.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import { ControlUiCopies } from './controlUiCopies.js';
import { stopEach } from '../../util/appShutdown.js';
import { createAgentBrowsers, type AgentBrowsers, type AgentBrowsersDeps } from './agentBrowsers.js';
import { createConsoleGate, type ConsoleGate, type ConsoleGateDeps } from './consoleGate.js';
import { createSignInPanels, type SignInPanels, type SignInPanelsDeps } from './signInPanels.js';

/**
 * The console and the browser panel (HB-0808): the two ways
 * an owner reaches inside an agent from the app. Three
 * parts:
 *
 *  - `gateway` (consoleGate.ts): who may reach which agent's OpenClaw console
 *    (its owner, or a web-chat guest), where its gateway answers, and what
 *    ends a console request, handshake or open socket (a sign-out, a change
 *    of rights or of runtime, the public address's rules);
 *  - `browsers` (agentBrowsers.ts): each agent's own browser kept in step
 *    with the agents, now and every minute;
 *  - `panels` (signInPanels.ts): "Sign in to a site", the open panels and
 *    what each was let in with, closed once that no longer holds.
 *
 * Built once per process (`registerRoutes` in src/api/routes.ts) and handed
 * to the route files on the shared context (`ctx.consoles`):
 * src/api/console/consoleRoutes.ts (the proxy, its WebSocket upgrade and the
 * console's own routes) and src/api/console/browserRoutes.ts. The registry calls it
 * too: members and web chat bring the gateway in step (`consoleAccess`), and
 * a start, wake or rebuild sweeps the agent's browser (`browsersNow`).
 * Nothing here knows about HTTP. `stop()` ends the three sweeps.
 */
export interface Consoles {
  copies: ControlUiCopies;
  gateway: ConsoleGate;
  browsers: AgentBrowsers;
  panels: SignInPanels;
  /** End the timers (the console sockets', the browsers' and the panels' sweeps): at shutdown. */
  stop(): void;
}

/** What the service needs from the process it runs in. Functions only, so a test hands it fakes. */
export type ConsolesDeps = ConsoleGateDeps & AgentBrowsersDeps & SignInPanelsDeps & {
  consoleImageCacheRoot?: string;
  /** The process's providers, read when a check runs: the local one's images inspect the agents' mounts. */
  providers?: ReadonlyMap<string, RuntimeProvider>;
};

export function createConsoles(deps: ConsolesDeps, sweep?: Pick<AgentBrowsers, 'browsersNow'>): Consoles {
  const gateway = createConsoleGate(deps);
  const browsers = createAgentBrowsers(deps, sweep);
  const panels = createSignInPanels(deps);
  const database = databasePath();
  const cacheRoot = deps.consoleImageCacheRoot ?? join(dirname(database), 'console-images');
  const copies = new ControlUiCopies(cacheRoot, deps.store.consoleImageDigests, async () => {
    const localImages = deps.providers?.get('local-docker')?.images;
    if (!localImages?.checkConsoleMounts) return;
    const refs = deps.store.listAllActiveAgents().filter(a => a.runtimeRef && deps.store.getHost(a.hostId)?.kind === 'local');
    await localImages.checkConsoleMounts(refs.map(a => a.runtimeRef!), database, cacheRoot);
  }, async () => {
    const machines = new Set([deps.store.localHostId(), ...deps.store.listAllActiveAgents().map(a => a.hostId)].filter(id => id !== undefined));
    const inUse = await Promise.all([...machines].map(async id => deps.providerFor(id).imagesInUse()));
    return inUse.flatMap(m => [...m.containers, ...m.tags].map(i => i.imageId));
  });
  return {
    gateway, browsers, panels, copies,
    stop: () => { stopEach(() => gateway.stop(), () => browsers.stop(), () => panels.stop()); },
  };
}
