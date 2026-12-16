import type { GatewayHealthCredential } from './provider.js';

// Reserved for a matching connect response that explicitly refuses authentication.
export const GATEWAY_AUTH_REFUSED = 42;

/** Run over stdin inside the identified replacement. Only a successful gateway hello answers. */
export function authenticatedHealthShell(credential: GatewayHealthCredential): string {
  const auth = JSON.stringify({ [credential.mode]: credential.value });
  return `exec /usr/bin/env -u NODE_OPTIONS -u NODE_PATH /usr/local/bin/node - <<'HB_GATEWAY_HEALTH'
const requestId = require('node:crypto').randomUUID();
const ws = new WebSocket('ws://127.0.0.1:18789');
setTimeout(() => process.exit(1), 8000);
ws.onerror = ws.onclose = () => process.exit(1);
ws.onmessage = ({ data }) => {
  const f = JSON.parse(data);
  if (f.type === 'event' && f.event === 'connect.challenge') {
    ws.send(JSON.stringify({ type: 'req', id: requestId, method: 'connect', params: {
      minProtocol: 3, maxProtocol: 4, client: { id: 'gateway-client', version: 'hatchabot', platform: 'linux', mode: 'backend' },
      role: 'operator', scopes: [], caps: [], auth: ${auth},
    } }));
  } else if (f.type === 'res' && f.id === requestId) {
    if (f.ok === true && f.payload?.type === 'hello-ok') process.exit(0);
    else if (f.ok === false && f.error?.retryable !== true && ([f.error?.code, f.error?.details?.code].some(code =>
      ['UNAUTHORIZED', 'AUTH_UNAUTHORIZED', 'AUTH_TOKEN_MISMATCH', 'AUTH_PASSWORD_MISMATCH'].includes(code))
      || /^unauthorized(?:$|:)/i.test(f.error?.message || ''))) process.exit(${GATEWAY_AUTH_REFUSED});
    else process.exit(1);
  }
};
HB_GATEWAY_HEALTH`;
}
