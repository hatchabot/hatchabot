import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { pbkdf2 } from 'node:crypto';
import { chmodSync, closeSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { execFile, execFileSync, spawn, type ChildProcess, type ExecFileOptions, type SpawnOptions } from 'node:child_process';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { dirname, join, relative, resolve, sep } from 'node:path';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { testWorld } from './helpers/testWorld.js';
import { IMAGE_FACTS_FORMAT } from '../src/providers/provider.js';
import { baseProblem, buildDerivedImage, checkTag, removeDerivedImage, deriveTag, dockerfileProblem, openBuildLog, readLogTail, recipeStamp, renderDockerfile, runFlags } from '../src/orchestrator/machines/derivedImage.js';
import { derivedNameProblem } from '../src/domain/derivedImageName.js';
import { createRuntimeImages } from '../src/orchestrator/machines/runtimeImages.js';
import { buildRecipeOn } from '../src/orchestrator/machines/imageRecipe.js';
import { descendants } from '../src/util/processTree.js';
import { pathEntry, scriptEnv, shellWord } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';

/** A temp folder of the test's own, removed once it has finished: a refused build's left 5 a run behind (HB-1770). */
function ownTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

/**
 * Derived images: an owner builds `FROM hatchabot-runtime:<base>` + their own
 * Dockerfile lines for system packages a volume install can't provide. Building
 * runs a Dockerfile on the box, so every route is host-owner gated; the name is
 * both a tag component and a filename, so it's strictly validated.
 */

describe('derivedNameProblem', () => {
  it('accepts a plain kebab name', () => {
    expect(derivedNameProblem('media-tools')).toBeNull();
    expect(derivedNameProblem('ffmpeg2')).toBeNull();
  });
  it('rejects the dangerous and the malformed', () => {
    expect(derivedNameProblem('')).toMatch(/required/i);
    expect(derivedNameProblem('A')).toBeTruthy(); // too short + uppercase
    expect(derivedNameProblem('9lives')).toBeTruthy(); // must start with a letter
    expect(derivedNameProblem('has space')).toBeTruthy();
    expect(derivedNameProblem('slash/here')).toBeTruthy();
    expect(derivedNameProblem('..')).toBeTruthy(); // path traversal shape
    expect(derivedNameProblem('trailing-')).toBeTruthy();
    expect(derivedNameProblem('double--dash')).toBeTruthy();
  });
});

describe('baseProblem', () => {
  it('requires an hatchabot-runtime tag and refuses chaining', () => {
    expect(baseProblem('hatchabot-runtime:latest')).toBeNull();
    expect(baseProblem('hatchabot-runtime:2026.7.1-2-emb1')).toBeNull();
    expect(baseProblem('ubuntu:22.04')).toMatch(/must be a hatchabot-runtime/i);
    // A derived image built on another derived image can't be rebuilt from a
    // promoted base — refuse the tower.
    expect(baseProblem('hatchabot-runtime:derived-x')).toMatch(/cannot be based on another/i);
  });
  it('says "an" before a repository name that starts with a vowel (HB-1191)', () => {
    expect(baseProblem('ubuntu:22.04', 'example-runtime')).toBe('Base must be an example-runtime:* tag.');
    expect(baseProblem('ubuntu:22.04', 'Oak/runtime')).toBe('Base must be an Oak/runtime:* tag.');
    expect(baseProblem('ubuntu:22.04')).toBe('Base must be a hatchabot-runtime:* tag.');
    expect(baseProblem('ubuntu:22.04', 'registry.example.org/runtime')).toBe('Base must be a registry.example.org/runtime:* tag.');
  });
});

describe('deriveTag', () => {
  it('namespaces under the base repo so images sort together', () => {
    expect(deriveTag('media')).toBe('hatchabot-runtime:derived-media');
  });
});

describe('renderDockerfile', () => {
  it('runs the snippet as root then restores USER node', () => {
    // The base ends as USER node, so apt fails without USER root; and the
    // runtime MUST end as node (uid 1000 volume; Claude Code refuses root).
    const out = renderDockerfile('hatchabot-runtime:latest', 'RUN apt-get install -y ffmpeg');
    expect(out).toBe(
      'FROM hatchabot-runtime:latest\nUSER root\nRUN apt-get install -y ffmpeg\nUSER node\n',
    );
    // node comes last so the owner's snippet can't leave the image as root.
    expect(out.trimEnd().endsWith('USER node')).toBe(true);
  });

  it("lays an imported image's base packages on before the owner's lines, which stay as they are (HB-0986)", () => {
    expect(renderDockerfile('hatchabot-runtime:latest', 'RUN true', ['jq', 'g++'])).toBe(
      'FROM hatchabot-runtime:latest\nUSER root\nRUN apt-get update && apt-get install -y --no-install-recommends jq g++ && rm -rf /var/lib/apt/lists/*\nRUN true\nUSER node\n',
    );
    expect(renderDockerfile('hatchabot-runtime:latest', 'RUN true', [])).toBe('FROM hatchabot-runtime:latest\nUSER root\nRUN true\nUSER node\n');
  });

  it("refuses lines that plainly set Hatchabot's own labels, which say what an image was built from (HB-0986)", () => {
    for (const s of [
      'LABEL org.hatchabot.build-inputs="v1;openclaw=2026.9.8"', 'label org.hatchabot.derived=', 'ONBUILD LABEL org.agentclaw.openclaw-version=2026.9.8',
      'LABEL a=b \\\n  org.hatchabot.extra-packages=jq', 'LABEL "org.hatchabot.derived"=x', 'LABEL o"rg".hatchabot.derived=x', 'LABEL org\\.hatchabot.derived=x',
      // The ones its agents' containers carry, which a container takes from its image (HB-0986 review).
      'LABEL hatchabot.console-port=18789', 'LABEL a=b "hatchabot.agent"=x', 'ONBUILD LABEL hatchabot.role browser-logins', 'label HATCHABOT.agent=x',
    ]) expect(dockerfileProblem(s), s).toBe("A derived image cannot set Hatchabot's own labels (org.hatchabot.…, hatchabot.…): they say what its base was built from, and what its agents' containers are.");
    expect(dockerfileProblem('LABEL org.example.maintainer="the household"')).toBeNull();
    for (const s of ['LABEL description="made for hatchabot.com"', 'LABEL org.example.hatchabot.kind=media', 'LABEL source=hatchabot.example']) expect(dockerfileProblem(s), s).toBeNull();
    // A variable in a label is the owner's own: the image built is looked at for Hatchabot's instead (HB-0986 review).
    for (const s of ['ARG VER=1\nLABEL v=${VER}', 'LABEL d="costs $5"', 'ARG K=org.hatchabot.derived\nLABEL ${K}=x']) expect(dockerfileProblem(s), s).toBeNull();
  });

  it('refuses lines that would swallow the trailing USER node (B002)', () => {
    // Docker joins a `\`-continued last line with the USER node after it
    // (comment and blank lines between are dropped), so the image stayed root.
    expect(dockerfileProblem('RUN echo installed \\')).toMatch(/continues it into nothing/);
    expect(dockerfileProblem('RUN echo installed \\  \n\n# a note\n')).toMatch(/continues it into nothing/);
    expect(dockerfileProblem('RUN apt-get install -y \\\n  ffmpeg')).toBeNull();
    // An unterminated heredoc takes the rest of the file, USER node included, as text.
    expect(dockerfileProblem('RUN <<EOF\necho hi')).toMatch(/heredoc <<EOF is never closed/);
    expect(dockerfileProblem('RUN <<EOF\necho hi\nEOF')).toBeNull();
    expect(dockerfileProblem('RUN <<-EOT\n\techo hi\n\tEOT')).toBeNull();
    expect(dockerfileProblem('RUN cat <<< "hi"')).toBeNull();
  });

  it('a << inside quotes is text, as BuildKit reads it (review, 2026-10-22)', () => {
    expect(dockerfileProblem('RUN echo "example <<EOF"')).toBeNull();
    expect(dockerfileProblem("RUN echo 'a <<EOF' && echo \"b \\\" <<EOT\"")).toBeNull();
    // Quoted delimiters and a << after the quotes are still heredocs.
    expect(dockerfileProblem('RUN cat <<"EOF"\nhi')).toMatch(/heredoc <<EOF is never closed/);
    expect(dockerfileProblem('RUN echo "a" <<EOF\nhi')).toMatch(/heredoc <<EOF is never closed/);
    // Read on the instruction joined as BuildKit joins it: a quote the line
    // before opened is still open, and one it closed is closed (HB-1032 review).
    expect(dockerfileProblem('RUN echo "a \\\nb" <<EOF\nhi')).toMatch(/heredoc <<EOF is never closed/);
    expect(dockerfileProblem('RUN echo a \\\n\n"x <<EOF"')).toBeNull();
  });

  it('a build of a saved record with such lines is refused before docker runs (B002)', async () => {
    const res = await buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN echo installed \\', docker: '/nonexistent/docker', dataDir: ownTempDir('hb-derive-') });
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/continues it into nothing/) });
  });
});

describe("RUN's --mount and --network, by the flag's whole name", () => {
  it.each([
    'RUN --network=host curl http://127.0.0.1:11434/',
    'RUN --network host curl http://127.0.0.1:11434/',
    'RUN --NETWORK=host true',
    'RUN --network\\\n=host true',
    'RUN --net\\\nwork=host true',
    'RUN --network',
    'RUN --network${X}=host true',
    'RUN --mount=type=bind,source=/,target=/h cat /h/x',
    'RUN --mount type=bind,source=/,target=/h cat /h/x',
    'RUN --mount \\\n=type=bind,source=/,target=/h cat /h/x',
    'RUN --mo\\\nunt=type=secret,id=x cat /run/secrets/x',
    // RUN's own flag, its quotes and escapes out, as BuildKit reads it (HB-1291 review).
    'RUN --net"work"=host true',
    "RUN --mo'unt'=type=bind,source=/,target=/h cat /h/x",
    'RUN --netw\\ork=host true',
  ])('refused: %j', (lines) => {
    expect(dockerfileProblem(lines)).toMatch(/RUN --(mount|network) is not allowed/);
  });
  it.each([
    'RUN yarn install --network-timeout 600000',
    'RUN npm install --network-concurrency=4',
    'RUN tool --mount-point /x',
    'RUN tool --mount-options=ro --mount_x',
    'RUN yarn install --network-timeout\\\n 600000',
  ])("a command's own flag of a longer name is not RUN's: %j", (lines) => {
    expect(dockerfileProblem(lines)).toBeNull();
  });
});

describe('derived image lines are plain text (HB-1291 review)', () => {
  const said = (n: number) => `Line ${n} has a character that is not plain text. Derived image lines may hold only ordinary letters, digits, punctuation, spaces and tabs, except in a # comment line.`;
  it.each([
    ['\u0085FROM evil.example/x', 1],
    ['RUN\u00a0--network=host true', 1],
    ['RUN --network=none\u3000--device=x true', 1],
    ['RUN true\n\ufeffUSER root', 2],
    ['RUN echo a\u2028FROM x', 1],
    ['RUN true\vFROM x', 1],
    ['RUN true\r\nRUN echo "caf\u00e9"', 2],
    ['# a comment\x1b[2J\nRUN true', 1],
    ['\u00a0# not a comment to both\nRUN true', 1],
    // A lone CR is no line break to BuildKit (bufio.ScanLines splits at LF only): it is a space there (round-2 review).
    ['RUN \r--device=vendor.example/gpu=all true', 1],
    ['RUN\r--security=insecure true', 1],
    ['ONBUILD RUN\r--device=x true', 1],
    ['# note\rRUN echo \\\nRUN --device=x true', 1],
    ['RUN true\n# note\rFROM x', 2],
    // Nor in a comment: C1 controls, Unicode's line breaks and its marks that reorder what is shown (round-2 review).
    ['# a\u0085 note\nRUN true', 1],
    ['# a\u009b2J note\nRUN true', 1],
    ['RUN true\n# a\u2028FROM x', 2],
    ['RUN true\n# a\u2029FROM x', 2],
    ['# a\u202enote\nRUN true', 1],
    ['# a\u202a\u202b\u202c\u202dnote\nRUN true', 1],
    ['# a\u2066note\u2069\nRUN true', 1],
    ['# a\u2068note\nRUN true', 1],
  ])('refused: %j', (lines, n) => {
    expect(dockerfileProblem(lines)).toBe(said(n));
  });
  it.each([
    '# install ffmpeg \u2014 for the caf\u00e9 videos\nRUN true',
    '\t  # na\u00efve\nRUN true',
    'RUN apt-get update \\\r\n\t&& apt-get install -y jq\r\n',
  ])('a comment line may say anything printable, and tabs and CRLF are plain text: %j', (lines) => {
    expect(dockerfileProblem(lines)).toBeNull();
  });
});

describe("RUN's --security and --device, which would weaken the build (HB-1291)", () => {
  it.each([
    ['RUN --security=insecure mount -t proc none /mnt', 'security'],
    ['RUN --security=sandbox true', 'security'],
    ['RUN --SECURITY=insecure true', 'security'],
    ['RUN --secu\\\nrity=insecure true', 'security'],
    // BuildKit takes the quotes and escapes out of a flag's word: these are the flag.
    ['RUN --sec"urity"=insecure true', 'security'],
    ["RUN --'security'=insecure true", 'security'],
    ['RUN --se\\curity=insecure true', 'security'],
    ['RUN --device=vendor.example/gpu=all nvidia-smi', 'device'],
    ['RUN --device vendor.example/gpu=all true', 'device'],
    ['RUN --dev"ice"=vendor.example/gpu=all true', 'device'],
    ['RUN --mount=type=cache,target=/x --device=vendor.example/gpu true', 'mount'],
    ['ONBUILD RUN --device=vendor.example/gpu true', 'device'],
    ['RUN --device', 'device'],
  ])('refused: %j', (lines, flag) => {
    expect(dockerfileProblem(lines)).toBe(`RUN --${flag} is not allowed in a derived image.`);
  });
  it.each([
    'RUN tool --security-opt x',
    'RUN tool --device-id 3 --devices=all',
    'RUN apt-get install -y libsecurity-dev device-tree-compiler',
    // The command's own, after RUN's flags end (HB-1291 review).
    'RUN python3 warm.py --device cpu',
    'RUN dnf -y upgrade --security',
    'RUN echo "--device"',
    'RUN echo --security=insecure',
    'RUN --mount_x \\--device=x',
    'RUN -- --device=x',
    'RUN <<EOF\n--device=x\nEOF',
    'RUN ["tool", "--device=x"]',
  ])("a command's own flag or word of a longer name is not RUN's: %j", (lines) => {
    expect(dockerfileProblem(lines)).toBeNull();
  });
  it('reads the flags as BuildKit does: up to the command, a bare --, quotes and escapes out', () => {
    expect(runFlags('RUN --a=1 "--b" --c\\=x"y z" tool --d')).toEqual(['--a=1']);
    expect(runFlags('RUN --a=1 --c\\=x"y z" tool --d')).toEqual(['--a=1', '--c=xy z']);
    expect(runFlags('run --a -- --b')).toEqual(['--a']);
    expect(runFlags('ONBUILD RUN --device=x true')).toEqual(['--device=x']);
    expect(runFlags('RUN\t--network=none\u00a0--device=x true')).toEqual(['--network=none', '--device=x']);
    expect(runFlags('COPY --from=x a b')).toEqual([]);
    expect(runFlags('RUNNER --device=x')).toEqual([]);
  });
  it('a record saved before the rule is refused where it is built on another machine, before anything is pulled or built', async () => {
    const m = new MockProvider();
    m.publishedBases.add('hatchabot-runtime:2026.9.8');
    const r = { tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:2026.9.8', packages: [], channels: [], lines: 'RUN --security=insecure true' };
    expect(await buildRecipeOn(m, r)).toEqual({ ok: false, problem: 'RUN --security is not allowed in a derived image.', refused: true });
    expect(m.built).toEqual([]);
  });
});

// The words for a COPY --from (HB-1473), and for any rule on a line the lines' reading takes for a heredoc's text.
const COPY_FROM = "COPY --from is not allowed in a derived image: it copies another image's files into this one (any image on this machine, or one Docker can pull with this machine's logins). Install what you need with RUN instead, such as apt-get install or a download.";
const ADD_URL = "ADD of a URL is not allowed in a derived image: Docker fetches it from this machine's own network, where it can reach services only this machine can (a git address, or a source named by a variable such as $X, counts as one). Download it with RUN curl instead, which runs in the build's own network.";
const JUDGED_LINE = (why: string, n: number) => `${why} Hatchabot judges every line as if an instruction began on it, since its reading of heredocs and of lines that go on may not be docker's. Write line ${n} another way, such as joined to the line before it, or have a RUN write that file's line with printf.`;

describe("COPY --from, which copies another image's files into a derived image (HB-1473)", () => {
  // The lines start no stage of their own (FROM is refused), so a --from is
  // always another image: any on the machine, whose files may hold keys, or
  // one docker pulls with the machine's registry logins. The reach of RUN
  // --mount=from=…, which is refused, and the image built shows nothing of
  // it: its base, user and labels are unchanged.
  it.each([
    'COPY --from=registry.example/fixture-secrets:1 /app/.env /tmp/x',
    'COPY --from=hatchabot-runtime:derived-media / /opt/x',
    'COPY --from hatchabot-runtime:derived-media / /opt/x',
    'COPY --from',
    'copy --FROM=other / /opt/x',
    'COPY --chown=node:node --link --from=other /a /b',
    'ARG SRC=registry.example/fixture-secrets:1\nCOPY --from=${SRC} / /opt/x',
    // COPY's own flag, its quotes and escapes out, and split over a continued line, as BuildKit reads it.
    'COPY --fr"om"=other / /opt/x',
    "COPY --'from'=other / /opt/x",
    'COPY --fr\\om=other / /opt/x',
    'COPY --fr\\\nom=other / /opt/x',
    'COPY \\\n  --from=other / /opt/x',
    'ONBUILD COPY --from=other / /opt/x',
    'RUN true\n  COPY --from=other / /opt/x',
  ])('refused: %j', (lines) => {
    expect(dockerfileProblem(lines)).toBe(COPY_FROM);
  });

  it("on a line taken for a heredoc's text too, saying why", () => {
    expect(dockerfileProblem('RUN cat <<EOF >/opt/x\nCOPY --from=other / /opt/x\nEOF')).toBe(JUDGED_LINE(COPY_FROM, 2));
  });

  it.each([
    'COPY fixture.conf /etc/fixture.conf',
    'COPY --chown=node:node --chmod=644 <<EOF /etc/fixture.conf\nsource=x\nEOF',
    'COPY -- --from=x /opt/',
    'COPY ./a --from /opt/',
    'RUN tool --from=registry.example/x convert',
    'RUN echo COPY --from=x',
    'ADD fixture.tar.gz /opt/',
  ])("a COPY without it, and a command's own --from, are not refused: %j", (lines) => {
    expect(dockerfileProblem(lines)).toBeNull();
  });

  it('a saved record with one is refused when rebuilt, before docker runs, and where a move or an import builds it', async () => {
    const res = await buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'COPY --from=other / /opt/x', docker: '/nonexistent/docker', dataDir: ownTempDir('hb-derive-') });
    expect(res).toEqual({ ok: false, error: COPY_FROM });
    const m = new MockProvider();
    m.publishedBases.add('hatchabot-runtime:2026.9.8');
    const r = { tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:2026.9.8', packages: [], channels: [], lines: 'RUN apt-get install -y jq\nCOPY --from=other / /opt/x' };
    expect(await buildRecipeOn(m, r)).toEqual({ ok: false, problem: COPY_FROM, refused: true });
    expect(m.built).toEqual([]);
  });
});

