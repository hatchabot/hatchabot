// Plain Node also loads this module from the image build and candidate gate,
// before dependencies or a TypeScript loader are installed.
export function parseRelease(label) {
  if (typeof label !== 'string') return undefined;
  const version = label.trim();
  const match = /^v?((\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?)(?:\+([0-9A-Za-z.-]+))?/.exec(version);
  if (!match) return undefined;
  const [prefix, release, year, month, patch, suffix = '', metadata] = match;
  const complete = prefix === version;
  // A v prefix is an image-tool spelling for a complete release only.
  if (version.startsWith('v') && (!complete || patch === undefined)) return undefined;
  const numbers = [Number(year), Number(month), Number(patch ?? 0)];
  return { release, year, month, patch, suffix, metadata, complete, numbers };
}

export function moveRelease(label) {
  const parsed = parseRelease(label);
  return parsed?.complete && parsed.patch !== undefined ? parsed.release : undefined;
}

// Preserve the labels written by older builds, including their historical suffix grammar.
export function recordedRelease(label) {
  const p = parseRelease(label);
  if (!p?.complete || p.metadata || p.year.length !== 4 || p.month.length > 3 ||
      !p.patch || p.patch.length > 3 || !/^[0-9A-Za-z.]{0,32}$/.test(p.suffix)) return undefined;
  return p.release;
}

export function buildRelease(label, defaultLabel) {
  const release = recordedRelease(typeof label === 'string' ? label.trim() || defaultLabel : label ?? defaultLabel);
  if (!release) return undefined;
  const suffix = release.split('-')[1];
  return suffix?.split('.').includes('') ? undefined : release;
}

/** A published version tag has the bare release name and at most a numeric packaging revision. */
export function isPublishedRelease(label) {
  const p = parseRelease(label);
  return !!p?.patch && p.complete && p.year.length === 4 && label === p.release && /^\d*$/.test(p.suffix);
}

export function atLeast(label, minimum, form) {
  const p = parseRelease(label);
  if (!p || (form !== 'patch' && p.year.length !== 4)) return undefined;
  if (form !== 'month' && p.patch === undefined) return undefined;
  if (form === 'stable' && (!p.complete || p.metadata || !/^\d*$/.test(p.suffix))) return undefined;
  return compareReleaseNumbers(p.numbers, minimum) >= 0;
}

export function compareReleaseNumbers(left, right) {
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

// The memory layout and the embedding plugin changed in the same release.
// The seed reads a year and month; an engine decision needs a patch.
const MEMORY_PORT = [2026, 8, 0];
export const FIRST_ENGINELESS_OPENCLAW = [2026, 8, 0];
/** The 2026.9.7 bundled-hook docs verify manual and automatic capture and the incognito exclusion. */
export function supportsSessionMemoryHook(label) {
  return atLeast(label, [2026, 9, 7], 'stable') === true;
}
export function needsSharedEmbedder(label) {
  return atLeast(label, FIRST_ENGINELESS_OPENCLAW, 'patch');
}
/**
 * Whether a release is at or past the memory port (2026.8), as far as its
 * label reads: true, false, or undefined when it cannot be compared (no year
 * and month, as `mock`). `2026.7` and `2026.7.1+local` compare (HB-2031).
 */
export function pastMemoryPort(label) {
  return atLeast(label, MEMORY_PORT, 'month');
}
export function needsPortHeal(label) {
  return pastMemoryPort(label) === true;
}
export function moveMemoryPort(label) {
  const release = moveRelease(label);
  return release ? atLeast(release, MEMORY_PORT, 'patch') : atLeast(label, MEMORY_PORT, 'month');
}
export function memoryKeyPrefix(label) {
  return needsPortHeal(label) ? 'memory.search' : 'agents.defaults.memorySearch';
}

// This release's health list omits search providers even after a successful gateway search.
export const UNREPORTED_SEARCH_ACTIVATION_RELEASE = '2026.9.8';

// Practice can run on the release whose transcript layout was checked. The
// gate can check another explicit CLI release before the pin moves.
export const PRACTICE_OPENCLAW = '2026.9.8';
const practiceVersion = /\d{4}\.\d{1,2}\.\d{1,3}(?:-[A-Za-z0-9.]{1,24})?/;
export const practiceVersionOutput = new RegExp(String.raw`^(?:OpenClaw\s+)?(${practiceVersion.source})(?:\s|$)`, 'm');
export function isPracticeRelease(label) {
  return typeof label === 'string' && practiceVersionOutput.exec(label)?.[1] === label;
}

/**
 * Dotted-version compare for OpenClaw image versions (e.g. "2026.7.1-2").
 * Lexicographic string compare lies ("2026.10" < "2026.7"), so compare each
 * numeric segment. After the release, a number ("-2") is a later build of
 * it, but a word ("-rc.1", "-beta.2") is a prerelease that comes BEFORE it:
 * read as numbers, "2026.9.6-rc.1" was ahead of 2026.9.6 (#158). True when
 * `a` is strictly behind `b`.
 */
export function versionBehind(a, b) {
  const x = parseRelease(a), y = parseRelease(b);
  if (!x?.complete || !y?.complete) return false;
  for (const field of ['year', 'month', 'patch']) {
    const left = x[field], right = y[field];
    if (left === undefined || right === undefined) return false;
    const a = BigInt(left), b = BigInt(right);
    if (a !== b) return a < b;
  }
  return compareSuffix(x.suffix, y.suffix) < 0;
}

function compareSuffix(a, b) {
  const split = (tail) => {
    // 0 = a prerelease, 1 = the release itself, 2 = a later build of it.
    const rank = !tail ? 1 : /^\d+([.-]\d+)*$/.test(tail) ? 2 : 0;
    return { tail: tail.split(/[.-]/), rank };
  };
  const [x, y] = [split(a), split(b)];
  if (x.rank !== y.rank) return x.rank - y.rank;
  if (x.rank === 1) return 0;
  // Same kind of suffix: identifier by identifier, numbers as numbers (rc.2 < rc.10).
  for (let i = 0; i < Math.max(x.tail.length, y.tail.length); i++) {
    const [p, q] = [x.tail[i], y.tail[i]];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn) {
      const left = BigInt(p), right = BigInt(q);
      if (left !== right) return left < right ? -1 : 1;
      continue;
    }
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}
