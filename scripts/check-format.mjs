// The format check (npm run check:format; house standards rule `gate`): what every text file git tracks here keeps
// to, whatever its language. Lines end in LF, with no space or tab before it; a file ends in one line break; no byte
// order mark, and no merge's conflict marker; code is indented with spaces. It names file and line and changes nothing.
//
// Not a formatter: the code is laid out by hand, and one that prints it anew would rewrite 1,338 of the 1,464 code
// files at a line width of 320, and 1,418 at 100 (Biome 2, measured 2026-12-31; HB-2245).
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CODE = /\.(?:ts|js|mjs|cjs|json|ya?ml|toml|html|css|py)$/;

// Text that is someone else's, kept as they wrote it.
const NOT_OURS = /^docs\/deck\/fonts\//;

/** What is wrong with one file's text, each as `line: what`. */
export function formatProblems(path, text) {
  const out = [];
  if (text.startsWith('\uFEFF')) out.push('1: starts with a byte order mark');
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const at = `${i + 1}: `;
    if (line.includes('\r')) out.push(`${at}has a carriage return`);
    else if (/[ \t]$/.test(line)) out.push(`${at}ends in a space or a tab`);
    if (/^(?:<{7}|>{7})(?: |$)/.test(line)) out.push(`${at}is a merge's conflict marker`);
    if (CODE.test(path) && /^ *\t/.test(line)) out.push(`${at}is indented with a tab`);
  });
  if (text && lines.at(-1) !== '') out.push(`${lines.length}: does not end in a line break`);
  else if (text.endsWith('\n\n')) out.push(`${lines.length - 1}: is an empty line at the end of the file`);
  return out;
}

/** Every problem in the files git tracks in `root`, each as `path:line: what`. */
export function checkFormat(root) {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
  let checked = 0;
  const problems = files.flatMap((path) => {
    const at = `${root}/${path}`;
    // Deleted and not committed yet, a link (its text is elsewhere), or a picture.
    if (NOT_OURS.test(path) || !lstatSync(at, { throwIfNoEntry: false })?.isFile()) return [];
    const bytes = readFileSync(at);
    if (bytes.includes(0)) return [];
    checked++;
    return formatProblems(path, bytes.toString('utf8')).map((p) => `${path}:${p}`);
  });
  return { checked, problems };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checked, problems } = checkFormat(process.cwd());
  for (const p of problems) console.error(`✗ ${p}`);
  if (problems.length) process.exitCode = 1;
  else console.log(`✓ the format of ${checked} files`);
}
