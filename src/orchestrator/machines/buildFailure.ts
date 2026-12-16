/**
 * Why a base-image build failed, in the build's own words. The scripts mark
 * the reasons they know with "✗" and may continue on indented lines; docker
 * prefixes each line with its step and clock ("#10 4.219 "). Without this the
 * app and the management agent saw only "build exited 1".
 */
export function buildFailureReason(log: string, code: number | null): string {
  const lines = log.split('\n').map((l) => l.replace(/^#\d+\s+[\d.]+\s/, '').replace(/\s+$/, ''));
  const at = lines.findIndex((l) => l.trimStart().startsWith('✗'));
  if (at >= 0) {
    const out = [lines[at]!.trim().replace(/^✗\s*/, '')];
    for (let i = at + 1; i < lines.length && out.length < 4 && /^\s{2,}\S/.test(lines[i]!); i++) out.push(lines[i]!.trim());
    return out.join(' ').slice(0, 600);
  }
  const err = [...lines].reverse().find((l) => /(\bERROR\b|\bE: |npm error)/.test(l) && !l.includes('process "/bin/sh'));
  return err ? err.trim().slice(0, 300) : `The build stopped with code ${code ?? '?'}; see its log.`;
}

export { FIRST_ENGINELESS_OPENCLAW, needsSharedEmbedder } from '../../openclaw/compatibility.js';
