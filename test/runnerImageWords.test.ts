import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { derivedMachineWords, imageBuildQuestion, main, uploadAgentFile } from '../src/cli.js';

/**
 * The question an import's image decision asks before it builds names the
 * machine the server says it is built on (the 409's `where`): the CLI and the
 * page asked "Build this image here?" of an import onto a runner (HB-1572,
 * design S100 stream R2). An older server names none, and is asked as before.
 */

const DECISION = { code: 'image_decision', error: 'This agent is pinned to the image hatchabot-runtime:derived-media, which Shed does not have.', image: 'hatchabot-runtime:derived-media', mayBuild: true,
  recipe: { base: 'hatchabot-runtime:2026.7.1-2', packages: [], lines: 'RUN apt-get update && apt-get install -y ffmpeg' } };

describe("the CLI's import asks to build on the machine the server names", () => {
  let home: string, file: string;
  const wasTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'hb-image-words-'));
    file = join(home, 'copy.hatchabot');
    writeFileSync(file, 'made-up copy');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // Asked only at a terminal; otherwise it says which flag to pass.
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (wasTty) Object.defineProperty(process.stdin, 'isTTY', wasTty); else delete (process.stdin as { isTTY?: boolean }).isTTY;
    rmSync(home, { recursive: true, force: true });
  });

  /** The questions asked of an import whose server answers `answer`, each declined. */
  async function asked(answer: Record<string, unknown>): Promise<string[]> {
    vi.stubGlobal('fetch', async () => Response.json(answer, { status: 409 }));
    const questions: string[] = [];
    const askLine = async (q: string) => { questions.push(q); return 'n'; };
    await expect(uploadAgentFile({ url: 'http://fixture.invalid', cookie: '' }, '/v1/agents/import', new URLSearchParams(), file, new Map(), askLine))
      .rejects.toThrow('nothing imported');
    return questions;
  }

  it('onto a runner: "Build this image on <runner>"; onto this machine, "on this machine"; an older server, "here"', async () => {
    expect(await asked({ ...DECISION, where: 'Shed' })).toEqual(['Build this image on Shed (it runs as root while building)? [y/N] ', 'Run the agent on the default image instead? [y/N] ']);
    expect((await asked({ ...DECISION, where: 'this machine' }))[0]).toBe('Build this image on this machine (it runs as root while building)? [y/N] ');
    expect((await asked(DECISION))[0]).toBe('Build this image here (it runs as root while building)? [y/N] ');
    expect(imageBuildQuestion({ where: 42 })).toBe('Build this image here (it runs as root while building)? [y/N] ');
  });

  it("`image list` says where a derived image's own build is, when it is not this machine", () => {
    expect([
      { machine: { here: true } }, { machine: { name: 'Shed' } }, { machine: { removed: true } },
      { machine: { unknown: true, onThisMachine: false } }, { machine: { unknown: true, onThisMachine: true } }, { machine: { unknown: true } }, {},
      { machine: { name: 'Shed' }, rebuildingHere: true },
    ].map(derivedMachineWords)).toEqual([
      undefined,
      "built on Shed (a Rebuild builds it on this machine, and makes it this machine's once it succeeds)",
      'built on a runner since removed',
      'not on this machine (built on a runner before this release?)',
      undefined, undefined, undefined,
      "building on this machine: it becomes this machine's only if this build succeeds",
    ]);
  });
});

