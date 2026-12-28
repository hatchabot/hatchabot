import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpApiClient } from '../src/mgmt/apiClient.js';
import { Broker } from '../src/mgmt/broker.js';
import { filedFrom, filesToWrite } from '../src/mgmt/definitionCard.js';
import { PendingStore } from '../src/mgmt/pendingStore.js';
import { withInstallSection } from '../src/openclaw/workspace.js';
import { agentFilesOnDisk } from './helpers/agentFilesOnDisk.js';
import { AS_OWNER, managerDoor } from './helpers/managerDoor.js';
import { until } from './helpers/until.js';

/**
 * A card of the Hatchabot agent's that replaces an agent's SOUL.md or AGENTS.md, confirmed once the file is no longer
 * what it was written from (HB-2145): it undid what the owner, the agent or another card had written since, and said ✅.
 */
const BEFORE = '# Kitchen\n\n## Operating notes\n- Keep replies short.\n';
const DUTCH = '- On Fridays, answer in Dutch.', PEANUTS = '- Noor cannot eat peanuts or sesame.';
let dir = '';
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'hb-definition-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

async function kitchen() {
  const w = await managerDoor([{ id: 't1', name: 'Kitchen', slug: 'kitchen' }, { id: 't2', name: 'Garden', slug: 'garden' }]);
  const folder = agentFilesOnDisk(w.provider, w.refs[0]!, 'kitchen', dir);
  const file = (name: string) => readFileSync(join(folder, name), 'utf8');
  writeFileSync(join(folder, 'SOUL.md'), '# Soul\nKind.\n');
  writeFileSync(join(folder, 'AGENTS.md'), BEFORE);
  /** As the agent does what its owner asks: it reads the file, changes it and sends it back whole. */
  const propose = async (change: (text: string) => string, also: Record<string, unknown> = {}) => {
    const { content } = JSON.parse(await w.tool('read_agent_file', { agent: 'Kitchen', file: 'AGENTS.md' })) as { content: string };
    expect(await w.tool('update_definition', { agent: 'Kitchen', agents_md: change(content), ...also })).toMatch(/Filed for the owner's approval/);
  };
  /** The owner's own edit, in the app. */
  const save = async (name: string, content: string) => {
    const r = await w.f.inject({ method: 'PUT', url: `/v1/agents/t1/files/${name}`, headers: AS_OWNER, payload: { content } });
    expect(r.statusCode, r.body).toBe(200);
  };
  const press = async (id: string) => (await w.confirm(id)).json().text as string;
  return { ...w, file, propose, save, press };
}

describe('a card that replaces a file changed since', () => {
  it('leaves the owner’s edit in place, and says why', async () => {
    const w = await kitchen();
    await w.propose((t) => `${t}${DUTCH}\n`);
    const theirs = `${BEFORE}\n## Allergies\n${PEANUTS}\n`;
    await w.save('AGENTS.md', theirs);
    const said = await w.press((await w.cards())[0]!.confirmId);
    expect(said).toMatch(/^⚠ Failed — /);
    expect(said).toContain('AGENTS.md has changed since this was proposed, so nothing was changed');
    expect(w.file('AGENTS.md')).toBe(theirs);
    // Asked again, it is written from the file as it is.
    await w.propose((t) => `${t}${DUTCH}\n`);
    expect(await w.press((await w.cards())[0]!.confirmId)).toMatch(/^✅/);
    expect(w.file('AGENTS.md')).toBe(`${theirs}${DUTCH}\n`);
  });

  it('of two cards filed one after the other, the second does not undo the first', async () => {
    const w = await kitchen();
    for (const line of [PEANUTS, DUTCH]) await w.propose((t) => `${t}${line}\n`);
    const cards = await w.cards();
    const [first, second] = [PEANUTS, DUTCH].map((line) => cards.find((c) => JSON.stringify(c).includes(line))!);
    expect(await w.press(first!.confirmId)).toMatch(/^✅/);
    expect(await w.press(second!.confirmId)).toMatch(/^⚠ Failed — [^]*AGENTS\.md has changed since/);
    expect(w.file('AGENTS.md')).toBe(`${BEFORE}${PEANUTS}\n`);
  });

  // Hatchabot's sections are the last ones of a real file, so what anyone adds at its end stands in one of them.
  const ENDS: Array<[string, string]> = [['Installing tools', withInstallSection(BEFORE)], ['Peers', `${BEFORE}\n## Peers\nYou can ask Garden.\n`]];

  it.each(ENDS)('text added at the end of a file that ends with %s is not dropped without a word either', async (_section, file) => {
    const w = await kitchen();
    for (const meanwhile of ['another card', 'the owner’s edit']) {
      await w.save('AGENTS.md', file);
      await w.propose((t) => `${t}${DUTCH}\n`);
      const dutch = (await w.cards())[0]!.confirmId;
      if (meanwhile === 'another card') {
        await w.propose((t) => `${t}${PEANUTS}\n`);
        expect(await w.press((await w.cards()).find((c) => c.confirmId !== dutch)!.confirmId)).toMatch(/^✅/);
      } else await w.save('AGENTS.md', `${file}${PEANUTS}\n`);
      expect(await w.press(dutch), meanwhile).toMatch(/^⚠ Failed — [^]*AGENTS\.md has changed since/);
      expect(w.file('AGENTS.md')).toBe(`${file}${PEANUTS}\n`);
      // And one that leaves that part alone keeps what was added there.
      await w.save('AGENTS.md', file);
      await w.propose((t) => t.replace('Keep replies short.', 'Keep replies very short.'));
      const short = (await w.cards()).find((c) => JSON.stringify(c).includes('very short'))!.confirmId;
      await w.save('AGENTS.md', `${file}${PEANUTS}\n`);
      expect(await w.press(short)).toMatch(/^✅/);
      expect(w.file('AGENTS.md')).toBe(`${file}${PEANUTS}\n`.replace('Keep replies short.', 'Keep replies very short.'));
    }
  });

  it('is not filed while the file cannot be read: nothing would hold it to what it replaces', async () => {
    const w = await kitchen();
    w.store.setAgentState('t1', 'STOPPED');
    const r = await w.answer('update_definition', { agent: 'Kitchen', agents_md: `${BEFORE}${DUTCH}\n` });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/Nothing was filed: this would replace all of "Kitchen"'s AGENTS\.md, which cannot be read now: .*Start the agent to edit its files\./);
    expect(await w.cards()).toEqual([]);
    // Its one-line persona is not in a file.
    expect(await w.tool('update_definition', { agent: 'Kitchen', persona: 'Cooks with Noor.' })).toMatch(/Filed for the owner's approval/);
  });

  it('judges both files before it writes the first', async () => {
    const w = await kitchen();
    await w.propose((t) => `${t}${DUTCH}\n`, { soul: '# Soul\nKind and brief.\n' });
    await w.save('AGENTS.md', `${BEFORE}${PEANUTS}\n`);
    expect(await w.press((await w.cards())[0]!.confirmId)).toMatch(/^⚠ Failed — /);
    expect(w.file('SOUL.md')).toBe('# Soul\nKind.\n');
  });

  it('is not refused for a section Hatchabot keeps, which stays as Hatchabot wrote it since', async () => {
    const w = await kitchen();
    await w.propose((t) => `${t}${DUTCH}\n`);
    // It may ask Garden now, and its owner says who they are: Hatchabot writes all of its own sections into the file.
    for (const [url, payload] of [['/v1/agents/t1/peers', { peerIds: ['t2'] }], ['/v1/operator-profile', { content: 'We live by the lake.' }]] as const) {
      const r = await w.f.inject({ method: 'PUT', url, headers: AS_OWNER, payload });
      expect(r.statusCode, r.body).toBeLessThan(300);
    }
    await until('AGENTS.md to be brought up to date', () => /by the lake/.test(w.file('AGENTS.md')));
    expect(w.file('AGENTS.md').startsWith(BEFORE.trimEnd())).toBe(true);
    const kept = w.file('AGENTS.md').slice(BEFORE.length).split(/\n(?=## )/).map((section) => section.trim()).filter(Boolean);
    expect(kept.map((section) => section.split('\n')[0])).toEqual(expect.arrayContaining(['## Peers', '## About the operator', '## Memory policy', '## Scheduled results']));
    expect(await w.press((await w.cards())[0]!.confirmId)).toMatch(/^✅/);
    expect(w.file('AGENTS.md')).toContain(DUTCH);
    for (const section of kept) expect(w.file('AGENTS.md').split(section)).toHaveLength(2);
  });

  it('a card’s own change of a section Hatchabot keeps is written, when Hatchabot has not changed it since', async () => {
    const w = await kitchen();
    await w.save('AGENTS.md', `${BEFORE}\n## Memory policy\nWrite it down.\n`);
    await w.propose((t) => t.replace('Write it down.', 'Write it down the same day.'));
    expect(await w.press((await w.cards())[0]!.confirmId)).toMatch(/^✅/);
    expect(w.file('AGENTS.md')).toBe(`${BEFORE}\n## Memory policy\nWrite it down the same day.\n`);
  });
});

describe('what a card holds its files to', () => {
  const now = (content: string) => async () => ({ content, revision: 'r1' });

  it('one filed by an older Hatchabot is held to the size of the change it shows', async () => {
    const old = { agentsMd: `${BEFORE}${DUTCH}\n`, diff: 'AGENTS.md: 5 → 6 lines (~1 changed)' };
    expect(await filesToWrite(old, now(BEFORE))).toEqual([{ name: 'AGENTS.md', text: old.agentsMd, revision: 'r1' }]);
    await expect(filesToWrite(old, now(`${BEFORE}${PEANUTS}\n`))).rejects.toThrow(/AGENTS\.md has changed since/);
    // Its file could not be read when it was filed, and it says so: there is nothing to hold it to, as before.
    const blind = { soul: 'x', diff: 'SOUL.md: 1 lines (current unavailable)' };
    expect(await filesToWrite(blind, async () => { throw new Error('not read'); })).toEqual([{ name: 'SOUL.md', text: 'x' }]);
  });

  it('a section whose heading its code fences leave in doubt is text like any other', async () => {
    // One reading of the fences ends the block at the four ticks, the other does not.
    const doubt = `${BEFORE}\n\`\`\`\nls\n\`\`\`\`\n## Peers\nYou can ask Garden.\n`;
    const card = { agentsMd: doubt.replace('short', 'very short'), ...filedFrom('AGENTS.md', '', doubt) };
    expect((await filesToWrite(card, now(doubt)))[0]!.text).toBe(card.agentsMd);
    await expect(filesToWrite(card, now(`${doubt}${PEANUTS}\n`))).rejects.toThrow(/AGENTS\.md has changed since/);
  });

  it('SOUL.md has no sections of Hatchabot’s, whatever its headings', async () => {
    const soul = '# Soul\n\n## Peers\nThe other cooks.\n', agentsMd = `${BEFORE}${DUTCH}\n`;
    const card = { soul: `${soul}Kind.\n`, agentsMd, from: { ...filedFrom('SOUL.md', '', soul).from, ...filedFrom('AGENTS.md', '', BEFORE).from } };
    const read = async (name: string) => ({ content: name === 'SOUL.md' ? soul : `${BEFORE}\n## Peers\nYou can ask Garden.\n` });
    expect((await filesToWrite(card, read)).map((f) => f.text)).toEqual([card.soul, `${agentsMd}\n## Peers\nYou can ask Garden.\n`]);
  });

  it('a file that says it already is not in the way: a card filed again after half of it was done does the rest', async () => {
    const card = { soul: 'new soul', agentsMd: `${BEFORE}${DUTCH}\n`, diff: 'SOUL.md: 1 → 1 lines (~1 changed) · AGENTS.md: 5 → 6 lines (~1 changed)' };
    const read = async (name: string) => ({ content: name === 'SOUL.md' ? 'new soul' : BEFORE });
    expect((await filesToWrite(card, read)).map((f) => f.name)).toEqual(['AGENTS.md']);
  });

  it('says what it did when the persona, its last step, is not taken', async () => {
    const w = await kitchen();
    await w.propose((t) => `${t}${DUTCH}\n`, { persona: 'Cooks with Noor.' });
    w.store.setAgentPersona = () => { throw new Error('the disk is full'); };
    expect(await w.press((await w.cards())[0]!.confirmId)).toMatch(/^⚠ Failed — [^]*AGENTS\.md was replaced, but not its persona or setup fields: /);
    expect(w.file('AGENTS.md')).toContain(DUTCH);
  });

  it('each write names the revision that was read, so an edit in that very moment is not undone either (HB-2111)', async () => {
    const files: Record<string, string> = { 'SOUL.md': 'old', 'AGENTS.md': BEFORE };
    const puts: Array<{ path: string; body: unknown }> = [];
    const broker = new Broker(new HttpApiClient(async (method, path, body) => {
      const name = path.split('/').pop()!;
      if (method === 'PUT') { puts.push({ path, body }); if (name === 'AGENTS.md') throw new Error('AGENTS.md changed after you opened it.'); return { saved: true }; }
      return path.endsWith('/v1/agents') ? [{ id: 't1', name: 'Kitchen', slug: 'kitchen', state: 'RUNNING' }] : { name, content: files[name], revision: `sha-of-${name}` };
    }), new PendingStore());
    broker.setMode(true);
    const who = { fromUserId: 1, chatId: 1, ownerId: 'o' };
    const filed = await broker.handleTool('update_definition', { agent: 'Kitchen', soul: 'new', agents_md: `${BEFORE}${DUTCH}\n` }, who);
    const said = await broker.confirm((filed as { pending: { confirmId: string } }).pending.confirmId, 'confirm', who);
    expect(puts).toEqual([
      { path: '/v1/agents/t1/files/SOUL.md', body: { content: 'new', expectedRevision: 'sha-of-SOUL.md' } },
      { path: '/v1/agents/t1/files/AGENTS.md', body: { content: `${BEFORE}${DUTCH}\n`, expectedRevision: 'sha-of-AGENTS.md' } },
    ]);
    // Half of it was done, and it says which half.
    expect((said as { text: string }).text).toContain('SOUL.md was replaced, but not AGENTS.md: AGENTS.md changed after you opened it.');
  });
});