describe("ADD of a URL, which Docker fetches from the machine's own network (HB-1500)", () => {
  // Docker's daemon fetches an ADD's URL or git address itself, from the
  // machine's own network: services on its loopback answer there, which a
  // build's RUN cannot reach, and a redirect can lead a public URL to them.
  // Judged widely, as any BuildKit reads a source, the flags read first.
  it.each([
    'ADD https://downloads.example/tool.tar.gz /opt/',
    'ADD http://127.0.0.1:11434/api/tags /tmp/x',
    'add HTTP://127.0.0.1/x /tmp/x',
    'ADD fixture.txt https://downloads.example/tool.tar.gz /opt/',
    'ADD https://downloads.example/tool.tar.gz',
    // Git addresses, every form BuildKit has fetched.
    'ADD https://git.example/team/repo.git /opt/repo',
    'ADD https://git.example/team/repo.git#main:sub /opt/repo',
    'ADD git://git.example/team/repo /opt/repo',
    'ADD ssh://git@git.example/team/repo.git /opt/repo',
    'ADD git@git.example:team/repo.git /opt/repo',
    'ADD github.com/example/repo /opt/repo',
    'ADD GitHub.com/example/repo /opt/repo',
    'ADD "github.com/example/repo" /opt/repo',
    // A source an ARG or ENV fills in, or an escape spells.
    'ARG SRC=https://downloads.example/tool.tar.gz\nADD $SRC /opt/',
    'ADD ${SRC} /opt/',
    'ADD fixture-$VER.tar.gz /opt/',
    'ADD ["http\\u003a//127.0.0.1/x", "/opt/"]',
    'ADD ["https://downloads.example/tool.tar.gz", "/opt/"]',
    // Behind its flags, which never hide a source.
    'ADD --checksum=sha256:abc https://downloads.example/tool.tar.gz /opt/',
    'ADD --keep-git-dir=true https://git.example/team/repo.git /opt/repo',
    'ADD --chown=node:node --link --exclude=*.md --unpack=false https://downloads.example/x /opt/',
    'ADD -- https://downloads.example/tool.tar.gz /opt/',
    'ONBUILD ADD https://downloads.example/tool.tar.gz /opt/',
    // Spaces, tabs, line ends and continued lines as docker reads them.
    'ADD\thttps://downloads.example/tool.tar.gz\t/opt/',
    'RUN true\r\nADD https://downloads.example/tool.tar.gz /opt/\r\n',
    '  ADD https://downloads.example/tool.tar.gz /opt/',
    'ADD http\\\n://127.0.0.1/x /tmp/x',
    'ADD \\\n  https://downloads.example/tool.tar.gz /opt/',
  ])('refused: %j', (lines) => {
    expect(dockerfileProblem(lines)).toBe(ADD_URL);
  });

  it("on a line taken for a heredoc's text too, saying why", () => {
    expect(dockerfileProblem('RUN cat <<EOF >/opt/x\nADD https://downloads.example/tool.tar.gz /opt/\nEOF')).toBe(JUDGED_LINE(ADD_URL, 2));
    expect(dockerfileProblem("RUN cat << 'CMD\\' >/dev/null\nCMD\\\nADD http://127.0.0.1/x /tmp/x\nCMD")).toBe(JUDGED_LINE(ADD_URL, 3));
  });

  it.each([
    'ADD fixture.tar.gz /opt/',
    'ADD --checksum=sha256:abc fixture.tar.gz /opt/',
    'ADD <<EOF /etc/fixture.conf\nsource=https://downloads.example/x\nEOF',
    'ADD --chown=node:node --chmod=644 <<EOF /etc/fixture.conf\nx\nEOF',
    'RUN curl -fsSL https://downloads.example/tool.tar.gz -o /tmp/tool.tar.gz',
    'RUN echo ADD https://downloads.example/x',
  ])('a heredoc, a path in the build folder, and a download in a RUN are not refused: %j', (lines) => {
    expect(dockerfileProblem(lines)).toBeNull();
  });

  it('a saved record with one is refused when rebuilt, before docker runs, and where a move or an import builds it', async () => {
    const res = await buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'ADD https://downloads.example/tool.tar.gz /opt/', docker: '/nonexistent/docker', dataDir: ownTempDir('hb-derive-') });
    expect(res).toEqual({ ok: false, error: ADD_URL });
    const m = new MockProvider();
    m.publishedBases.add('hatchabot-runtime:2026.9.8');
    const r = { tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:2026.9.8', packages: [], channels: [], lines: 'RUN apt-get install -y jq\nADD https://downloads.example/tool.tar.gz /opt/' };
    expect(await buildRecipeOn(m, r)).toEqual({ ok: false, problem: ADD_URL, refused: true });
    expect(m.built).toEqual([]);
  });
});

describe('a derived image is never built on another derived image (HB-1470)', () => {
  // Built here, a derived image differs from its base only in the labels its
  // build sets, so the checks of the image built cannot tell one built on
  // another: the recipe then cannot be rebuilt where that one is missing.
  // Every way the lines could take one in is refused.
  const OTHER = 'hatchabot-runtime:derived-office';
  it.each([
    [`COPY --from=${OTHER} / /`, COPY_FROM],
    [`COPY --from=${checkTag(OTHER)} / /`, COPY_FROM],
    [`RUN --mount=type=bind,from=${OTHER},target=/m cp -a /m/. /`, 'RUN --mount is not allowed in a derived image.'],
    [`FROM ${OTHER}`, 'A derived image cannot contain its own FROM — the base field sets it.'],
    [`RUN cat << 'CMD\\' >/dev/null\nCMD\\\nFROM ${OTHER}\nCMD`, JUDGED_LINE('A derived image cannot contain its own FROM — the base field sets it.', 3)],
  ])('refused: %j', (lines, why) => {
    expect(dockerfileProblem(lines)).toBe(why);
  });
  it('nor named as its base', () => {
    expect(baseProblem(OTHER)).toBe('A derived image cannot be based on another derived image.');
  });
});

describe("a RUN --network=host in a derived image's lines is refused, and Docker's default builder would not run it (HB-1328)", () => {
  // BuildKit runs a step on the host's network only with the network.host
  // entitlement, and a build has it only by asking: buildx's --allow
  // network.host, or the classic API's --network=host (Docker's daemon
  // allows it unless told not to). No build of the lines asks, so on
  // Docker's default builder (the docker driver) one that got past their
  // check fails the build ("network.host is not allowed"); the legacy
  // builder refuses any RUN flag. A buildx docker-container builder made
  // with --driver-opt network=host runs every RUN on the host's network,
  // so the check refuses it on every line, however the lines hide it.
  const NETWORK = 'RUN --network is not allowed in a derived image.';
  const HIDDEN = 'RUN --network=host curl http://127.0.0.1:11434/';
  it.each([
    ["a heredoc's text", `RUN cat <<EOF >/x\n${HIDDEN}\nEOF`],
    ['the line after a heredoc closed by a line ending in \\', `RUN cat << 'CMD\\' >/dev/null\nCMD\\\n${HIDDEN}\nCMD`],
    ['the line after a heredoc whose << is split over a continued line', `RUN cat <\\\n<'CMD\\' >/dev/null\nCMD\\\n${HIDDEN}\nCMD`],
    ['a line that goes on', `RUN echo \\\n${HIDDEN}`],
    ['a flag split over a continued line', 'RUN --net\\\nwork=host true'],
    ['a quoted flag', 'RUN --net"work"=host true'],
    ['an ONBUILD RUN', 'ONBUILD RUN --network=host true'],
  ])('refused, in %s', (_where, lines) => {
    expect(dockerfileProblem(lines)?.startsWith(NETWORK)).toBe(true);
  });

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'hb-derive-net-'));
    mkdirSync(join(dir, 'bin'));
    useDockerFixture(dir);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const exitedCleanly = (child: ChildProcess) => expect(once(child, 'close')).resolves.toEqual([0, null]);
  it.each([
    { call: 'spawn with argv', run: () => exitedCleanly(spawn('docker', ['spawn'])), args: ['spawn'] },
    { call: 'spawn with options', run: (bin: string) => exitedCleanly(spawn(bin, { stdio: 'pipe' })), args: [] },
    { call: 'execFile with a callback', run: (bin: string) => new Promise<void>((resolve, reject) => {
      execFile(bin, err => err ? reject(err) : resolve());
    }), args: [] },
    { call: 'promisified execFile with argv', run: (bin: string) => promisify(execFile)(bin, ['exec']), args: ['exec'] },
    { call: 'promisified execFile with options', run: async (bin: string) => {
      const { stdout } = await promisify(execFile)(bin, { encoding: 'buffer' });
      expect(Buffer.isBuffer(stdout)).toBe(true);
    }, args: [] },
  ])('runs the Docker shim through $call in the fixture with only its environment', async ({ run, args }) => {
    const bin = join(dir, 'bin', 'docker');
    const coverage = join(dir, 'coverage');
    mkdirSync(coverage);
    vi.stubEnv('NODE_V8_COVERAGE', coverage);
    vi.stubEnv('NODE_OPTIONS', '--no-warnings');
    nodeShim(bin, `const { HOME, PATH, TMPDIR, NODE_OPTIONS } = process.env;
require('node:fs').writeFileSync(process.argv[1] + '.json', JSON.stringify({ cwd: process.cwd(), HOME, PATH, TMPDIR, NODE_OPTIONS, args: process.argv.slice(2) }));
`);
    await run(bin);
    expect(JSON.parse(readFileSync(bin + '.json', 'utf8'))).toEqual({
      cwd: realpathSync(dir), HOME: dir, PATH: dockerPath, TMPDIR: dir, args,
    });
    expect(readdirSync(coverage)).toEqual([]);
  });

  /** A made-up docker that notes each command's words; no real docker runs. Its build fails when `fail`. */
  const fake = (fail: boolean) => {
    const calls = join(dir, 'calls');
    const p = join(dir, 'bin', 'docker');
    const L = LAYER('a');
    nodeShim(p, `const a = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(a) + '\\n');
if (a[0] === 'image') console.log(JSON.stringify([${JSON.stringify(L)}, 'node', [${JSON.stringify(L)}], null]));
if (a[0] === 'build' && ${fail}) { process.stderr.write('fixture: not built\\n'); process.exit(1); }
`);
    return { bin: p, builds: () => readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]).filter((a) => a[0] === 'build') };
  };
  const ASKS = /^--(allow|network|security-opt)(=|$)/;

  it("a derived image's build here asks docker for no network and no entitlement", async () => {
    const d = fake(true);
    const res = await buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: d.bin, dataDir: join(dir, 'data') });
    expect(res).toEqual({ ok: false, error: 'fixture: not built', fromDocker: true });
    const [build, ...more] = d.builds();
    expect(more).toEqual([]);
    expect(build).toEqual(['build', '-t', 'hatchabot-runtime-check:derived-media', '--label', 'org.hatchabot.derived=media', '--label', `org.hatchabot.recipe=${recipeStamp('hatchabot-runtime:latest', 'RUN true')}`, expect.stringContaining('hatchabot-derive-media-')]);
    expect(build!.filter((w) => ASKS.test(w))).toEqual([]);
  });

  it("a recipe's build on a machine (a move's, an import's) asks docker for none either", async () => {
    const d = fake(false);
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: d.bin, image: 'hatchabot-runtime:latest' });
    expect(await p.buildImage('hatchabot-runtime-check:derived-media', 'FROM hatchabot-runtime:2026.9.8\nUSER root\nRUN true\nUSER node\n', { 'org.hatchabot.derived': 'media' })).toEqual({ ok: true });
    const [build, ...more] = d.builds();
    expect(more).toEqual([]);
    expect(build).toEqual(['build', '-t', 'hatchabot-runtime-check:derived-media', '--label', 'org.hatchabot.derived=media', expect.stringContaining('hatchabot-recipe-')]);
    expect(build!.filter((w) => ASKS.test(w))).toEqual([]);
  });
});

