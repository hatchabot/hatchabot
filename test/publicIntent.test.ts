import { execFileSync } from 'node:child_process';
import { constants, mkdirSync, existsSync, symlinkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { clearPublicIntent, publicIntentPath, readCleanupRecord, readPublicIntent, switchErrorCode, writePublicIntent } from '../src/ops/publicIntent.js';
import type { PublicCleanupStore } from '../src/store/publicCleanupStore.js';

const fault = vi.hoisted(() => ({ writing: false, fifo: '', flags: 0, watch: '', watchedAtFault: undefined as boolean | undefined }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      fault.flags = Number(args[1]);
      if (args[0] === fault.fifo && !(Number(args[1]) & fs.constants.O_NONBLOCK)) throw new Error('blocking FIFO open');
      return fs.openSync(...args);
    }, readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (fault.fifo && (args[0] === fault.fifo || typeof args[0] === 'number' && fs.fstatSync(args[0]).isFIFO())) throw new Error('blocking FIFO read');
      return fs.readFileSync(...args);
    }, writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
    if (!fault.writing) return fs.writeFileSync(...args);
    fs.writeFileSync(args[0], '{', args[2]);
    // What a concurrent reader, or the next start after a crash here, would find.
    if (fault.watch) fault.watchedAtFault = fs.existsSync(fault.watch);
    throw Object.assign(new Error('fixture write interrupted'), { code: 'ENOSPC' });
  } };
});
const dir = mkdtempSync(join(tmpdir(), 'public-intent-'));
afterEach(() => { fault.writing = false; fault.watch = ''; fault.watchedAtFault = undefined; });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const settings = join(dir, 'settings'), note = publicIntentPath(settings);

it('keeps a first partial write out of the published path', () => {
  writeFileSync(settings, '');
  rmSync(note, { force: true });
  fault.writing = true;
  fault.watch = note;
  expect(() => writePublicIntent({ port: 3456, funnelPort: 8443 }, settings)).toThrow();
  // Not there while the partial bytes are written either: a clean-up after the fault would be too late (HB-1707).
  expect(fault.watchedAtFault).toBe(false);
  expect(existsSync(note)).toBe(false);
});

it('treats a dangling symlink as an unreadable note', () => {
  rmSync(note, { force: true });
  symlinkSync(join(dir, 'missing'), note);
  try { expect(() => readPublicIntent(settings)).toThrow(expect.objectContaining({ code: 'ELOOP' })); }
  finally { rmSync(note); }
});

