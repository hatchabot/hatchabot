import { expect, it, vi, describe } from 'vitest';
import { allowedPeerAddress } from '../src/util/peerAddress.js';
import { makeWorld, as } from './support/world.js';
import { box } from './helpers/routesBox.js';
it.each(['http://[::1]', 'http://[::]', 'http://[::ffff:127.0.0.1]', 'http://[::ffff:169.254.1.1]', 'http://[fe80::1]', 'http://[febf::1]', 'http://127.1', 'http://2130706433', 'http://localhost.', 'http://name.localhost', 'http://metadata.internal', 'ftp://example.org', 'http://user:pass@example.org'])('refuses a local or unsuitable peer: %s', url => {
  expect(allowedPeerAddress(url)).toBe(false);
});
it.each(['http://192.168.1.2:9999', 'https://fixture.example.org', 'http://[fd00::2]:9999', 'http://[2001:db8::2]', 'http://[::ffff:192.168.1.2]'])('allows another LAN or remote server: %s', url => {
  expect(allowedPeerAddress(url)).toBe(true);
});

it.each(['http://[::1]:9999','http://[::ffff:127.0.0.1]:9999','http://[fe80::1]:9999'])('peer URL rejects prohibited IPv6 address %s',async url=>{
 const w=await makeWorld(); const calls:string[]=[];
 const spy=vi.spyOn(globalThis,'fetch').mockImplementation(async u=>{calls.push(String(u));return new Response('[]');});
 try {
  const r=await w.f.inject({method:'POST',url:'/v1/peers',headers:as('fixture-member'),payload:{name:'Fixture peer',url,token:'fixture-credential'}});
  expect(r.statusCode).toBe(400);
  expect(calls).toEqual([]);
 } finally {spy.mockRestore();await w.f.close();}
});

// From the 26th audit (2026-09-23): each test is the attack, or the failure, as reported.

const OWNER = 'o';

const H = { 'x-hatchabot-owner': OWNER };

describe('registering another server', () => {
  it('refuses this machine\'s own loopback and link-local addresses', async () => {
    const b = await box();
    for (const url of ['http://127.0.0.1:8091', 'http://localhost:8080', 'http://169.254.169.254', 'http://box.internal:8080']) {
      const r = await b.f.inject({ method: 'POST', url: '/v1/peers', headers: H, payload: { name: 'x', url, token: 'hatchabot_x' } });
      expect(r.statusCode, url).toBe(400);
      expect(r.json().error).toMatch(/own address/);
    }
  });
});
