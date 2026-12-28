import { redactSnapshotLabel, redactConsoleIdentities } from '../../domain/consoleIdentityShape.js';
import { createHash, randomUUID } from 'node:crypto';
import { VOLUME_GONE, type ExecResult, type RuntimeProvider } from '../../providers/provider.js';
import { isFileField, placeholdersIn } from '../../domain/templateParams.js';
import type { TemplateParam } from '../../domain/types.js';
import type { SnapshotParams, Store, StoredSnapshot } from '../../store/store.js';
import { beginOperation, handleFor, rethrowIfCrash, type OperationRecorder } from '../coordination/operations.js';

/**
 * Version history for what makes an agent *itself*: SOUL.md (who it is),
 * AGENTS.md (how it works), MEMORY.md (what it knows). Those files are the
 * expensive part — months of accumulated context — and they are also the
 * easiest to destroy with one bad edit or an overeager agent.
 *
 * Deliberately NOT a volume snapshot: the core files are kilobytes, so they
 * live in the control-plane DB and can be captured automatically before
 * anything risky. Whole-runtime copies remain the job of export (portable,
 * heavyweight) and scripts/backup-volumes.sh (nightly, everything).
 */

export const CORE_FILES = ['SOUL.md', 'AGENTS.md', 'MEMORY.md'] as const;

/** How many automatic snapshots to keep per agent. Manual ones are forever. */
export const AUTO_KEEP = 20;

const MASKED_LABEL_SUFFIX = '-v2';

/** Per-file ceiling for both snapshot capture and edits (256 KB). */
export const MAX_FILE_BYTES = 256 * 1024;
/** The most the docs syncs read of a file (readWholeCoreFile): they go over its lines for each section they keep there, and the server waits. */
const MAX_SYNC_BYTES = 2 * MAX_FILE_BYTES;

export type SnapshotReason =
  | 'manual'
  | 'pre-edit'
  | 'pre-restore'
  | 'pre-rebuild'
  | 'pre-adopt'
  | 'pre-params' // before re-rendering files from edited setup values
  | 'scheduled';

/**
 * What taking a snapshot reads and writes of the Store: the agent as it is
 * now, the newest snapshot (an automatic one the same as it adds nothing),
 * the new one, and the pruning, which spares what the agent's unfinished
 * operation still needs.
 */
export type SnapshotStore = Pick<Store, 'getAgent' | 'latestSnapshot' | 'insertSnapshot' | 'pruneAutoSnapshots' | 'activeOperationFor'>;

/** What taking a snapshot needs (captureSnapshot, autoSnapshot): a restore needs the rest of SnapshotDeps. */
export interface SnapshotTakeDeps {
  store: SnapshotStore;
  provider: RuntimeProvider;
  log?: (event: string, detail: Record<string, unknown>) => void;
}

export interface SnapshotDeps extends SnapshotTakeDeps {
  store: Store;
  /** Who asked, for a restore's operation record. */
  requestedBy?: string;
  /** Told a restore's operation id once it begins (the route answers 202 with it). */
  onOperation?: (id: string) => void;
}

/** A restore's: who records its operation (its row, and the journal its lines go to). */
export interface SnapshotRestoreDeps extends SnapshotDeps {
  operations: OperationRecorder;
}

export class SnapshotError extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = 'SnapshotError';
  }
}

/** A core file past MAX_FILE_BYTES (a template export words it its own way). */
export class CoreFileTooBigError extends SnapshotError {}

/**
 * What the checked read (checkedCoreRead) found where a core file of the agent's
 * own should be: a link (or a folder above it that is one), a link to a
 * folder, a hard link (a second name of another file), a folder, or another
 * kind of entry (a fifo, a socket); 'large', the agent's own file, past what a
 * docs sync reads (HB-2162).
 */
export type CoreFileKind = 'link' | 'link-folder' | 'hardlink' | 'folder' | 'other' | 'large';
const CORE_FILE_KINDS: readonly CoreFileKind[] = ['link', 'link-folder', 'hardlink', 'folder', 'other', 'large'];

const KIND_WORDS: Record<CoreFileKind, string> = {
  link: 'a link',
  'link-folder': 'a link to a folder',
  hardlink: 'a hard link (a second name of another file)',
  folder: 'a folder',
  other: 'not a plain file',
  large: `larger than ${MAX_SYNC_BYTES / 1024} KB`,
};

/**
 * What the owner does about it. A link to a file, a hard link, a fifo or a
 * socket gives way to an upload of that name (its replace renames a file over
 * it); a folder, or a link to one, does not ("Not that kind of path."), so
 * the agent moves it aside, or a restore does (HB-2058). A file too large is
 * the agent's own, to make shorter.
 */
export function putFileInPlace(name: string, kind: CoreFileKind = 'link'): string {
  if (kind === 'large') return 'ask the agent to shorten it';
  return kind === 'link' || kind === 'hardlink' || kind === 'other'
    ? `upload a file named ${name} into the agent's workspace from its Files tab to put one in its place`
    : `ask the agent to move it aside`;
}

/** What a core file is in place of a plain one, in words, and what the owner does about it (a timeline line's, HB-2061). */
export function notPlainWords(name: string, kind: unknown): { what: string; fix: string } {
  const k = CORE_FILE_KINDS.includes(kind as CoreFileKind) ? kind as CoreFileKind : 'link';
  return { what: KIND_WORDS[k], fix: putFileInPlace(name, k) };
}

/**
 * A core file that is a link, or not a plain file, which the checked read
 * does not follow: what it leads to is not read (HB-2033, HB-2041). Every
 * snapshot leaves it out and names it: a link of any kind (`linked`), as a
 * restore's write replaces it, and a folder, a fifo or a socket, as a restore
 * moves a folder aside and renames a file over the others (HB-2058, HB-2062).
 * The editor, a merge, a push, Apply values and the docs sync word it their
 * own way; these words are readCoreFile's own, for a reader that does not.
 */
export class CoreFileLinkError extends SnapshotError {
  constructor(readonly fileName: string, readonly kind: CoreFileKind = 'link') {
    super(`${fileName} is ${KIND_WORDS[kind]}, which a snapshot does not read — ${putFileInPlace(fileName, kind)}, then try again.`);
  }
  /** What it is, in words ("a link", "a folder"…). */
  get what(): string { return KIND_WORDS[this.kind]; }
  /** A link of some kind: renaming a file over it replaces the link and leaves what it leads to. */
  get linked(): boolean { return this.kind === 'link' || this.kind === 'link-folder' || this.kind === 'hardlink'; }
}

