import { EventEmitter } from 'node:events';
import type { ConsoleGate } from '../../orchestrator/console/consoleGate.js';

/** Notify the console service synchronously when sign-in changes an open session. */
export function createConsoleSessionEvents() {
  const events = new EventEmitter<{ revalidate: []; factorChanged: [ownerId: string] }>();
  return {
    revalidate: () => { events.emit('revalidate'); },
    factorChanged: (ownerId: string) => { events.emit('factorChanged', ownerId); },
    subscribe(gate: Pick<ConsoleGate, 'closeSocketsFor' | 'revalidateConsoleSockets'>) {
      const close = (ownerId: string) => gate.closeSocketsFor(ownerId, { publicOnly: true });
      events.on('factorChanged', close);
      events.on('revalidate', gate.revalidateConsoleSockets);
      return () => {
        events.off('factorChanged', close);
        events.off('revalidate', gate.revalidateConsoleSockets);
      };
    },
  };
}
