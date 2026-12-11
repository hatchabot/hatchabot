/**
 * Did this machine's Docker daemon answer `docker info`, and what is it:
 * rootless, Docker Desktop, or neither (HB-1720)? A pure reading of the
 * client's exit code and output, so that the one rule the sign-in's "on this
 * machine" rests on is small enough to watch (scripts/public-access-mutants.mjs).
 *
 * Only a field that the daemon fills says it answered. The client prints the
 * template's own text whatever happens: a docker CLI before 28.1, asked with
 * a format while the daemon is down, prints `||[]`, writes the connection
 * error to stderr and exits 0 (later ones exit 1, and still print it); and a
 * 28.1 or later exits 0 for a server error that is not a connection failure.
 * Read as an answer, that said "neither" and was kept for the whole run.
 */
export const DAEMON_KIND_FORMAT = '{{.ServerVersion}}|{{.OperatingSystem}}|{{.SecurityOptions}}';

/** What the daemon is; `unanswered`: the client's words when it did not answer (then neither of the others holds). */
export type DaemonKind =
  | { readonly rootless: boolean; readonly desktop: boolean; readonly unanswered?: undefined }
  | { readonly rootless: false; readonly desktop: false; readonly unanswered: string };

/** `docker info --format DAEMON_KIND_FORMAT`, read: answered only with a server version. */
export function daemonKind(code: number, stdout: string, stderr: string): DaemonKind {
  const server = stdout.split('|', 1)[0]!.trim();
  if (code !== 0 || !server) {
    return { rootless: false, desktop: false, unanswered: stderr.trim().slice(-300) || (code !== 0 ? `docker info exited ${code}` : 'docker info named no server') };
  }
  // The whole answer, as before the server version was asked for: the same daemon reads the same.
  return { rootless: /\bname=rootless\b/.test(stdout), desktop: /docker desktop/i.test(stdout) };
}

/**
 * What the start's pin of the docker CLI's context says when asked (HB-1728):
 * `held`, a context is held (set in the settings, or pinned); `refused`, the
 * client itself said it names none (it exited with its own error, or named
 * no context: one with no context support, or a current context it does not
 * have); `unknown`, nothing was learnt (the ask was killed at its time limit,
 * or the client could not be run); `moved`, only when asked after a read
 * that did not answer: the context held was one the client had not
 * confirmed, it now says it has none such, and another is pinned in its
 * place (HB-1732 review).
 */
export type PinState = 'held' | 'refused' | 'unknown' | 'moved';

/** The pin, asked before a read; `after`: once more, after a read while held that did not answer. */
export type PinAsk = (after?: { unanswered: string }) => Promise<PinState>;

/**
 * One read of what this machine's daemon is, made on the docker context the
 * start pinned (HB-1728): `pin` names the current context and pins it while
 * none is held, and says how that went; `read` is one `docker info`, on the
 * settings as they are when it is made. The judge of the sign-in's "on this
 * machine" (loopbackTrust) is this read, and every later call goes where the
 * pin points: the two must be one daemon.
 *
 * So the pin is asked for BEFORE the read: a pin made after an answer could
 * name a context made current meanwhile (Docker Desktop opening on Linux),
 * and the calls would go to a daemon never judged. An answer read while none
 * was held is followed by one more ask. Pinned now: that answer was the
 * then-current context's, so it is dropped and the daemon read again on the
 * context pinned. Refused by the client itself: kept, as such a client
 * cannot be switched. Nothing learnt (a client too slow on a starved boot,
 * killed at its time limit): the answer is not kept, and the read is
 * `unanswered`, so the trust stays as for a daemon that has not answered
 * (HB-1720) until a context is held: kept, it was the run's answer while
 * every later call followed whichever context became current.
 *
 * A read made while held that did not answer asks the pin once more
 * (HB-1732 review): a context the start took from its record and the client
 * never confirmed (its ask killed on a starved boot) may be one removed
 * since, which failed every call for the whole run. Moved to another: read
 * again there. Never after a read that answered: that answer is the one the
 * calls' daemon gave.
 */
export async function readPinned(pin: PinAsk | undefined, read: () => Promise<DaemonKind>): Promise<DaemonKind> {
  if (!pin) return read();
  const before = await pin().catch((): PinState => 'unknown');
  const kind = await read();
  if (before === 'held' && kind.unanswered !== undefined) {
    return (await pin({ unanswered: kind.unanswered }).catch((): PinState => 'held')) === 'moved' ? read() : kind;
  }
  if (before === 'held' || kind.unanswered !== undefined) return kind;
  const after = await pin().catch((): PinState => 'unknown');
  if (after === 'held') return read();
  if (after === 'refused') return kind;
  return { rootless: false, desktop: false, unanswered: 'the docker client did not name its current context in time, so the daemon that answered may not be the one its calls go to: asked again' };
}
