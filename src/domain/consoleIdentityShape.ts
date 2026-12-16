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

export function redactTruncatedEventDetail(detail: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (detail?.truncated !== true || typeof detail.detail !== 'string') return detail;
  return { ...detail, detail: maskClippedEnd(detail.detail) };
}

/** Recover a fragment only at the stored outcome limit or the end of a
 * historically bounded, parenthesized move diagnostic. Check original offsets
 * before replacing complete addresses, which may shorten the string. */
export function redactOperationOutcome(text: string, masked: boolean): string {
  if (masked) return redactConsoleIdentities(text);
  if (text.length === 600) text = maskClippedEnd(text);
  if (text.endsWith(')')) {
    for (const length of [200, 300]) {
      const start = text.length - length - 1;
      if (start >= 2 && text.slice(start - 2, start) === ' (') {
        text = text.slice(0, start) + maskClippedEnd(text.slice(start, -1)) + ')';
        break;
      }
    }
  }
  return redactConsoleIdentities(text);
}

export function boundedOperationOutcome(text: string, limit = 600): string {
  return redactConsoleIdentities(text).slice(0, limit);
}

/** JSON permits a gateway to escape any character in an email. Only rewrite
 * string literals that contain an identity, preserving numeric IDs and other bytes. */
export function redactConsoleJsonText(text: string): string {
  if (text.includes('\\u')) {
    text = text.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, quoted => {
      if (!quoted.includes('\\u')) return quoted;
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
