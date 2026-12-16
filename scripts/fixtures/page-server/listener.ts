import { Server } from 'node:net';

// Installed only in the isolated fixture process, before any service imports.
// Keep the violation even if an optional listener catches its startup error.
export function restrictListeners(prototype = Server.prototype) {
  const listen = prototype.listen;
  let used = false, refused = false;
  prototype.listen = function (...args: unknown[]) {
    const options = args[0] as { host?: string; port?: number; path?: string; fd?: number };
    if (used || options?.port !== 0 || options.host !== '127.0.0.1' || 'path' in options || 'fd' in options) {
      refused = true;
      throw new Error('The page fixture permits only one ephemeral loopback listener');
    }
    used = true;
    return Reflect.apply(listen, this, args);
  };
  return () => {
    if (!used || refused) throw new Error('Unexpected listen attempt in page fixture');
  };
}
