/**
 * The shape of a derived web-chat identity (src/openclaw/consoleIdentity.ts
 * makes them), here so a lower layer can mask one without importing OpenClaw's.
 */
export const CONSOLE_IDENTITY_DOMAIN = 'hatchabot.invalid';
export const consoleIdentityPattern = /(?:owner|guest)-[0-9a-f]{24}@hatchabot\.invalid/;

/** Mask the union on the original capture. Replacing one match first can hide the start of another. */
export function redactConsoleIdentities(text: string, values: readonly string[] = [], valueMask = '<redacted>'): string {
  const pattern = new RegExp(consoleIdentityPattern.source, 'gi');
  if (!values.length) return text.replace(pattern, '<redacted>');
  // At most one end per character even when many short credentials overlap.
  const ends = new Uint32Array(text.length);
  const identities = new Set<number>();
  for (const match of text.matchAll(pattern)) {
    ends[match.index] = match.index + match[0].length;
    identities.add(match.index);
  }
  for (const value of new Set(values)) {
    if (!value || typeof value !== 'string') continue;
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
      ends[at] = Math.max(ends[at]!, at + value.length);
    }
  }
  let out = '', copied = 0;
  for (let at = 0; at < text.length; at++) {
    if (!ends[at]) continue;
    out += text.slice(copied, at);
    let end = ends[at]!, identity = identities.has(at);
    for (let i = at + 1; i < end; i++) {
      end = Math.max(end, ends[i]!);
      identity ||= identities.has(i);
    }
    out += identity ? '<redacted>' : valueMask;
    copied = end;
    at = end - 1;
  }
  return out + text.slice(copied);
}

/** Older event excerpts were clipped before masking. The last identity can
 * end in the middle of its local part or domain, so a full match would miss it. */
function maskClippedEnd(text: string): string {
  return text.replace(/(?:owner|guest)-[0-9a-f]{0,24}(?:@([a-z.]*))?$/i, (token, domain?: string) =>
    domain === undefined || CONSOLE_IDENTITY_DOMAIN.startsWith(domain.toLowerCase()) ? '<redacted>' : token);
}

/** A field whose producer may already have cut the last identity in half. */
export function redactConsoleExcerpt(text: string, clipped: boolean): string {
  return redactConsoleIdentities(clipped ? maskClippedEnd(text) : text);
}

// An old event writer could replace one or more whole 48-character addresses
// after a producer's cut. A literal "<redacted>" in the input is possible too.
const replacementShrink = 6 + 24 + 1 + CONSOLE_IDENTITY_DOMAIN.length - '<redacted>'.length;
function atHistoricalLimit(text: string, limit: number): boolean {
  const missing = limit - text.length;
  return missing === 0 || (missing > 0 && missing % replacementShrink === 0
    && missing / replacementShrink <= (text.match(/<redacted>/g)?.length ?? 0));
}

/** Older snapshot writers clipped the label to 64 before masking. */
export function redactSnapshotLabel(label: string, masked: boolean): string {
  return redactConsoleExcerpt(label, !masked && atHistoricalLimit(label, 64));
}

/** Old restore events only carry the outcome, with the snapshot label quoted
 * in the restore's own sentence. A prior full replacement leaves 26 of 64. */