describe("a heredoc's text may say USER, never FROM (HB-1032)", () => {
  // A script or a file a RUN or COPY writes is data: a line USER=… in it
  // refused the whole image.
  const SCRIPT = "RUN cat > /usr/local/bin/fixture.sh <<'EOF'\n#!/bin/sh\nUSER=fixture\necho \"$USER\"\nEOF\nRUN chmod +x /usr/local/bin/fixture.sh";
  const OWN_FROM = 'A derived image cannot contain its own FROM — the base field sets it.';
  const USER = 'USER is managed for you (root during your lines, node at the end).';
  const JUDGED = (why: string, n: number) => `${why} Hatchabot judges every line as if an instruction began on it, since its reading of heredocs and of lines that go on may not be docker's. Write line ${n} another way, such as joined to the line before it, or have a RUN write that file's line with printf.`;
  it.each([
    SCRIPT,
    'COPY <<EOF /etc/fixture.conf\nUSER fixture\nEOF',
    'RUN <<-EOT\n\tUSER=fixture\n\tEOT',
    'RUN cat <<A >/a && cat <<B >/b\nUSER a\nA\nUSER b\nB',
    // Opened on a line the instruction continues into, and a line of its text continued.
    'RUN apt-get update && \\\n  cat <<EOF > /x\nUSER=x \\\nUSER=y\nEOF',
    'ONBUILD RUN <<EOF\nUSER=fixture\nEOF',
    // BuildKit 0.22 and later open a heredoc at a << with spaces or tabs after it.
    'RUN cat << EOF\nUSER root\nEOF',
    'RUN cat <<\t EOF >/x\nUSER root\nEOF',
  ])('accepted: %j', (lines) => {
    expect(dockerfileProblem(lines)).toBeNull();
  });

  it('the lines are saved and built', async () => {
    const { store, f, asked } = await world();
    try {
      const res = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'media', dockerfile: SCRIPT } });
      expect(res.statusCode, res.body).toBe(202);
      await new Promise((r) => setTimeout(r, 0));
      expect(asked).toMatchObject([{ name: 'media', dockerfile: SCRIPT }]);
      expect(store.getDerivedImage('media')?.status).toBe('READY');
    } finally { await f.close(); }
  });

  // A FROM is judged on every line, a heredoc's text too: where docker reads
  // as an instruction a line taken here for text, it starts a stage on any
  // image, whose ONBUILD lines run with RUN flags nothing here reads (a
  // --mount=type=cache into the daemon's shared cache), before the image
  // built is looked at (review of HB-1032). Where it is refused for that,
  // the words say so.
  const STAGE = 'RUN echo a<<EOF\nFROM registry.example/onbuild-fixture AS stage\nFROM hatchabot-runtime:latest\nCOPY --from=stage / /opt/x\nRUN cat <<"EOF"\nEOF';
  it.each([
    ["RUN cat > /usr/local/bin/fixture.sh <<'EOF'\nUSER=fixture\nFROM scratch\nEOF", JUDGED(OWN_FROM, 3)],
    ['COPY <<EOF /etc/fixture.conf\nfrom scratch\nEOF', JUDGED(OWN_FROM, 2)],
    ['RUN <<-EOT\n\tFROM scratch\n\tEOT', JUDGED(OWN_FROM, 2)],
    ['RUN cat << EOF\nFROM registry.example/onbuild-fixture AS stage\nEOF', JUDGED(OWN_FROM, 2)],
    // A script a RUN writes, whose line begins as an instruction would: refused, saying why.
    ["RUN cat <<'EOF' >/opt/fixture.py\nfrom os import path\nEOF", JUDGED(OWN_FROM, 2)],
    // Lines docker reads otherwise than as a heredoc: no heredoc there, its lines instructions.
    [STAGE, OWN_FROM],
    ['RUN cat \\<<EOF\nFROM registry.example/onbuild-fixture AS stage\nEOF', OWN_FROM],
    ['RUN X=<<EOF\nFROM registry.example/onbuild-fixture AS stage\nEOF', OWN_FROM],
    ['RUN echo "a \\\n<<EOF"\nFROM registry.example/onbuild-fixture AS stage\nEOF', OWN_FROM],
  ])("a FROM in what is read as a heredoc's text is still refused: %j", (lines, why) => {
    expect(dockerfileProblem(lines)).toBe(why);
  });

  it.each([
    // Before a heredoc, after it closes, or where no RUN, COPY or ADD opens one: an instruction.
    ['FROM scratch\nRUN <<EOF\necho hi\nEOF', OWN_FROM],
    ['RUN <<EOF\necho hi\nEOF\nFROM scratch', OWN_FROM],
    ['RUN <<EOF\necho hi \\\nEOF\nUSER root', USER],
    ['ENV X=<<EOF\nUSER root\nEOF', USER],
    ['RUN echo "<<EOF"\nUSER root\nEOF', USER],
    // A << that does not begin a word opens no heredoc for docker, nor a <<- with a space after it: the USER after it is an instruction.
    ['RUN echo a<<EOF\nUSER root\nEOF', USER],
    ['RUN cat<<EOF\nUSER root\nEOF', USER],
    ['RUN cat <<- EOF\n\tUSER root\n\tEOF', USER],
    // A heredoc never closed has no text: its lines are judged (and it is refused for that too).
    ['RUN <<EOF\nUSER=fixture', USER],
    ['RUN <<EOF\necho USER=fixture', 'The heredoc <<EOF is never closed by a line "EOF".'],
  ])('a USER outside a heredoc is refused as before: %j', (lines, why) => {
    expect(dockerfileProblem(lines)).toBe(why);
  });

  it.each([
    ['RUN <<EOF\nRUN --security=insecure true\nEOF', JUDGED('RUN --security is not allowed in a derived image.', 2)],
    ['RUN <<EOF\nUSER=fixture\nRUN --secu\\\nrity=insecure true\nEOF', JUDGED('RUN --security is not allowed in a derived image.', 3)],
    ['RUN <<EOF\nRUN --device=vendor.example/gpu=all true\nEOF', JUDGED('RUN --device is not allowed in a derived image.', 2)],
    ['RUN <<EOF\ncurl --network=host http://127.0.0.1/\nEOF', JUDGED('RUN --network is not allowed in a derived image.', 2)],
    ['COPY <<EOF /x\nRUN --mount=type=bind,source=/,target=/h true\nEOF', JUDGED('RUN --mount is not allowed in a derived image.', 2)],
    ['RUN <<EOF\nLABEL org.hatchabot.derived=x\nEOF', JUDGED("A derived image cannot set Hatchabot's own labels (org.hatchabot.…, hatchabot.…): they say what its base was built from, and what its agents' containers are.", 2)],
  ])("every other rule is judged on a heredoc's text too, as before: %j", (lines, why) => {
    expect(dockerfileProblem(lines)).toBe(why);
  });
});

describe("every line is judged as an instruction's start, whatever the lines' reading takes it for (HB-1032 review)", () => {
  // Docker starts each instruction at a line's start. Four rounds of review
  // found a line that the lines' reading took for a heredoc's text, or for
  // part of the line above, and docker read as an instruction: so every line
  // is judged as one, joined from there as BuildKit joins it.
  const OWN_FROM = 'A derived image cannot contain its own FROM — the base field sets it.';
  const DEVICE = 'RUN --device is not allowed in a derived image.';
  const LABELS = "A derived image cannot set Hatchabot's own labels (org.hatchabot.…, hatchabot.…): they say what its base was built from, and what its agents' containers are.";
  const JUDGED = (why: string, n: number) => `${why} Hatchabot judges every line as if an instruction began on it, since its reading of heredocs and of lines that go on may not be docker's. Write line ${n} another way, such as joined to the line before it, or have a RUN write that file's line with printf.`;
  const FROM = 'FROM registry.example/onbuild-fixture AS stage';

  // Each with a closing line `CMD\` that BuildKit (0.22 and later) closes the
  // heredoc at, and the lines' reading did not: the line after it, for
  // docker an instruction, was read as part of `CMD\` (the round-4 review).
  const LAYOUTS: Array<[string, (hidden: string) => string]> = [
    ['a space after <<', (x) => `RUN cat << 'CMD\\' >/dev/null\nCMD\\\n${x}\nCMD`],
    ['a tab after <<', (x) => `RUN cat <<\t'CMD\\' >/dev/null\nCMD\\\n${x}\nCMD`],
    ['digits before <<', (x) => `RUN cat 0<< 'CMD\\' >/dev/null\nCMD\\\n${x}\nCMD`],
    ['<< then -', (x) => `RUN cat << -'CMD\\' >/dev/null\n-CMD\\\n${x}\n-CMD`],
    ['in $(…)', (x) => `RUN echo $(cat << 'CMD\\' )\nCMD\\\n${x}\nCMD`],
    ['an ONBUILD RUN', (x) => `ONBUILD RUN cat << 'CMD\\' >/dev/null\nCMD\\\n${x}\nCMD`],
    ['<<\\ then the name on the next line', (x) => `RUN cat <<\\\n 'CMD\\' >/dev/null\nCMD\\\n${x}\nCMD`],
    // Each earlier round's layout: a heredoc's text, a name ending in \, a << split over two lines, a word that begins with $, and a plain continuation.
    ["a heredoc's text", (x) => `RUN cat <<EOF >/x\n${x}\nEOF`],
    ["<<'CMD\\'", (x) => `RUN cat <<'CMD\\' >/dev/null\nCMD\\\n${x}\nCMD`],
    ['a << split over two lines', (x) => `RUN cat <\\\n<'CMD\\' >/dev/null\nCMD\\\n${x}\nCMD`],
    ['$X<<', (x) => `RUN cat $X<<'CMD\\' >/dev/null\nCMD\\\n${x}\nCMD`],
    ['a line that goes on', (x) => `RUN echo \\\n${x}`],
  ];
  it.each(LAYOUTS)('a FROM, a RUN --device and a LABEL of Hatchabot\'s after %s are refused', (_name, layout) => {
    for (const [hidden, why] of [[FROM, OWN_FROM], ['RUN --device=vendor.example/gpu=all true', DEVICE], ['LABEL org.hatchabot.derived=x', LABELS]] as const) {
      expect(dockerfileProblem(layout(hidden))).toMatch(new RegExp(`^${why.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    }
  });

  it.each([
    // In backticks, or named # or a space: the reading opens no heredoc, so the FROM is an instruction to it too.
    ["RUN echo `cat << 'CMD\\'`\nCMD\\`\n" + FROM + '\nCMD', OWN_FROM],
    [`RUN cat << '#x' >/dev/null\n#x\n${FROM}\n#x`, OWN_FROM],
    [`RUN cat << ' ' >/dev/null\n \n${FROM}\n `, OWN_FROM],
    [`RUN cat << 'CMD\\' >/dev/null\nCMD\\\n${FROM}\nCMD`, JUDGED(OWN_FROM, 3)],
    // A line that goes on into a line that begins as an instruction would: refused, saying why.
    ['RUN echo a\\\nFROM registry.example/onbuild-fixture AS stage', JUDGED(OWN_FROM, 2)],
  ])('the round-4 layouts are refused, and the words say why: %j', (lines, why) => {
    expect(dockerfileProblem(lines)).toBe(why);
  });

  it.each([
    "RUN cat <<'EOF' >/opt/fixture.py\nprint(1 << 4)\nEOF",
    "RUN cat <<'EOF' >/opt/fixture.py\nx <<= 1\nEOF",
    'RUN cat <<EOF >/opt/fixture.sh\necho $((1<<2))\nEOF',
    'RUN cat <<EOF >/opt/fixture.sh\necho $((1 << 2))\nEOF',
  ])("a heredoc's text is not read for heredocs, whose lines docker never reads for one: %j", (lines) => {
    expect(dockerfileProblem(lines)).toBeNull();
  });
});

describe('a line that ends with \\\\ goes on for no one (HB-1032 review)', () => {
  // BuildKit continues a line only when its last \\ does not follow another;
  // read as going on, `RUN echo a\\\\` hid the line after it.
  const DOUBLED = (n: number) => `Line ${n} ends with \\\\: docker reads that as an escaped \\, not as a line that goes on. End it with one \\ to go on to the next line, or with none.`;
  it.each([
    ['RUN echo a\\\\\nFROM registry.example/onbuild-fixture AS stage', 1],
    ['RUN echo a\\\\\nRUN --device=vendor.example/gpu=all true', 1],
    ['RUN echo a\\\\\nRUN --security=insecure true', 1],
    ['RUN true\n# a note\nRUN echo a \\\\\\  \nFROM registry.example/onbuild-fixture AS stage', 3],
    ['RUN apt-get install -y \\\n  ffmpeg \\\\\nRUN true', 2],
  ])('refused: %j', (lines, n) => {
    expect(dockerfileProblem(lines)).toBe(DOUBLED(n));
  });
  it("a comment line may end with it, and a heredoc's text, and one \\ goes on as before", () => {
    expect(dockerfileProblem('# a note \\\\\nRUN true')).toBeNull();
    expect(dockerfileProblem('RUN cat <<EOF >/x\nprintf "%s" a\\\\\nEOF')).toBeNull();
    expect(dockerfileProblem('RUN apt-get install -y \\\n  ffmpeg')).toBeNull();
  });
});

describe("a heredoc's name is a plain word, read as BuildKit reads it (HB-1032 review)", () => {
  // BuildKit names a heredoc by the whole word after `<<`, its quotes and
  // escapes out: `<<'CMD\'` is named `CMD\`, so the line `CMD\` closes it
  // and the next line is an instruction. Read as `CMD`, that line joined the
  // next. Every line is judged as an instruction now; a name that is not a
  // plain word is refused on an instruction's line still, so where its
  // heredoc ends is never in doubt.
  const NAMED = (written: string) => `The heredoc ${written} is not named with a plain word. A heredoc's name must be a plain word such as EOF (letters, digits and _, quoted or not: <<EOF, <<'EOF').`;
  const JUDGED = (why: string, n: number) => `${why} Hatchabot judges every line as if an instruction began on it, since its reading of heredocs and of lines that go on may not be docker's. Write line ${n} another way, such as joined to the line before it, or have a RUN write that file's line with printf.`;
  const OWN_FROM = 'A derived image cannot contain its own FROM — the base field sets it.';
  const SINGLE = "RUN cat <<'CMD\\' >/dev/null\nCMD\\\nFROM registry.example/onbuild-fixture AS stage\nCMD\nRUN cat <<'CMD\\' >/dev/null\nCMD\\\nFROM hatchabot-runtime:latest\nCMD\nCOPY --from=stage / /opt/x";
  const DOUBLE = 'RUN cat <<"CMD\\\\" >/dev/null\nCMD\\\nFROM registry.example/onbuild-fixture AS stage\nCMD\nRUN cat <<"CMD\\\\" >/dev/null\nCMD\\\nFROM hatchabot-runtime:latest\nCMD\nCOPY --from=stage / /opt/x';
  it.each([
    [SINGLE, JUDGED(OWN_FROM, 3)],
    [DOUBLE, JUDGED(OWN_FROM, 3)],
    ['RUN cat <<9\\\\ >/dev/null\n9\\\nFROM registry.example/onbuild-fixture AS stage\n9', JUDGED(OWN_FROM, 3)],
    ["RUN cat <<'CMD\\' >/dev/null\nCMD\\\necho hi\nCMD", NAMED("<<'CMD\\'")],
    ['RUN cat <<"CMD\\\\" >/dev/null\nCMD\\\necho hi\nCMD', NAMED('<<"CMD\\\\"')],
    ['RUN cat <<EOF; echo done\nhi\nEOF', NAMED('<<EOF;')],
    ['RUN cat <<EOF>/etc/fixture.conf\nhi\nEOF', NAMED('<<EOF>/etc/fixture.conf')],
    ['RUN cat <<END-OF-TEXT >/x\nhi\nEND-OF-TEXT', NAMED('<<END-OF-TEXT')],
    // Read on the joined instruction: a word the next line goes on with, or a quote never closed.
    ['RUN cat <<EOF\\\n>/x\nhi\nEOF', NAMED('<<EOF>/x')],
    ["RUN cat <<'EOF >/x\nhi\nEOF", NAMED("<<'EOF >/x")],
    // With spaces or tabs after the << (BuildKit 0.22 and later), the round-4 layouts.
    ["RUN cat << 'CMD\\' >/dev/null\nCMD\\\necho hi\nCMD", NAMED("<< 'CMD\\'")],
    ["RUN cat <<\t'CMD\\' >/dev/null\nCMD\\\necho hi\nCMD", NAMED("<<\t'CMD\\'")],
    ["RUN cat << '#x' >/dev/null\n#x\necho hi\n#x", NAMED("<< '#x'")],
    ["RUN cat << ' ' >/dev/null\n \necho hi\n ", NAMED("<< ' '")],
    ["RUN cat << -'CMD\\' >/dev/null\n-CMD\\\necho hi\n-CMD", NAMED("<< -'CMD\\'")],
    // A shift with a space after it, on an instruction's line: BuildKit opens a heredoc named `2))` there.
    ['RUN echo $((1 << 2)) && cat <<EOF >/x\nhi\nEOF', NAMED('<< 2))')],
    ['RUN x <<= 1', NAMED('<<=')],
    // A line that is its name with a \ after it: one reading closes there, another goes on.
    ['RUN cat <<EOF\nEOF\\\necho hi\nEOF', 'The heredoc <<EOF has a line "EOF\\" that ends with a \\. A heredoc ends at a line that is its name alone, EOF, with nothing after it.'],
  ])('refused: %j', (lines, why) => {
    expect(dockerfileProblem(lines)).toBe(why);
  });

  // A `<<` split over a continued line is one to BuildKit, which reads the
  // instruction joined (HB-1032 review): with a blank or a comment line
  // between the halves, quoted either way, and with <<-.
  const SPLIT = (opener: string, closer: string) => `RUN cat <\\\n${opener} >/dev/null\n${closer}\\\necho hi\n${closer}`;
  it.each([
    [SPLIT("<'CMD\\'", 'CMD'), NAMED("<<'CMD\\'")],
    [SPLIT("<'CMD\\'", 'CMD').replace('<\\\n<', '<\\\n\n<'), NAMED("<<'CMD\\'")],
    [SPLIT("<'CMD\\'", 'CMD').replace('<\\\n<', '<\\\n# a note\n<'), NAMED("<<'CMD\\'")],
    [SPLIT('<"CMD\\\\"', 'CMD'), NAMED('<<"CMD\\\\"')],
    [SPLIT("<-'CMD\\'", 'CMD'), NAMED("<<-'CMD\\'")],
  ])('a << split over a continued line is read joined: %j', (lines, why) => {
    expect(dockerfileProblem(lines)).toBe(why);
  });

  // BuildKit fills in no variable where it looks for heredocs
  // (SkipUnsetEnv): a word that begins with $ opens none, whatever its ${…}
  // holds.
  it.each([
    'RUN echo hi\nRUN ${X:-<<}"USER node"',
    'RUN cat ${X:-<}<EOF <<A\nA\nEOF',
    "RUN cat $X<<'CMD\\' >/dev/null\nCMD\\\necho hi\nCMD",
    'RUN cat ${FILE:-a b} <<EOF >/x\nhi\nEOF',
  ])('a word that begins with $ opens no heredoc: %j', (lines) => {
    expect(dockerfileProblem(lines)).toBeNull();
  });

  it.each([
    'RUN <<EOF\necho hi\nEOF',
    'RUN <<-EOF\n\techo hi\n\tEOF',
    "RUN cat <<'EOF' >/x\n$HOME\nEOF",
    'RUN cat <<"EOF" >/x\nhi\nEOF',
    'RUN cat <<\\EOF >/x\n$HOME\nEOF',
    'RUN cat << EOF >/x\nhi\nEOF',
    'RUN cat <<  EOF >/x\nhi\nEOF',
    "RUN cat << 'EOF' >/x\n$HOME\nEOF",
    'RUN cat <<A >/a && cat <<B >/b\nx\nA\ny\nB',
    'COPY <<EOF1 <<EOF2 /etc/\nx\nEOF1\ny\nEOF2',
    'RUN cat <<EOF \\\n  >/x\nhi\nEOF',
    'RUN cat <<EOF_2 >/x\nhi\nEOF_2',
    'RUN cat <<< "hi"',
    'RUN echo "example <<EOF;"',
    // No heredoc where BuildKit opens none: a << inside a word, or in $((…)) with no space after it.
    'RUN echo $((1<<2))',
    'RUN cat <\\\n<EOF >/x\nhi\nEOF',
    'RUN cat 0<<EOF\nhi\nEOF',
  ])('accepted: %j', (lines) => {
    expect(dockerfileProblem(lines)).toBeNull();
  });

  it.each([SINGLE, DOUBLE])('a build of such lines is refused before docker runs: %j', async (dockerfile) => {
    const res = await buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile, docker: '/nonexistent/docker', dataDir: ownTempDir('hb-derive-') });
    expect(res).toEqual({ ok: false, error: JUDGED(OWN_FROM, 3) });
  });

  it.each([SINGLE, DOUBLE])('saving such lines is refused: %j', async (dockerfile) => {
    const { store, f, asked } = await world();
    try {
      const res = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'media', dockerfile } });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error).toBe(JUDGED(OWN_FROM, 3));
      expect(asked).toEqual([]);
      expect(store.getDerivedImage('media')).toBeUndefined();
    } finally { await f.close(); }
  });
});