describe("the CLI's image commands say where a derived image's own build is, and what a Delete leaves (HB-1572)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'hb-image-cli-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('HATCHABOT_URL', 'http://fixture.invalid');
    vi.stubEnv('HATCHABOT_TOKEN', 'made-up-cli-credential');
    vi.stubEnv('HATCHABOT_PASSWORD', '');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  });

  /** What `hatchabot <args>` prints, its server answering each path from `answers`. */
  async function said(args: string[], answers: Record<string, unknown>): Promise<string> {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const key = `${init.method ?? 'GET'} ${url.pathname}${url.search}`;
      if (!(key in answers)) throw new Error(`not expected: ${key}`);
      return Response.json(answers[key]);
    });
    await main(args);
    return lines.join('\n');
  }
  const record = (name: string, extra: Record<string, unknown>) => ({ name, tag: `hatchabot-runtime:derived-${name}`, status: 'READY', base: 'hatchabot-runtime:2026.9.8', dockerfile: 'RUN true', pinnedBy: 0, ...extra });

  it('image list: built on a runner, a runner since removed, not on this machine; a last Rebuild here that did not finish', async () => {
    const out = await said(['image', 'list'], { 'GET /v1/images': { base: 'hatchabot-runtime:2026.9.8', images: [
      record('mine', { machine: { here: true } }), record('shed', { machine: { name: 'Shed' } }), record('gone', { machine: { removed: true } }),
      record('away', { machine: { unknown: true, onThisMachine: false } }), record('cut', { machine: { unknown: true, onThisMachine: true }, error: 'interrupted by a restart — press Rebuild' }),
    ] } });
    const lines = out.split('\n');
    const after = (name: string) => lines[lines.findIndex((l) => l.includes(` ${name} `)) + 1] ?? '';
    expect(out).toContain("    built on Shed (a Rebuild builds it on this machine, and makes it this machine's once it succeeds)");
    expect(out).toContain('    built on a runner since removed');
    expect(out).toContain('    not on this machine (built on a runner before this release?)');
    expect(out).toContain('    its last Rebuild here did not finish, so nothing changed: interrupted by a restart — press Rebuild');
    // This machine's own: nothing under it.
    expect(after('mine')).toMatch(/^✓ shed /);
  });

  it("image list: a Rebuild here running says so; image rebuild of one built elsewhere says where it builds (review 1)", async () => {
    const list = await said(['image', 'list'], { 'GET /v1/images': { base: 'hatchabot-runtime:2026.9.8', images: [
      record('shed', { status: 'BUILDING', machine: { name: 'Shed' }, rebuildingHere: true })] } });
    expect(list).toContain("    building on this machine: it becomes this machine's only if this build succeeds");
    expect(list).not.toContain('built on Shed');
    const build = '00000000-0000-4000-8000-000000000001';
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const answers = (here: boolean) => ({
      'POST /v1/images/shed/rebuild': { building: true, build, tag: 'hatchabot-runtime:derived-shed', ...(here ? { rebuildingHere: true } : {}) },
      [`GET /v1/images/shed/log?build=${build}&after=0`]: { build, status: 'READY', error: null, log: '', missed: 0, more: false, done: true, end: 0 },
    });
    const elsewhere = await said(['image', 'rebuild', 'shed'], answers(true));
    expect(elsewhere).toContain("Rebuilding shed on this machine: it becomes this machine's only if the build succeeds…");
    expect(elsewhere).toContain('✓ Built hatchabot-runtime:derived-shed');
    vi.mocked(console.log).mockRestore();
    expect(await said(['image', 'rebuild', 'shed'], answers(false))).toContain('Rebuilding shed…');
  });

  it('image tags: this machine\'s copy of a runner\'s image says whose build it is', async () => {
    const out = await said(['image', 'tags'], { 'GET /v1/runtime/images?runnerDefaults=1': { default: 'hatchabot-runtime:latest', tags: [
      { tag: 'hatchabot-runtime:derived-shed', exists: true, derived: { name: 'shed', copyOf: 'Shed', summary: 'RUN true' }, pinned: [], classes: [], blockers: [] },
      { tag: 'hatchabot-runtime:derived-mine', exists: true, derived: { name: 'mine', status: 'READY', base: 'hatchabot-runtime:latest' }, pinned: [], classes: [], blockers: [] },
    ] } });
    expect(out).toContain('  hatchabot-runtime:derived-shed  [derived, a copy: its own build is on Shed]');
    expect(out).toContain('  hatchabot-runtime:derived-mine  [derived READY]');
  });

  it('image rm: says what the server says stays on the runner, and nothing more of one with no note', async () => {
    const note = 'Its image stays on Shed: docker rmi hatchabot-runtime:derived-shed there frees the space, once no container there uses it.';
    expect(await said(['image', 'rm', 'shed', '--yes'], { 'DELETE /v1/images/shed': { deleted: true, note } })).toBe(`Removed derived image "shed".\n${note}`);
    expect(await said(['image', 'rm', 'mine', '--yes'], { 'DELETE /v1/images/mine': { deleted: true } })).toBe('Removed derived image "mine".');
  });
});

describe("the page's import asks to build on the machine the server names", () => {
  /** The page's imageDecision (web/app/templates.js), run with a confirm that records its question and declines. */
  async function asked(d: Record<string, unknown>): Promise<string[]> {
    const js = readFileSync(join(__dirname, '..', 'web', 'app', 'templates.js'), 'utf8');
    const src = js.match(/^async function imageDecision\(d, session, signal\) \{[\s\S]*?^\}/m)![0];
    const questions: string[] = [];
    const c = vm.createContext({ askConfirm: async (q: string) => { questions.push(q); return false; } });
    vm.runInContext(src, c);
    expect(await c.imageDecision(d, { ok: () => true }, undefined)).toBeNull();
    return questions;
  }

  it('onto a runner: "Build this image on <runner>?"; an older server, "here"', async () => {
    const [onRunner] = await asked({ ...DECISION, where: 'Shed' });
    expect(onRunner!.endsWith('\n\nBuild this image on Shed? These lines run as root while it builds (a few minutes).')).toBe(true);
    expect(onRunner).not.toContain('Build this image here');
    const [older] = await asked(DECISION);
    expect(older!.endsWith('\n\nBuild this image here? These lines run as root while it builds (a few minutes).')).toBe(true);
  });
});
