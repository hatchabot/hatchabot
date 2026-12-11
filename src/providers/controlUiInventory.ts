/** The global OpenClaw package installed by docker/Dockerfile.runtime. */
export const IMAGE_CONTROL_UI = '/usr/local/lib/node_modules/openclaw/dist/control-ui';

/** Run in a disposable, read-only container of the pinned image, with no
 * network or agent volumes. The package manifest covers assets/ only in
 * 2026.9.8. Independently inventory its index and public files as well. */
export const CONTROL_UI_INVENTORY_SCRIPT = `
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const entries = [];
function visit(dir) {
  for (const entry of fs.readdirSync(dir || '.', { withFileTypes: true })) {
    const path = dir ? dir + '/' + entry.name : entry.name;
    if (entry.isDirectory()) visit(path);
    else {
      if (!entry.isFile()) throw new Error('Unexpected console file type');
      const bytes = fs.readFileSync(path);
      entries.push({ path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
  }
}
visit('');
// The database pins these bytes even when Docker extracts the same image on another filesystem.
entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
process.stdout.write(JSON.stringify(entries));
`;