/** "SOUL.md", "SOUL.md and MEMORY.md", "SOUL.md, AGENTS.md and MEMORY.md". */
function joinNames(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** The note a snapshot that left links out carries in its name ("SOUL.md was a link, not kept"). */
export function leftOutNote(names: readonly string[]): string {
  return `${joinNames(names)} ${names.length === 1 ? 'was a link' : 'were links'}, not kept`;
}

/** The note a snapshot that left folders out carries in its name ("MEMORY.md was a folder, not kept"). */
function foldersNote(names: readonly string[]): string {
  return `${joinNames(names)} ${names.length === 1 ? 'was a folder' : 'were folders'}, not kept`;
}

/** The same for a fifo or a socket, which holds no text to keep ("MEMORY.md was not a plain file, not kept"). */
function othersNote(names: readonly string[]): string {
  return `${joinNames(names)} ${names.length === 1 ? 'was not a plain file' : 'were not plain files'}, not kept`;
}

/**
 * What a snapshot's name says of the core files it left out, and its timeline
 * line ("SOUL.md was a link, not kept; MEMORY.md was a folder, not kept").
 */
export function notKeptNote(left: { leftOut?: readonly string[]; folders?: readonly string[]; others?: readonly string[] }): string {
  return [
    ...(left.leftOut?.length ? [leftOutNote(left.leftOut)] : []),
    ...(left.folders?.length ? [foldersNote(left.folders)] : []),
    ...(left.others?.length ? [othersNote(left.others)] : []),
  ].join('; ');
}

/** What a restore's answer says of files its copy taken before left out, so that reverting to it removes them. */
function revertRemovesNote(names: readonly string[], was: string, were: string): string {
  if (!names.length) return '';
  const one = names.length === 1;
  return ` ${joinNames(names)} ${one ? was : were}; the copy taken before leaves ${one ? 'it' : 'them'} out, so reverting to it removes ${one ? names[0] : 'them'}.`;
}

/** A folder a restore moved aside (HB-2058): the core file's name, and the dated name it has now, beside it. */
export type MovedAside = { name: string; to: string };

/** What a restore's answer says of the folders it moved aside ("MEMORY.md was a folder: moved aside to …, not deleted."). */
function movedAsideNote(moved: readonly MovedAside[], notKept: readonly string[] = []): string {
  return moved.map((m) => ` ${m.name} was a folder: moved aside to ${m.to}, not deleted` +
    `${notKept.includes(m.name) ? `; the copy taken before leaves it out, so reverting to it removes ${m.name}` : ''}.`).join('');
}

export function workspacePath(slug: string, name: string): string {
  return `/home/node/.openclaw/agents/${slug}/agent/${name}`;
}

/**
 * `onVolume`: through a one-shot on the agent's volume, for a stopped agent
 * (its own container cannot exec), with the image it runs.
 */
export type VolumeAccess = { onVolume?: boolean; image?: string };

/** Said on stderr by the read below when the file is there and empty. */
const EMPTY_FILE_MARK = 'hatchabot:empty-file';

// A shared link contributes its target's independently shareable text. Report
// its workspace-relative name only. Never read through an unchecked descriptor.
// A hard link (a second name of a file that may be anywhere in the home) is
// not read either, as the checked read refuses one (HB-2062), and has no
// target it can report: its caller takes it for a link out of the share.
function sharedCoreRead(path: string): string {
  return `node - ${path} <<'HB_SHARED_FILE'
const fs = require('node:fs'), path = require('node:path');
const file = process.argv[2], root = path.dirname(file);
let fd;
try {
  fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
} catch (e) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) process.exit(4);
  process.exit(e.code === 'ENOENT' ? 0 : 3);
}
const actual = fs.readlinkSync('/proc/self/fd/' + fd), st = fs.fstatSync(fd);
if (actual !== file || !st.isFile() || st.nlink > 1) {
  if (actual !== file && actual.startsWith(root + '/') && st.isFile())
    fs.writeSync(1, actual.slice(root.length + 1));
  process.exit(4);
}
if (!st.size) process.stderr.write('${EMPTY_FILE_MARK}');
fs.createReadStream(file, { fd, end: ${MAX_FILE_BYTES} }).pipe(process.stdout);
HB_SHARED_FILE`;
}

// HB-1938's rule for a core file of the agent's own (HB-2033, HB-2041): read
// through the descriptor opened, and never what a link leads to. A link is not
// opened at all (O_NOFOLLOW); a folder above it that is one, a hard link (a
// second name of a file elsewhere) and anything but a plain file exit 4 too,
// saying which (CoreFileKind) on stdout. A socket fails to open (ENXIO) and
// is 'other' like a fifo.
const CHECKED_OPEN = `const fs = require('node:fs');
const file = process.argv[2];
const refuse = (kind) => { fs.writeSync(1, kind); process.exit(4); };
let fd;
try {
  fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
} catch (e) {
  if (e.code === 'ENOENT' || e.code === 'ENOTDIR') process.exit(0);
  if (e.code === 'ENXIO') refuse('other');
  if (e.code !== 'ELOOP') process.exit(3);
  let folder = false;
  try { folder = fs.statSync(file).isDirectory(); } catch {}
  refuse(folder ? 'link-folder' : 'link');
}
const st = fs.fstatSync(fd);
if (st.isDirectory()) refuse('folder');
if (!st.isFile()) refuse('other');
if (fs.readlinkSync('/proc/self/fd/' + fd) !== file) refuse('link');
if (st.nlink > 1) refuse('hardlink');`;

function checkedCoreRead(path: string, revision = false): string {
  return `node - ${path} <<'HB_CORE_FILE'
${CHECKED_OPEN}
if (!st.size) process.stderr.write('${EMPTY_FILE_MARK}');
${revision ? `const sha = require('node:crypto').createHash('sha256');
fs.createReadStream(file, { fd, end: ${MAX_FILE_BYTES} }).on('data', (bytes) => sha.update(bytes))
  .on('end', () => process.stderr.write('${REVISION_MARK}' + sha.digest('hex'))).pipe(process.stdout);`
    : `fs.createReadStream(file, { fd, end: ${MAX_FILE_BYTES} }).pipe(process.stdout);`}
HB_CORE_FILE`;
}
/** Before the SHA-256 of what a read gave, on its stderr (readCoreFile's `onRevision`). */
const REVISION_MARK = 'HB_CORE_SHA256:';

// The same rule, the whole file, for the AGENTS.md docs syncs (HB-2061):
// `cat` read it whole, through a link, and they wrote what it led to back as
// the agent's own. As text, or as bytes (base64) for the memory budget's, as
// each `cat` gave it. A file past MAX_SYNC_BYTES, as counted on disk, is 'large'
// and not read; any other is read to its end, never cut, as a sync writes the
// whole file back and the rest would be lost.
function checkedCoreWhole(path: string, as: 'text' | 'base64'): string {
  return as === 'text'
    ? `node - ${path} <<'HB_CORE_TEXT'
${CHECKED_OPEN}
if (st.size > ${MAX_SYNC_BYTES}) refuse('large');
fs.createReadStream(file, { fd }).pipe(process.stdout);
HB_CORE_TEXT`
    : `node - ${path} <<'HB_CORE_BASE64'
${CHECKED_OPEN}
if (st.size > ${MAX_SYNC_BYTES}) refuse('large');
process.stdout.write(fs.readFileSync(fd).toString('base64'));
HB_CORE_BASE64`;
}

/**
 * One core file as it is: its text, '' when it is there and empty, undefined
 * when it is not there at all. A file that is there but cannot be read, or a
 * read that failed, throws: `|| true` made both look like a missing file, so
 * a snapshot left that file out and still looked whole (#66), and a share
 * carried an empty SOUL.md or AGENTS.md (#119).
 *
 * Read through the descriptor opened, as a share does (HB-1938's rule,
 * checkedCoreRead), throwing CoreFileLinkError for a link, a hard link or
 * anything but a plain file (its exit 4), so what a link leads to is never
 * read: the editor's read, a snapshot's, a merge into AGENTS.md, a push's
 * read of a child, Apply values' (HB-2033, HB-2041, HB-2051). `head`, the
 * read before, followed a link: SOUL.md made a link to another file of the
 * agent's home showed that file in the editor, and a snapshot stored it,
 * which a restore then wrote as the agent's own SOUL.md; it is no longer a
 * choice, so no caller follows one by leaving an option out.
 *
 * `onSharedLink`: a share's read instead (sharedCoreRead), told where a link
 * within the workspace leads (HB-1938).
 * `onRevision`: told the SHA-256 of the file's bytes as read, null when there
 * is no file: what writeFileInAgent's `ifUnchanged` compares (HB-2111). Of the
 * bytes, not of the text: a character cut in half is not the same in both.
 */
export async function readCoreFile(
  provider: RuntimeProvider,
  runtimeRef: string,
  slug: string,
  name: string,
  via: VolumeAccess & { onSharedLink?: (target: string) => void; onRevision?: (sha256: string | null) => void } = {},
): Promise<string | undefined> {
  const q = JSON.stringify(workspacePath(slug, name));
  // Both read one byte past the cap so an oversized file is *detectable*:
  // silently truncating would store a partial MEMORY.md and later restore
  // it over the real one — data loss by the system meant to prevent it.
  const script = via.onSharedLink ? sharedCoreRead(q) : checkedCoreRead(q, !!via.onRevision);
  const res = via.onVolume
    ? await provider.execShellOnVolume(runtimeRef, script, { readOnly: true, image: via.image })
    : await provider.execShell(runtimeRef, script);
  if (via.onSharedLink && res.code === 4) {
    via.onSharedLink(res.stdout);
    return undefined;
  }
  if (res.code === 4) {
    const kind = res.stdout.trim() as CoreFileKind;
    throw new CoreFileLinkError(name, CORE_FILE_KINDS.includes(kind) ? kind : 'link');
  }
  if (res.volumeMissing) throw new SnapshotError(VOLUME_GONE);
  if (res.code !== 0) {
    throw new SnapshotError(
      res.code === 3 ? `${name} is there but could not be read.` : `Couldn't read ${name} — is the agent healthy?`,
    );
  }
  if (Buffer.byteLength(res.stdout, 'utf8') > MAX_FILE_BYTES) {
    throw new CoreFileTooBigError(
      `${name} is larger than ${Math.floor(MAX_FILE_BYTES / 1024)} KB — too big to snapshot safely. ` +
        'Trim it, or back the agent up with an export instead.',
    );
  }
  const text = res.stdout || (res.stderr.includes(EMPTY_FILE_MARK) ? '' : undefined);
  via.onRevision?.(text === undefined ? null
    : new RegExp(`${REVISION_MARK}([0-9a-f]{64})`).exec(res.stderr)?.[1] ?? createHash('sha256').update(text).digest('hex'));
  return text;
}

/**
 * The AGENTS.md docs syncs' read (agentsMd.ts, HB-2061): a core file by the
 * checked read, whole, as text or as its bytes in base64. `content` is empty
 * when it is not there, is empty, or is there but cannot be read (exit 3), as
 * `cat … || true` and `cat … | base64` read each; `refused`, what is there in
 * place of a plain file (a link, a hard link, a folder, a fifo or a socket),
 * which is not read, or a file past MAX_SYNC_BYTES ('large'), which is left as
 * it is; `failed`, a read that did not run (its container not up, its machine
 * not answering).
 */
export async function readWholeCoreFile(
  provider: RuntimeProvider, runtimeRef: string, slug: string, name: string, as: 'text' | 'base64',
): Promise<{ content: string } | { refused: CoreFileLinkError } | { failed: ExecResult }> {
  const res = await provider.execShell(runtimeRef, checkedCoreWhole(JSON.stringify(workspacePath(slug, name)), as));
  if (res.code === 4) {
    const kind = res.stdout.trim() as CoreFileKind;
    return { refused: new CoreFileLinkError(name, CORE_FILE_KINDS.includes(kind) ? kind : 'link') };
  }
  if (res.code === 3) return { content: '' };
  if (res.code !== 0) return { failed: res };
  // It grew as it was read, or the container's word on it is not to be taken: a file has never more characters than bytes.
  if ((as === 'text' ? res.stdout.length : Buffer.byteLength(res.stdout, 'base64')) > MAX_SYNC_BYTES) return { refused: new CoreFileLinkError(name, 'large') };
  return { content: res.stdout };
}

/**
 * The core files there are. An empty one is kept as '' so restoring the
 * snapshot empties it again (#67); a missing one is left out, and restoring
 * the snapshot takes it away again (#214). Each is read by the checked read,
 * never through a link (HB-2041): given `leftOut`, one that is a link of any
 * kind is named there and left out, so a snapshot keeps the others; given
 * `folders` and `others` (every snapshot, HB-2058, HB-2062), a folder is named
 * in the first and a fifo or a socket in the second, and left out the same
 * way, as a restore moves a folder aside and renames a file over the others;
 * otherwise it throws (CoreFileLinkError).
 */
export async function readCoreFiles(
  provider: RuntimeProvider,
  runtimeRef: string,
  slug: string,
  via: VolumeAccess = {},
  leftOut?: string[],
  folders?: string[],
  others?: string[],
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const name of CORE_FILES) {
    let text: string | undefined;
    try {
      text = await readCoreFile(provider, runtimeRef, slug, name, via);
    } catch (err) {
      if (leftOut && err instanceof CoreFileLinkError && err.linked) { leftOut.push(name); continue; }
      if (folders && err instanceof CoreFileLinkError && err.kind === 'folder') { folders.push(name); continue; }
      if (others && err instanceof CoreFileLinkError && err.kind === 'other') { others.push(name); continue; }
      throw err;
    }
    if (text !== undefined) files[name] = text;
  }
  return files;
}