it('opens the note nonblocking and requires a regular file', () => {
  rmSync(note, { force: true });
  mkdirSync(note);
  try {
    expect(() => readPublicIntent(settings)).toThrow(expect.objectContaining({ code: 'EINVAL' }));
    expect(fault.flags & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
  } finally { rmSync(note, { recursive: true }); }
});

it('treats a FIFO as an unreadable note without waiting for a writer', () => {
  rmSync(note, { force: true });
  execFileSync('mkfifo', [note], { cwd: dir, env: { HOME: dir, PATH: '/usr/bin:/bin' } });
  fault.fifo = note;
  try { expect(() => readPublicIntent(settings)).toThrow(expect.objectContaining({ code: 'EINVAL' })); }
  finally { fault.fifo = ''; rmSync(note); }
});

it('keeps a partial write out of the published note', () => {
  writeFileSync(settings, '');
  writePublicIntent({ port: 2345, funnelPort: 443 }, settings);
  const before = readFileSync(note, 'utf8');
  fault.writing = true;
  expect(() => writePublicIntent({ port: 3456, funnelPort: 8443 }, settings)).toThrow();
  expect(readFileSync(note, 'utf8')).toBe(before);
});

it.each(['{', 'null', '{}', '{"port":1,"funnelPort":443,"additionalTargets":[{"port":0,"funnelPort":443}]}', ...[[0, 443], [65536, 443], [1.5, 443], ['22', 443], [22, 123], [22, '443']].map(([port, funnelPort]) => JSON.stringify({ port, funnelPort }))])('rejects unreadable switch content %s', raw => {
  writeFileSync(note, raw);
  expect(() => readPublicIntent(settings)).toThrow(expect.objectContaining({ code: 'EINVAL' }));
});

it('keeps a note whose contents or ports changed during cleanup', () => {
  writeFileSync(settings, '');
  writePublicIntent({ port: 2345, funnelPort: 443 }, settings);
  expect(() => clearPublicIntent(settings, { port: 2346, funnelPort: 443 })).toThrow(expect.objectContaining({ code: 'EBUSY' }));
  writePublicIntent({ port: 2345, funnelPort: 443, additionalTargets: [{ port: 3456, funnelPort: 8443 }] }, settings);
  expect(() => clearPublicIntent(settings, { port: 2345, funnelPort: 443 })).toThrow(expect.objectContaining({ code: 'EBUSY' }));
  writeFileSync(note, '{');
  expect(() => clearPublicIntent(settings, { port: 2345, funnelPort: 443 })).toThrow(expect.objectContaining({ code: 'EINVAL' }));
  expect(readFileSync(note, 'utf8')).toBe('{');
});

it('can extend an existing note when the settings file has gone missing', () => {
  writeFileSync(settings, '');
  const saved = { port: 2345, funnelPort: 443 };
  writePublicIntent(saved, settings);
  rmSync(settings);
  const extended = { ...saved, additionalTargets: [{ port: 3456, funnelPort: 8443 }] };
  writePublicIntent(extended, settings, saved);
  expect(readPublicIntent(settings)).toMatchObject(extended);
});

it('retains private-port verification when cleanup updates a held-Off switch note', () => {
  writeFileSync(settings, '');
  const ports = { port: 8092, funnelPort: 8443 };
  writePublicIntent({ ...ports, verifyPrivate: true }, settings);
  writePublicIntent({ ...ports, verified: true }, settings, readPublicIntent(settings));
  expect(readPublicIntent(settings)).toMatchObject({ ...ports, verified: true, verifyPrivate: true });
});

it('refuses to publish a note with an unusable local port', () => {
  writeFileSync(settings, '');
  writePublicIntent({ port: 2345, funnelPort: 443 }, settings);
  expect(() => writePublicIntent({ port: 2345.5, funnelPort: 443 }, settings)).toThrow(expect.objectContaining({ code: 'EINVAL' }));
  expect(readPublicIntent(settings)?.port).toBe(2345);
});

it('reports a known errno only when the switch fails', () => {
  expect(switchErrorCode({ code: 'EACCES', message: '/fixture/hidden' })).toBe('EACCES');
  expect(switchErrorCode({ code: '/fixture/hidden' })).toBe('EIO');
});

it('reads a cleanup record\'s target as verified gone only when it says exactly that (HB-1707)', () => {
  const record = (targets: unknown) => ({ publicCleanup: () => ({ targets: JSON.stringify(targets), at: '2026-12-01T00:00:00.000Z' }) }) as unknown as PublicCleanupStore;
  // A record from before the mark, or a mark that is not `true`, is a target never verified: it gets the full removal.
  expect(readCleanupRecord(record([{ port: 8092, funnelPort: 8443 }]))).toEqual([{ port: 8092, funnelPort: 8443 }]);
  expect(readCleanupRecord(record([{ port: 8092, funnelPort: 8443, verified: 'yes' }]))).toEqual([{ port: 8092, funnelPort: 8443 }]);
  expect(readCleanupRecord(record([{ port: 8092, funnelPort: 8443, verified: true }, { port: 8093, funnelPort: 443 }])))
    .toEqual([{ port: 8092, funnelPort: 8443, verified: true }, { port: 8093, funnelPort: 443 }]);
  expect(() => readCleanupRecord(record([{ port: 8092, funnelPort: 8080, verified: true }]))).toThrow(expect.objectContaining({ code: 'EINVAL' }));
});

it('carries a note\'s verified marks, reads one from before them as never verified, and matches a note by its ports alone (HB-1722 review 1)', () => {
  writeFileSync(settings, '');
  // A note from before the marks, or a mark that is not `true`: every target gets the full removal.
  writeFileSync(note, JSON.stringify({ port: 8092, funnelPort: 8443, additionalTargets: [{ port: 8092, funnelPort: 10000 }] }));
  expect(readPublicIntent(settings)).toEqual({ port: 8092, funnelPort: 8443, additionalTargets: [{ port: 8092, funnelPort: 10000 }] });
  writeFileSync(note, JSON.stringify({ port: 8092, funnelPort: 8443, verified: 'yes', additionalTargets: [{ port: 8092, funnelPort: 10000, verified: 1 }] }));
  expect(readPublicIntent(settings)).toEqual({ port: 8092, funnelPort: 8443, additionalTargets: [{ port: 8092, funnelPort: 10000 }] });
  // Marked on the first target and on another: both read back.
  const before = { port: 8092, funnelPort: 8443, additionalTargets: [{ port: 8092, funnelPort: 10000 }] };
  writePublicIntent(before, settings);
  const marked = { port: 8092, funnelPort: 8443, verified: true as const, additionalTargets: [{ port: 8092, funnelPort: 10000, verified: true as const }] };
  // The same switch with marks added: the note written before them is what was expected.
  writePublicIntent(marked, settings, before);
  expect(readPublicIntent(settings)).toMatchObject(marked);
  // And a note with marks is cleared by what expected it without them, or with them.
  clearPublicIntent(settings, before);
  expect(existsSync(note)).toBe(false);
  writePublicIntent(marked, settings);
  clearPublicIntent(settings, readPublicIntent(settings));
  expect(existsSync(note)).toBe(false);
  // Ports that changed are still another switch, marks or not.
  writePublicIntent(marked, settings);
  expect(() => clearPublicIntent(settings, { ...marked, port: 8093 })).toThrow(expect.objectContaining({ code: 'EBUSY' }));
});
