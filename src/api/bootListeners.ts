import type { FastifyInstance } from 'fastify';
import { switchErrorCode } from '../ops/publicIntent.js';
import { listenerDownWords, otherProgramWords, repointServe, serveCommand, serveElsewhereCommand, serveStatus, takesTailnetRoot, type ServeHandler } from '../ops/tailnet.js';
import type { AppShutdown } from '../util/appShutdown.js';
import { runStartPhases, type StartPhase, type StartPlan } from '../util/startPhases.js';
import { openProxyListener, proxyPort, serveOffAppPort } from './proxyListener.js';
import type { PublicAccessApi } from './publicAccess.js';
import { holdForPublicRecovery } from './publicStartup.js';
import type { RoutesHandle } from './routes.js';

interface BootListeners {
  app: FastifyInstance;
  shutdown: AppShutdown;
  /** `once`: not again while the same words are among someone's notices, seen or not (what a person may have chosen). */
  notifyOwners(warning: string, once?: 'public.beside'): void;
  publicAccess: PublicAccessApi;
  routes: RoutesHandle;
  port: number;
  ports: { main: number };
  bindHost: string;
  env: NodeJS.ProcessEnv;
  appPortWatch: { arm(): void };
  bindFailed(): void;
  exit?: (code: number) => void;
}