/**
 * Write a file inside an agent (its path as the agent sees it) from base64.
 * Small content goes through the shell as before; larger content is fed on
 * stdin to a one-shot on the volume. Linux caps one argument at 128 KiB, so
 * a MEMORY.md past ~98 KB failed to spawn ("Docker is not available") and a
 * snapshot restore stopped half-way (night review, 2026-09-27).
 * `ifUnchanged`: the file is replaced only while it is still the one with
 * this SHA-256 (what the caller read), or, given null, while there is still
 * none; otherwise nothing is written and it exits 3. A sync that does not hold the agent busy so never writes over a
 * save made while it worked (HB-0599). The content goes to a file of its
 * own first, and the file is hashed right before the rename, in one shell
 * with nothing read between (larger content: staged on the volume, then
 * that shell). `hold`: the turn Hatchabot's own writers of the file take
 * (withAgentsMdTurn), around the staging, the check and the rename, so the
 * staged file never waits in the workspace for the turn. It is removed,
 * in the turn, however the write ends short of its rename: refused,
 * failed or thrown.
 */
export async function writeFileInAgent(
  provider: RuntimeProvider, runtimeRef: string, path: string, b64: string, via: VolumeAccess = {},
  ifUnchanged?: { sha256: string | null; hold?: <T>(commit: () => Promise<T>) => Promise<T> },
): Promise<ExecResult> {
  const q = JSON.stringify(path);
  const exec = (script: string) => via.onVolume ? provider.execShellOnVolume(runtimeRef, script, { image: via.image }) : provider.execShell(runtimeRef, script);
  const small = b64.length <= ARGV_SAFE_B64;
  const files = provider.files;
  if (!small && !files) return { code: 1, stdout: '', stderr: 'this machine cannot write a file that large into the agent' };
  const content = Buffer.from(b64, 'base64');
  const expected = createHash('sha256').update(content).digest('hex');
  if (!ifUnchanged) {
    // A fixed .tmp (or the one-shot's repeated PID) may be an old link to
    // another core file. Reserve our own unpredictable name exclusively;
    // install cleanup only after that succeeds, so a collision is untouched.
    const suffix = `.tmp-${randomUUID().replaceAll('-', '')}`;
    const target = small ? q : '"$1"';
    const stage = small ? `${q}${suffix}` : '"$2"';
    // Keep the exclusive open through publication. Check both directory entries
    // against that descriptor, including the destination after the rename.
    const script = `set -e; T=${stage}; set -C; exec 3>"$T"; set +C; ` +
      `ours() { [ ! -L "$1" ] && [ "$1" -ef /proc/self/fd/3 ]; }; ` +
      `trap 'if ours "$T"; then rm -f -- "$T"; fi' EXIT; trap 'exit 1' HUP INT TERM; ` +
      (small ? `echo ${JSON.stringify(b64)} | base64 -d` : 'cat') +
      ` >&3; ours "$T"; mv -fT -- ${stage} ${target}; ours ${target}; ` +
      `[ -f /proc/self/fd/3 ]; [ "$(wc -c < /proc/self/fd/3)" -eq ${content.length} ]; ` +
      `[ "$(sha256sum < /proc/self/fd/3)" = "${expected}  -" ]; ours ${target}`;
    if (small) return exec(script);
    return files!.writeToVolume(runtimeRef, ['sh', '-c', script, 'sh', path, `${path}${suffix}`], content);
  }
  const tmp = `${path}.tmp-${randomUUID().slice(0, 8)}`;
  const qt = JSON.stringify(tmp);
  // A guarded large write stages and publishes in different shells. Check the
  // requested bytes at the published path before acknowledging either size.
  const checksum = `"$(sha256sum < ${q} | cut -d' ' -f1)"`;
  const same = ifUnchanged.sha256 === null ? `{ [ ! -e ${q} ] && [ ! -L ${q} ]; }` : `[ ${checksum} = ${JSON.stringify(ifUnchanged.sha256)} ]`;
  const swap = `${same} || { echo 'it changed meanwhile' >&2; exit 3; }; ` +
    `mv -fT -- ${qt} ${q}; [ ! -L ${q} ] && [ -f ${q} ] && [ ${checksum} = "${expected}" ]`;
  const write = async (): Promise<ExecResult> => {
    let renamed = false;
    try {
      let done: ExecResult;
      if (small) done = await exec(`set -e; echo ${JSON.stringify(b64)} | base64 -d > ${qt}; ${swap}`);
      else {
        const staged = await files!.writeToVolume(runtimeRef, ['sh', '-c', 'cat > "$1"', 'sh', tmp], content);
        done = staged.code !== 0 ? staged : await exec(`set -e; ${swap}`);
      }
      renamed = done.code === 0;
      return done;
    } finally {
      if (!renamed) await exec(`rm -f ${qt}`).catch(() => undefined);
    }
  };
  return ifUnchanged.hold ? ifUnchanged.hold(write) : write();
}
/** Base64 up to this size rides in the shell argument; beyond it, stdin. */
export const ARGV_SAFE_B64 = 96 * 1024;

