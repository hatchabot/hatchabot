// Record what crossed each image tool's process boundary. The parent test
// inspects only synthetic data captured in its own temporary HOME.
const fs = require('node:fs');
const { basename } = require('node:path');
const { spawn } = require('node:child_process');
const tool = basename(process.argv[1]).replace(/\.cjs$/, '');
const argv = process.argv.slice(2);
fs.appendFileSync('calls', JSON.stringify({ tool, argv, env: process.env }) + '\n');
const mode = fs.readFileSync('mode', 'utf8');
if (['mktemp', 'rm', 'rmdir'].includes(tool)) {
  if (mode === 'unlink fails' && tool === 'rm') process.exit(1);
  const child = spawn('/usr/bin/' + tool, argv, { stdio: 'inherit' });
  child.on('close', code => process.exitCode = code ?? 1);
} else if (argv[0] === 'config') {
  const path = argv[3];
  const stat = fs.statSync(path);
  fs.writeFileSync('batch-stat', JSON.stringify({ regular: stat.isFile(), mode: stat.mode & 0o777, links: stat.nlink, path }));
  fs.writeFileSync('batch', fs.readFileSync(path));
  if (mode === 'kill writer') {
    // The writer is the waiting Bash parent. Its procfs descriptor is the path
    // passed on the command line. Kill only the fixture process we know owns it.
    if (path !== '/proc/' + process.ppid + '/fd/3') process.exit(2);
    process.kill(process.ppid, 'SIGKILL');
  }
  if (mode === 'write refused') {
    const [owner, guest] = JSON.parse(fs.readFileSync('batch', 'utf8')).find(edit => edit.path === 'gateway.auth.trustedProxy.allowUsers').value;
    const bytes = [fs.writeSync(1, owner), fs.writeSync(2, guest)];
    fs.writeFileSync('refusal-bytes', JSON.stringify(bytes));
    process.exitCode = 1;
  }
} else if (argv[2] === 'users.list') {
  process.stdout.write(fs.readFileSync('profiles'));
} else if (argv[2] === 'users.setRole') {
  if (JSON.parse(argv[4]).role) fs.writeFileSync('admin', '');
} else process.exit(2);