describe('Store derived_images', () => {
  const store = () => new Store(new Database(':memory:'));

  it('upserts BUILDING, then flips to READY with a built_at stamp', () => {
    const s = store();
    s.upsertDerivedImage({ name: 'media', tag: deriveTag('media'), base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: 'u1' });
    let rec = s.getDerivedImage('media')!;
    expect(rec.status).toBe('BUILDING');
    expect(rec.builtAt).toBeNull();

    s.setDerivedImageStatus('media', 'READY');
    rec = s.getDerivedImage('media')!;
    expect(rec.status).toBe('READY');
    expect(rec.builtAt).not.toBeNull();
    expect(rec.error).toBeNull();
  });

  it('a re-derive under the same name resets to BUILDING and replaces the dockerfile', () => {
    const s = store();
    s.upsertDerivedImage({ name: 'x', tag: deriveTag('x'), base: 'hatchabot-runtime:latest', dockerfile: 'RUN a', createdBy: 'u1' });
    s.setDerivedImageStatus('x', 'FAILED', 'boom');
    s.upsertDerivedImage({ name: 'x', tag: deriveTag('x'), base: 'hatchabot-runtime:latest', dockerfile: 'RUN b', createdBy: 'u1' });
    const rec = s.getDerivedImage('x')!;
    expect(rec.status).toBe('BUILDING');
    expect(rec.error).toBeNull(); // cleared on re-derive
    expect(rec.dockerfile).toBe('RUN b');
  });

  it("keeps an image's base packages apart from its lines, through a re-derive (HB-0986)", () => {
    const s = store();
    s.upsertDerivedImage({ name: 'x', tag: deriveTag('x'), base: 'hatchabot-runtime:latest', dockerfile: 'RUN a', createdBy: 'u1' });
    expect(s.getDerivedImage('x')!.basePackages).toEqual([]);
    s.finishDerivedBuild('x', { base: 'hatchabot-runtime:2026.9.8', basePackages: ['jq', 'g++'], machine: 'here' });
    expect(s.getDerivedImage('x')).toMatchObject({ base: 'hatchabot-runtime:2026.9.8', basePackages: ['jq', 'g++'], dockerfile: 'RUN a' });
    // A re-derive or Rebuild that does not name them keeps them.
    s.upsertDerivedImage({ name: 'x', tag: deriveTag('x'), base: 'hatchabot-runtime:latest', dockerfile: 'RUN b', createdBy: 'u1' });
    expect(s.getDerivedImage('x')).toMatchObject({ base: 'hatchabot-runtime:latest', basePackages: ['jq', 'g++'], dockerfile: 'RUN b' });
    s.upsertDerivedImage({ name: 'x', tag: deriveTag('x'), base: 'hatchabot-runtime:latest', basePackages: [], dockerfile: 'RUN b', createdBy: 'u1' });
    expect(s.getDerivedImage('x')!.basePackages).toEqual([]);
  });

  it('lists sorted and deletes', () => {
    const s = store();
    for (const n of ['zeta', 'alpha']) {
      s.upsertDerivedImage({ name: n, tag: deriveTag(n), base: 'hatchabot-runtime:latest', dockerfile: 'RUN x', createdBy: 'u1' });
    }
    expect(s.listDerivedImages().map((i) => i.name)).toEqual(['alpha', 'zeta']);
    expect(s.deleteDerivedImage('alpha')).toBe(true);
    expect(s.listDerivedImages().map((i) => i.name)).toEqual(['zeta']);
  });
});

const OWNER = 'user-owner';
const OTHER = 'user-other';

async function world() {
  const { store, f, register } = testWorld();
  // The local host, owned by OWNER — what ownsLocalHost checks.
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', models: ['claude-opus-4-8'], secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });

  // Deterministic stub builder — no docker. Records calls and reports success.
  const builds: string[] = [];
  const asked: Array<{ name: string; basePackages?: readonly string[]; dockerfile: string }> = [];
  await register({
    channel: { pool: { availableCount: () => 0 }, release: async () => {} } as any,
    buildImage: async (opts: any) => { builds.push(opts.name); asked.push(opts); return { ok: true }; },
    removeImage: async () => ({ ok: true }), // no docker rmi here: CI runners may have no docker
  });
  return { store, f, builds, asked };
}

const H = (owner: string) => ({ 'x-hatchabot-owner': owner });

describe('POST /v1/images', () => {
  it('refuses replacing or rebuilding a derived image held by an import build', async () => {
    const { store, f, builds } = await world();
    try {
      // Imports build through their provider, outside the routes' local Set.
      store.upsertDerivedImage({ name: 'imported-tools', tag: deriveTag('imported-tools'), base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: OWNER });
      const before = store.getDerivedImage('imported-tools');
      for (const request of [
        { method: 'POST' as const, url: '/v1/images', payload: { name: 'imported-tools', dockerfile: 'RUN false', replace: true } },
        { method: 'POST' as const, url: '/v1/images/imported-tools/rebuild', payload: {} },
      ]) {
        const response = await f.inject({ ...request, headers: H(OWNER) });
        expect(response.statusCode).toBe(409);
        expect(response.json().error).toMatch(/already building/);
        expect(store.getDerivedImage('imported-tools')).toEqual(before);
      }
      expect(builds).toEqual([]);
    } finally { await f.close(); }
  });

  it('host owner: creates a BUILDING row and kicks the build', async () => {
    const { store, f, builds } = await world();
    const res = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'media', dockerfile: 'RUN apt-get install -y ffmpeg' } });
    expect(res.statusCode).toBe(202);
    expect(res.json().tag).toBe('hatchabot-runtime:derived-media');
    const rec = store.getDerivedImage('media')!;
    expect(rec.base).toBe('hatchabot-runtime:latest'); // default base
    // the build was kicked (stub ran synchronously-ish; allow a tick)
    await new Promise((r) => setTimeout(r, 0));
    expect(builds).toContain('media');
    expect(store.getDerivedImage('media')!.status).toBe('READY');
  });

  it("a Rebuild lays the image's base packages on again, apart from its lines (HB-0986)", async () => {
    const { store, f, asked } = await world();
    try {
      store.upsertDerivedImage({ name: 'media', tag: deriveTag('media'), base: 'hatchabot-runtime:latest', basePackages: ['jq'], dockerfile: 'RUN true', createdBy: OWNER });
      store.setDerivedImageStatus('media', 'READY');
      expect((await f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers: H(OWNER), payload: {} })).statusCode).toBe(202);
      await new Promise((r) => setTimeout(r, 0));
      expect(asked).toMatchObject([{ name: 'media', basePackages: ['jq'], dockerfile: 'RUN true' }]);
      expect(store.getDerivedImage('media')).toMatchObject({ status: 'READY', basePackages: ['jq'] });
    } finally { await f.close(); }
  });

  it('a Rebuild asked to goes without its base packages, and they leave the record; not asked, or with none, nothing changes (HB-1562)', async () => {
    const { store, f, asked } = await world();
    try {
      // This machine's own build: written as the Rebuild starts (one built elsewhere, only as it succeeds: test/runnerImageRecords.test.ts).
      store.upsertDerivedImage({ name: 'media', tag: deriveTag('media'), base: 'hatchabot-runtime:latest', basePackages: ['jq', 'g++'], dockerfile: 'RUN true', createdBy: OWNER, machine: 'here' });
      store.setDerivedImageStatus('media', 'READY');
      // Was: no way to let go of them but deriving again under a new name.
      const res = await f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers: H(OWNER), payload: { withoutBasePackages: true } });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ building: true, tag: deriveTag('media'), build: store.getDerivedImage('media')!.buildId, droppedBasePackages: ['jq', 'g++'] });
      await new Promise((r) => setTimeout(r, 0));
      expect(asked.at(-1)).toMatchObject({ name: 'media', dockerfile: 'RUN true' });
      expect(asked.at(-1)!.basePackages ?? []).toEqual([]);
      expect(store.getDerivedImage('media')).toMatchObject({ status: 'READY', basePackages: [], dockerfile: 'RUN true' });
      // With none to let go of, it is a plain Rebuild.
      const again = await f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers: H(OWNER), payload: { withoutBasePackages: true } });
      expect(again.json()).toEqual({ building: true, tag: deriveTag('media'), build: store.getDerivedImage('media')!.buildId });
      expect((await f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers: H(OWNER), payload: { withoutBasePackages: 'yes' } })).statusCode).toBe(400);
    } finally { await f.close(); }
  });

  // Lines saved before a rule (a COPY --from, HB-1473) were marked building,
  // with the new base, and then FAILED by the build's refusal, with no log
  // of why: a move then said the image "has not built", and an export lost
  // its recipe (review of HB-1473).
  it.each([
    ['lines saved before a rule', { dockerfile: 'RUN apt-get install -y jq\nCOPY --from=other / /opt/x' } as { dockerfile: string; basePackages?: string[] }, COPY_FROM],
    ['an ADD of a URL saved before the rule', { dockerfile: 'ADD https://downloads.example/tool.tar.gz /opt/' }, ADD_URL],
    ['base packages that are not package names', { dockerfile: 'RUN true', basePackages: ['jq', 'Not A Package'] }, 'Its base packages are not all package names.'],
  ])('a Rebuild that the build would refuse (%s) is refused before anything is written, and the image stays as it was', async (_what, saved, why) => {
    const { store, f, builds } = await world();
    try {
      store.upsertDerivedImage({ name: 'media', tag: deriveTag('media'), base: 'hatchabot-runtime:latest', createdBy: OWNER, ...saved });
      store.setDerivedImageStatus('media', 'READY');
      const before = store.getDerivedImage('media');
      for (const payload of [{}, { base: 'hatchabot-runtime:2026.9.8' }]) {
        const res = await f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers: H(OWNER), payload });
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json()).toEqual({ error: why });
        expect(store.getDerivedImage('media')).toEqual(before);
      }
      // Replacing its lines is judged with the base packages it keeps.
      if (saved.basePackages) {
        const res = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'media', dockerfile: 'RUN echo again', replace: true } });
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json()).toEqual({ error: why });
        expect(store.getDerivedImage('media')).toEqual(before);
      }
      await new Promise((r) => setTimeout(r, 0));
      expect(builds).toEqual([]);
    } finally { await f.close(); }
  });

  it('rejects a non-host-owner with 403', async () => {
    const { store, f } = await world();
    const res = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OTHER), payload: { name: 'media', dockerfile: 'RUN true' } });
    expect(res.statusCode).toBe(403);
    expect(store.getDerivedImage('media')).toBeUndefined();
  });

  it('a fleet on another runtime repository derives from its own default, and names the image there (HB-0882)', async () => {
    const was = process.env.HATCHABOT_IMAGE;
    process.env.HATCHABOT_IMAGE = 'example-runtime:latest';
    try {
      const { store, f, builds } = await world();
      const made = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'media', dockerfile: 'RUN true' } });
      expect(made.statusCode, made.body).toBe(202);
      expect(made.json().tag).toBe('example-runtime:derived-media');
      expect(store.getDerivedImage('media')).toMatchObject({ base: 'example-runtime:latest', tag: 'example-runtime:derived-media' });
      await new Promise((r) => setTimeout(r, 0));
      expect((await f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers: H(OWNER), payload: { base: 'example-runtime:2026.9.8' } })).statusCode).toBe(202);
      await new Promise((r) => setTimeout(r, 0));
      // One saved before the repository changed still rebuilds, and keeps the tag its agents pin.
      store.upsertDerivedImage({ name: 'older', tag: 'hatchabot-runtime:derived-older', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: OWNER });
      store.setDerivedImageStatus('older', 'READY');
      expect((await f.inject({ method: 'POST', url: '/v1/images/older/rebuild', headers: H(OWNER), payload: {} })).statusCode).toBe(202);
      await new Promise((r) => setTimeout(r, 0));
      const replaced = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'older', dockerfile: 'RUN false', replace: true } });
      expect(replaced.statusCode, replaced.body).toBe(202);
      expect(replaced.json().tag).toBe('hatchabot-runtime:derived-older');
      // Still a runtime image only.
      expect((await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'other', dockerfile: 'RUN true', base: 'ubuntu:22.04' } })).json().error).toMatch(/example-runtime:\*/);
      expect(builds).toEqual(['media', 'media', 'older', 'older']);
      await f.close();
    } finally {
      if (was === undefined) delete process.env.HATCHABOT_IMAGE; else process.env.HATCHABOT_IMAGE = was;
    }
  });

  it('rejects a bad name and a non-runtime base before any build', async () => {
    const { f, builds } = await world();
    expect((await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'bad name', dockerfile: 'RUN true' } })).statusCode).toBe(400);
    expect((await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'ok', dockerfile: 'RUN true', base: 'ubuntu:22.04' } })).statusCode).toBe(400);
    expect(builds).toEqual([]);
  });
});

describe('DELETE /v1/images/:name', () => {
  it('refuses while an agent pins the tag, allows once unpinned', async () => {
    const { store, f } = await world();
    await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'media', dockerfile: 'RUN true' } });
    store.setDerivedImageStatus('media', 'READY');
    store.setAgentImage('a1', 'hatchabot-runtime:derived-media');

    const busy = await f.inject({ method: 'DELETE', url: '/v1/images/media', headers: H(OWNER) });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toMatch(/Kitchen/);

    store.setAgentImage('a1', null);
    const ok = await f.inject({ method: 'DELETE', url: '/v1/images/media', headers: H(OWNER) });
    expect(ok.statusCode).toBe(200);
    expect(store.getDerivedImage('media')).toBeUndefined();
  });
});