/** A restore's write of one core file, through writeFileInAgent (its big-file path included). */
function runCoreFileWrite(provider: RuntimeProvider, runtimeRef: string, slug: string, name: string, content: string, via: VolumeAccess): Promise<ExecResult> {
  // base64 through the shell so arbitrary content can't break quoting.
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  return writeFileInAgent(provider, runtimeRef, workspacePath(slug, name), b64, via);
}

/**
 * Take a core file away: a snapshot taken before it existed restores that.
 * Leaving it was a restore that said "done" yet kept the newer MEMORY.md (#214).
 */
function runCoreFileRemove(provider: RuntimeProvider, runtimeRef: string, slug: string, name: string, via: VolumeAccess): Promise<ExecResult> {
  const script = `rm -f ${JSON.stringify(workspacePath(slug, name))}`;
  return via.onVolume
    ? provider.execShellOnVolume(runtimeRef, script, { image: via.image })
    : provider.execShell(runtimeRef, script);
}

/** Said by the script below when the entry is a folder it could not move. */
const ASIDE_FAILED = 5;
/** And when the name it was to have is taken: the next one is tried. */
const ASIDE_TAKEN = 6;

/**
 * A folder where a core file goes, moved aside to a dated name in the same
 * folder (`MEMORY.md.aside-20261223-101500`), never deleted: the name it has
 * now, or undefined when the entry is not a folder (a link to one is not: a
 * write replaces a link, HB-2041). A name already taken gets a random end.
 * Each name is chosen here, and `before` is told it before the move is
 * tried under it, once a look has found a folder there, so a restore records
 * the move before it can happen (HB-2062): one a restart cut off once the
 * folder had moved, before its answer came back, resumed as "nothing was
 * changed".
 */
async function moveFolderAside(
  provider: RuntimeProvider, runtimeRef: string, slug: string, name: string, via: VolumeAccess, before?: (to: string) => void,
): Promise<string | undefined> {
  const path = workspacePath(slug, name);
  const run = (script: string) => via.onVolume
    ? provider.execShellOnVolume(runtimeRef, script, { image: via.image })
    : provider.execShell(runtimeRef, script);
  const isFolder = `T=${JSON.stringify(path)}; [ -d "$T" ] && [ ! -L "$T" ]`;
  // Told only of a folder there: a record of a move that was never to be made
  // would be taken, after a restart, as one made.
  if (before && (await run(`${isFolder} && printf folder`)).stdout !== 'folder') return undefined;
  const dated = `${name}.aside-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}`;
  let why = '';
  for (const to of [dated, `${dated}-${randomUUID().slice(0, 8)}`]) {
    before?.(to);
    const res = await run(`${isFolder} || exit 0; A=${JSON.stringify(workspacePath(slug, to))}; ` +
      `if [ -e "$A" ] || [ -L "$A" ]; then echo "$A is there too" >&2; exit ${ASIDE_TAKEN}; fi; ` +
      `mv -T -- "$T" "$A" || exit ${ASIDE_FAILED}; printf moved`);
    // Its own words whole, and mv's with the folder's path left out (both
    // names are in it): cut once, below, it keeps what failed and why.
    why = redactConsoleIdentities(res.stderr.split(workspacePath(slug, '')).join('')).trim();
    if (res.code === ASIDE_TAKEN) continue;
    if (res.code === ASIDE_FAILED) break;
    return res.code === 0 && res.stdout === 'moved' ? to : undefined;
  }
  throw new SnapshotError(`${name} is a folder, and it could not be moved aside: ${why.slice(-200)}`);
}

/**
 * A restore's write of one core file, or its removal when `content` is
 * undefined (Restore, Finish and Revert). A folder in its place, an agent's
 * `mkdir MEMORY.md`, is moved aside and the write goes ahead (HB-2058): a file
 * is neither renamed over a folder nor removed with rm -f, so each of them
 * failed, and nothing in the app could take the folder away. `aside` is told
 * the folder's new name, and `moving` each name it may have, before the move
 * is tried under it (moveFolderAside). Looked for only once a write or
 * removal ran and failed: one that works needs no look, nor one the machine
 * did not answer.
 */
async function putSnapshotFile(
  provider: RuntimeProvider, runtimeRef: string, slug: string, name: string, content: string | undefined,
  via: VolumeAccess, aside: (to: string) => void, moving?: (to: string) => void,
): Promise<void> {
  const put = () => content === undefined
    ? runCoreFileRemove(provider, runtimeRef, slug, name, via)
    : runCoreFileWrite(provider, runtimeRef, slug, name, content, via);
  await checkSnapshotChange(`${content === undefined ? 'remove' : 'write'} ${name}`, async () => {
    const res = await put();
    if (res.code === 0 || res.unreachable || res.timedOut || res.volumeMissing) return res;
    // A look that could not be made leaves the change's own words.
    const to = await moveFolderAside(provider, runtimeRef, slug, name, via, moving).catch((e: unknown) => {
      rethrowIfCrash(e);
      if (e instanceof SnapshotError) throw e;
      return undefined;
    });
    if (to === undefined) return res;
    aside(to);
    return put();
  });
}