export function redactSnapshotOutcome(outcome: string): string {
  return outcome.replace(/((?:its files from "|restore of "|Restoring "|before restoring "|The snapshot "before restoring ))([\s\S]{64}|[\s\S]{26})"/g,
    (_match, prefix: string, label: string) => prefix + redactSnapshotLabel(label, false) + '"');
}

export function redactStoredEventDetail(event: string, detail: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (detail?.truncated === true && typeof detail.detail === 'string') {
    return { ...detail, detail: redactConsoleIdentities(maskClippedEnd(detail.detail)) };
  }
  if ((event === 'op.resume_failed' || event === 'op.start_failed') && typeof detail?.error === 'string') {
    const { errorMasked, error, ...rest } = detail;
    const clipped = errorMasked !== true && (atHistoricalLimit(error, 300) || (event === 'op.start_failed' && atHistoricalLimit(error, 200)));
    return { ...rest, error: redactConsoleExcerpt(error, clipped) };
  }
  if (event.startsWith('op.') && typeof detail?.outcome === 'string') {
    const { outcomeMasked, labelMasked, ...rest } = detail;
    const outcome = detail.kind === 'restore-snapshot' && labelMasked !== true ? redactSnapshotOutcome(detail.outcome) : detail.outcome;
    return { ...rest, outcome: redactOperationOutcome(outcome, outcomeMasked === 2) };
  }
  return detail;
}

/** Match the producer's cut on the stored text before masking changes any
 * offsets. Old diagnostics can sit inside a sentence with recovery advice. */
export function redactOperationOutcome(text: string, masked: boolean): string {
  if (masked) return redactConsoleIdentities(text);
  // Try each possible fragment where a formatted diagnostic could end.
  // Its prefix can contain parentheses, full addresses and previous masks.
  const wholeCut = atHistoricalLimit(text, 600) || atHistoricalLimit(text, 500);
  const fragments = /(?:owner|guest)-[0-9a-f]{0,24}(?:@[a-z.]*?)?(?=\)|\.(?:\s|$)| It could not be started \(| Still on |$)/gi;
  const safe = text.replace(fragments, (fragment, at: number) => {
    const end = at + fragment.length;
    // Move and restart reasons kept 200 or 300 characters, imports 500,
    // and app failures 300. Their words introduced the reason with " (" or ": ".
    const window = text.slice(Math.max(0, end - 502), end);
    for (const delimiter of window.matchAll(/ \(|: /g)) {
      const reason = window.slice(delimiter.index + 2);
      if ([200, 300, 500].some(limit => atHistoricalLimit(reason, limit))) return maskClippedEnd(fragment);
    }
    return fragment;
  });
  // The import wrapped a 500-character Docker stderr tail, then clipped the
  // whole error again. Its first word can have lost the address prefix.
  const importHead = 'Import failed and was rolled back — fix the cause and import again. (';
  if (text.startsWith(importHead) && text.endsWith(')') && atHistoricalLimit(text.slice(importHead.length, -1), 500)) {
    const cause = safe.slice(importHead.length);
    const tail = /^(volume import failed \(\d+\): )([a-z]{0,5}-)?([0-9a-f]{0,24})@hatchabot\.invalid/i;
    const maskedCause = cause.replace(tail, (match, start: string, role: string | undefined, digits: string) => {
      if (role && (digits.length !== 24 || !['owner-', 'guest-'].some(prefix => prefix.endsWith(role.toLowerCase())))) return match;
      return start + '<redacted>';
    });
    return redactConsoleExcerpt(importHead + maskedCause, wholeCut);
  }
  return redactConsoleExcerpt(safe, wholeCut);
}

export function boundedOperationOutcome(text: string, limit = 600): string {
  return redactConsoleIdentities(text).slice(0, limit);
}

/** JSON permits a gateway to escape any character in an email. Only rewrite
 * string literals that contain an identity, preserving numeric IDs and other bytes.
 *
 * The text comes from a gateway and is not trusted or parsed first, so the
 * literal pattern must stay linear on any input. An unclosed string closes on
 * end-of-string (`\\?$`) and the escape loop consumes `\\` plus ANY byte
 * (`[^]`, newline included), so every attempt that starts at a `"` succeeds
 * and matches never overlap. The old close-quote-only pattern retried from
 * each `"` inside a long unclosed run, which was quadratic (HB-2092). On valid
 * JSON the `\\?$` branch never fires, so the replacement is byte-for-byte what
 * it was (checked on 200k generated texts). */
export function redactConsoleJsonText(text: string): string {
  if (text.includes('\\u')) {
    text = text.replace(/"[^"\\]*(?:\\[^][^"\\]*)*(?:"|\\?$)/g, quoted => {
      // An identity is 48 characters (owner-/guest- + 24 hex + @hatchabot.invalid,
      // consoleIdentityPattern), and JSON escapes only make a literal longer than
      // what it decodes to, so a literal under 50 (its quotes included) cannot hold
      // one. Skip JSON.parse for it: an answer of many tiny "\u" literals would
      // otherwise cost a thrown error apiece and hold the single process (HB-2092).
      // A plain identity, escapes or none, is still masked by the pass below.
      if (quoted.length < 50 || !quoted.includes('\\u')) return quoted;
      try {
        const decoded: string = JSON.parse(quoted);
        const safe = redactConsoleIdentities(decoded);
        if (safe !== decoded) return JSON.stringify(safe);
      } catch { /* the gateway also sends ordinary text */ }
      return quoted;
    });
  }
  return redactConsoleIdentities(text);
}

/** Stored diagnostic records are JSON. Mask nested strings before deriving labels or clipping them. */
export function redactConsoleRecord<T extends object>(record: T): T {
  const json = JSON.stringify(record);
  const safe = redactConsoleIdentities(json);
  return safe === json ? record : JSON.parse(safe) as T;
}

/** Recognize an identity even in a percent-encoded URL nested in a bookmark. */
export function identityInUrl(value: string): boolean {
  for (let layer = 0; layer < 4; layer++) {
    const next = value.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (consoleIdentityPattern.test(next.toLowerCase())) return true;
    if (next === value) return false;
    value = next;
  }
  return /%[0-7][0-9a-f]/i.test(value);
}

/** Show the method in a refusal, including its diagnostic prefix. Decode only
 * characters that can form the address or another layer of percent encoding. */
export function redactConsoleMethod(method: string): string {
  if (!identityInUrl(method)) return method;
  let display = method;
  for (let layer = 0; layer < 4; layer++) {
    const next = display.replace(/%([0-7][0-9a-f])/gi, (raw, hex: string) => {
      const char = String.fromCharCode(parseInt(hex, 16));
      return /[a-z0-9@.%-]/i.test(char) ? char : raw;
    });
    if (next === display) break;
    display = next;
  }
  const safe = redactConsoleIdentities(display);
  return identityInUrl(safe) ? '<redacted>' : safe;
}
