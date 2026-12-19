import type { ControlUiCopy } from '../../orchestrator/console/controlUiCopies.js';

interface Representation { path: string; digest: string; encoding: 'br' | 'gzip' | 'identity' }

/** Prefer Brotli at equal quality. An unmentioned identity is the fallback
 * unless the client excludes it explicitly or via a zero-quality wildcard. */
export function consoleAssetRepresentation(copy: Pick<ControlUiCopy, 'digest'>, file: string, header?: string): Representation | undefined {
  const quality = new Map<string, number>();
  for (const field of (header ?? '').toLowerCase().split(',')) {
    const [name, ...params] = field.split(';').map(part => part.trim());
    if (!name) continue;
    const q = /^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params.join(';'));
    quality.set(name, params.length ? Number(q?.[1] ?? 0) : 1);
  }
  let selected: Representation | undefined;
  let best = -1;
  for (const [encoding, suffix] of [['br', '.br'], ['gzip', '.gz'], ['identity', '']] as const) {
    const path = file + suffix;
    const digest = copy.digest(path);
    if (!digest) continue;
    const q = quality.get(encoding) ?? quality.get('*') ?? (encoding === 'identity' ? Number.EPSILON : 0);
    if (q > 0 && q > best) {
      best = q;
      selected = { path, encoding, digest };
    }
  }
  return selected;
}