async function checkSnapshotChange(action: string, change: () => Promise<ExecResult>): Promise<void> {
  let res: ExecResult;
  try {
    res = await change();
  } catch (err) {
    rethrowIfCrash(err);
    // Already in the owner's words (a folder that could not be moved aside): cut again, it lost its head.
    if (err instanceof SnapshotError) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    throw new SnapshotError(`Couldn't ${action}: ${redactConsoleIdentities(reason).slice(-200)}`);
  }
  if (res.volumeMissing) throw new SnapshotError(VOLUME_GONE);
  if (res.code !== 0) throw new SnapshotError(`Couldn't ${action}: ${redactConsoleIdentities(res.stderr).slice(-200)}`);
}

export interface SnapshotSummary {
  id: string;
  label: string;
  reason: string;
  createdAt: string;
  files: string[];
  /**
   * The core files that were links when it was read, left out (HB-2041):
   * named in its label, never stored apart. A restore takes them away too.
   */
  leftOut?: string[];
  /** The core files that were folders, left out and named the same way (HB-2058, HB-2062). */
  folders?: string[];
  /** And those that were a fifo or a socket. */
  others?: string[];
}

/** Content hash of a file set, independent of key order. */
function filesHash(files: Record<string, string>): string {
  const h = createHash('sha256');
  for (const k of Object.keys(files).sort()) h.update(`${k}\0${files[k]}\0`);
  return h.digest('hex');
}

/**
 * The snapshots the agent's unfinished operation still needs: a restore's
 * target and the safety copy taken before it. Pruning spares them, and the
 * delete route refuses them — deleted by hand, a held restore had neither
 * Finish nor Revert left, and nothing could clear it (audit #020).
 */
export function snapshotsInUse(store: Pick<Store, 'activeOperationFor'>, agentId: string): string[] {
  const active = store.activeOperationFor(agentId);
  return Object.entries(active?.params ?? {})
    .filter(([k, v]) => /snapshotId$/i.test(k) && typeof v === 'string')
    .map(([, v]) => v as string);
}

export async function captureSnapshot(
  deps: SnapshotTakeDeps,
  agentId: string,
  opts: {
    label?: string;
    reason?: SnapshotReason;
    /** Asked once the files are read, before anything is stored: a reason given drops them, refused in those words. */
    torn?: () => string | undefined;
  } = {},
): Promise<SnapshotSummary> {
  const { store, provider } = deps;
  const log = deps.log ?? (() => {});
  // Read here, when it is taken: a snapshot by hand may have waited its turn
  // behind a change of several files, and the agent changed meanwhile.
  const agent = store.getAgent(agentId);
  if (!agent || agent.state === 'DELETED' || agent.state === 'DELETING') throw new SnapshotError('It was deleted.');
  if (agent.state === 'ARCHIVED') throw new SnapshotError('It was archived. Unarchive it to snapshot its files.');
  if (!agent.runtimeRef) throw new SnapshotError('This agent has no runtime yet.');
  if (agent.state !== 'RUNNING') {
    throw new SnapshotError('Start the agent to snapshot its files.');
  }

  // A core file that is a link is left out, never read through, and its name
  // says so (HB-2041): the others keep their copy, and restoring it takes the
  // link away (#214). Refused whole before: an automatic one was skipped, and
  // the plain files lost their copy from before the change. So is a folder,
  // a fifo or a socket named like one (an agent's `mkdir MEMORY.md`), which
  // holds no text of the file (HB-2062): a snapshot by hand was refused, and
  // every automatic one skipped, while it was there; a restore moves a folder
  // aside and renames a file over the others (HB-2058).
  const leftOut: string[] = [];
  const folders: string[] = [];
  const others: string[] = [];
  const files = await readCoreFiles(provider, agent.runtimeRef, agent.slug, {}, leftOut, folders, others);
  if (Object.keys(files).length === 0 && !leftOut.length && !folders.length && !others.length) {
    throw new SnapshotError("Couldn't read the agent's files — is it healthy?");
  }
  const linked = { ...(leftOut.length ? { leftOut } : {}), ...(folders.length ? { folders } : {}), ...(others.length ? { others } : {}) };
  const notKept = notKeptNote(linked);
  if (notKept) log('snapshot.left_out', { agentId, reason: opts.reason ?? 'manual', ...linked });
  const torn = opts.torn?.();
  if (torn) throw new SnapshotError(torn);
  const reason = opts.reason ?? 'manual';
  // The setup-values layer goes with the files: restoring the files alone
  // left the newer layer, and the next value edit re-rendered the version
  // just undone (#68). As it is once they are read, not before: a file saved
  // during the read stored its layer with it.
  const now = store.getAgent(agentId) ?? agent;
  // Its file fields too: the layer's {{placeholders}} are theirs (HB-0966).
  const fields = (now.parameters ?? []).filter(isFileField);
  const params: SnapshotParams | null = now.paramFiles
    ? { values: now.paramValues ?? {}, soul: now.paramFiles.soul, agents: now.paramFiles.agents, fields }
    : null;
  // An automatic capture identical to the newest snapshot adds nothing: two
  // thirds of them were copies (every fleet rebuild made one), and rotation
  // then evicted older, different versions to keep them (review, 2026-09-29).
  // A named one is always kept — the owner asked for that point by name.
  if (reason !== 'manual') {
    const last = store.latestSnapshot(agentId);
    if (last && filesHash(last.files) === filesHash(files) && last.params !== undefined
      && JSON.stringify(last.params) === JSON.stringify(params)
      && (params !== null || JSON.stringify(last.fileFields) === JSON.stringify(fields))) {
      log('snapshot.unchanged', { agentId, reason, same: last.id });
      return { id: last.id, label: snapshotLabel(last), reason: last.reason, createdAt: last.createdAt, files: Object.keys(last.files), ...linked };
    }
  }
  const snapshot = {
    // Older writers used bare UUIDs. The suffix records the label format on this copy, including across a downgrade.
    id: randomUUID() + MASKED_LABEL_SUFFIX,
    agentId,
    label: (redactConsoleIdentities(opts.label ?? '').trim().slice(0, 64) || defaultLabel(reason)) + (notKept ? ` — ${notKept}` : ''),
    reason,
    files,
    createdAt: new Date().toISOString(),
    params,
    ...(params === null ? { fileFields: fields } : {}),
  };
  store.insertSnapshot(snapshot);
  // Not one the agent's operation still needs: a restore's safety copy, taken
  // at the limit, pruned the very snapshot it was restoring, and a restart
  // part-way then had nothing to finish with (A40, 2026-10-22).
  // Nor the newest that still holds a file this one left out (a link, a
  // folder, a fifo or a socket at its name, HB-2062): automatic snapshots go
  // on while it stays so, and would age out the last copy of its text.
  const pruned = store.pruneAutoSnapshots(agentId, AUTO_KEEP, snapshotsInUse(store, agentId), [...leftOut, ...folders, ...others]);
  log('snapshot.captured', { agentId, id: snapshot.id, reason, pruned });
  return {
    id: snapshot.id,
    label: snapshot.label,
    reason,
    createdAt: snapshot.createdAt,
    files: Object.keys(files),
    ...linked,
  };
}

/**
 * Best-effort automatic capture: a failure here must never block the action
 * it was protecting (an unsnapshottable agent is still editable). What it
 * took, or undefined when it took none, so a change that went wrong never
 * points at a snapshot that is not there.
 */
export async function autoSnapshot(
  deps: SnapshotTakeDeps,
  agentId: string,
  reason: SnapshotReason,
): Promise<SnapshotSummary | undefined> {
  try {
    return await captureSnapshot(deps, agentId, { reason });
  } catch (err) {
    (deps.log ?? (() => {}))('snapshot.auto_failed', { agentId, reason, error: String(err) });
    return undefined;
  }
}

