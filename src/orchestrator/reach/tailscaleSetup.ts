import { enableServe, listenerNotOpen, otherProgramWords, repointServe, serveCommand, serveElsewhereCommand, tailnetInfo, takesTailnetRoot, writePublicUrl, type HeldAddress, type ProxyListenerState, type RepointResult, type TailnetInfo } from '../../ops/tailnet.js';
import type { AppAddress } from './appAddress.js';

/**
 * Tailscale for this machine's own address (HB-0808 step 15 part B): is it
 * on a tailnet, and is Hatchabot already served over HTTPS on it; `tailscale
 * serve` turned on from the app; that address written for links; and the
 * address a QR code encodes. Each is the machine owner's (the routes check
 * that first). Every probe here tells the app's address what it found.
 */
export interface TailscaleSetup {
  /** What the machine knows: Tailscale's state, the port, and the address the app shows. */
  status(): Promise<Record<string, unknown>>;
  /** Turn on `tailscale serve`: already on, turned on, or refused (409) in its words. */
  serve(): Promise<SetupOutcome>;
  /** Write the tailnet address into the .env as HATCHABOT_PUBLIC_URL, and use it now. */
  useForLinks(): Promise<SetupOutcome>;
  /** The HTTPS address a QR code should encode: the tailnet's, else HATCHABOT_PUBLIC_URL as set. */
  qrAddress(): Promise<string | undefined>;
}

export type SetupOutcome =
  | { ok: true; answer: Record<string, unknown> }
  /** Answered 409 with this body. */
  | { ok: false; refusal: { error: string; command?: string; noListener?: true } };

export interface TailscaleSetupDeps {
  address: AppAddress;
  /** `HATCHABOT_PUBLIC_URL` as the server was started with. */
  publicUrl: () => string | undefined;
  /** The port Hatchabot listens on (`PORT`, read at each call). */
  port: () => number;
  /**
   * The addresses its listener holds now (`app.addresses()`, read at each
   * call, never before it opened): only a serve entry that reaches one is
   * Hatchabot's, moved or shown as its address; one that does not is another
   * program's, never taken over (HB-2057).
   */
  mainAddresses: () => readonly HeldAddress[];
  /** The proxy's listener, where `tailscale serve` is pointed (HATCHABOT_PROXY_PORT, src/api/proxyListener.ts). */
  proxyPort: () => number;
  /** Whether that listener opened in this process (undefined: none was tried); serve is never moved or turned on onto one that did not. */
  proxyListener: () => ProxyListenerState | undefined;
  /** The .env the service reads (read at each call). */
  envPath: () => string;
  /** What sign-in links are checked against until a restart: undefined while they are off, else the origin, if any (src/api/signIn/signinLink.ts `signinLinkAudience`). */
  signinLinkAudience?: () => { origin: string | undefined } | undefined;
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  warn: (detail: Record<string, unknown>, msg: string) => void;
  /** This machine's (process.platform by default): on a Mac moving serve to the listener does not yet give each device its own sign-in limit. */
  platform?: NodeJS.Platform;
  /** The tests' stand-ins for the tailscale commands and the .env write. */
  tailnet?: {
    info?: (port: number, mainPort?: number, held?: readonly HeldAddress[]) => Promise<TailnetInfo>;
    enableServe?: (port: number) => Promise<{ ok: boolean; error?: string }>;
    repointServe?: (mainPort: number, listener: ProxyListenerState, held: readonly HeldAddress[]) => Promise<RepointResult>;
    writePublicUrl?: (envPath: string, url: string) => Promise<{ ok: boolean; replaced?: boolean; error?: string }>;
  };
}

