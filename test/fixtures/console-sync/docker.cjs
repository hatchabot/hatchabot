// A Docker executable for the LocalDockerProvider fixture. Map the image paths
// into its private HOME and feed the production shell program to Bash on stdin.
const fs = require('node:fs');
const { spawn } = require('node:child_process');
process.chdir(process.env.HOME);
const argv = process.argv.slice(2);
fs.appendFileSync('calls', JSON.stringify({ tool: 'docker', argv, env: process.env }) + '\n');
const args = argv[0] === '-H' ? argv.slice(2) : argv;
if (args[0] !== 'exec') process.exit(2);
if (args[3] === '-c' && args[4]?.includes('HB_CONSOLE_STATE_JS')) {
  console.log(fs.readFileSync('state', 'utf8'));
} else if (args[2] === 'openclaw') {
  run(process.execPath, ['image/openclaw.cjs', ...args.slice(3)]);
} else if (args.slice(3).join(' ') === '/bin/bash -p -s') {
  const program = fs.readFileSync(0, 'utf8');
  const normalized = program.replace(/builtin printf %s '[^']*' >&3/, 'builtin printf %s BATCH >&3');
  if (normalized !== fs.readFileSync('expected-program', 'utf8')) throw new Error('Unexpected writer command');
  const source = program
    .replaceAll('/tmp/hb-config.', './tmp/hb-config.')
    .replaceAll('/usr/local/bin/node /usr/local/bin/openclaw', '"$FIXTURE_NODE" image/openclaw.cjs')
    .replace(/\/usr\/bin\/(mktemp|rm|rmdir)\b/g, './image/$1')
    .replaceAll('PATH=/usr/local/bin:/usr/bin:/bin', 'PATH="$FIXTURE_IMAGE_PATH"');
  run('/bin/bash', ['-p', '-s'], source);
} else process.exit(2);

function run(file, args, input) {
  const child = spawn(file, args, { stdio: ['pipe', 'inherit', 'inherit'] });
  child.on('error', () => process.exitCode = 2);
  child.on('close', code => process.exitCode = code ?? 1);
  child.stdin.on('error', () => {});
  child.stdin.end(input);
}