export async function restoreSnapshot(
  deps: SnapshotRestoreDeps,
  agentId: string,
  snapshotId: string,
): Promise<{ restored: string[]; safetySnapshotId?: string; movedAside?: MovedAside[] }> {
  const { store, provider } = deps;
  const log = deps.log ?? (() => {});
  const agent = store.getAgent(agentId);
  if (!agent?.runtimeRef) throw new SnapshotError('This agent has no runtime yet.');
  if (agent.state !== 'RUNNING') throw new SnapshotError('Start the agent to restore its files.');
  const snapshot = store.getSnapshot(agentId, snapshotId);
  if (!snapshot) throw new SnapshotError('That snapshot no longer exists.');

  const conflict = snapshotFieldConflict(agent.parameters, snapshot);
  if (conflict) throw new SnapshotError(conflict);

  // Recorded as it goes (operations.ts): a restart part-way through the
  // files holds the agent for its owner — finish, or revert to the snapshot
  // taken just before (resumeSnapshotRestore).
  // Its name as the owner sees it, in every word of the restore (HB-1467).
  const label = snapshotLabel(snapshot);
  const op = beginOperation(deps.operations, 'restore-snapshot', agentId, { snapshotId, label, labelMasked: true }, { requestedBy: deps.requestedBy });
  deps.onOperation?.(op.id);

  // A restore is itself destructive — capture the current state first so an
  // unwanted rollback is one more rollback away, not a loss.
  let safety: SnapshotSummary;
  try {
    safety = await captureSnapshot(deps, agentId, {
      reason: 'pre-restore',
      label: `before restoring ${label}`,
    });
  } catch (err) {
    rethrowIfCrash(err);
    log('snapshot.safety_failed', { agentId, error: String(err) });
    // No copy, no restore: the app promises "this is undoable", and a file too
    // big for a snapshot (MEMORY.md past 256 KB) would have been overwritten
    // with nothing to go back to (use-case audit, 2026-09-27).
    // Says why, and points only at what fixes it: "Download a copy first"
    // changed nothing here (the restore still refuses) and cannot work for an
    // agent too big to download (review, 2026-09-29). An entry that is not a
    // plain file no longer refuses: this copy leaves every kind out (HB-2041, HB-2058).
    const why = err instanceof SnapshotError ? ` (${err.userMessage.split(' — ')[0]!.replace(/\.$/, '')})` : '';
    const msg = `Its current files could not be snapshotted first${why}, so the restore would not be undoable — nothing was changed. Trim its largest file, then try again.`;
    op.rolledBack(msg);
    throw new SnapshotError(msg);
  }
  const safetySnapshotId = safety.id;
  // A core file that is a link now is left out of the copy taken before, never
  // read through (HB-2041): the restore goes ahead, its write replacing the
  // link (a rename, never through it), and reverting to that copy takes the
  // file away, as one it lacks (#214), rather than put the link or its text back.
  const leftOut = safety.leftOut ?? [];
  // A folder named like a core file (an agent's `mkdir MEMORY.md`) is left
  // out of that copy too, and moved aside by the write below, never deleted
  // (HB-2058): it refused every restore, and nothing in the app could take it
  // away. So is a fifo or a socket, which holds no text: the write renames a
  // file over it, as over a link, and a removal takes it away.
  const folders = safety.folders ?? [];
  const others = safety.others ?? [];
  const revertNote = revertRemovesNote(leftOut, 'was a link', 'were links') + revertRemovesNote(others, 'was not a plain file', 'were not plain files');
  op.step('safety-taken', { safetySnapshotId, ...(leftOut.length ? { leftOut } : {}), ...(folders.length ? { folders } : {}), ...(others.length ? { others } : {}) });

  const restored: string[] = [];
  const movedAside: MovedAside[] = [];
  // The snapshot's files are written; a core file it lacks was not there
  // when it was taken, so one there now (the safety copy just read it, or
  // left it out as a link, a folder or another kind of entry) goes.
  const steps: Array<[string, string | undefined]> = [
    ...coreFilesOf(snapshot.files).map((n): [string, string] => [n, snapshot.files[n]!]),
    ...[...safety.files, ...leftOut, ...folders, ...others].filter((n) => isCoreFile(n) && !(n in snapshot.files)).map((n): [string, undefined] => [n, undefined]),
  ];
  for (const [name, content] of steps) {
    try {
      await putSnapshotFile(provider, agent.runtimeRef, agent.slug, name, content, {}, (to) => {
        movedAside.push({ name, to });
        // In the operation's record before the file is written: a restart
        // between the two resumes knowing the folder was moved (resumeSnapshotRestore).
        op.step('file-written', { restored: [...restored], movedAside: [...movedAside] });
        log('snapshot.moved_aside', { agentId, name, to });
      }, (to) => {
        // And the name it is about to have, before the move is tried (HB-2062):
        // a restart once it has moved, before the line above, still knows where
        // it went. A resume takes it as moved only if no folder is at the name.
        deps.operations.store.updateOperation(op.id, { params: { ...op.get().params, movingAside: { name, to } } });
      });
    } catch (err) {
      rethrowIfCrash(err);
      // Each file is written whole (tmp + mv), but the set is not: files
      // before this one are already the snapshot's. Say so, and where the
      // way back is, rather than a bare write error (issue #12).
      const why = redactConsoleIdentities(err instanceof SnapshotError ? err.userMessage : String(err));
      log('snapshot.restore_partial', { agentId, snapshotId, safetySnapshotId, restored, failed: name, error: why });
      // A folder moved aside is a change too, though no file was written.
      const changed = restored.length > 0 || movedAside.length > 0;
      const msg =
        `${why}${restored.length ? ` ${restored.join(', ')} ${restored.length === 1 ? 'was' : 'were'} already restored.` : changed ? '' : ' Nothing was changed.'}` +
        `${movedAside.length ? movedAsideNote(movedAside) : ''} ` +
        `The snapshot "${safety.label}" (${safety.id}) holds how its files were.`;
      if (changed) op.fail(msg);
      else op.rolledBack(msg);
      throw new SnapshotError(msg);
    }
    restored.push(name);
    op.step('file-written', { restored: [...restored] });
  }
  restoreParamLayer(store, agentId, snapshot);
  op.step('written');
  log('snapshot.restored', { agentId, snapshotId, restored, ...(leftOut.length ? { leftOut } : {}), ...(movedAside.length ? { movedAside } : {}) });
  op.done(`Restored its files from "${label}".${revertNote}${movedAsideNote(movedAside, folders)}`);
  return { restored, safetySnapshotId, ...(movedAside.length ? { movedAside } : {}) };
}

/**
 * Put the setup-values layer back as it was when the snapshot was taken, once
 * its files are written: the layer is what "Apply values" re-renders SOUL/
 * AGENTS from (#68). The persona's layer stays: snapshots do not hold the
 * persona. A snapshot from before the layer was recorded makes the restored
 * files the layer, the rule a direct file edit follows.
 *
 * The file fields the layer was written for come back with it: kept as they
 * were after (a push that renamed or dropped one), the values panel could not
 * ask for the old field, and Apply wrote its {{placeholder}} into the restored
 * files as it stood (HB-0966). Env and data-source fields are credentials and
 * repositories set up since, and stay as they are; so do the fields when the
 * snapshot is from before they were kept. So does a field the persona's
 * layer (which stays) still names, with its value: restored away, the
 * description kept a {{placeholder}} no field filled. The order is the
 * agent's, each restored field where it stands now, and one it no longer
 * has after the restored field before it.
 */