export function createTailscaleSetup(deps: TailscaleSetupDeps): TailscaleSetup {
  // Where serve should land, and the app's own port, where it landed before (HB-1239).
  const info = (): Promise<TailnetInfo> => (deps.tailnet?.info ?? tailnetInfo)(deps.proxyPort(), deps.port(), deps.mainAddresses());
  const serveOn = deps.tailnet?.enableServe ?? enableServe;
  const repoint = deps.tailnet?.repointServe ?? repointServe;
  const writeUrl = deps.tailnet?.writePublicUrl ?? writePublicUrl;
  const { address, trace } = deps;
  return {
    async status() {
      const port = deps.port();
      const found: TailnetInfo = await info().catch(() => ({ installed: false }));
      address.saw(found.url);
      const proxyPort = deps.proxyPort();
      const listener = deps.proxyListener();
      // Another program's entry holds the tailnet address itself and nothing reaches Hatchabot
      // (HB-2057): the way on takes another HTTPS port, never that program's address. With 443 free, Turn on as before.
      const atRoot = (found.others ?? []).filter(takesTailnetRoot);
      const elsewhere = atRoot.length > 0 && !found.serving;
      return {
        ...found, port, proxyPort, serveCommand: elsewhere ? serveElsewhereCommand(proxyPort) : serveCommand(proxyPort), publicUrl: address.appUrl(),
        ...(elsewhere ? { othersWhy: otherProgramWords(atRoot, deps.mainAddresses(), proxyPort) } : {}),
        proxyListening: listener?.listening === true, ...(listener?.error ? { proxyError: listener.error } : {}),
        ...((deps.platform ?? process.platform) === 'darwin' ? { mac: true } : {}),
      };
    },

    /**
     * Turn on `tailscale serve`, rather than asking someone to paste a command
     * into a terminal. It is the machine owner's call and nothing else: serving
     * puts Hatchabot on the tailnet — every device signed into it, and nothing
     * on the public internet.
     */
    async serve() {
      const port = deps.proxyPort();
      const command = serveCommand(port);
      const before = await info().catch(() => ({ installed: false }) as TailnetInfo);
      if (!before.installed) return { ok: false, refusal: { error: 'Tailscale is not installed on this machine.' } };
      if (!before.dns) return { ok: false, refusal: { error: 'Tailscale is installed but not connected — run `tailscale up` first.' } };
      if (before.serving && !before.oldPort) return { ok: true, answer: { ...before, alreadyOn: true } };
      // Never onto a listener that did not open: the tailnet address would stop answering (the owner's call, 2026-11-24).
      const listener = deps.proxyListener() ?? { listening: false, port };
      if (!listener.listening) {
        const error = listenerNotOpen(listener.port, listener.error);
        deps.warn({ error }, 'tailscale.serve_no_listener');
        return { ok: false, refusal: { error, noListener: true } };
      }
      // Another program's entry holds the tailnet address itself (443, `/`; HB-2057), at whatever port of this machine it
      // answers: turning serve on would take it. One elsewhere (another HTTPS port, a path) leaves 443 free, and Turn on
      // goes ahead. What cannot be read may be another program's too.
      if (!before.serving && before.unread) {
        const error = 'Tailscale did not say what it serves now, so Hatchabot cannot tell whether another program has your tailnet address. Check that tailscale serve status --json answers, then try again.';
        deps.warn({ error }, 'tailscale.serve_unread');
        return { ok: false, refusal: { error } };
      }
      const atRoot = (before.others ?? []).filter(takesTailnetRoot);
      if (!before.serving && atRoot.length) {
        const error = otherProgramWords(atRoot, deps.mainAddresses(), port);
        deps.warn({ error }, 'tailscale.serve_other_program');
        return { ok: false, refusal: { error, command: serveElsewhereCommand(port) } };
      }
      // On, but still at the app's own port (an install from before HB-1239): moved where it is, path and all.
      if (before.oldPort === true) {
        const r = await repoint(deps.port(), listener, deps.mainAddresses());
        if (r.noListener) {
          deps.warn({ error: r.error }, 'tailscale.serve_no_listener');
          return { ok: false, refusal: { error: r.error ?? listenerNotOpen(listener.port), noListener: true } };
        }
        if (r.left.length) {
          // A terminal's own `tailscale serve` only it can change: said so, with what to run after.
          const held = r.left.find((l) => l.why);
          const error = r.error ?? (held ? `${held.where}: ${held.why}` : `Tailscale still sends ${r.left.map((l) => l.where).join(', ')} to port ${deps.port()}.`);
          deps.warn({ error, left: r.left.map((l) => l.where) }, 'tailscale.serve_repoint_failed');
          return { ok: false, refusal: { error, command: r.left.map((l) => l.command).filter(Boolean).join('   then: ') || command } };
        }
        // "Moved" only when something moved and serve no longer lands on the app's own port: a configuration it
        // could not read, or an entry it does not move (Funnel's, say), is said instead.
        const after = await info().catch(() => before);
        if (!r.moved.length || after.oldPort) {
          // Another program's entry at that port (HB-2057) is named, with the way on that leaves it be.
          const theirs = !r.error && !!r.others?.length;
          const error = r.error ?? (theirs ? otherProgramWords(r.others!, deps.mainAddresses(), port)
            : `Tailscale still sends something to port ${deps.port()} from an entry Hatchabot does not move (a Funnel entry, say): run tailscale serve status to see it.`);
          deps.warn({ error, moved: r.moved }, 'tailscale.serve_repoint_failed');
          return { ok: false, refusal: { error, ...(theirs && r.others!.some(takesTailnetRoot) ? { command: serveElsewhereCommand(port) } : {}) } };
        }
        address.saw(after.url);
        trace()('tailscale.serve_enabled', { dns: after.dns, serving: after.serving === true, moved: r.moved });
        return { ok: true, answer: { ...after, turnedOn: true, moved: r.moved } };
      } else {
        const run = await serveOn(port);
        if (!run.ok) {
          deps.warn({ error: run.error }, 'tailscale.serve_failed');
          return { ok: false, refusal: { error: run.error || 'Could not turn it on.', command } };
        }
      }
      const after = await info().catch(() => before);
      address.saw(after.url);
      trace()('tailscale.serve_enabled', { dns: after.dns, serving: after.serving === true });
      return { ok: true, answer: { ...after, turnedOn: true } };
    },

    /**
     * Remember this address for links, by writing it into the .env the service
     * reads. Detection already covers the screen; this covers an invite opened
     * next week, when the probe may not have run.
     */
    async useForLinks() {
      const found = await info().catch(() => undefined);
      const url = found?.url;
      if (!url) {
        return { ok: false, refusal: { error: 'There is no working HTTPS address to write yet — turn on HTTPS first.' } };
      }
      const envPath = deps.envPath();
      const out = await writeUrl(envPath, url).catch((err: unknown) => ({ ok: false, error: String(err) }));
      if (!out.ok) return { ok: false, refusal: { error: out.error ?? 'Could not write .env' } };
      address.use(url);   // in force now; the file is for the next restart
      trace()('app.public_url_written', { url, envPath, replaced: (out as { replaced?: boolean }).replaced === true });
      // Everything reads it now but sign-in links, which check the address
      // the process started with until a restart, or none (HB-1314).
      const links = deps.signinLinkAudience?.();
      let origin: string | undefined;
      try { origin = new URL(url).origin; } catch { /* the probe's own address: always a URL */ }
      return { ok: true, answer: { written: envPath, url, restartNeeded: !!links && links.origin !== origin } };
    },

    async qrAddress() {
      const found = await info().catch(() => ({ url: undefined }) as { url?: string });
      return found.url ?? deps.publicUrl();
    },
  };
}