export function listenerPhase(plan: StartPlan, inputs: () => BootListeners): StartPhase {
  let releaseRequests: ReturnType<typeof holdForPublicRecovery>;
  let publicSwitchReady: Promise<void>;
  let deps: BootListeners;
  const listeners = plan.order(listenerActions());
  function listenerActions(): StartPhase[] {
    async function bindPrivatePort() {
      const { app, port, bindHost, bindFailed, exit, ports } = deps;
      try {
        await app.listen({ port, host: bindHost });
      } catch (error) {
        // Service managers must see the failed bind even if a signal joins the drain.
        bindFailed();
        if (exit) { console.error(error); exit(1); }
        throw error;
      }
      if (port === 0) {
        const address = app.server.address();
        if (address && typeof address === 'object') ports.main = address.port;
      }
    }

    let recoveryFailed = false;
    async function recoverPublicSwitch() {
      const { routes, shutdown, app, notifyOwners } = deps;
      if (shutdown.stopping) return;
      let warning: string | undefined;
      let blockPrivate = false;
      try {
        const bindings = { main: deps.ports.main, proxy: proxyPort(deps.env) };
        const rec = await routes.recoverPublicAccess('startup', pending => { if (!pending) releaseRequests(true); }, bindings);
        warning = rec?.warning;
        blockPrivate = !!rec?.blockPrivate;
      } catch (err) {
        warning = `Recover public switch (${switchErrorCode(err)}). Run hatchabot reach off.`;
      }
      if (warning) {
        recoveryFailed = true;
        app.log.error({ warning }, 'public.recover_failed');
        try {
          if (!shutdown.stopping) notifyOwners(warning); // a stop in the middle of the check says nothing of Tailscale
        } catch (err) { app.log.error({ code: switchErrorCode(err) }, 'public.recovery_notice_failed'); }
        if (blockPrivate) throw new Error(warning);
      }
    }

    // The proxy's own listener (HB-1239): `tailscale serve` is pointed at it, and
    // only there is a request's X-Forwarded-For believed, so each tailnet device
    // has its own sign-in limit while a loopback peer on PORT (an agent's
    // container, under a rootless daemon or Docker Desktop) cannot choose one.
    // An install whose serve still lands on PORT is pointed here at each start;
    // where Tailscale refuses (a Linux user who is not its operator), the log,
    // hatchabot doctor and the setup guide say what to run. Never onto a
    // listener that did not open: then serve is left as it is, and moved back
    // by nothing (the owner's call, 2026-11-24). Only an entry that reaches an
    // address the private port holds now is moved, or said (HB-2057): with
    // HATCHABOT_BIND a LAN address, 127.0.0.1:PORT is another program's, left
    // to it, and the log says how to reach Hatchabot beside it.
    async function openTailnetProxy() {
      const { app, env, shutdown, ports, appPortWatch } = deps;
      if (shutdown.stopping) return;
      const proxy = await openProxyListener(app, proxyPort(env), env);
      if (shutdown.stopping) return;
      if (!proxy.listening) {
        // What that means for the tailnet depends on where serve sends it: said as it is.
        const say = (handlers: ServeHandler[]) => app.log.error({ error: proxy.error }, listenerDownWords(handlers, ports.main, proxy.port, proxy.error, app.addresses()));
        void serveStatus().then((st) => say(st.handlers)).catch(() => say([]));
      } else {
        void repointServe(ports.main, proxy, app.addresses()).then((r) => {
          if (r.others?.length && !r.moved.length) app.log.info({ others: r.others, command: r.others.some(takesTailnetRoot) ? serveElsewhereCommand(proxy.port) : serveCommand(proxy.port) }, `tailscale.serve_other_program: ${otherProgramWords(r.others, app.addresses())}`);
          if (r.moved.length) app.log.warn({ moved: r.moved, port: proxy.port }, 'tailscale.serve_repointed: tailscale serve now sends the tailnet to the listener for it');
          if (r.left.length) app.log.error({ left: r.left, error: r.error }, `Tailscale serve still sends your tailnet to port ${ports.main}, where every device on it shares one sign-in limit: run the command shown`);
          else if (r.error) app.log.warn({ error: r.error }, `tailscale.serve_repoint_failed: ${r.error}`);
          if (serveOffAppPort(r)) appPortWatch.arm();
        }).catch((err: unknown) => app.log.warn({ err: String(err) }, 'tailscale.serve_repoint_failed'));
      }
    }

    async function openSavedPublicListener() {
      const { app, shutdown, publicAccess, notifyOwners, routes } = deps;
      // Public access (docs/public-access.md): off unless HATCHABOT_PUBLIC_ACCESS says
      // otherwise. When it is on, the public listener opens on loopback for
      // Tailscale Funnel, and serves only while every safeguard holds: with one
      // off it answers 503 to everyone and the log says which (publicAccess.ts).
      if (shutdown.stopping) return;
      if (!recoveryFailed && publicAccess.config().on) {
        const r = await publicAccess.syncListener();
        if (shutdown.stopping) return;
        const st = publicAccess.status();
        if (!r.listening) app.log.error({ error: r.error }, 'public access is on but its listener did not open: nothing is served at the public address');
        else if (!st.serving) app.log.error({ failing: st.failing.map((c) => `${c.letter}. ${c.title}`) }, 'public access is on but REFUSED: fix the safeguards listed (hatchabot doctor), or turn it off (hatchabot reach off)');
        else app.log.warn({ url: st.url, port: st.port }, 'public access is ON: this Hatchabot\'s sign-in page is reachable from the internet');
        // An On from before HB-2109 may have put another program's pages on the internet with it. Said, and never undone here: they may be meant.
        void routes.publicBeside().then((beside) => {
          if (!beside) return;
          app.log.warn(`public.beside: ${beside.words}`);
          // A notice holds 1,000 characters: one that would be cut, in the middle of a command, names the number and where the rest is.
          notifyOwners(beside.words.length <= 1000 ? beside.words : `${beside.count} paths of other programs are on the internet at the same port as Hatchabot's public address. hatchabot reach status names them, with the commands that move them.`, 'public.beside');
        }).catch((err: unknown) => app.log.warn({ code: switchErrorCode(err) }, 'public.beside_unread'));
      }
    }

    return [
      { name: 'saved-public-listener', needs: ['tailnet-proxy'], run: openSavedPublicListener },
      { name: 'tailnet-proxy', needs: ['public-switch'], run: openTailnetProxy },
      { name: 'public-switch', needs: ['private-port'], run: () => recoverPublicSwitch().then(() => releaseRequests()) },
      { name: 'private-port', needs: [], run: bindPrivatePort },
    ];
  }
  async function openListeners() {
    deps = inputs();
    const { app, shutdown } = deps;
    // With no note ordinary traffic proceeds while the existing leftover check finishes.
    app.addHook('preHandler', async (req, reply) => {
      if (req.routeOptions.url?.startsWith('/v1/public-access')) {
        await publicSwitchReady;
        if (shutdown.stopping) return reply.code(503).send({ error: 'Hatchabot is stopping' });
      }
    });
    releaseRequests = holdForPublicRecovery(app.server);
    // Failed held-Off verification keeps every accepted connection gated until shutdown closes the app.
    app.addHook('onClose', async () => {
      if (app.server.listening) app.server.once('close', () => releaseRequests());
      else releaseRequests();
    });
    publicSwitchReady = runStartPhases(listeners, undefined);
    await publicSwitchReady;
  }
  return { name: 'listeners', needs: ['reconcile-timer', 'maintenance', 'class-detaches-decided'], run: openListeners };
}