function restoreParamLayer(store: Store, agentId: string, snapshot: StoredSnapshot): void {
  const agent = store.getAgent(agentId);
  if (!agent) return;
  const p = snapshot.params;
  const named = placeholdersIn(p && !p.noLayer ? agent.paramFiles?.persona : undefined);
  if (p === undefined) {
    if (!agent.paramFiles) return;
    const layer = { ...agent.paramFiles };
    if (typeof snapshot.files['SOUL.md'] === 'string') layer.soul = snapshot.files['SOUL.md'];
    if (typeof snapshot.files['AGENTS.md'] === 'string') layer.agents = snapshot.files['AGENTS.md'];
    store.setAgentParamState(agentId, agent.paramValues ?? {}, layer);
  } else if (p === null || p.noLayer) {
    // It had no layer then: the next value edit seeds one from the restored files.
    if (agent.paramFiles) store.setAgentParamState(agentId, agent.paramValues ?? null, null);
  } else {
    const values = { ...p.values };
    for (const key of named) if (!Object.hasOwn(values, key) && agent.paramValues && Object.hasOwn(agent.paramValues, key)) values[key] = agent.paramValues[key]!;
    store.setAgentParamState(agentId, values, { ...(agent.paramFiles ?? {}), soul: p.soul, agents: p.agents });
  }
  const savedFields = snapshot.fileFields ?? p?.fields;
  if (Array.isArray(savedFields)) {
    const restored = savedFields.filter(isFileField);
    const fields = (agent.parameters ?? []).flatMap((f) => {
      if (!isFileField(f)) return [f];
      const then = restored.find((r) => r.key === f.key);
      return then ? [then] : named.has(f.key) ? [f] : [];
    });
    restored.forEach((f, i) => {
      if (fields.some((x) => x.key === f.key)) return;
      const before = restored.slice(0, i).reverse().find((r) => fields.some((x) => x.key === r.key));
      fields.splice(before ? fields.findIndex((x) => x.key === before.key) + 1 : 0, 0, f);
    });
    store.setAgentParameters(agentId, fields.length ? fields : null);
  }
}

function snapshotFieldConflict(fields: TemplateParam[] | undefined, snapshot: StoredSnapshot): string | undefined {
  const saved = snapshot.fileFields ?? snapshot.params?.fields;
  const conflict = fields?.find(f => !isFileField(f) && saved?.some(old => isFileField(old) && old.key === f.key));
  if (conflict) return `The snapshot uses "${conflict.key}" as a file field. Rename the current ${conflict.target === 'env' ? 'environment' : 'data-source'} field with that key before restoring.`;
}

const isCoreFile = (n: string): boolean => (CORE_FILES as readonly string[]).includes(n);

/** The files a snapshot holds that a restore writes (only the core files, ever). */
function coreFilesOf(files: Record<string, string>): string[] {
  return Object.keys(files).filter(isCoreFile);
}

/**
 * Make the core files a snapshot's: its files written, the ones it lacks
 * (absent when it was taken) removed (#214). A folder in the way is moved
 * aside (HB-2058), said on the agent's timeline; what was moved, for the
 * outcome's words, and in the error's when a later file fails.
 */
async function writeSnapshotFiles(
  deps: SnapshotDeps, agentId: string, runtimeRef: string, slug: string, files: Record<string, string>, via: VolumeAccess = {},
): Promise<MovedAside[]> {
  const moved: MovedAside[] = [];
  const steps: Array<[string, string | undefined]> = [
    ...coreFilesOf(files).map((n): [string, string] => [n, files[n]!]),
    ...CORE_FILES.filter((n) => !(n in files)).map((n): [string, undefined] => [n, undefined]),
  ];
  for (const [name, content] of steps) {
    try {
      await putSnapshotFile(deps.provider, runtimeRef, slug, name, content, via, (to) => {
        moved.push({ name, to });
        deps.log?.('snapshot.moved_aside', { agentId, name, to });
      });
    } catch (err) {
      rethrowIfCrash(err);
      if (!moved.length) throw err;
      // A folder already moved is a change the answer says, as a restore's does.
      const why = err instanceof SnapshotError ? err.userMessage : redactConsoleIdentities(String(err));
      throw new SnapshotError(`${why}${movedAsideNote(moved)}`);
    }
  }
  return moved;
}

const isMovedAside = (m: unknown): m is MovedAside =>
  !!m && typeof m === 'object' && typeof (m as MovedAside).name === 'string' && typeof (m as MovedAside).to === 'string';

/** The folders a restore recorded as moved aside (restoreSnapshot's step), as its row holds them. */
function movedAsideOf(params: Record<string, unknown>): MovedAside[] {
  const list = params.movedAside;
  return Array.isArray(list) ? list.filter(isMovedAside) : [];
}

/** A name moveFolderAside gives a folder: the file's, `.aside-`, the date and time, and maybe a random end. */
const ASIDE_NAME = /^(?:SOUL|AGENTS|MEMORY)\.md\.aside-\d{8}-\d{6}(?:-[0-9a-f]{8})?$/;

/** The move a restore recorded as about to be tried (HB-2062), unless it is recorded as made. */
function movingAsideOf(params: Record<string, unknown>, moved: readonly MovedAside[]): MovedAside | undefined {
  const m = params.movingAside;
  return isMovedAside(m) && isCoreFile(m.name) && ASIDE_NAME.test(m.to) && m.to.startsWith(`${m.name}.aside-`)
    && !moved.some((d) => d.name === m.name && d.to === m.to) ? m : undefined;
}

/**
 * A restore's move of a folder it recorded before the move ran (HB-2062),
 * settled by a look at where it was to go: a folder there, never a link, is
 * that folder (moveFolderAside moves to a name nothing has), added to
 * `moved` and recorded as made; nothing there, it was never moved, or went
 * some other way, and is not said. A look that could not be made leaves it
 * recorded for the next (Finish or Revert), and answers the words for it.
 */
async function settleMovingAside(
  deps: SnapshotRestoreDeps, opId: string, runtimeRef: string, slug: string, via: VolumeAccess, moved: MovedAside[],
): Promise<string> {
  const moving = movingAsideOf(deps.operations.store.getOperation(opId)?.params ?? {}, moved);
  if (!moving) return '';
  const script = `A=${JSON.stringify(workspacePath(slug, moving.to))}; if [ -d "$A" ] && [ ! -L "$A" ]; then printf there; else printf none; fi`;
  const res = await (via.onVolume
    ? deps.provider.execShellOnVolume(runtimeRef, script, { readOnly: true, image: via.image })
    : deps.provider.execShell(runtimeRef, script)).catch((e: unknown) => { rethrowIfCrash(e); return undefined; });
  const seen = res?.code === 0 ? res.stdout : '';
  if (seen !== 'there' && seen !== 'none') {
    return ` ${moving.name} was a folder it was moving aside to ${moving.to} as the restart came: if it is not at ${moving.name}, it is there, not deleted.`;
  }
  const { movingAside: _settled, ...params } = deps.operations.store.getOperation(opId)?.params ?? {};
  if (seen === 'there') moved.push(moving);
  deps.operations.store.updateOperation(opId, { params: { ...params, ...(moved.length ? { movedAside: [...moved] } : {}) } });
  return '';
}

const SNAPSHOT_CHOICES = {
  actions: [
    { action: 'finish', label: 'Finish' },
    { action: 'revert', label: 'Revert to the copy taken before' },
  ],
  recommended: 'finish',
};

/**
 * A snapshot restore a restart cut off part-way through its files (the
 * design's restore-snapshot row). What the files hold now decides: all the
 * snapshot's → done; all as before → nothing was changed; a mix (or they
 * cannot be read) → held for the owner, with [Finish] and [Revert to the copy
 * taken before] — that snapshot is already saved.
 */
