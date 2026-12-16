import { expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerInstallSignIn } from '../src/api/routes.js';
import { hashPassword } from '../src/api/signIn/accountsAuth.js';
import { testWorld } from './helpers/testWorld.js';

it('serves three installed releases as JSON to a signed-in reader, with upgrade instructions first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-release-notes-'));
  const { f, store, register } = testWorld();
  try {
    await mkdir(join(dir, 'web'));
    await writeFile(join(dir, 'web/upgraded.js'), '// fixture');
    const releases = ['2.206.0-rc.2', '2.206.0-rc.1', '2.205.0', '2.204.0'].map((version, i) => ({
      version, date: '2026-01-0' + (4 - i), sections: [
        { heading: 'Upgrading', body: '- Upgrade to ' + version },
        { heading: 'Changed <em>' + version + '</em>', body: '- Keep <b>literal markup</b> and `<i>' + version + '</i>`.' },
      ],
    }));
    await writeFile(join(dir, 'CHANGELOG.md'), '# Changelog\n\n' + releases.map(({ version, date, sections }) =>
      `## [${version}] — ${date}\n\n` + [...sections].reverse().map(({ heading, body }) =>
        `### ${heading}\n${body}\n`).join('\n')).join('\n'));
    const credentials = { username: 'reader', password: 'made-up-password' };
    const { hash, salt } = await hashPassword(credentials.password);
    store.insertLocalAccount({ id: 'reader', username: credentials.username, pwHash: hash, pwSalt: salt,
      hostOwner: false, disabled: false, createdAt: '2026-01-01' });
    const auth = await registerInstallSignIn(f, { mode: 'accounts', secret: Buffer.alloc(32, 1), store });
    const appVersion = '2.206.0';
    await register({ ...auth, appVersion, webIndexPath: join(dir, 'web/index.html') });
    const url = '/v1/release-notes';
    expect((await f.inject(url)).statusCode).toBe(401);
    const login = await f.inject({ method: 'POST', url: '/v1/login', payload: credentials });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map(c => c.name + '=' + c.value).join('; ');
    const r = await f.inject({ url, headers: { cookie } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('application/json');
    expect(r.json()).toEqual({ version: appVersion, releases: releases.slice(0, 3) });
  } finally {
    await f.close();
    store.rawDb().close();
    await rm(dir, { recursive: true, force: true });
  }
});
