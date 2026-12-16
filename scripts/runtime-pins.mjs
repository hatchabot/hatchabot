#!/usr/bin/env node
// Works out what a runtime image for a given OpenClaw version must be built on.
// OpenClaw raises its Node.js floor over time (2026.9 needs Node 24.16+), and
// its embedding plugin is published in step with it, so a candidate for a newer
// OpenClaw can't reuse the pins of the proven one.
//
//   node scripts/runtime-pins.mjs node-ok  <range> <version>      exit 0 if the Node version fits
//   node scripts/runtime-pins.mjs plugin   <openclawVersion> <json list of plugin versions>
//   node scripts/runtime-pins.mjs embed-engine <openclawVersion>   prints baked or none
//
//   node scripts/runtime-pins.mjs build-release <label>          prints the canonical build version
//   node scripts/runtime-pins.mjs version-behind <installed> <default>   prints older or keep
//   node scripts/runtime-pins.mjs memory-key <imageLabel>         prints the seed memory prefix
//   node scripts/runtime-pins.mjs practice-release               prints the verified Practice release
//
// No dependencies: it runs on a host that has only what Hatchabot itself needs.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { versionBehind, buildRelease, isPublishedRelease, compareReleaseNumbers, memoryKeyPrefix, recordedRelease, needsSharedEmbedder, parseRelease, PRACTICE_OPENCLAW } from '../src/openclaw/releaseLabel.mjs';

const parse = (label) => {
  const p = parseRelease(label);
  return p?.patch ? p : undefined;
};

/** Does `version` fit an npm "engines" range such as ">=24.16.0 <25 || >=26.1.0"? */
export function satisfies(version, range) {
  const v = parse(version);
  if (!v) return false;
  const pad = (s) => parse(s.split('.').concat(['0', '0']).slice(0, 3).join('.'));
  return String(range).split('||').some((clause) => {
    const parts = clause.trim().split(/\s+/).filter(Boolean);
    return parts.length > 0 && parts.every((p) => {
      const m = /^(>=|<=|>|<|=)?v?(\d+(?:\.\d+){0,2})$/.exec(p);
      if (!m) return false; // a form we don't read: never claim a fit we can't prove
      const c = compareReleaseNumbers(v.numbers, pad(m[2]).numbers);
      return { '>=': c >= 0, '<=': c <= 0, '>': c > 0, '<': c < 0, '=': c === 0 }[m[1] ?? '='];
    });
  });
}

/**
 * The embedding plugin to bake for an OpenClaw version: the newest full release
 * that is not newer than that OpenClaw. (Hatchabot's own "-2" style revisions
 * count as their base version.)
 */
export function pickPlugin(openclawVersion, pluginVersions) {
  const want = parse(openclawVersion);
  if (!want) return undefined;
  return pluginVersions
    .map((s) => ({ s, p: parse(s) }))
    .filter((x) => x.p && !x.p.suffix && compareReleaseNumbers(x.p.numbers, want.numbers) <= 0)
    .sort((a, b) => compareReleaseNumbers(a.p.numbers, b.p.numbers))
    .pop()?.s;
}

/**
 * Whether a runtime image for this OpenClaw can bake its own embedding engine.
 * From 2026.8 the plugin downloads a separate llama-server later instead of
 * carrying one, so nothing can be baked: such images are built `none`, and
 * their agents use the shared memory search service (src/embedder).
 */
export function embedEngine(openclawVersion) {
  const release = buildRelease(openclawVersion);
  if (!release) return undefined;
  return needsSharedEmbedder(release) ? 'none' : 'baked';
}

/** For installed images the absent label meant baked. Older releases also have lite builds. */
export function inspectedEngine(version, label) {
  if (label === 'none') return 'none';
  if (label && label !== '<no value>' && label !== 'baked') return undefined;
  return needsSharedEmbedder(version) ? undefined : 'baked';
}

// Run as a command, by its path on disk: compared as a URL, an install whose
// path has a space (encoded %20 in the URL) printed nothing and exited 0, and
// the image build went on without its engine rule (audit, 2026-10-29).
const isMain = () => {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (isMain()) {
  const [, , verb, a, b] = process.argv;
  if (verb === 'version-behind') { console.log(versionBehind(a, b) ? 'older' : 'keep'); process.exit(0); }
  if (verb === 'published-build') process.exit(buildRelease(a) && isPublishedRelease(a) ? 0 : 1);
  if (verb === 'node-ok') process.exit(satisfies(b, a) ? 0 : 1);
  if (verb === 'installed-release') { console.log(recordedRelease(a) ?? a); process.exit(0); }
  if (verb === 'practice-release') { console.log(PRACTICE_OPENCLAW); process.exit(0); }
  if (verb === 'installed-engine') {
    const engine = inspectedEngine(a, b);
    if (!engine) process.exit(1);
    console.log(engine); process.exit(0);
  }
  if (verb === 'memory-key') { console.log(memoryKeyPrefix(a)); process.exit(0); }
  if (verb === 'build-release' || verb === 'embed-engine') {
    const value = verb === 'build-release' ? buildRelease(a, b) : embedEngine(a);
    if (!value) { console.error('Name a complete OpenClaw release to build.'); process.exit(1); }
    console.log(value);
    process.exit(0);
  }
  if (verb === 'plugin') {
    const got = pickPlugin(a, JSON.parse(b || '[]'));
    if (!got) process.exit(1);
    console.log(got);
  } else process.exit(2);
}
