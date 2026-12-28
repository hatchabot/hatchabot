  Object.assign(T, {
    importAnswersInBody: async () => {
      // HB-0093 (v2.170.0): the setup answers rode the request's address; about five full-length
      // (2,000-character) answers passed Node's 16 KB limit (a bare 431), and from v2.166.0 the page
      // refused them up front. They go in the body now, ahead of the file, so all of them are sent.
      const gzipFile = async (json, name) => new File([await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'))).blob()], name);
      const parameters = ['one', 'two', 'three', 'four', 'five'].map((k) => ({ key: k, label: 'Answer ' + k, type: 'text' }));
      const tpl = await gzipFile(JSON.stringify({ format: 'hatchabot-template', version: 1, agent: { name: 'Long Answers' }, files: {}, parameters }), 'long-answers.template.hatchabot');
      const before = calls('POST', /\/v1\/agents\/import$/).length;
      try {
        // The form settled from the scenario before (its close event is a queued task); a stale toast cleared.
        await until(() => !paramFormDlg.open && paramFormResolve === null); await sleep(0);
        document.getElementById('toastBox').textContent = '';
        window.__answer = { 'POST /v1/agents/import': [{ status: 201, body: { kind: 'template', name: 'Long Answers' } }] };
        const imp = importAgentFile(tpl);
        await formOpened();
        // Written answers: a space or a comma took three characters in the address.
        const prose = (n) => 'A made-up answer, written out in full sentences, as a person would. '.repeat(40).slice(0, n);
        for (let i = 0; i < 5; i++) document.getElementById('pfv-' + i).value = prose(2000);
        submitParamForm();
        await imp;
        const sent = calls('POST', /\/v1\/agents\/import$/).slice(before);
        eq('one request went', sent.length, 1);
        // No answers in the address: only the template's no-bot flag (Telegram off by default, 2026-11-07).
        eq('only the no-bot flag in the address', new URL(sent[0].url, location.href).search, '?telegram=0');
        eq('sent as an import with answers', sent[0].headers['content-type'], 'application/vnd.hatchabot.import');
        const bytes = new Uint8Array(await sent[0].body.arrayBuffer());
        const nl = bytes.indexOf(10);
        const head = JSON.parse(new TextDecoder().decode(bytes.subarray(0, nl)));
        eq('all five full answers in the body', Object.values(head.values).map((v) => v.length).join(','), '2000,2000,2000,2000,2000');
        eq('the file after them, whole', bytes.length - nl - 1, tpl.size);
        ok('no refusal, the import said: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('Imported “Long Answers”'));
      } finally {
        window.__answer = {};
        if (paramFormDlg.open) paramFormDlg.close();
      }
    },
    newDeviceNotice: async () => {
      window.__answer['POST /v1/security/sign-out/acct-9'] = [{ body: { ok: true, cliTokens: 0 } }];
      window.__answer['POST /v1/security/notices/sn-1/seen'] = [{ body: { ok: true } }];
      const text = 'New sign-in to Hatchabot as sam: Chrome on Android, from about 203.0.113.x, 2026-10-01 12:00 UTC, through the public address. If they do not recognise it: Settings → You → Reach it from anywhere → sign sam out everywhere.';
      window.__override['/v1/security/notices'] = { notices: [{ id: 'sn-1', at: new Date().toISOString(), kind: 'new-device', aboutOwner: 'acct-9', text }], canSignOutOthers: true };
      try {
        await loadSecurityNotices();
        const el = document.getElementById('secNotice');
        ok('the notice is on the home screen: ' + el.textContent, !el.hidden && el.textContent.includes('New sign-in to Hatchabot as sam') && el.textContent.includes('Chrome on Android'));
        const out = byText('#secNotice button', 'Sign them out everywhere');
        ok('the owner can sign them out from it', !!out);
        out.click();
        await until(() => calls('POST', /\/v1\/security\/sign-out\/acct-9$/).length >= 1);
        window.__override['/v1/security/notices'] = { notices: [], canSignOutOthers: true };
        byText('#secNotice button', 'It was expected').click();
        await until(() => calls('POST', /\/v1\/security\/notices\/sn-1\/seen$/)[0]);
        await until(() => el.hidden);
        // About yourself: the action is your own "sign out on every device".
        window.__override['/v1/security/notices'] = { notices: [{ id: 'sn-2', at: new Date().toISOString(), kind: 'new-device', aboutOwner: 'me', text: 'New sign-in to Hatchabot as casey: Safari on iOS. If this was not you: change your password and choose "Sign out on every device".' }], canSignOutOthers: false };
        await loadSecurityNotices();
        ok('your own notice offers your own sign-out', !!byText('#secNotice button', 'Sign out on every device') && !byText('#secNotice button', 'Sign them out'));
        // About public access, nobody's sign-in: read, and dismissed (HB-2109).
        window.__override['/v1/security/notices'] = { notices: [{ id: 'sn-3', at: new Date().toISOString(), kind: 'public.beside', text: 'Tailscale Funnel publishes box.example.com:8443/photos → http://127.0.0.1:2342 at the same port as Hatchabot\'s public address.' }], canSignOutOthers: true };
        await loadSecurityNotices();
        ok('one about public access is there: ' + el.textContent, !el.hidden && el.textContent.includes('/photos'));
        eq('and offers no signing out', [...el.querySelectorAll('button')].map((b) => b.textContent.trim()), ['Dismiss']);
      } finally {
        delete window.__override['/v1/security/notices'];
        document.getElementById('secNotice').hidden = true;
      }
    },
    swapAllowance: async () => {
      patchReply('a1');
      // Compressed swap beside the memory cap (agent sheet → Advanced → Runtime), and in Hosts → Defaults.
      const list = await (await fetch('/v1/agents')).json();
      const set = (over) => { window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, memoryCapEffective: '3g', swapAllowanceDefault: 'off', ...over } : a); };
      const status = () => document.getElementById('swapStatus').textContent;
      try {
        set({ swapAllowanceEffective: 'off', swapInEffect: 'off' });
        await refresh(false);
        openV2Agent('a1', 'advanced');
        const sel = await until(() => document.getElementById('editSwapAllowance'));
        const vals = [...sel.options].map((o) => o.value);
        ok('it offers inherit, off and sizes up to the 3 GB cap only: ' + vals, vals[0] === '' && vals.includes('off') && vals.includes('2g') && vals.includes('3g') && !vals.includes('4g'));
        ok('the inherited choice names the machine setting: ' + sel.options[0].textContent, sel.options[0].textContent.includes("the machine's: off"));
        ok('says it has no swap: ' + status(), status().includes('No swap'));
        sel.value = '2g';
        document.getElementById('swapSaveBtn').click();
        const p = await until(() => calls('PATCH', /\/v1\/agents\/a1$/).find((c) => c.body && 'swapAllowance' in c.body));
        eq('the swap allowance', p.body, { swapAllowance: '2g' });
        v2Close();
        // In effect, with some of it in swap now.
        set({ swapAllowance: '2g', swapAllowanceEffective: '2g', swapInEffect: '2g', swapBytes: 600 * 1048576 });
        await refresh(false);
        openV2Agent('a1', 'advanced');
        await until(() => document.getElementById('editSwapAllowance').value === '2g');
        ok('in effect, and how much is in swap: ' + status(), status().includes('Up to 2 GB of compressed swap') && status().includes('600 MB in swap now'));
        v2Close();
        // Allowed, but this machine has no compressed swap: withheld, with the fix.
        set({ swapAllowance: '2g', swapAllowanceEffective: '2g', swapInEffect: 'off', swapWithheld: 'This machine swaps to disk only.', swapFix: 'sudo scripts/enable-compressed-swap.sh' });
        await refresh(false);
        openV2Agent('a1', 'advanced');
        await until(() => status().includes('⚠'));
        ok('withheld, says why and the fix: ' + status(), status().includes('not given') && status().includes('disk only') && status().includes('enable-compressed-swap.sh'));
        document.getElementById('editSwapAllowance').value = 'off';
        document.getElementById('swapSaveBtn').click();
        await until(() => calls('PATCH', /\/v1\/agents\/a1$/).find((c) => c.body && c.body.swapAllowance === 'off'));
        v2Close();
        // The machine's setting, with the note on whether this machine compresses swap.
        window.__override['/v1/machine-defaults'] = { defaults: [
          { key: 'agentSwap', label: 'Compressed swap per agent', help: 'h', applies: 'now', fallback: 'off', value: 'off', set: false, note: 'This machine compresses swap: zswap (zstd, zsmalloc, pool ≤ 20%) in front of /swap.img · nothing stored yet.' },
          { key: 'engineMemory', label: 'Memory for the memory search service', help: 'h', applies: 'now', fallback: '2g', value: '2g', set: false } ] };
        window.__answer = { 'PUT /v1/machine-defaults': [{ status: 200, body: { default: { key: 'agentSwap', value: '2g' }, applied: 3 } }] };
        await openAiDlg('hosts');
        const input = await until(() => document.getElementById('md-agentSwap'));
        ok('the note shows: ' + (document.getElementById('md-note-agentSwap')?.textContent || ''), (document.getElementById('md-note-agentSwap')?.textContent || '').includes('zswap (zstd'));
        input.value = '2g';
        input.parentElement.querySelector('button').click();
        const put = await until(() => calls('PUT', /\/v1\/machine-defaults$/).find((c) => c.body && c.body.key === 'agentSwap'));
        eq('the machine setting', put.body, { key: 'agentSwap', value: '2g' });
        await until(() => document.getElementById('toastBox').textContent.includes('applied to 3 agents'));
        // An agent whose volume is gone took neither: said by name, not left out (HB-0373).
        window.__answer = { 'PUT /v1/machine-defaults': [{ status: 200, body: { default: { key: 'agentSwap', value: '3g' }, applied: 1, volumeGone: ['Kitchen'] } }] };
        input.value = '3g';
        input.parentElement.querySelector('button').click();
        await until(() => document.getElementById('toastBox').textContent.includes('Not on Kitchen'));
        ok('a gone volume is named: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('the volume is gone'));
        // Saved, but the memory search service did not restart: said, not "applied to 1 service" (HB-0937).
        window.__answer = { 'PUT /v1/machine-defaults': [{ status: 200, body: { default: { key: 'engineMemory', value: '3g' }, applied: 0, notApplied: "The memory search service did not restart: Couldn't stop the memory search service. Try again in a moment. It may keep its old memory, or be off, until it next starts: Hatchabot tries again within about 5 minutes, and at its own next start. To do it now, press Restart under Settings → Hosts → Memory search service (Start, if it shows Start)." } }] };
        const engine = document.getElementById('md-engineMemory');
        engine.value = '3g';
        engine.parentElement.querySelector('button').click();
        await until(() => document.getElementById('toastBox').textContent.includes('did not restart'));
        ok('a failed restart is said: ' + document.getElementById('toastBox').textContent, !document.getElementById('toastBox').textContent.includes('applied to'));
        aiDlg.close();
        window.__answer = { 'PATCH /v1/agents/a1': [{ status: 200, body: { id: 'a1', filesCapPending: 'The limit is saved, but it could not be written to the agent. Its volume is gone.' } }] };
        openV2Agent('a1', 'advanced');
        await v2SetAgentPolicy('a1', { filesMaxMb: 5 });
        ok('the file limit says so too', document.getElementById('toastBox').textContent.includes('could not be written'));
      } finally {
        try { v2Close(); } catch {}
        window.__answer = {};
        delete window.__override['/v1/agents']; delete window.__override['/v1/machine-defaults'];
        await refresh(false);
      }
    },
    // A new default model for future agents only (2026-10-03): no agent ticked is a real choice.
    defaultModelNewOnly: async () => {
      scenarioReply('POST /v1/ai-profiles/p1/apply-default-model', ({ model }) => ({
        profile: { ...profiles.find(p => p.id === 'p1'), model }, applied: 0, held: 2, live: 0, staged: 0, classDetached: 0,
      }));
      const onProfile = [
        { id: 'a1', name: 'Homework Helper', aiProfileId: 'p1', model: null, modelOverride: null, state: 'RUNNING' },
        { id: 'a2', name: 'Tax Helper', aiProfileId: 'p1', model: 'claude-opus-5', modelOverride: 'claude-opus-5', state: 'RUNNING' },
      ];
      try {
        openApplyModel('p1', 'claude-haiku-4-5', [], onProfile, 'Claude token');
        await until(() => applyModelDlg.open);
        ok('the dialog says new agents start on it: ' + applyModelDlg.textContent, applyModelDlg.textContent.includes('New agents on') && applyModelDlg.textContent.includes('leave every box empty'));
        toggleApplyAll(false);
        const btn = document.getElementById('applyModelBtn');
        ok('with none ticked the button still works', !btn.disabled);
        eq('and says what it does', btn.textContent, 'Save for new agents only');
        btn.click();
        const c = await until(() => calls('POST', /\/v1\/ai-profiles\/p1\/apply-default-model$/).pop());
        eq('no agent is switched', c.body.apply, []);
        eq('the new default', c.body.model, 'claude-haiku-4-5');
        await until(() => document.getElementById('toastBox').textContent.includes('for new agents'));
        ok('the toast says existing agents keep theirs', document.getElementById('toastBox').textContent.includes('Existing agents keep their models'));
        // One ticked: the button names it.
        openApplyModel('p1', 'claude-haiku-4-5', [], onProfile, 'Claude token');
        await until(() => applyModelDlg.open);
        eq('one ticked by default (the follower, not the pinned one)', document.getElementById('applyModelBtn').textContent, 'Save, and switch 1');
        // Its volume is gone: not "next rebuild", which would make a fresh, empty one (HB-0373).
        window.__answer = { 'POST /v1/ai-profiles/p1/apply-default-model': [{ body: { applied: 1, held: 1, live: 0, staged: 0, volumeGone: 1 } }] };
        document.getElementById('applyModelBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('its volume is gone'));
        ok('a gone volume is not told to rebuild', !document.getElementById('toastBox').textContent.includes('next rebuild'));
        openApplyModel('p1', 'claude-haiku-4-5', [], onProfile, 'Claude token');
        await until(() => applyModelDlg.open);
        // The server held it back: its runtime is too old for the model on a plan (HB-0232).
        window.__answer = { 'POST /v1/ai-profiles/p1/apply-default-model': [{ body: { applied: 0, held: 2, live: 0, staged: 0, notSwitched: [{ id: 'a1', name: 'Homework Helper', reason: 'too old' }] } }] };
        document.getElementById('applyModelBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('not switched'));
        ok('the toast names the agent that was not switched and why: ' + document.getElementById('toastBox').textContent,
          document.getElementById('toastBox').textContent.includes('not switched: Homework Helper (too old)'));
        // Other accounts' followers held the same way are counted, not named (HB-0245).
        document.getElementById('toastBox').textContent = '';
        openApplyModel('p1', 'claude-haiku-4-5', [], onProfile, 'Claude token');
        await until(() => applyModelDlg.open);
        toggleApplyAll(false);
        window.__answer = { 'POST /v1/ai-profiles/p1/apply-default-model': [{ body: { applied: 0, held: 2, live: 0, staged: 0, othersHeld: 2 } }] };
        document.getElementById('applyModelBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('other accounts'));
        ok('the toast counts the other accounts\' agents kept on their model: ' + document.getElementById('toastBox').textContent,
          document.getElementById('toastBox').textContent.includes('Existing agents keep their models. 2 agents of other accounts that follow this source were kept on their model: their runtimes are too old for claude-haiku-4-5 on a Claude plan.'));
        // A mixed result: each agent not switched with its own reason, and other accounts' agents too old or never checked (HB-1342).
        document.getElementById('toastBox').textContent = '';
        openApplyModel('p1', 'claude-haiku-4-5', [], onProfile, 'Claude token');
        await until(() => applyModelDlg.open);
        window.__answer = { 'POST /v1/ai-profiles/p1/apply-default-model': [{ body: { applied: 0, held: 3, live: 0, staged: 0, othersHeld: 3, othersUnchecked: 1, notSwitched: [
          { id: 'a1', name: 'Homework Helper', reason: 'too old', why: 'runtime' },
          { id: 'a2', name: 'Tax Helper', reason: 'its model was changed while this applied, and that choice stands', why: 'changed' },
          { id: 'a3', name: 'Garden Planner', reason: 'it joined this source while the new default was applied, too late to be checked, so it stays on what it runs', why: 'late' },
        ] } }] };
        document.getElementById('applyModelBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('not switched'));
        const mixed = document.getElementById('toastBox').textContent;
        ok('the too-old one is told to get a newer runtime: ' + mixed, mixed.includes('not switched: Homework Helper (too old)'));
        ok('the one changed meanwhile keeps its choice, not told its runtime is too old', mixed.includes('not switched: Tax Helper (its model was changed while this applied, and that choice stands)') && !/Tax Helper[^)]*too old/.test(mixed));
        ok('the one that joined too late is said so', mixed.includes('not switched: Garden Planner (it joined this source while the new default was applied, too late to be checked, so it stays on what it runs)'));
        ok("other accounts' agents: too old and never checked, apart", mixed.includes('3 agents of other accounts that follow this source were kept on their model: 2 with a runtime too old for claude-haiku-4-5 on a Claude plan, 1 moved onto this source while this applied, too late to be checked.'));
      } finally { if (applyModelDlg.open) applyModelDlg.close(); }
    },
  });
