/**
 * Read on the agent's volume (read-only, no network): the gateway's auth mode and a
 * digest of its key, from the config file the gateway loads (HB_GATEWAY_CONFIG, found
 * by src/providers/gatewayConfigPath.ts). Used by the adopted-gateway check (HB-1824).
 */
export const GATEWAY_CREDENTIAL_PROBE = `exec /usr/bin/env -u NODE_OPTIONS -u NODE_PATH /usr/local/bin/node - <<'HB_GATEWAY_CREDENTIAL'
const fs = require('node:fs'), crypto = require('node:crypto');
let config;
const path = process.env.HB_GATEWAY_CONFIG;
if (!path || !path.startsWith('/home/node/')) process.exit(1);
try {
  if (fs.realpathSync(path) !== path) process.exit(1);
  config = JSON.parse(fs.readFileSync(path, 'utf8'));
} catch (err) { if (err.code !== 'ENOENT') process.exit(1); }
const auth = config?.gateway?.auth || {};
const mode = auth.mode || (auth.token ? 'token' : auth.password ? 'password' : config ? 'none' : 'missing');
const value = mode === 'token' ? auth.token : auth.password;
const hash = typeof value === 'string' ? crypto.createHash('sha256').update(value).digest('hex') : '';
// The seed also reads the default file. Its diagnostics may quote either auth field.
const maskable = path === '/home/node/.openclaw/openclaw.json' && !!hash
  && [auth.token, auth.password].every(key => key == null || key === value);
process.stdout.write(JSON.stringify({ mode, hash, maskable }));
HB_GATEWAY_CREDENTIAL`;