export async function resumeSnapshotRestore(deps: SnapshotRestoreDeps, opId: string): Promise<void> {
  const op = handleFor(deps.operations, opId);
  const row = op.get();
  const p = row.params as { snapshotId?: string; safetySnapshotId?: string; label?: string; labelMasked?: boolean };
  const agent = row.agentId ? deps.store.getAgent(row.agentId) : undefined;
  if (!agent?.runtimeRef || agent.state === 'DELETED') { op.fail('Interrupted by a restart; the agent is gone.'); return; }
  const label = p.label ? redactSnapshotLabel(p.label, p.labelMasked === true) : 'a snapshot';
  if (!row.step) {
    op.rolledBack(`The restore of "${label}" was interrupted by a restart before any file was written — nothing was changed.`);
    return;
  }
  const snapshot = p.snapshotId ? deps.store.getSnapshot(agent.id, p.snapshotId) : undefined;
  const safety = p.safetySnapshotId ? deps.store.getSnapshot(agent.id, p.safetySnapshotId) : undefined;
  // A folder it moved aside before the restart (HB-2058): said in every outcome.
  const moved = movedAsideOf(row.params ?? {});
  // A stopped agent's files are read on its volume (its container cannot exec).
  const via: VolumeAccess = agent.state === 'STOPPED' ? { onVolume: true, image: agent.image ?? undefined } : {};
  // One it was about to move as the restart came, before it heard the move
  // was made (HB-2062): settled by a look where it was to go.
  const maybe = await settleMovingAside(deps, opId, agent.runtimeRef, agent.slug, via, moved);
  const movedNote = movedAsideNote(moved) + maybe;
  if (row.step === 'written') { op.done(`Restored its files from "${label}".${movedNote}`); return; }
  let now: Record<string, string> | undefined;
  try { now = await readCoreFiles(deps.provider, agent.runtimeRef, agent.slug, via); } catch { now = undefined; }
  if (now && snapshot) {
    // Every core file, so one the snapshot lacks must be gone too (#214).
    if (CORE_FILES.every((n) => now![n] === snapshot.files[n])) {
      const conflict = snapshotFieldConflict(agent.parameters, snapshot);
      if (conflict) {
        op.hold(conflict, safety ? SNAPSHOT_CHOICES : { actions: [SNAPSHOT_CHOICES.actions[0]!], recommended: 'finish' });
        return;
      }
      restoreParamLayer(deps.store, agent.id, snapshot);
      op.done(`Restored its files from "${label}".${movedNote}`);
      return;
    }
    // Strict, as above: a file the restore made (empty) where the copy taken
    // before had none is a change, not "nothing" (review R06, 2026-10-23).
    // So is a folder moved aside: the copy taken before left it out, so its
    // files match, and the owner chooses as for a mix.
    if (safety && CORE_FILES.every((n) => now![n] === safety.files[n])) {
      if (moved.length || maybe) {
        op.hold(`Restoring "${label}" was interrupted by a restart ${moved.length ? 'after' : 'as'} it moved a folder aside, before its files were written.${movedNote}`,
          SNAPSHOT_CHOICES);
        return;
      }
      op.rolledBack(`The restore of "${label}" was interrupted by a restart before any file was written — nothing was changed.`);
      return;
    }
  }
  op.hold(
    `Restoring "${label}" was interrupted by a restart part-way through its files, so they are a mix of before and after.${movedNote}`,
    safety ? SNAPSHOT_CHOICES : { actions: [SNAPSHOT_CHOICES.actions[0]!], recommended: 'finish' },
  );
}

/** The owner's choice on a held snapshot restore. */
export async function recoverSnapshotRestore(deps: SnapshotRestoreDeps, opId: string, action: string): Promise<void> {
  const op = handleFor(deps.operations, opId);
  const row = op.get();
  const p = row.params as { snapshotId?: string; safetySnapshotId?: string; label?: string; labelMasked?: boolean };
  const agent = row.agentId ? deps.store.getAgent(row.agentId) : undefined;
  if (!agent?.runtimeRef) throw new SnapshotError('The agent is gone.');
  // A stopped agent's files are written on its volume: Start is refused
  // while this choice waits, so "start it first" was a dead end (#86).
  if (agent.state !== 'RUNNING' && agent.state !== 'STOPPED') throw new SnapshotError(`It is ${agent.state.toLowerCase()}: wait for it to settle, or retry it, then choose again.`);
  const via: VolumeAccess = agent.state === 'STOPPED' ? { onVolume: true, image: agent.image ?? undefined } : {};
  const label = p.label ? redactSnapshotLabel(p.label, p.labelMasked === true) : 'a snapshot';
  // The folders the restore moved aside before it was cut off stay there: the outcome says so with this choice's own.
  const earlier = movedAsideOf(row.params ?? {});
  // One a look could not settle when it resumed is looked for again, and said either way (HB-2062).
  const maybe = await settleMovingAside(deps, opId, agent.runtimeRef, agent.slug, via, earlier);
  if (action === 'revert') {
    const safety = p.safetySnapshotId ? deps.store.getSnapshot(agent.id, p.safetySnapshotId) : undefined;
    if (!safety) throw new SnapshotError('The snapshot taken before the restore is gone, so there is nothing to revert to. Finish instead.');
    const conflict = snapshotFieldConflict(agent.parameters, safety);
    if (conflict) throw new SnapshotError(conflict);
    const moved = await writeSnapshotFiles(deps, agent.id, agent.runtimeRef, agent.slug, safety.files, via);
    restoreParamLayer(deps.store, agent.id, safety);
    op.rolledBack(`Reverted its files to how they were before restoring "${label}".${movedAsideNote([...earlier, ...moved])}${maybe}`);
    return;
  }
  const snapshot = p.snapshotId ? deps.store.getSnapshot(agent.id, p.snapshotId) : undefined;
  if (!snapshot) throw new SnapshotError(`The snapshot "${label}" no longer exists, so the restore cannot be finished. Revert instead.`);
  const conflict = snapshotFieldConflict(agent.parameters, snapshot);
  if (conflict) throw new SnapshotError(conflict);
  const moved = await writeSnapshotFiles(deps, agent.id, agent.runtimeRef, agent.slug, snapshot.files, via);
  restoreParamLayer(deps.store, agent.id, snapshot);
  op.step('written');
  op.done(`Restored its files from "${label}".${movedAsideNote([...earlier, ...moved])}${maybe}`);
}

/**
 * A snapshot's name as the owner sees it. One taken before a change of its
 * setup values or definition was named "manual snapshot" before 2.192.0 (no
 * words for its reason then), and listed so, with no "kept": it is named for
 * its reason now (HB-1467).
 */
export function snapshotLabel(s: { id?: string; label: string; reason: string }): string {
  if (s.reason === 'pre-params' && s.label === defaultLabel('manual')) return defaultLabel('pre-params');
  return redactSnapshotLabel(s.label, s.id?.endsWith(MASKED_LABEL_SUFFIX) === true);
}

/** A snapshot's name when it is given none, and the words for why one was taken (eventLabels.ts). */
export function defaultLabel(reason: SnapshotReason): string {
  switch (reason) {
    case 'pre-edit':
      return 'before an edit';
    case 'pre-restore':
      return 'before a restore';
    case 'pre-rebuild':
      return 'before a rebuild';
    case 'pre-adopt':
      return 'before adopting a workspace';
    case 'pre-params':
      return 'before its setup values or definition changed';
    case 'scheduled':
      return 'automatic';
    default:
      return 'manual snapshot';
  }
}
