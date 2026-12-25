import { connectListener, type ListenerAnswer, type ListenerProbe } from '../../src/ops/tailnet.js';

/**
 * Stand-ins for the public-access switch's probe (src/ops/tailnet.ts
 * `probeListener`: who answers a connect at an address Hatchabot does not
 * hold). Under a test runner the real one never connects; a test hands in
 * one of these, so no test reaches a port it did not open itself (8091, 8092,
 * 8094 and 19100 up are where this machine's real install may listen).
 */
export interface FakeProbe extends ListenerProbe {
  /** Every address asked, in order. */
  asked: Array<[ip: string, port: number]>;
}

/** Never connects: the answer is the test's own (its world's), by port; `unknown` for a port it does not name. */
export function tableProbe(answer: (port: number, ip: string) => ListenerAnswer | undefined): FakeProbe {
  const asked: FakeProbe['asked'] = [];
  const probe = (async (ip: string, port: number) => { asked.push([ip, port]); return answer(port, ip) ?? 'unknown'; }) as FakeProbe;
  probe.asked = asked;
  return probe;
}

/** In the test's world nothing listens at these ports (Hatchabot's own, not open here): a connect there is refused. */
export const nobodyAt = (ports: () => number[]): FakeProbe => tableProbe(port => (ports().includes(port) ? 'refused' : undefined));

/** A real connect, only to the ports the test opened itself (listen(0) on loopback); `unknown`, with no connect, anywhere else. */
export function probeOnly(ports: () => number[]): FakeProbe {
  const asked: FakeProbe['asked'] = [];
  const probe = (async (ip: string, port: number) => {
    asked.push([ip, port]);
    return ports().includes(port) && (ip === '127.0.0.1' || ip === '::1') ? connectListener(ip, port) : 'unknown';
  }) as FakeProbe;
  probe.asked = asked;
  return probe;
}