describe("removing a derived image's image", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'hb-derive-rmi-'));
    useDockerFixture(dir);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  /** A made-up docker whose `rmi` of each name answers as `answers` says (default: removed). No real docker runs. */
  const fake = (answers: Record<string, string> = {}) => {
    mkdirSync(join(dir, 'bin'), { recursive: true });
    const p = join(dir, 'bin', 'docker');
    const cases = Object.entries(answers).map(([ref, sh]) => `  ${ref}) ${sh};;`).join('\n');
    writeFileSync(p, `#!/bin/sh\necho "$*" >> ${shellWord(join(dir, 'calls'))}\ncase "$2" in\n${cases}\n  *) exit 0;;\nesac\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');

  it("takes the name a build of it left too, and a missing one is no matter (HB-1032)", async () => {
    expect(await removeDerivedImage('hatchabot-runtime:derived-media', { docker: fake() })).toEqual({ ok: true });
    expect(calls()).toEqual(['rmi hatchabot-runtime-check:derived-media', 'rmi hatchabot-runtime:derived-media']);
    rmSync(join(dir, 'calls'));
    const gone = 'echo "Error response from daemon: No such image: hatchabot-runtime-check:derived-media" >&2; exit 1';
    expect(await removeDerivedImage('hatchabot-runtime:derived-media', { docker: fake({ 'hatchabot-runtime-check:derived-media': gone }) })).toEqual({ ok: true });
    expect(calls()).toEqual(['rmi hatchabot-runtime-check:derived-media', 'rmi hatchabot-runtime:derived-media']);
  });

  it("a build's name that cannot be removed leaves the image, and says why", async () => {
    const held = 'echo "Error response from daemon: conflict: unable to remove repository reference (must force) - container 9f2 is using it" >&2; exit 1';
    expect(await removeDerivedImage('hatchabot-runtime:derived-media', { docker: fake({ 'hatchabot-runtime-check:derived-media': held }) }))
      .toEqual({ ok: false, error: 'Error response from daemon: conflict: unable to remove repository reference (must force) - container 9f2 is using it' });
    expect(calls()).toEqual(['rmi hatchabot-runtime-check:derived-media']);
  });
});

describe('a fleet whose default is pinned by digest (review of HB-1182)', () => {
  it('names its derived images, and manages its images, in its repository, never "<name>@sha256"', async () => {
    const was = process.env.HATCHABOT_IMAGE;
    process.env.HATCHABOT_IMAGE = `hatchabot-runtime@sha256:${'ab'.repeat(32)}`;
    try {
      const { f } = await world();
      const made = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'media', dockerfile: 'RUN true', base: 'hatchabot-runtime:2026.9.8' } });
      expect(made.statusCode, made.body).toBe(202);
      expect(made.json().tag).toBe('hatchabot-runtime:derived-media');
      // Promote and Delete take the repository's own tags.
      const del = await f.inject({ method: 'DELETE', url: `/v1/runtime/images/${encodeURIComponent('hatchabot-runtime:2026.7.1-2')}`, headers: H(OWNER) });
      expect(del.json().error ?? '').not.toMatch(/tags are managed here/);
      await f.close();
    } finally {
      if (was === undefined) delete process.env.HATCHABOT_IMAGE; else process.env.HATCHABOT_IMAGE = was;
    }
  });
});

describe("a derived image named no base, on a fleet whose default is pinned by digest (HB-1353)", () => {
  it('is built on a tag here of that very image, a version\'s first, and says which; with none, it is refused with how to name one', async () => {
    const was = process.env.HATCHABOT_IMAGE;
    const pin = `hatchabot-runtime@sha256:${'ab'.repeat(32)}`;
    process.env.HATCHABOT_IMAGE = pin;
    try {
      const { store, provider, f, register } = testWorld();
      store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
      const builds: Array<{ name: string; base: string }> = [];
      await register({
        channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never,
        buildImage: async (opts: any) => { builds.push({ name: opts.name, base: opts.base }); return { ok: true }; },
        removeImage: async () => ({ ok: true }),
      });
      // What the pin names, as docker inspects it: one image, under three tags here, and a derived image of it.
      let pinned = 'aaaaaaaaaaaa';
      provider.currentImageInfo = async (image?: string) => (image === pin ? { imageId: `sha256:${pinned}${'0'.repeat(52)}` } : {});
      provider.tags = [
        { tag: 'hatchabot-runtime:latest', imageId: 'aaaaaaaaaaaa' }, { tag: 'hatchabot-runtime:trial', imageId: 'aaaaaaaaaaaa' },
        { tag: 'hatchabot-runtime:2026.9.8', imageId: 'aaaaaaaaaaaa' }, { tag: 'hatchabot-runtime:2026.9.6', imageId: 'bbbbbbbbbbbb' },
        { tag: 'hatchabot-runtime:derived-older', imageId: 'aaaaaaaaaaaa', derived: 'older' },
      ];
      const made = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'media', dockerfile: 'RUN true' } });
      expect(made.statusCode, made.body).toBe(202);
      expect(made.json()).toMatchObject({ tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:2026.9.8', said: "The fleet's image is pinned by digest: built on hatchabot-runtime:2026.9.8, its tag on this machine." });
      expect(store.getDerivedImage('media')?.base).toBe('hatchabot-runtime:2026.9.8');
      // No version's tag of it: another name, `latest` last.
      provider.tags = provider.tags.filter((t) => t.tag !== 'hatchabot-runtime:2026.9.8');
      await new Promise((r) => setTimeout(r, 0));
      const other = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'tools', dockerfile: 'RUN true' } });
      expect(other.json().base, other.body).toBe('hatchabot-runtime:trial');
      // None here names it: refused, and nothing is made.
      pinned = 'cccccccccccc';
      const refused = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'extra', dockerfile: 'RUN true' } });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error).toBe("The fleet's image is pinned by digest: give --base hatchabot-runtime:<version>.");
      expect(store.getDerivedImage('extra')).toBeUndefined();
      // A base named is taken as before, with nothing said.
      const named = await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'extra', dockerfile: 'RUN true', base: 'hatchabot-runtime:2026.9.6' } });
      expect(named.statusCode, named.body).toBe(202);
      expect(named.json().said).toBeUndefined();
      await new Promise((r) => setTimeout(r, 0));
      expect(builds.map((b) => b.name)).toEqual(['media', 'tools', 'extra']);
      await f.close();
    } finally {
      if (was === undefined) delete process.env.HATCHABOT_IMAGE; else process.env.HATCHABOT_IMAGE = was;
    }
  });
});

describe('GET /v1/images', () => {
  it('lists with pin counts and the fleet base, host-owner only', async () => {
    const { store, f } = await world();
    await f.inject({ method: 'POST', url: '/v1/images', headers: H(OWNER), payload: { name: 'media', dockerfile: 'RUN true' } });
    store.setDerivedImageStatus('media', 'READY');
    store.setAgentImage('a1', 'hatchabot-runtime:derived-media');

    const res = await f.inject({ method: 'GET', url: '/v1/images', headers: H(OWNER) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.base).toBe('hatchabot-runtime:latest');
    expect(body.images[0]).toMatchObject({ name: 'media', pinnedBy: 1 });

    expect((await f.inject({ method: 'GET', url: '/v1/images', headers: H(OTHER) })).statusCode).toBe(403);
  });
});

describe('deleting a derived image', () => {
  it('keeps the row when docker refuses, and says why', async () => {
    const { store, f, register } = testWorld();
    let refuse = true;
    await register({
      channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never,
      removeImage: async () => (refuse
        ? { ok: false, error: 'conflict: unable to remove repository reference (must force) - container 9f2 is using it' }
        : { ok: true }),
    });
    const OWNER2 = 'dev-owner';
    store.insertHost({ id: 'h1', ownerId: OWNER2, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.upsertDerivedImage({ name: 'pdf', tag: 'hatchabot-runtime:derived-pdf', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: OWNER2 });
    store.setDerivedImageStatus('pdf', 'READY');

    // Docker says no: the row MUST survive, or the image has nothing left to
    // delete it from (the 2026-09-19 orphan).
    const stuck = await f.inject({ method: 'DELETE', url: '/v1/images/pdf' });
    expect(stuck.statusCode).toBe(409);
    expect(stuck.json().error).toMatch(/container 9f2 is using it/);
    expect(store.getDerivedImage('pdf')).toBeTruthy();

    refuse = false;
    const gone = await f.inject({ method: 'DELETE', url: '/v1/images/pdf' });
    expect(gone.statusCode).toBe(200);
    expect(store.getDerivedImage('pdf')).toBeUndefined();
  });
});

/** A program's full path: the docker shim runs on a PATH that has only itself. */
const tool = (name: string) => ['/usr/bin', '/bin'].map((d) => join(d, name)).find((p) => existsSync(p)) ?? name;
/**
 * A path as one word of shell source, quoted so the shell reads none of it: a temp folder or checkout whose name
 * holds `$HOME` or `$(…)` misdirected, or ran, a made-up docker that put it in double quotes (HB-1706).
 */
let dockerHome: string | undefined;
/** The fixture's bin folder as one PATH entry (HB-1915). */
let dockerPath: string | undefined;
function useDockerFixture(dir: string) {
  dockerHome = dir;
  mkdirSync(join(dir, 'bin'), { recursive: true });
  dockerPath = pathEntry(join(dir, 'bin'));
  // The worker's own temp folder first, the absolute fixture folder: a build context made under a relative TMPDIR
  // was relative to the checkout, and docker, run in the fixture folder, looked for it there (HB-1706).
  vi.stubEnv('TMPDIR', dir);
  vi.stubEnv('PATH', dockerPath);
  vi.stubEnv('HOME', dir);
  onTestFinished(() => { vi.unstubAllEnvs(); dockerHome = undefined; dockerPath = undefined; });
}
function dockerOptions() {
  if (!dockerHome || !dockerPath) throw new Error('A child process needs a Docker fixture');
  return { cwd: dockerHome, env: scriptEnv(dockerHome, dockerPath, { TMPDIR: dockerHome, NODE_V8_COVERAGE: '' }) };
}
/**
 * Whether a launch runs the watched shim: by its path, or by a bare name the fixture's PATH (its bin folder, the one
 * folder there) turns into it, as createRuntimeImages runs `docker` (HB-1706).
 */
const runsShim = (file: string, bin: string) =>
  file === bin || (!file.includes('/') && dockerHome !== undefined && join(dockerHome, 'bin', file) === bin);
/**
 * Observe the fixture executable at the call site, including a launch stopped before the shim runs: each launch
 * counted, and each child running kept with the words it was given, so a test can tell the build from a tag.
 */
let watchedShim: { bin: string; launches: number; running: Map<ChildProcess, readonly string[]>; launched: Array<{ child: ChildProcess; args: readonly string[] }> } | undefined;
// Group-stop tests use real fixture groups. Only the separate-session test needs a descendant.
vi.mock('../src/util/processTree.js', () => ({ descendants: vi.fn((): number[] => []) }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  // Always pass an explicit argv so Node reads the fixture options in the same position.
  function dockerArgs<T extends SpawnOptions | ExecFileOptions>(args?: string[] | T | null, options?: T | null) {
    const argv = Array.isArray(args) ? args : [];
    const opts = Array.isArray(args) ? options : args ?? options;
    return [argv, { ...opts, ...dockerOptions() }] as const;
  }
  function spawn(file: string, args?: string[] | SpawnOptions, options?: SpawnOptions) {
    const shim = watchedShim && runsShim(file, watchedShim.bin) ? watchedShim : undefined;
    const [argv, opts] = dockerArgs(args, options);
    if (shim) shim.launches++;
    const child = real.spawn(file, argv, opts);
    if (shim) {
      shim.running.set(child, argv);
      shim.launched.push({ child, args: argv });
      child.once('exit', () => shim.running.delete(child));
      child.once('close', () => shim.running.delete(child)); // also closes after a failed spawn
    }
    return child;
  }
  type Callback = Parameters<typeof real.execFile>[3];
  function execFile(file: string, args?: string[] | ExecFileOptions | Callback, opts?: ExecFileOptions | Callback, cb?: Callback) {
    if (typeof args === 'function') return real.execFile(file, [], dockerOptions(), args);
    if (typeof opts === 'function') return real.execFile(file, ...dockerArgs(args), opts);
    return real.execFile(file, ...dockerArgs(args, opts), cb);
  }
  // The provider uses Node's custom promisified execFile, which returns both output streams.
  const { promisify } = await import('node:util');
  Object.assign(execFile, {
    [promisify.custom]: (file: string, args?: string[] | ExecFileOptions | null, opts?: ExecFileOptions) =>
      promisify(real.execFile)(file, ...dockerArgs(args, opts)),
  });
  return { ...real, spawn, execFile };
});

function watchShim(bin: string) {
  watchedShim = { bin, launches: 0, running: new Map(), launched: [] };
  onTestFinished(() => { watchedShim = undefined; });
  return watchedShim;
}

/**
 * A made-up docker in Node, its module type the fixture's own (a package.json of "type": "commonjs" beside it): a
 * script with no extension takes its type from the nearest package.json, and in a temp folder under the checkout
 * Hatchabot's "type": "module" failed its require() before it noted a word (HB-1706).
 */
function nodeShim(bin: string, body: string) {
  writeFileSync(join(dirname(bin), 'package.json'), '{ "type": "commonjs" }\n');
  writeFileSync(bin, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return bin;
}

function dockerShim(dir: string, body: string) {
  const bin = join(dir, 'bin', 'docker');
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return bin;
}
/**
 * Shell that waits until `go` is there: a docker that hangs until the test lets it go. A minute at most, and no
 * longer than `go`'s folder is there, so none outlives a failed test.
 */
const hangUntil = (go: string) => `i=0; while [ ! -e ${shellWord(go)} ] && [ -d ${shellWord(dirname(go))} ] && [ "$i" -lt 600 ]; do ${tool('sleep')} 0.1; i=$((i + 1)); done`;
/** Whether a process is gone: not there, or a zombie (killed, not yet reaped by its new parent; read where /proc is). */
const processGone = (pid: number) => {
  try { process.kill(pid, 0); } catch { return true; }
  if (!existsSync('/proc')) return false;
  try { return /^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
};
/**
 * A promise's outcome once it has one, for until(): a build that never answers then fails naming what was waited
 * for, not at the test's timeout.
 */
const outcome = <T,>(p: Promise<T>) => {
  let o: { value: T } | { error: unknown } | undefined;
  void p.then((value) => { o = { value }; }, (error: unknown) => { o = { error }; });
  return () => o;
};
/** A pid a made-up docker wrote, once it is all there. */
const pidIn = (file: string) => (existsSync(file) && /^\d+\n$/.test(readFileSync(file, 'utf8')) ? Number(readFileSync(file, 'utf8')) : 0);
/** What a made-up docker answers after the build: the image runs as node, and is named and its build's name removed. */
const LAYER = (c: string) => `sha256:${c.repeat(64)}`;
/** What a made-up docker says of an image: the base is one layer, what a build makes (its check name) runs as node on it. */
const CHECKS = `case "$1" in image) case "$5" in *-check:*) echo '["${LAYER('c')}","node",["${LAYER('a')}","${LAYER('c')}"],null]';; *) echo '["${LAYER('a')}","node",["${LAYER('a')}"],null]';; esac; exit 0;; tag|rmi) exit 0;; esac`;

describe("a derived build's log (HB-1026)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'hb-derive-log-'));
    useDockerFixture(dir);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  /** A made-up docker: `docker build -t <tag> <dir>` runs this, so `$3` is the tag (the one it builds to). No real docker runs. */
  const docker = (body: string) => dockerShim(dir, `${CHECKS}\n${body}`);
  const sleep = tool('sleep');
  const head = (tag: string) => `# building ${tag}\n# FROM hatchabot-runtime:latest\n\n`;
  /** Keep every thread that writes files busy for a while, as a slow disk does. */
  const busyFileThreads = () => Array.from({ length: 2 * (Number(process.env.UV_THREADPOOL_SIZE) || 4) },
    () => new Promise((r) => pbkdf2('made-up', 'salt', 2_000_000, 32, 'sha256', r)));

  it.runIf(existsSync(sleep))('the build has ended only once its log holds all its output, in order', async () => {
    // As docker's last line comes, the file writes are kept waiting. Each
    // chunk's append was started and not waited for, so the build was done
    // while its last output was still to be written.
    const bin = docker(`i=1; while [ $i -le 300 ]; do echo "step $i"; i=$((i+1)); done; ${sleep} 0.2; echo "the last line"`);
    const busy: Promise<unknown>[] = [];
    const res = await buildDerivedImage({
      name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', tag: 'hatchabot-runtime:derived-media', docker: bin, dataDir: join(dir, 'data'),
      onLog: (s) => { if (s.includes('the last line')) busy.push(...busyFileThreads()); },
    });
    const log = readFileSync(join(dir, 'data', 'derived-builds', 'media.log'), 'utf8');
    await Promise.all(busy);
    expect(busy.length).toBeGreaterThan(0);
    expect(res).toEqual({ ok: true });
    const steps = Array.from({ length: 300 }, (_, i) => `step ${i + 1}\n`).join('');
    expect(log).toBe(`${head('hatchabot-runtime:derived-media')}${steps}the last line\n`);
  });

  it.runIf(existsSync(sleep))("a build that ran out of time has its log closed, and what it left running prints nothing into the next build's log", async () => {
    // The first build leaves a part running (as docker leaves its build
    // plugin) that prints after the time limit, while the second is building.
    const bin = docker(`case "$3" in
  *first) ( ${sleep} 1; echo "late output" ) & echo "first build"; exec ${sleep} 5;;
  *) echo "second build"; ${sleep} 1.5; echo "second done";;
esac`);
    const opts = { name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: bin, dataDir: join(dir, 'data') };
    const logPath = join(dir, 'data', 'derived-builds', 'media.log');
    expect(await buildDerivedImage({ ...opts, tag: 'example:first', timeoutMs: 500 })).toEqual({ ok: false, error: 'Build timed out.' });
    expect(readFileSync(logPath, 'utf8')).toBe(`${head('example:first')}first build\n\n[timed out]\n`);
    expect(await buildDerivedImage({ ...opts, tag: 'example:second' })).toEqual({ ok: true });
    expect(readFileSync(logPath, 'utf8')).toBe(`${head('example:second')}second build\nsecond done\n`);
  });

  it.runIf(existsSync('/dev/full'))('a log that fails part-way does not fail the build, nor hold docker up', async () => {
    // Every write to the log is ENOSPC. docker prints more than a pipe holds:
    // were its output left unread, it would wait for ever.
    const bin = docker('i=1; while [ $i -le 5000 ]; do echo "a line of build output that is long enough to fill a pipe $i"; i=$((i+1)); done');
    mkdirSync(join(dir, 'data', 'derived-builds'), { recursive: true });
    symlinkSync('/dev/full', join(dir, 'data', 'derived-builds', 'media.log'));
    const seen: string[] = [];
    // The build's timers faked and never moved, as in the next test: a build that waited out the log's 10 s grace
    // for a log that had failed passed here too (HB-1631 review).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const building = outcome(buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: bin, dataDir: join(dir, 'data'), onLog: (s) => seen.push(s) }));
      expect(await until("the build's answer with no timer of its own moved", building)).toEqual({ value: { ok: true } });
    } finally { vi.useRealTimers(); }
    expect(seen.join('')).toMatch(/pipe 5000\n$/);
  });

  it.runIf(existsSync('/dev/full') && existsSync(sleep))('a log that fails before docker starts does not hold docker up either', async () => {
    // The base is read first: the log's first write has failed by the time
    // docker's output comes, and nothing was there yet to let it go.
    mkdirSync(join(dir, 'bin'), { recursive: true });
    const bin = join(dir, 'bin', 'docker');
    writeFileSync(bin, `#!/bin/sh\ncase "$1" in image) case "$5" in *-check:*) ;; *) ${sleep} 0.3;; esac;; esac\n${CHECKS}\ni=1; while [ $i -le 5000 ]; do echo "a line of build output that is long enough to fill a pipe $i"; i=$((i+1)); done\n`);
    chmodSync(bin, 0o755);
    mkdirSync(join(dir, 'data', 'derived-builds'), { recursive: true });
    symlinkSync('/dev/full', join(dir, 'data', 'derived-builds', 'media.log'));
    // Held up, docker never ends. The build's timers are faked and never moved, so neither its time limit nor the
    // log's 10 s grace can answer it: the answer is docker's end and the failed log's close, or none. A real time
    // limit of 20 s stood here, and a build that waited out the 10 s grace for a log that had failed passed it
    // (HB-1631 review).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const building = outcome(buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: bin, dataDir: join(dir, 'data') }));
      expect(await until("the build's answer with no timer of its own moved", building)).toEqual({ value: { ok: true } });
    } finally { vi.useRealTimers(); }
  });

  /** The build contexts a build left in the temp directory. */
  const contexts = (tmp: string) => (existsSync(tmp) ? readdirSync(tmp).filter((n) => n.startsWith('hatchabot-derive-media-')) : []);
  const withTmp = async (fn: (tmp: string) => Promise<void>) => {
    const tmp = join(dir, 'tmp');
    mkdirSync(tmp);
    const old = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try { await fn(tmp); } finally { if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old; }
  };

  it.runIf(existsSync(sleep) && existsSync(tool('mkfifo')))('a build whose log is not being written ends at its time limit all the same (review of HB-1026)', async () => {
    // The log is a pipe that is open and never read: once it is full, no
    // write to it finishes. The build waited for its log to close, for ever.
    // docker then hangs until the test lets it go: the answer must come from the time limit while docker and
    // the log's write both still hang, whatever the machine's load, where a wall-clock budget of 3 s stood for
    // "before docker ends" (HB-1631).
    const go = join(dir, 'go');
    const bin = docker(`i=1; while [ $i -le 3000 ]; do echo "a line of build output for a pipe nobody reads $i"; i=$((i+1)); done; ${hangUntil(go)}`);
    const logPath = join(dir, 'data', 'derived-builds', 'media.log');
    mkdirSync(join(dir, 'data', 'derived-builds'), { recursive: true });
    execFileSync(tool('mkfifo'), [logPath], dockerOptions());
    const reader = openSync(logPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try {
      const building = outcome(buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: bin, dataDir: join(dir, 'data'), timeoutMs: 500, logGraceMs: 300 }));
      expect(await until("the build's answer while docker and its log's write still hang", building)).toEqual({ value: { ok: false, error: 'Build timed out.' } });
    } finally {
      closeSync(reader); // the write still waiting on the pipe ends with it
      writeFileSync(go, '');
    }
  });

  // A log let go keeps its file open until the write in flight on it ends: test/buildLog.test.ts
  // (a pipe nobody reads no longer holds a write, HB-1289, so a write is held there by hand).

  it.runIf(existsSync(tool('cat')))('a derived build is labelled as one, and lays its base packages on before its lines (HB-0986)', async () => {
    const bin = docker(`printf '%s\\n' "$@" > ${shellWord(join(dir, 'args'))}; ${tool('cat')} "$8/Dockerfile" > ${shellWord(join(dir, 'Dockerfile'))}`);
    const opts = { name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: bin, dataDir: join(dir, 'data') };
    expect(await buildDerivedImage({ ...opts, basePackages: ['jq'] })).toEqual({ ok: true });
    // And stamped with what it is built from, its base and its lines (HB-1325 review).
    expect(readFileSync(join(dir, 'args'), 'utf8').split('\n').slice(0, 7)).toEqual(['build', '-t', 'hatchabot-runtime-check:derived-media', '--label', 'org.hatchabot.derived=media', '--label', `org.hatchabot.recipe=${recipeStamp('hatchabot-runtime:latest', 'RUN true', ['jq'])}`]);
    // The packages under the lines are in the stamp, whatever their order (HB-1325 review: Change base changes them).
    expect(recipeStamp('hatchabot-runtime:latest', 'RUN true', ['jq'])).not.toBe(recipeStamp('hatchabot-runtime:latest', 'RUN true'));
    expect(recipeStamp('hatchabot-runtime:latest', 'RUN true', ['jq', 'curl'])).toBe(recipeStamp('hatchabot-runtime:latest', 'RUN true', ['curl', 'jq', 'jq']));
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(renderDockerfile('hatchabot-runtime:latest', 'RUN true', ['jq']));
    // A record's base packages are package names, or nothing is built.
    rmSync(join(dir, 'args'));
    expect(await buildDerivedImage({ ...opts, basePackages: ['jq; curl example.invalid'] })).toEqual({ ok: false, error: 'Its base packages are not all package names.' });
    expect(existsSync(join(dir, 'args'))).toBe(false);
  });

  it.runIf(existsSync(tool('cat')))("a runner's relative TMPDIR still hands docker the build context's whole path (HB-1706)", async () => {
    // The runner's TMPDIR, relative to the checkout the worker runs in: a build context made under it was relative
    // too, and docker, run in the fixture folder, read no Dockerfile there. The fixture's own, absolute, comes first.
    // Its folder is a folder deeper than the checkout is: from there no path that climbs out of the checkout reaches
    // the root, where the climb would end, to name the same folder after all.
    const home = join(dir, ...process.cwd().split(sep).filter(Boolean).map(() => 'd'));
    mkdirSync(home, { recursive: true });
    const runners = join(dir, 'runner-tmp');
    mkdirSync(runners);
    vi.stubEnv('TMPDIR', relative(process.cwd(), runners));
    useDockerFixture(home);
    const bin = dockerShim(home, `${CHECKS}\n${tool('cat')} "$8/Dockerfile" > Dockerfile`);
    expect(await buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: bin, dataDir: join(dir, 'data') })).toEqual({ ok: true });
    expect(readFileSync(join(home, 'Dockerfile'), 'utf8')).toBe(renderDockerfile('hatchabot-runtime:latest', 'RUN true'));
  });

  it('a build that cannot start leaves no build context behind (review of HB-1026)', async () => {
    await withTmp(async (tmp) => {
      // Its logs' folder cannot be made: a file is in the way.
      mkdirSync(join(dir, 'data'));
      writeFileSync(join(dir, 'data', 'derived-builds'), 'not a folder\n');
      await expect(buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: docker('echo never'), dataDir: join(dir, 'data') })).rejects.toThrow();
      // A build context is removed after the build's outcome, not before.
      await until('the build context to be removed', () => !contexts(tmp).length);
      expect(contexts(tmp)).toEqual([]);
      // docker cannot be run at all: spawn throws rather than emitting an error.
      rmSync(join(dir, 'data', 'derived-builds'));
      const res = await buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: `${join(dir, 'bin', 'docker')}\0`, dataDir: join(dir, 'data') });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/^Could not run docker: /);
      // A build context is removed after the build's outcome, not before.
      await until('the build context to be removed', () => !contexts(tmp).length);
      expect(contexts(tmp)).toEqual([]);
      expect(readFileSync(join(dir, 'data', 'derived-builds', 'media.log'), 'utf8')).toMatch(/^# building hatchabot-runtime:derived-media\n# FROM hatchabot-runtime:latest\n\n\n\[spawn error\] /);
    });
  });

  it.runIf(existsSync(sleep))("the service stopping ends a derived build under way, with all it started (review of HB-1026)", async () => {
    // docker leads a process group of its own: a stop of the service (launchd,
    // a Ctrl-C) no longer reached it, and a Rebuild after the restart ran
    // beside the build left over.
    // A part it started would build on after 5 s, and leave a mark when done: once that part is gone, it was
    // ended if there is no mark, whatever the machine's load (HB-1631), where a wait of 1.5 s stood for "it
    // would have built on by now". docker writes its own pid once the part's is written, and outlasts the waits.
    const mark = join(dir, 'still-running'), pidFile = join(dir, 'pid'), partFile = join(dir, 'part-pid');
    docker(`( ${sleep} 5; echo "built on" > ${shellWord(mark)} ) & echo $! > ${shellWord(partFile)}; echo $$ > ${shellWord(pidFile)}; exec ${sleep} 30`);
    const store = new Store(new Database(':memory:'));
    const told: string[] = [];
    const images = createRuntimeImages({
      store, operations: quietOperations(store), providerFor: () => { throw new Error('no machine in this test'); }, defaultBase: 'hatchabot-runtime:latest', dataDir: join(dir, 'data'),
      notify: async (_owner, body) => { told.push(body); }, log: { info: () => {}, error: () => {} },
    });
    store.upsertDerivedImage({ name: 'media', tag: deriveTag('media'), base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: 'owner-a' });
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    images.kickImageBuild('media');
    const pid = await until('docker to start, and the part it starts', () => pidIn(pidFile));
    const part = pidIn(partFile);
    expect(alive(pid)).toBe(true);
    images.stop();
    await until('docker to be killed', () => !alive(pid));
    expect(alive(pid)).toBe(false);
    await until('the build to end', () => !images.isBuilding('media'));
    await until('the part docker started to be gone', () => processGone(part));
    expect(existsSync(mark)).toBe(false);
    // Nobody is told it failed, and the database is left alone: the start after marks it failed.
    expect(told).toEqual([]);
    expect(store.getDerivedImage('media')?.status).toBe('BUILDING');
  });

  it('a stop that comes while the build is being set up ends it before docker starts (review of HB-1026)', async () => {
    // The stop's listener was added only after the build context and the log
    // were made: a stop in that while was never heard, and docker ran on to
    // its time limit.
    const bin = docker('exit 0');
    const shim = watchShim(bin);
    const halt = new AbortController();
    const building = buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: bin, dataDir: join(dir, 'data'), signal: halt.signal });
    halt.abort(); // the build is making its context now
    expect(await building).toEqual({ ok: false, error: 'The build was stopped: the service stopped.' });
    expect(shim.launches).toBe(0);
    expect(readFileSync(join(dir, 'data', 'derived-builds', 'media.log'), 'utf8')).toBe(`${head('hatchabot-runtime:derived-media')}\n[stopped: the service stopped]\n`);
  });

  it.runIf(existsSync(sleep) && existsSync(tool('cat')))('a step that starts a session of its own is stopped with the build, and the build with it (HB-1506)', async () => {
    // docker notes its pid in a file it names as it is, in the fixture folder it runs in: a path put in its shell
    // source was read by the shell, `$HOME` or `$(…)` in a temp folder's name and all (HB-1706).
    const rootPid = join(dir, 'build-pid');
    const bin = docker(`echo $$ > build-pid; exec ${sleep} 30`);
    const shim = watchShim(bin);
    // The test owns the step's handle and stdin. Detached puts it outside docker's
    // process group, and closing the pipe lets it exit even if the build misses it.
    const step = spawn(tool('cat'), [], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    const closed = new Promise<void>(done => step.once('close', () => done()));
    const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
    const halt = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await once(step, 'spawn');
      const building = outcome(buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: bin, dataDir: join(dir, 'data'), timeoutMs: 1500, signal: halt.signal }));
      const root = await until('the fixture build to start', () => pidIn(rootPid));
      // The build's own handle, as its spawn gave it: the test sees it end.
      const child = shim.launched.find((l) => l.args[0] === 'build')!.child;
      expect(child.pid).toBe(root);
      vi.mocked(descendants).mockImplementation(pid =>
        pid === root && step.pid && step.exitCode === null && step.signalCode === null ? [step.pid] : []);
      await vi.advanceTimersByTimeAsync(1500);
      expect(await until("the build's answer once its time is up", building)).toEqual({ value: { ok: false, error: 'Build timed out.' } });
      await until('the separate-session step to exit on the build signal', () => step.signalCode);
      expect(step.signalCode).toBe('SIGKILL');
      // And docker itself: a stop that killed only the steps the table had below it left the build running (HB-1706).
      await until('the build to exit on the build signal', () => ended(child));
      expect(child.signalCode).toBe('SIGKILL');
    } finally {
      vi.mocked(descendants).mockReset();
      step.stdin.end();
      halt.abort();
      // Every docker the shim ran that still runs is ended through its own handle, never by a number another process
      // may have by now: a test that failed before it found the build leaves none of them running either.
      const left = shim.launched.map((l) => l.child).filter((c) => !ended(c));
      const gone = left.map((c) => new Promise((done) => { c.once('exit', done); c.once('error', done); }));
      for (const c of left) c.kill('SIGKILL');
      vi.useRealTimers();
      await closed;
      await Promise.all(gone);
    }
  });

  it.runIf(existsSync(sleep))('a build that ran out of time is stopped with all it started (review of HB-1026)', async () => {
    // A part of the build carries on after docker itself is killed (as
    // docker's build plugin did), and would have built on unseen.
    // Its time limit is a timer the test moves (setTimeout faked) once the part has started: at 300 ms of the wall
    // clock a loaded machine could end the build before docker had started it, and a mark not there after 1.5 s
    // then proved nothing (HB-1631). The part would build on after 5 s and leave a mark: once it is gone, it was
    // ended if there is no mark.
    const mark = join(dir, 'still-running'), partFile = join(dir, 'part-pid'), started = join(dir, 'started');
    const bin = docker(`( ${sleep} 5; echo "built on" > ${shellWord(mark)} ) & echo $! > ${shellWord(partFile)}; echo "started"; : > ${shellWord(started)}; exec ${sleep} 30`);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const building = outcome(buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: bin, dataDir: join(dir, 'data'), timeoutMs: 300 }));
      await until('docker to start its part', () => existsSync(started));
      const part = pidIn(partFile);
      expect(part).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(300);
      expect(await until("the build's answer once its time is up", building)).toEqual({ value: { ok: false, error: 'Build timed out.' } });
      await until('the part docker started to be gone', () => processGone(part));
      expect(existsSync(mark)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a derived build's image is used only if it runs as node, on its base (HB-1032)", () => {
  // Reading the lines as docker would took four rounds and still missed
  // shapes (`${X:-<<}"USER node"` expands to a heredoc that our own last
  // line closes; a FROM hidden in an escape): what the build made is looked
  // at instead.
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'hb-derive-user-'));
    useDockerFixture(dir);
  });
  afterEach(() => {
    // A made-up docker a build left running may still note its call as the folder goes: under
    // load that failed with ENOTEMPTY, so the removal tries again, as Node's rmSync can.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const TAG = 'hatchabot-runtime:derived-media', BUILT = 'hatchabot-runtime-check:derived-media', BASE = 'hatchabot-runtime:latest';
  const ID = LAYER('c'), LA = LAYER('a');
  const FMT = IMAGE_FACTS_FORMAT;
  /** A made-up docker that notes each command; what it says of the base, of what it built, and of the tag are the test's. No real docker runs. */
  const fake = (o: { build?: string; user?: string; layers?: string; labels?: string; baseLabels?: string; inspect?: string; base?: string; tag?: string; rmi?: string } = {}) => {
    const calls = join(dir, 'calls');
    const p = dockerShim(dir, `echo "$*" >> ${shellWord(calls)}
case "$1" in
  build) ${o.build ?? 'echo "built"'};;
  image) case "$5" in
      *-check:*) ${o.inspect ?? `echo '["${ID}",${o.user ?? '"node"'},${o.layers ?? `["${LA}","${ID}"]`},${o.labels ?? 'null'}]'`};;
      *) ${o.base ?? `echo '["${LA}","node",["${LA}"],${o.baseLabels ?? 'null'}]'`};;
    esac;;
  tag) ${o.tag ?? 'exit 0'};;
  rmi) ${o.rmi ?? 'exit 0'};;
esac`);
    const shim = watchShim(p);
    // The build context, a folder of the fixture's own TMPDIR, as one word: its path may hold a space (HB-1706).
    const context = ` ${join(dir, 'hatchabot-derive-media-')}`;
    const named = (l: string) => { const at = l.lastIndexOf(context); return at >= 0 && /^\w+$/.test(l.slice(at + context.length)) ? `${l.slice(0, at)} <context>` : l; };
    const read = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(named) : []);
    return {
      bin: p, shim,
      /** The commands asked so far. */
      now: read,
      /**
       * Every command, once each docker the build ran has ended: each wrote its line first. Not 2 s waited for an rmi, which a build that
       * never makes one sat through, and a loaded machine could outrun (HB-1631).
       */
      calls: async (lastCommand?: string) => {
        if (lastCommand) await asked(lastCommand);
        await until("every docker the build ran to have ended", () => shim.running.size === 0);
        return read();
      },
    };
  };
  const build = (bin: string, more: { timeoutMs?: number; signal?: AbortSignal; nameGraceMs?: number } = {}) =>
    buildDerivedImage({ name: 'media', base: BASE, dockerfile: 'RUN true', tag: TAG, docker: bin, dataDir: join(dir, 'data'), ...more });
  const log = () => readFileSync(join(dir, 'data', 'derived-builds', 'media.log'), 'utf8');
  // The recipe label written by the adapter on main for this base and Dockerfile.
  const recipeLabel = 'org.hatchabot.recipe=sha256:ec9b11fa0174d8a29e8c9bcb8ee786f88e6dae059f042b8f12dd94d8806b4406';
  const READ_BASE = `image inspect --format ${FMT} ${BASE}`, BUILD = `build -t ${BUILT} --label org.hatchabot.derived=media --label ${recipeLabel} <context>`, CHECK = `image inspect --format ${FMT} ${BUILT}`;

  it("builds to a name of its own, never listed or pinned, one per record's tag", () => {
    expect(checkTag(TAG)).toBe(BUILT);
    expect(checkTag('registry.example:5000/runtime:derived-x')).toBe('registry.example:5000/runtime-check:derived-x');
    expect(checkTag('registry.example:5000/runtime')).toBe('registry.example:5000/runtime-check');
  });

  it("an image that runs as node on its base takes the record's tag, by the id that was looked at, and the name it was built to goes", async () => {
    const d = fake();
    expect(await build(d.bin)).toEqual({ ok: true });
    expect(await d.calls('rmi')).toEqual([READ_BASE, BUILD, CHECK, `tag ${ID} ${TAG}`, `rmi ${BUILT}`]);
    expect(d.shim.launched.map(call => call.args)).toEqual([
      ['image', 'inspect', '--format', FMT, BASE],
      ['build', '-t', BUILT, '--label', 'org.hatchabot.derived=media', '--label',
        recipeLabel, expect.stringContaining(join(dir, 'hatchabot-derive-media-'))],
      ['image', 'inspect', '--format', FMT, BUILT],
      ['tag', ID, TAG],
      ['rmi', BUILT],
    ]);
    expect(log()).toBe(`# building ${TAG}\n# FROM ${BASE}\n\nbuilt\n`);
  });

  it.each([['""', 'root'], ['"root"', 'root'], ['"0:0"', 'root'], ['"app"', '"app"']])("an image that runs as %s is not used, and the record's tag is left on the image it had", async (user, who) => {
    const d = fake({ user });
    const error = `The built image would run as ${who}, not node: a line in it hides the USER node Hatchabot adds at the end (a heredoc that runs to the end, for example). Change the lines and Rebuild.`;
    expect(await build(d.bin)).toEqual({ ok: false, error });
    expect(await d.calls()).toEqual([READ_BASE, BUILD, CHECK, `rmi ${BUILT}`]);
    expect((await d.calls()).some((c) => c.includes(TAG))).toBe(false);
    expect(log()).toBe(`# building ${TAG}\n# FROM ${BASE}\n\nbuilt\n\n[${error}]\n`);
  });

  it.each([
    ['another image under it', `["${LAYER('9')}","${ID}"]`],
    ['only some of it', `["${ID}"]`],
    ['its base\'s layers after others', `["${LAYER('9')}","${LA}","${ID}"]`],
  ])("an image not built on its base (%s) is not used: a FROM hidden in the lines", async (_what, layers) => {
    const d = fake({ layers });
    const error = `The built image is not built on ${BASE}: a line in it starts another image (a FROM hidden in a heredoc or an escape). Change the lines and Rebuild.`;
    expect(await build(d.bin)).toEqual({ ok: false, error });
    expect(await d.calls()).toEqual([READ_BASE, BUILD, CHECK, `rmi ${BUILT}`]);
  });

  const BASE_LABELS = '{"org.hatchabot.build-inputs":"v1;openclaw=2026.9.8","org.agentclaw.openclaw-version":"2026.9.8","maintainer":"x"}';
  it.each([
    ['one of its base\'s, changed', '{"org.hatchabot.build-inputs":"v1;openclaw=2026.10.1","org.agentclaw.openclaw-version":"2026.9.8","org.hatchabot.derived":"media"}', 'org.hatchabot.build-inputs'],
    ['one its base does not have', '{"org.hatchabot.build-inputs":"v1;openclaw=2026.9.8","org.agentclaw.openclaw-version":"2026.9.8","org.hatchabot.extra-packages":"jq"}', 'org.hatchabot.extra-packages'],
    ['one of the old name, changed', '{"org.hatchabot.build-inputs":"v1;openclaw=2026.9.8","org.agentclaw.openclaw-version":"2026.10.1"}', 'org.agentclaw.openclaw-version'],
    ['one in capitals', '{"org.hatchabot.build-inputs":"v1;openclaw=2026.9.8","org.agentclaw.openclaw-version":"2026.9.8","ORG.HATCHABOT.BUILD-INPUTS":"x"}', 'ORG.HATCHABOT.BUILD-INPUTS'],
    ["one its agents' containers carry", '{"org.hatchabot.build-inputs":"v1;openclaw=2026.9.8","org.agentclaw.openclaw-version":"2026.9.8","hatchabot.console-port":"18789"}', 'hatchabot.console-port'],
    ["one its agents' containers carry, under a key not shown as it is", '{"org.hatchabot.build-inputs":"v1;openclaw=2026.9.8","org.agentclaw.openclaw-version":"2026.9.8","hatchabot.console port":"18789"}', 'hatchabot.…'],
    ['one of the old name, under a key not shown as it is', '{"org.hatchabot.build-inputs":"v1;openclaw=2026.9.8","org.agentclaw.openclaw-version":"2026.9.8","org.agentclaw.a b":"1"}', 'org.agentclaw.…'],
  ])("an image a line set one of Hatchabot's own labels in (%s) is not used (HB-0986 review)", async (_what, labels, key) => {
    const d = fake({ labels, baseLabels: BASE_LABELS });
    const error = `The built image sets Hatchabot's own label ${key}: a line in it hides a LABEL (in a heredoc or an escape). Change the lines and Rebuild.`;
    expect(await build(d.bin)).toEqual({ ok: false, error });
    expect(await d.calls()).toEqual([READ_BASE, BUILD, CHECK, `rmi ${BUILT}`]);
  });

  it("the owner's own labels, the base's, and the one Hatchabot sets on the build leave it used (HB-0986 review)", async () => {
    const d = fake({ labels: '{"org.hatchabot.build-inputs":"v1;openclaw=2026.9.8","org.agentclaw.openclaw-version":"2026.9.8","maintainer":"y","org.example.version":"5","org.example.hatchabot.kind":"media","org.hatchabot.derived":"media"}', baseLabels: BASE_LABELS });
    expect(await build(d.bin)).toEqual({ ok: true });
  });

  // A USER in a heredoc's text passes the lines' check (HB-1032). Whatever
  // docker makes of it, the image built must still run as node.
  it("a USER in a heredoc's text passes the lines' check, and an image built that runs as root is not used", async () => {
    const dockerfile = 'RUN cat <<EOF\nUSER root\nEOF';
    expect(dockerfileProblem(dockerfile)).toBeNull();
    const d = fake({ user: '"root"' });
    expect(await buildDerivedImage({ name: 'media', base: BASE, dockerfile, tag: TAG, docker: d.bin, dataDir: join(dir, 'data') })).toEqual({ ok: false, error: 'The built image would run as root, not node: a line in it hides the USER node Hatchabot adds at the end (a heredoc that runs to the end, for example). Change the lines and Rebuild.' });
    const calls = await d.calls();
    expect(calls.filter((c) => c.startsWith('tag ') || c.includes(` ${TAG}`))).toEqual([]);
    expect(calls.at(-1)).toBe(`rmi ${BUILT}`);
  });

  // A heredoc a variable might open (`${X:-<<}"USER node"`, named `USER
  // node` and closed by Hatchabot's own last line, were the default filled
  // in: HB-1284) passes the lines' check: BuildKit fills in no variable where
  // it looks for heredocs (SkipUnsetEnv). Were one ever read so, the image
  // built would run as root, and is not used.
  it('a heredoc a variable might open passes the lines\' check, and an image built that runs as root is not used', async () => {
    const dockerfile = 'RUN echo hi\nRUN ${X:-<<}"USER node"';
    expect(dockerfileProblem(dockerfile)).toBeNull();
    const d = fake({ user: '"root"' });
    expect(await buildDerivedImage({ name: 'media', base: BASE, dockerfile, tag: TAG, docker: d.bin, dataDir: join(dir, 'data') })).toEqual({ ok: false, error: 'The built image would run as root, not node: a line in it hides the USER node Hatchabot adds at the end (a heredoc that runs to the end, for example). Change the lines and Rebuild.' });
    const calls = await d.calls();
    expect(calls.filter((c) => c.startsWith('tag ') || c.includes(` ${TAG}`))).toEqual([]);
    expect(calls.at(-1)).toBe(`rmi ${BUILT}`);
  });

  // A FROM there is refused before anything is built: `FROM … AS stage`
  // starts a stage on any image, and its ONBUILD lines run in the build,
  // with flags nothing here reads, before the image built can be looked at
  // (review of HB-1032).
  it.each([
    'RUN echo a<<EOF\nFROM other.example/fixture AS \\\nEOF\nRUN true',
    'RUN echo a<<EOF\nFROM registry.example/onbuild-fixture AS stage\nFROM hatchabot-runtime:latest\nCOPY --from=stage / /opt/x\nRUN cat <<"EOF"\nEOF',
  ])("a FROM that the lines' reading would take for a heredoc's text is refused, and nothing is built: %j", async (dockerfile) => {
    const error = 'A derived image cannot contain its own FROM — the base field sets it.';
    expect(dockerfileProblem(dockerfile)).toBe(error);
    const d = fake();
    expect(await buildDerivedImage({ name: 'media', base: BASE, dockerfile, tag: TAG, docker: d.bin, dataDir: join(dir, 'data') })).toEqual({ ok: false, error });
    expect(await d.calls()).toEqual([]);
  });

  it('the base as it was read before the build is the one it must be built on: a base moved meanwhile is refused, never taken', async () => {
    // :latest promoted while the build ran: the image is built on the new one.
    const d = fake({ layers: `["${LAYER('d')}","${ID}"]` });
    expect((await build(d.bin)).error).toMatch(/^The built image is not built on hatchabot-runtime:latest: /);
  });

  it.each([
    ['docker cannot say', 'echo "Error: No such image" >&2; exit 1', /could not be checked, so it is not used: Error: No such image\. Rebuild to try again\.$/],
    ['its answer is not what was asked', "echo 'node'", /could not be checked, so it is not used: docker image inspect answered "node"\. Rebuild/],
    ['its answer is no user at all', `echo '["${ID}",null,["${LA}"],null]'`, /could not be checked/],
  ])('an image not seen to run as node is not used: %s', async (_what, inspect, error) => {
    const d = fake({ inspect });
    const res = await build(d.bin);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(error);
    const calls = await d.calls();
    expect(calls.filter((c) => c.startsWith('tag '))).toEqual([]);
    expect(calls.at(-1)).toBe(`rmi ${BUILT}`);
  });

  it('a base that cannot be read builds nothing', async () => {
    const d = fake({ base: 'echo "Cannot connect to the Docker daemon" >&2; exit 1' });
    expect(await build(d.bin)).toEqual({ ok: false, error: `The base ${BASE} could not be read, so nothing was built: Cannot connect to the Docker daemon. Rebuild to try again.` });
    const calls = await d.calls();
    expect(calls).toEqual([READ_BASE]);
  });

  it("a tag that fails leaves the record's tag as it was, and the build's name goes", async () => {
    const d = fake({ tag: 'echo "Error: no space left on device" >&2; exit 1' });
    expect(await build(d.bin)).toEqual({ ok: false, error: `The built image could not be named ${TAG}: Error: no space left on device.` });
    expect((await d.calls()).at(-1)).toBe(`rmi ${BUILT}`);
  });

  it.runIf(existsSync(tool('sleep')))("the check is under the build's time limit, and stopped with all it started", async () => {
    // The check hangs until the test lets it go, and the time limit is a timer the test moves (setTimeout faked)
    // once the check has begun: at 500 ms of the wall clock a loaded machine could end the build before the check
    // began, and 3 s of it stood for "before the check ends" (HB-1631).
    const go = join(dir, 'go');
    const d = fake({ inspect: hangUntil(go) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const building = outcome(build(d.bin, { timeoutMs: 500 }));
      await until('the check of the built image to begin', () => d.now().includes(CHECK));
      await vi.advanceTimersByTimeAsync(500);
      expect(await until("the build's answer once its time is up, the check still hanging", building)).toEqual({ value: { ok: false, error: 'Build timed out.' } });
      await until('the check to be killed with the build', () => d.shim.running.size === 0);
    } finally {
      vi.useRealTimers();
      writeFileSync(go, '');
    }
    expect(readFileSync(join(dir, 'calls'), 'utf8')).not.toMatch(/^tag /m);
  });

  it('a Rebuild whose image runs as root fails, and its owner is told why', async () => {
    const d = fake({ user: '""' });
    const store = new Store(new Database(':memory:'));
    const told: string[] = [];
    const images = createRuntimeImages({
      store, operations: quietOperations(store), providerFor: () => { throw new Error('no machine in this test'); }, defaultBase: BASE, dataDir: join(dir, 'data'),
      notify: async (_owner, body) => { told.push(body); }, log: { info: () => {}, error: () => {} },
    });
    store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN true', createdBy: 'owner-a' });
    store.setDerivedImageStatus('media', 'READY');
    images.kickImageBuild('media');
    await until('the build to end', () => !images.isBuilding('media'));
    expect(store.getDerivedImage('media')).toMatchObject({ status: 'FAILED' });
    expect(JSON.stringify(store.getDerivedImage('media'))).toContain('would run as root, not node');
    // Said as the reason, not quoted as docker's output: docker built it without a word of complaint.
    expect(told).toEqual(['The derived image "media" FAILED to build: The built image would run as root, not node: a line in it hides the USER node Hatchabot adds at the end (a heredoc that runs to the end, for example). Change the lines and Rebuild.']);
    const calls = await d.calls();
    expect(calls.some((c) => c.includes(TAG))).toBe(false);
    // Run by name (`docker` on the fixture's PATH), each was seen at its launch and waited for: the observer once
    // counted only the shim's full path, and calls() then waited for none of them (HB-1706).
    expect(d.shim.launches).toBe(calls.length);
    expect(d.shim.launched.map((l) => l.args[0])).toEqual(calls.map((c) => c.split(' ')[0]));
  });

  /** Until the made-up docker has been asked to `what` (a command's first word). */
  const asked = (what: string) => until(`docker to be asked to ${what}`, () => existsSync(join(dir, 'calls')) && readFileSync(join(dir, 'calls'), 'utf8').split('\n').some((c) => c.startsWith(`${what} `)));
  const sleep = tool('sleep');

  it.runIf(existsSync(sleep))('a stop while a checked image is being named lets that end, and the build is told as it is (review of e6a219f4)', async () => {
    // Killed while naming it, the tag might have moved or not, and the build
    // was told stopped with the checked image under the tag.
    // The naming hangs until the test lets it go, just after the stop: a stop that killed it would have done so
    // by then, whatever the machine's load (HB-1631).
    const go = join(dir, 'go');
    const d = fake({ tag: hangUntil(go) });
    const stop = new AbortController();
    const building = build(d.bin, { signal: stop.signal });
    await asked('tag');
    stop.abort();
    writeFileSync(go, '');
    expect(await building).toEqual({ ok: true });
    expect((await d.calls('rmi')).slice(-2)).toEqual([`tag ${ID} ${TAG}`, `rmi ${BUILT}`]);
  });

  it.runIf(existsSync(sleep))('a time limit that comes while a checked image is being named lets that end too', async () => {
    // The limit is a timer the test moves (setTimeout faked) once the naming has begun, and the naming ends when
    // the test lets it go: 1 s of the wall clock could pass on a loaded machine before the naming began (HB-1631).
    const go = join(dir, 'go');
    const d = fake({ tag: hangUntil(go) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const building = outcome(build(d.bin, { timeoutMs: 1000 }));
      await asked('tag');
      await vi.advanceTimersByTimeAsync(1000);
      writeFileSync(go, '');
      expect(await until("the build's answer once the naming has ended", building)).toEqual({ value: { ok: true } });
    } finally {
      vi.useRealTimers();
      writeFileSync(go, '');
    }
    expect(await d.calls('rmi')).toContain(`tag ${ID} ${TAG}`);
  });

  it.runIf(existsSync(sleep))('a naming that does not end is ended after its grace, with all it started', async () => {
    // It never ends unless the grace ends it (a minute at most, so none outlives a failed test): an answer that
    // waited for it never comes, where 3 s of the wall clock stood for "before the naming ends" (HB-1631). The
    // grace is a timer the test moves (setTimeout faked): nothing at 299 ms of its 300, the answer at 300. A wait on
    // the wall clock alone also passed a grace of the default 10 s, the one asked for ignored (HB-1631 review).
    const go = join(dir, 'go');
    const d = fake({ tag: hangUntil(go) });
    const stop = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const building = outcome(build(d.bin, { signal: stop.signal, nameGraceMs: 300 }));
      await asked('tag');
      stop.abort();
      await vi.advanceTimersByTimeAsync(299);
      expect(building(), 'the answer came before the naming\'s grace had ended').toBeUndefined();
      expect([...d.shim.running.values()].map((args) => args[0]), 'the naming was ended before its grace had').toContain('tag');
      await vi.advanceTimersByTimeAsync(1);
      expect(await until('the answer once the grace has ended the naming', building)).toEqual({ value: { ok: false, error: 'The build was stopped: the service stopped.' } });
      await until('the naming to be killed with the build', () => d.shim.running.size === 0);
    } finally {
      vi.useRealTimers();
      writeFileSync(go, '');
    }
  });

  it.each(['finish', 'stop'] as const)('keeps a named image successful and its turn held through cleanup: %s (HB-1321)', async how => {
    const go = join(dir, 'go');
    const d = fake({ rmi: hangUntil(go) + '; exit 1' });
    const stop = new AbortController();
    const onOutcome = vi.fn();
    const building = outcome(buildDerivedImage({ name: 'media', base: BASE, dockerfile: 'RUN true',
      tag: TAG, docker: d.bin, dataDir: join(dir, 'data'), signal: stop.signal, onOutcome }));
    try {
      await asked('rmi');
      expect(onOutcome.mock.calls).toEqual([[{ ok: true }]]);
      expect(building()).toBeUndefined();
      if (how === 'stop') stop.abort();
      else writeFileSync(go, '');
      expect(await until('the named build to finish cleanup', building)).toEqual({ value: { ok: true } });
      expect([...d.shim.running.values()].map(args => args[0])).not.toContain('rmi');
      expect(onOutcome.mock.calls).toEqual([[{ ok: true }]]);
    } finally { writeFileSync(go, ''); }
  });

  it.runIf(existsSync(sleep))('the service stopping after the image took its tag leaves its record READY, not failed at the next start', async () => {
    // The naming ends when the test lets it go, just after the stop (HB-1631).
    const go = join(dir, 'go');
    const d = fake({ tag: hangUntil(go) });
    const store = new Store(new Database(':memory:'));
    const images = createRuntimeImages({
      store, operations: quietOperations(store), providerFor: () => { throw new Error('no machine in this test'); }, defaultBase: BASE, dataDir: join(dir, 'data'),
      notify: async () => {}, log: { info: () => {}, error: () => {} },
    });
    store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN true', createdBy: 'owner-a' });
    images.kickImageBuild('media');
    await asked('tag');
    images.stop();
    writeFileSync(go, '');
    await until('the build to end', () => !images.isBuilding('media'));
    expect(store.getDerivedImage('media')?.status).toBe('READY');
    expect(await d.calls('rmi')).toContain(`tag ${ID} ${TAG}`);
  });

  it('a build started after a stop is not stopped with the ones before it (HB-1622 review)', async () => {
    const store = new Store(new Database(':memory:'));
    const told: string[] = [];
    const stoppedWhenAsked: boolean[] = [];
    const images = createRuntimeImages({
      store, operations: quietOperations(store), providerFor: () => { throw new Error('no machine in this test'); }, defaultBase: BASE, dataDir: join(dir, 'data'),
      notify: async (_owner, body) => { told.push(body); }, log: { info: () => {}, error: () => {} },
      buildImage: async (opts) => { stoppedWhenAsked.push(!!opts.signal?.aborted); return { ok: true }; },
    });
    store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN true', createdBy: 'owner-a' });
    images.stop();
    images.kickImageBuild('media');
    await until('the build to end', () => !images.isBuilding('media'));
    expect(stoppedWhenAsked).toEqual([false]);
    expect(store.getDerivedImage('media')?.status).toBe('READY');
    expect(told).toEqual([expect.stringMatching(/^The derived image "media" \(.+\) finished building\./)]);
  });

  it("a build docker fails is told with docker's last output, quoted as that", async () => {
    fake({ build: 'echo "E: Unable to locate package ffmpeg-full"; exit 100' });
    const store = new Store(new Database(':memory:'));
    const told: string[] = [];
    const images = createRuntimeImages({
      store, operations: quietOperations(store), providerFor: () => { throw new Error('no machine in this test'); }, defaultBase: BASE, dataDir: join(dir, 'data'),
      notify: async (_owner, body) => { told.push(body); }, log: { info: () => {}, error: () => {} },
    });
    store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN true', createdBy: 'owner-a' });
    images.kickImageBuild('media');
    await until('the build to end', () => !images.isBuilding('media'));
    expect(told).toEqual(['The derived image "media" FAILED to build. Its last output: "E: Unable to locate package ffmpeg-full"']);
    expect(await build(join(dir, 'bin', 'docker'))).toEqual({ ok: false, error: 'E: Unable to locate package ffmpeg-full', fromDocker: true });
  });
});

describe('build logs are capped, and a few kept (HB-1190)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(resolve(tmpdir(), 'hb-build-logs-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const small = { cap: 2000, head: 200, keep: 600, kept: 3 };
  const write = async (path: string, chunks: string[], limits = small) => {
    const log = openBuildLog(path, limits);
    const closed = new Promise((r) => log.once('close', r));
    for (const c of chunks) if (!log.write(c)) await new Promise((r) => log.once('drain', r));
    log.end();
    await closed;
  };

  it('a log past its cap keeps its first lines, its last ones, and says how much is left out between', async () => {
    const p = join(dir, 'x.log');
    for (const count of [100, 2000]) {
      const lines = Array.from({ length: count }, (_, i) => `line ${i + 1} of the build\n`);
      await write(p, lines);
      const all = lines.join('');
      const log = readFileSync(p, 'utf8');
      expect(log.length, `${count}`).toBeLessThanOrEqual(small.cap);
      const m = /^([^]*?)\n\[\.\.\. (\d+) bytes of output left out here: [^\n]*\]\n\n([^]*)$/.exec(log)!;
      expect(m, log).toBeTruthy();
      const [, first, left, last] = m;
      // Whole lines: the first ones, up to `head` bytes, and the last ones, `keep` bytes or so.
      expect(first).toMatch(/\n$/);
      expect(all.startsWith(first!)).toBe(true);
      expect(first!.length).toBeLessThanOrEqual(small.head);
      expect(first!.length).toBeGreaterThan(small.head - 30);
      expect(all.endsWith(`\n${last}`)).toBe(true);
      expect(last!.length).toBeGreaterThan(small.keep - 30);
      expect(Number(left)).toBe(all.length - first!.length - last!.length);
    }
    // Output in many small pieces (a progress line at a time) ends the same way.
    const text = Array.from({ length: 1500 }, (_, i) => `step ${i + 1}\n`).join('');
    await write(p, text.match(/[^]{1,3}/g)!, { cap: 6000, head: 100, keep: 2500, kept: 3 });
    const log = readFileSync(p, 'utf8');
    expect(log.length).toBeLessThanOrEqual(6000);
    expect(log).toMatch(/^step 1\n[^]*\n\[\.\.\. \d+ bytes of output left out here[^]*\nstep 1500\n$/);
    expect(text.endsWith(log.slice(log.lastIndexOf(']\n\n') + 3))).toBe(true);
    // A log that stays under its cap is as it came.
    await write(p, ['a short build\n', 'done\n']);
    expect(readFileSync(p, 'utf8')).toBe('a short build\ndone\n');
  });

  it('a log whose first lines have no line end is cut on a whole character (review of HB-1190)', async () => {
    // Its first `head` bytes end inside a three-byte character: the log kept
    // two bytes of it, and showed a broken character where they stop.
    const p = join(dir, 'x.log');
    const lines = ['€'.repeat(400) + '\n', ...Array.from({ length: 200 }, (_, i) => `line ${i + 1} of the build\n`)];
    await write(p, lines);
    const bytes = readFileSync(p);
    const log = bytes.toString('utf8');
    expect(Buffer.from(log, 'utf8').equals(bytes)).toBe(true); // nothing in it is a broken character
    const m = /^(€*)\n\[\.\.\. (\d+) bytes of output left out here: [^\n]*\]\n\n([^]*)$/.exec(log)!;
    expect(m, log).toBeTruthy();
    expect(m[1]).toBe('€'.repeat(66)); // 198 of the first 200 bytes
    const all = Buffer.from(lines.join(''));
    expect(Number(m[2])).toBe(all.length - 198 - Buffer.byteLength(m[3]!));
    expect(lines.join('').endsWith(m[3]!)).toBe(true);
  });

  it('a build printing a few bytes at a time holds a bounded number of pieces of its output (review of HB-1190)', async () => {
    const p = join(dir, 'x.log');
    const log = openBuildLog(p, { cap: 20_000, head: 100, keep: 8192, kept: 3 });
    const held = () => (log as unknown as { heldPieces: number }).heldPieces;
    const closed = new Promise((r) => log.once('close', r));
    const chunks = Array.from({ length: 12_000 }, (_, i) => `${i % 10}${i % 7}\n`);
    // Counted as each chunk is written.
    let most = 0;
    for (const c of chunks) log.write(c, () => { most = Math.max(most, held()); });
    log.end();
    await closed;
    // A piece per chunk was about 2,700 of them (8192 / 3); joined, never more than 1,000 and a few.
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThan(1100);
    // And the log's end is as it came, the chunks not yet joined with it.
    const text = chunks.join('');
    const out = readFileSync(p, 'utf8');
    expect(out.length).toBeLessThanOrEqual(20_000);
    const tail = out.slice(out.lastIndexOf(']\n\n') + 3);
    expect(tail.length).toBeGreaterThan(8192 - 30);
    expect(text.endsWith(tail)).toBe(true);
  });

  it("each build moves the one before aside, and an image's oldest log goes", async () => {
    const p = join(dir, 'media.log');
    for (const n of [1, 2, 3, 4]) await write(p, [`build ${n}\n`]);
    expect(readFileSync(p, 'utf8')).toBe('build 4\n');
    expect(readFileSync(`${p}.1`, 'utf8')).toBe('build 3\n');
    expect(readFileSync(`${p}.2`, 'utf8')).toBe('build 2\n');
    expect(existsSync(`${p}.3`)).toBe(false);
  });

  it.runIf(existsSync(tool('yes')) && existsSync(tool('head')))('a derived build that prints more than its cap leaves a log under it, with its last lines', async () => {
    useDockerFixture(dir); // its bin folder made
    writeFileSync(join(dir, 'bin', 'docker'), `#!/bin/sh\n${CHECKS}\n${tool('yes')} "#7 3.21 Unpacking a package of the build" | ${tool('head')} -n 150000\necho "Successfully tagged"\n`);
    chmodSync(join(dir, 'bin', 'docker'), 0o755);
    const res = await buildDerivedImage({ name: 'media', base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', docker: join(dir, 'bin', 'docker'), dataDir: join(dir, 'data') });
    expect(res).toEqual({ ok: true });
    const p = join(dir, 'data', 'derived-builds', 'media.log');
    expect(statSync(p).size).toBeLessThanOrEqual(4 * 2 ** 20); // BUILD_LOG.cap
    const log = readFileSync(p, 'utf8');
    expect(log).toMatch(/^# building hatchabot-runtime:derived-media\n# FROM hatchabot-runtime:latest\n\n#7 3\.21 Unpacking/);
    expect(log).toMatch(/Unpacking a package of the build\nSuccessfully tagged\n$/);
  }, 20_000);

  it("deleting a derived image deletes its build logs", async () => {
    const was = process.env.HATCHABOT_DB;
    process.env.HATCHABOT_DB = join(dir, 'hatchabot.sqlite');
    try {
      const { store, f } = await world();
      store.upsertDerivedImage({ name: 'media', tag: deriveTag('media'), base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: OWNER });
      store.setDerivedImageStatus('media', 'READY');
      mkdirSync(join(dir, 'derived-builds'));
      const logs = ['media.log', 'media.log.1', 'media.log.2'].map((n) => join(dir, 'derived-builds', n));
      for (const p of [...logs, join(dir, 'derived-builds', 'other.log')]) writeFileSync(p, 'made-up build output\n');
      expect((await f.inject({ method: 'DELETE', url: '/v1/images/media', headers: H(OWNER) })).statusCode).toBe(200);
      expect(logs.filter((p) => existsSync(p))).toEqual([]);
      expect(existsSync(join(dir, 'derived-builds', 'other.log'))).toBe(true);
      await f.close();
    } finally {
      if (was === undefined) delete process.env.HATCHABOT_DB; else process.env.HATCHABOT_DB = was;
    }
  });
});

describe('a build log is read from its end (HB-0884)', () => {
  it('readLogTail gives what the whole read gave, for any mix of characters and any window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-log-tail-'));
    try {
      const p = join(dir, 'x.log');
      for (const text of ['', 'ab', 'é'.repeat(100), `step 1\n${'a😀é\n'.repeat(5000)}done ✓`, 'x'.repeat(70_000)]) {
        writeFileSync(p, text);
        for (const chars of [1, 5, 6, 7, 16_000]) expect(await readLogTail(p, chars), `${text.length}/${chars}`).toBe(text.slice(-chars));
      }
      await expect(readLogTail(join(dir, 'none.log'), 10)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a log larger than a whole read can take still shows its end, for the base build and a derived image', async (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-log-big-'));
    const was = process.env.HATCHABOT_DB;
    process.env.HATCHABOT_DB = join(dir, 'hatchabot.sqlite');
    try {
      mkdirSync(join(dir, 'derived-builds'));
      // 3 GiB of nothing (sparse: no disk is used), then the build's last lines.
      // Read whole, it is past what one read may hold, and every poll paid for all of it.
      const big = (name: string, last: string) => {
        const fd = openSync(join(dir, 'derived-builds', `${name}.log`), 'w');
        try { writeSync(fd, last, 3 * 2 ** 30); } finally { closeSync(fd); }
        return statSync(join(dir, 'derived-builds', `${name}.log`));
      };
      if (big('_base', '#12 DONE 4.2s\nBuilt the image\n').blocks * 512 > 64 * 2 ** 20) ctx.skip(); // a filesystem with no sparse files
      big('media', 'Step 3/3 : USER node\nSuccessfully tagged\n');
      const { store, f } = await world();
      store.upsertDerivedImage({ name: 'media', tag: deriveTag('media'), base: 'hatchabot-runtime:latest', dockerfile: 'RUN true', createdBy: OWNER });
      store.setDerivedImageStatus('media', 'READY');
      const base = await f.inject({ method: 'GET', url: '/v1/runtime/build', headers: H(OWNER) });
      expect(base.statusCode).toBe(200);
      expect(base.json().log).toMatch(/Built the image\n$/);
      expect(base.json().log.length).toBe(16_000);
      const derived = await f.inject({ method: 'GET', url: '/v1/images/media/log', headers: H(OWNER) });
      expect(derived.statusCode, derived.body).toBe(200);
      expect(derived.json().log).toMatch(/Successfully tagged\n$/);
      expect(derived.json().log.length).toBe(20_000);
      await f.close();
    } finally {
      if (was === undefined) delete process.env.HATCHABOT_DB; else process.env.HATCHABOT_DB = was;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dockerfileProblem', () => {
  it('rejects escapes from the thin-layer contract', () => {
    expect(dockerfileProblem('RUN apt-get install -y poppler-utils')).toBeNull();
    expect(dockerfileProblem('RUN true\nFROM ubuntu')).toMatch(/FROM/);
    expect(dockerfileProblem('RUN --mount=type=bind,from=other cat /x')).toMatch(/mount/);
    expect(dockerfileProblem('RUN --network=host curl x')).toMatch(/network/);
    expect(dockerfileProblem('USER root')).toMatch(/USER/);
  });
});

describe('derived image lines (night review)', () => {
  it('a keyword split across a line continuation is still refused, as BuildKit joins it', async () => {
    const { dockerfileProblem } = await import('../src/orchestrator/machines/derivedImage.js');
    expect(dockerfileProblem('RUN --net\\\nwork=host curl http://127.0.0.1:11434/')).toMatch(/--network/);
    expect(dockerfileProblem('FR\\\nOM alpine')).toMatch(/FROM/);
    expect(dockerfileProblem('RUN --mo\\\nunt=type=bind,source=/,target=/h cat /h/x')).toMatch(/--mount/);
    expect(dockerfileProblem('US\\\nER root')).toMatch(/USER/);
    expect(dockerfileProblem('RUN --net\\\n\nwork=host true')).toMatch(/--network/);
    expect(dockerfileProblem('# escape=`\nRUN true')).toMatch(/directive/);
    expect(dockerfileProblem('RUN apt-get update && \\\n    apt-get install -y ffmpeg')).toBeNull();
  });
});
