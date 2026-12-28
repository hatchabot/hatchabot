  Object.assign(T, {
    browserKeepLoginsStaysWithItsView: async () => {
      const realFetch = window.__reply, a = v2Find('a1'), hadBrowser = a.browser;
      let hold = false, answer;
      window.__intercept('GET /v1/agents/a1/browser', (input, init) => hold
        ? window.__heldReply(resolve => { answer = resolve; }) : realFetch(input, init));
      try {
        a.browser = true; openV2Agent('a1', 'advanced'); await sleep(0);
        hold = true;
        const confirmations = window.__confirms.length, saves = calls('PUT', /\/browser\/logins$/).length;
        const changing = v2SetKeepLogins('a1', true, $('v2BrowserKeep'));
        await until(() => answer);
        openV2Agent('a2', 'advanced');
        answer(new Response(JSON.stringify({ steeredBy: ['Example guest'] }))); await changing;
        eq('leaving the settings cancels the delayed login warning', window.__confirms.length, confirmations);
        eq('leaving the settings does not change stored logins', calls('PUT', /\/browser\/logins$/).length, saves);
      } finally { hold = false; a.browser = hadBrowser; window.__reply = realFetch; v2Close(); }
    },
    skillsLibrarySelection: async () => {
      const a = v2Find('a1'), was = { role: a.role, state: a.state, ops: a.ops }, path = '/v1/agents/a1/skills';
      const checked = id => $('skillsChoices').querySelector('[data-skill="' + id + '"]');
      try {
        a.role = 'owner'; a.state = 'RUNNING'; a.ops = false;
        const original = skillReply(['gog'], null, { managed: false, pending: false });
        original.skills[1].name = 'Research <em>instructions</em>';
        original.skills[1].requirements = ['Read <script> as text'];
        window.__override[path] = original;
        openV2Agent(a.id, 'advanced'); await v2SkillsOpen(a.id);
        eq('the curated library has five choices', $('skillsChoices').querySelectorAll('input[data-skill]').length, 5);
        ok('the legacy Google default can be saved explicitly', checked('gog').checked && !$('skillsSave').disabled);
        ok('an unknown legacy build is not a pending saved change', !$('skillsStatus').textContent.includes('changes pending'));
        ok('unknown last build and informational requirements are explicit', $('skillsDlg').textContent.includes('last build selection unknown') && $('skillsDlg').textContent.includes('use Check availability'));
        ok('names and requirements cannot create markup', !$('skillsChoices').querySelector('em,script') && $('skillsChoices').textContent.includes('Research <em>instructions</em>'));
        // Measure the sheet after its normal slide-in, not its initial 24px offset.
        $('skillsDlg').getAnimations().forEach(animation => animation.finish());
        const bounds = $('skillsDlg').getBoundingClientRect();
        ok('the library fits the viewport: ' + JSON.stringify({ left: bounds.left, right: bounds.right, width: innerWidth, scroll: $('skillsDlg').scrollWidth, client: $('skillsDlg').clientWidth }), bounds.left >= -1 && bounds.right <= innerWidth + 1 && $('skillsDlg').scrollWidth <= $('skillsDlg').clientWidth + 1);
        ok('selection does not promise installed or ready skills', !/installed|ready to use/i.test($('skillsDlg').textContent));
        ok('custom files, access and new chats are explained', $('skillsDlg').textContent.includes('edited skill files are kept') && $('skillsDlg').textContent.includes('custom versions of the same named skill') && $('skillsDlg').textContent.includes('does not revoke tools or connected accounts') && $('skillsDlg').textContent.includes('new chat after the build'));
        const rebuilds = calls('POST', /\/rebuild$/).length, writes = calls('PUT', /\/skills$/).length;
        window.__answer = { ['PUT ' + path]: [{ body: skillReply(['gog'], null) }] };
        await v2SkillsSave();
        eq('unchanged legacy defaults become an explicit selection', calls('PUT', /\/skills$/).slice(writes).map(c => c.body), [{ selected: ['gog'], selectedWas: ['gog'] }]);
        ok('saved choices need no further save', $('skillsSave').disabled);
        ok('saving the legacy default explicitly marks it pending', $('skillsStatus').textContent.includes('changes pending'));
        checked('hatchabot-writing').click();
        const selected = ['gog', 'hatchabot-writing'];
        window.__override[path] = skillReply(selected, ['gog']);
        window.__answer = { ['PUT ' + path]: [{ body: window.__override[path] }] };
        await v2SkillsSave();
        eq('only the selected catalog ids are saved', calls('PUT', /\/skills$/).at(-1).body, { selected, selectedWas: ['gog'] });
        ok('saved selection remains separate from applied selection', $('skillsStatus').textContent.includes('2 selected') && $('skillsStatus').textContent.includes('1 applied at last build') && $('skillsStatus').textContent.includes('changes pending'));
        eq('saving never starts a rebuild', calls('POST', /\/rebuild$/).length, rebuilds);
        v2SkillsClose(); await v2SkillsOpen(a.id);
        ok('reopening reads the persisted selection', checked('gog').checked && checked('hatchabot-writing').checked);
        checked('gog').click(); checked('hatchabot-writing').click();
        window.__answer = { ['PUT ' + path]: [{ body: skillReply([], ['gog']) }] };
        await v2SkillsSave();
        eq('an explicit empty selection is preserved', calls('PUT', /\/skills$/).at(-1).body, { selected: [], selectedWas: selected });
        v2SkillsClose(); window.__answer = { ['GET ' + path]: [{ status: 503, body: { error: 'The library is temporarily unavailable.' } }] };
        await v2SkillsOpen(a.id);
        ok('an unavailable read is not an empty selection ready to save', $('skillsChoices').hidden && $('skillsSave').disabled && $('skillsErr').textContent.includes('unavailable'));
        window.__answer = {};
        a.state = 'ARCHIVED'; window.__override[path] = skillReply([], ['gog'], { canEdit: false, message: 'Restore the agent before changing its skills.' });
        openV2Agent(a.id, 'advanced'); await v2SkillsOpen(a.id);
        await until(() => $('v2RecoveryRow') && !$('v2RecoveryRow').textContent.includes('Loading'));
        ok('Recovery loads for an archived agent with its volume', a.runtimeRef && !$('paneEditEnv') && $('v2RecoveryRow') && !$('v2RecoveryRow').textContent.includes('Loading'));
        ok('archived agents have a readable library with no editing', [...$('skillsChoices').querySelectorAll('input')].every(el => el.disabled) && $('skillsSave').disabled && $('skillsStatus').textContent.includes('Restore'));
        const before = calls('GET', /\/skills$/).length;
        a.role = 'user'; v2RefreshSheet();
        ok('a refresh revoking ownership clears an already open library', !$('skillsDlg').open && !$('skillsChoices').textContent && !$('v2Skills')?.textContent);
        openV2Agent(a.id, 'advanced'); await v2SkillsOpen(a.id);
        ok('members get no library or owner controls', !$('v2Skills') && !$('skillsDlg').open);
        eq('member cannot request the owner selection', calls('GET', /\/skills$/).length, before);
        a.role = 'owner'; a.ops = true; openV2Agent(a.id, 'advanced'); await v2SkillsOpen(a.id);
        ok('the management agent is excluded', !$('v2Skills') && !$('skillsDlg').open);
        eq('management agent did not request a selection', calls('GET', /\/skills$/).length, before);
      } finally { Object.assign(a, was); v2Close(); delete window.__override[path]; window.__answer = {}; }
    },
    skillsSaveKeepsDraft: async () => {
      const realFetch = window.__reply, path = '/v1/agents/a1/skills', replies = [], running = [];
      const checked = id => $('skillsChoices').querySelector('[data-skill="' + id + '"]');
      window.__override[path] = skillReply();
      window.__intercept(`PUT ${path}`, (input, init = {}) => window.__heldReply(resolve => replies.push({ resolve, body: JSON.parse(init.body) })));
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); checked('hatchabot-writing').click();
        const saving = v2SkillsSave(); running.push(saving);
        eq('the first save carries the draft', replies[0].body, { selected: ['gog', 'hatchabot-writing'], selectedWas: ['gog'] });
        ok('choices and Save are disabled during the request', [...$('skillsChoices').querySelectorAll('input')].every(el => el.disabled) && $('skillsSave').disabled);
        await v2SkillsSave(); eq('a second press cannot duplicate the save', replies.length, 1);
        replies[0].resolve(new Response(JSON.stringify({ error: 'The selection could not be saved (made up).' }), { status: 503 })); await saving;
        ok('failure retains the choices and offers retry', checked('hatchabot-writing').checked && !$('skillsSave').disabled && $('skillsErr').textContent.includes('could not be saved'));
        window.__override[path] = skillReply(['gog'], ['gog'], { canEdit: false, message: 'An operation is under way. Try again later.' });
        await v2SkillsRead();
        ok('a busy recheck retains the draft but disables saving', checked('hatchabot-writing').checked && $('skillsSave').disabled && $('skillsStatus').textContent.includes('under way'));
        window.__override[path] = skillReply(); await v2SkillsRead();
        ok('a later recheck makes the same draft editable again', checked('hatchabot-writing').checked && !$('skillsSave').disabled);
        const retry = v2SkillsSave(); running.push(retry);
        replies[1].resolve(new Response(JSON.stringify(skillReply(['gog', 'hatchabot-writing'])))); await retry;
        ok('successful retry keeps its selection and clears the error', checked('hatchabot-writing').checked && $('skillsSave').disabled && !$('skillsErr').textContent);
      } finally {
        v2SkillsClose(); for (const r of replies) r.resolve(new Response(JSON.stringify({ error: 'Cleanup' }), { status: 503 }));
        await Promise.allSettled(running); window.__reply = realFetch; delete window.__override[path]; v2Close();
      }
    },
    skillsReadsStayCurrent: async () => {
      const realFetch = window.__reply, pending = [], allReads = [], runs = [];
      const was = { person: pagePerson, away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, enrol: window.__sfEnrolShown, wanted: pageReloadWanted, reloads: window.__reloads };
      const answer = (entry, r) => entry.resolve(new Response(JSON.stringify(r)));
      window.__intercept(['GET /v1/agents/a1/skills', 'GET /v1/agents/a2/skills'], (input, init = {}) => window.__heldReply(resolve => { const entry = { path: String(input), resolve }; pending.push(entry); allReads.push(entry); }));
      try {
        openV2Agent('a1', 'advanced'); const first = v2SkillsOpen('a1'); runs.push(first);
        const old = pending.splice(0);
        openV2Agent('a2', 'advanced'); const second = v2SkillsOpen('a2'); runs.push(second);
        pending.splice(0).forEach(e => answer(e, skillReply(['hatchabot-writing']))); await second;
        old.forEach(e => answer(e, skillReply(['gog']))); await first;
        eq('the old agent cannot replace the current library', [$('skillsAgent').textContent, [...$('skillsChoices').querySelectorAll('input:checked')].map(el => el.dataset.skill)], [v2Find('a2').name, ['hatchabot-writing']]);
        const older = v2SkillsRead(); runs.push(older); const early = pending.pop();
        const newer = v2SkillsRead(); runs.push(newer); const late = pending.pop();
        answer(late, skillReply(['hatchabot-planning'])); await newer; answer(early, skillReply(['gog'])); await older;
        ok('the newer read wins', $('skillsChoices').querySelector('[data-skill="hatchabot-planning"]').checked);
        const beforeClose = v2SkillsRead(); runs.push(beforeClose); const closed = pending.pop();
        v2SkillsClose(); const reopened = v2SkillsOpen('a2'); runs.push(reopened); answer(pending.pop(), skillReply(['hatchabot-research'])); await reopened;
        answer(closed, skillReply(['gog'])); await beforeClose;
        ok('reopening the same agent does not revive an earlier answer', $('skillsChoices').querySelector('[data-skill="hatchabot-research"]').checked);
        const ending = v2SkillsRead(); runs.push(ending); const signedOut = pending.pop();
        const card = $('v2Skills');
        pageSessionEnded(); answer(signedOut, skillReply(['gog'])); await ending;
        ok('session end clears and cannot restore skill choices', !$('skillsDlg').open && !$('skillsChoices').textContent && !$('v2Skills') && !card.querySelector('button'));
        pagePersonAway = false; pageSignedOut = false; pagePerson = 'skills-person-a';
        openV2Agent('a2', 'advanced');
        const changing = v2SkillsOpen('a2'); runs.push(changing); const account = pending.pop();
        pagePersonIs('skills-person-b'); answer(account, skillReply(['gog'])); await changing;
        ok('another account cannot inherit the previous library', !$('skillsDlg').open && !$('skillsChoices').textContent);
      } finally {
        v2SkillsClose(); allReads.forEach(e => answer(e, skillReply())); await Promise.allSettled(runs); window.__reply = realFetch; v2Close();
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted; window.__reloads = was.reloads;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__sfEnrolShown = was.enrol;
      }
    },
    skillsSaveReopenFencesOldReads: async () => {
      const realFetch = window.__reply, path = '/v1/agents/a1/skills', runs = [], replies = [];
      let holdRead = false, readReply;
      window.__override[path] = skillReply();
      window.__intercept([`GET ${path}`, `PUT ${path}`], (input, init = {}) => {
        if (String(input) !== path) return realFetch(input, init);
        if (init.method === 'PUT') return window.__heldReply(resolve => replies.push(resolve));
        if (holdRead) return window.__heldReply(resolve => { readReply = resolve; });
        return realFetch(input, init);
      });
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1');
        $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').click();
        const saving = v2SkillsSave(); runs.push(saving);
        v2SkillsClose(); holdRead = true;
        const reopening = v2SkillsOpen('a1'); runs.push(reopening);
        ok('a new opening has an in-flight read', typeof readReply === 'function');
        replies[0](new Response(JSON.stringify(skillReply(['gog', 'hatchabot-writing'])))); await saving;
        readReply(new Response(JSON.stringify(skillReply()))); await reopening;
        ok('a pre-save read cannot re-enable old choices after the save finishes', $('skillsSave').disabled && $('skillsErr').textContent.includes('changed while reading'));
        holdRead = false; window.__override[path] = skillReply(['gog', 'hatchabot-writing']); await v2SkillsRead();
        ok('a fresh read shows the saved choice', $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').checked && !$('skillsErr').textContent);
        $('skillsChoices').querySelector('[data-skill="hatchabot-planning"]').click();
        const lateSave = v2SkillsSave(); runs.push(lateSave);
        v2SkillsClose(); await v2SkillsOpen('a1');
        ok('reopening during a save blocks another write', [...$('skillsChoices').querySelectorAll('input')].every(el => el.disabled) && $('skillsStatus').textContent.includes('previous save'));
        await v2SkillsSave(); eq('reopening cannot duplicate the write', replies.length, 2);
        window.__override['/v1/agents/a2/skills'] = skillReply(['hatchabot-research']);
        openV2Agent('a2', 'advanced'); await v2SkillsOpen('a2');
        replies[1](new Response(JSON.stringify({ error: 'First agent save failed.' }), { status: 503 })); await lateSave;
        ok('a late save failure cannot overwrite another agent dialog', $('skillsAgent').textContent === v2Find('a2').name && !$('skillsErr').textContent && $('skillsChoices').querySelector('[data-skill="hatchabot-research"]').checked);
      } finally {
        v2SkillsClose(); holdRead = false; readReply?.(new Response(JSON.stringify(skillReply())));
        replies.forEach(resolve => resolve(new Response(JSON.stringify({ error: 'Cleanup' }), { status: 503 })));
        await Promise.allSettled(runs); window.__reply = realFetch; delete window.__override[path]; delete window.__override['/v1/agents/a2/skills']; v2Close();
      }
    },
    skillsAvailabilityIsExplicit: async () => {
      const path = '/v1/agents/a1/skills', statusPath = path + '/status';
      const checks = () => calls('GET', /\/skills\/status$/).length;
      const text = () => $('skillsAvailability').textContent;
      window.__override[path] = skillReply(); window.__override[statusPath] = skillAvailabilityReply();
      try {
        const before = checks();
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillsRead(); v2RefreshSheet();
        eq('opening, rechecking selections and sheet polling never probe the runtime', checks(), before);
        ok('the runtime check starts only on request', text().includes('Not checked') && !$('skillsCheck').disabled);
        await v2SkillsCheck();
        eq('one explicit runtime check', checks(), before + 1);
        ok('visible instructions are distinguished from actual use', text().includes('Instructions available') && $('skillsDlg').textContent.includes('no AI task or external service was tested'));
        ok('account discovery does not promise valid credentials', text().includes('Google account found; sign-in and scopes were not tested'));
        ok('a browser setting does not promise a working browser', text().includes('running it and its permissions were not tested'));
        ok('web tool limits are stated per conversation', text().includes('availability varies by conversation'));
        const labels = [['disabled', 'Disabled in the runtime'], ['blocked', 'Blocked by runtime policy'], ['missing_requirements', 'Missing runtime requirements'], ['not_installed', 'Instructions not found'], ['unavailable', 'Could not check this skill']];
        const mixed = skillAvailabilityReply();
        mixed.skills.forEach((s, i) => { s.status = labels[i][0]; });
        mixed.skills[2].missing = { tools: 2, environment: 1, configuration: 1, platform: 1 };
        mixed.skills[0].dependencies[0].status = 'missing'; mixed.skills[2].dependencies[0].status = 'missing';
        window.__override[statusPath] = mixed; await v2SkillsCheck();
        ok('each failure mode has its own fixed label', labels.every(([, label]) => text().includes(label)));
        ok('missing requirements are counts, separate from account and browser setup', text().includes('2 tools, 1 environment setting, 1 configuration setting, 1 platform requirement') && text().includes('No Google account found') && text().includes('Browser is not enabled'));
        for (const [status, words] of [['not_running', 'Start the agent'], ['busy', 'Another operation'], ['unsupported', 'does not support'], ['unavailable', 'Could not check runtime']]) {
          window.__override[statusPath] = { status, skills: [] }; await v2SkillsCheck();
          ok(status + ' is clear and replaces earlier runtime results', text().includes(words) && !text().includes('Instructions available') && !$('skillsAvailability').querySelector('button'));
        }
        window.__override[statusPath] = { status: '<img src=x onerror=alert(1)>', skills: [] }; await v2SkillsCheck();
        ok('unknown status is safely unavailable', text().includes('Could not check runtime') && !$('skillsAvailability').querySelector('img'));
        window.__override[statusPath] = skillAvailabilityReply(); await v2SkillsCheck();
        await v2SkillsRead(); ok('rereading saved choices clears the runtime result', text().includes('Not checked'));
        await v2SkillsCheck(); $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').click();
        ok('an edited selection clears the runtime result', text().includes('Not checked'));
        await v2SkillsCheck(); window.__answer = { ['PUT ' + path]: [{ body: skillReply(['gog', 'hatchabot-writing']) }] };
        await v2SkillsSave(); ok('saving clears even a more recent runtime check', text().includes('Not checked'));
        const count = checks(); v2SkillsClose(); await v2SkillsOpen('a1');
        ok('reopening starts unchecked', text().includes('Not checked')); eq('reopening does not probe', checks(), count);
      } finally { v2Close(); delete window.__override[path]; delete window.__override[statusPath]; window.__answer = {}; }
    },
    imageAvailabilitySeparatesCredentialsFromGeneration: async () => {
      const path = '/v1/agents/a1/skills', statusPath = path + '/status';
      const selected = skillReply();
      selected.skills.push({ id: 'hatchabot-images', name: 'Image generation', description: 'Create visuals.', requirements: [], version: '1', selected: false, applied: false });
      window.__override[path] = selected;
      const text = () => $('skillsAvailability').textContent;
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1');
        const writes = calls('POST', /./).length + calls('PUT', /./).length;
        for (const [status, words] of [
          ['present', 'reports a configured image-generation provider'],
          ['missing', 'unavailable with this runtime’s current tools and provider configuration'],
          ['unchecked', 'generation was not checked'],
        ]) {
          window.__override[statusPath] = { status: 'checked', skills: [{ id: 'hatchabot-images', status: 'available', dependencies: [{ kind: 'image_generation', status }] }] };
          await v2SkillsCheck();
          ok(status + ' has its own availability explanation', text().includes(words));
          ok(status + ' leaves code-created visuals available without an image key', text().includes('Diagrams, charts and SVG artwork written as code need no image-provider key'));
          if (status === 'present') ok('configuration never implies successful generation', text().includes('no image was generated') && text().includes('Provider access and quota were not tested'));
          if (status === 'missing') ok('missing credentials name the machine owner’s setup and rebuild path', text().includes('The machine owner can save') && text().includes('Settings → AI → Voice & media') && text().includes('applies on Rebuild'));
        }
        eq('checking images never starts generation or saves a setting', calls('POST', /./).length + calls('PUT', /./).length, writes);
      } finally { v2Close(); delete window.__override[path]; delete window.__override[statusPath]; }
    },
    skillsAvailabilitySetupLinks: async () => {
      const path = '/v1/agents/a1/skills', statusPath = path + '/status';
      window.__override[path] = skillReply(); window.__override[statusPath] = skillAvailabilityReply();
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillsCheck();
        const writes = calls('PUT', /\/skills$/).length, rebuilds = calls('POST', /\/rebuild$/).length;
        $('skillsAvailability').querySelector('[data-skills-setup="google_accounts"]').click();
        ok('Connections opens this agent Data tab', !$('skillsDlg').open && v2AgentId === 'a1' && v2Tab === 'knowledge' && $('v2Pane').contains($('paneEditConn')));
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillsCheck();
        $('skillsAvailability').querySelector('[data-skills-setup="browser"]').click();
        ok('Browser settings stays with this agent', !$('skillsDlg').open && v2AgentId === 'a1' && v2Tab === 'advanced' && document.activeElement === $('v2Browser'));
        await v2SkillsOpen('a1'); $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').click(); await v2SkillsCheck();
        window.__confirmAnswer = false;
        $('skillsAvailability').querySelector('[data-skills-setup="google_accounts"]').click();
        ok('a declined navigation keeps unsaved skill choices', $('skillsDlg').open && $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').checked);
        v2SkillsSetup('https://example.com/untrusted');
        ok('an arbitrary setup destination cannot navigate', $('skillsDlg').open && v2Tab === 'advanced');
        eq('setup navigation neither saves nor rebuilds', [calls('PUT', /\/skills$/).length, calls('POST', /\/rebuild$/).length], [writes, rebuilds]);
      } finally { window.__confirmAnswer = true; v2Close(); delete window.__override[path]; delete window.__override[statusPath]; }
    },
    skillsInstructionPreviewAndRollback: async () => {
      const path = '/v1/agents/a1/skills', file = path + '/hatchabot-writing/file';
      window.__override[path] = skillReply(); window.__override[file] = skillFileReply();
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1');
        const before = calls('GET', /\/skills\/[^/]+\/file$/).length;
        eq('library does not automatically read private instructions', calls('GET', /\/skills\/[^/]+\/file$/).length, before);
        await v2SkillOpen('hatchabot-writing');
        const el = $('skillDetail');
        ok('preview compares installed and catalog bytes as text', el.textContent.includes('My local <img src=x> notes') && el.textContent.includes('+ New catalog instructions') && !el.querySelector('img'));
        ok('customized instructions cannot use the ordinary update action', el.querySelector('[data-skill-action="update"]').disabled);
        const writes = calls('POST', /\/skills\/[^/]+\/file$/).length;
        window.__confirmAnswer = false; await v2SkillChange('replace');
        eq('declining replacement sends nothing', calls('POST', /\/skills\/[^/]+\/file$/).length, writes);
        window.__confirmAnswer = true;
        const updated = skillFileReply({ revision: 'd'.repeat(64), state: 'current', canUpdate: false, canReplace: false });
        window.__answer = { ['POST ' + file]: [{ body: updated }, { body: skillFileReply() }] };
        await v2SkillChange('replace');
        const sent = calls('POST', /\/skills\/[^/]+\/file$/).at(-1);
        ok('replacement compares exactly the previewed revision', sent.body.action === 'replace' && sent.body.expectedRevision === 'a'.repeat(64));
        await v2SkillChange('rollback');
        const rolled = calls('POST', /\/skills\/[^/]+\/file$/).at(-1).body;
        ok('rollback compares the replacement revision', rolled.action === 'rollback' && rolled.expectedRevision === 'd'.repeat(64));
        ok('restored custom instructions remain visible', el.textContent.includes('Customized instructions'));
        window.__answer = { ['POST ' + file]: [{ status: 409, body: { error: 'Changed meanwhile. Refresh preview.' } }] };
        await v2SkillChange('replace');
        ok('a stale edit clears unsafe mutation controls', el.textContent.includes('Changed meanwhile') && !el.querySelector('[data-skill-action]'));
      } finally { window.__confirmAnswer = true; window.__answer = {}; delete window.__override[path]; delete window.__override[file]; v2Close(); }
    },
    skillsPracticeTaskEvidence: async () => {
      const path = '/v1/agents/a1/skills', file = path + '/hatchabot-writing/file', trial = path + '/hatchabot-writing/try';
      const a = v2Find('a1'), was = { busy: a.busy, state: a.state };
      window.__override[path] = skillReply(); window.__override[file] = skillFileReply();
      try {
        a.state = 'RUNNING'; openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillOpen('hatchabot-writing');
        const before = calls('POST', /\/skills\/[^/]+\/try$/).length;
        ok('practice describes its scope and spending limit accurately', $('skillDetail').textContent.includes('no guaranteed dollar cap') && $('skillDetail').textContent.includes('does not test external accounts'));
        ok('the actual practice task is visible before spending', $('skillDetail').textContent.includes('Revise the made-up sample without sending it.'));
        window.__answer = { ['POST ' + trial]: [{ body: { status: 'completed', message: 'Practice completed; external services were not tested.', output: '<img src=x> revised sample', evidence: { skillRead: true, fixtureRead: true, toolCalls: 2, codeMode: true }, usage: { total: 240, costUsd: 0.001 } } }] };
        await v2SkillTry();
        eq('practice is an explicit single POST', calls('POST', /\/skills\/[^/]+\/try$/).length, before + 1);
        eq('practice binds the installed instruction revision', calls('POST', /\/skills\/[^/]+\/try$/).at(-1).body, { expectedRevision: 'a'.repeat(64) });
        ok('observed reads and model output are presented safely', $('skillTrialResult').textContent.includes('Skill read: observed') && $('skillTrialResult').textContent.includes('240 tokens') && !$('skillTrialResult').querySelector('img'));
        a.busy = true; v2SkillsSyncAvailability(skillsOpening);
        ok('own temporary busy state does not erase the practice report', !$('skillDetail').hidden && $('skillTrialResult').textContent.includes('revised sample'));
        a.busy = false;
        window.__answer = { ['POST ' + trial]: [{ body: { status: 'not_observed', message: 'Skill use was not observed.', evidence: { skillRead: false, fixtureRead: false, toolCalls: 0, codeMode: null } } }] };
        await v2SkillTry();
        ok('missing evidence replaces the earlier success', $('skillTrialResult').textContent.includes('Skill use was not observed') && !$('skillTrialResult').textContent.includes('revised sample'));
      } finally { Object.assign(a, was); window.__answer = {}; delete window.__override[path]; delete window.__override[file]; v2Close(); }
    },
    skillsWritesRecoverAfterReopen: async () => {
      const realFetch = window.__reply, path = '/v1/agents/a1/skills', file = path + '/hatchabot-writing/file', pending = [], runs = [];
      const a = v2Find('a1'), updatedAt = a.updatedAt;
      window.__override[path] = skillReply(); window.__override[file] = skillFileReply();
      window.__intercept(`POST ${file}`, () => window.__heldReply(resolve => pending.push(resolve)));
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillOpen('hatchabot-writing');
        const old = v2SkillChange('replace'); runs.push(old); await until(() => pending.length === 1); v2SkillsClose(); await v2SkillsOpen('a1'); // sent once asked (askConfirm, HB-1626)
        ok('a reopened library waits for the existing file change', $('skillsRecheck').disabled);
        pending[0](new Response(JSON.stringify(skillFileReply({ state: 'current', agentUpdatedAt: '2026-11-15T18:00:00Z' })))); await old;
        ok('finishing the old change enables fresh Recheck without restoring old data', !$('skillsRecheck').disabled && $('skillDetail').hidden && $('skillsErr').textContent.includes('Recheck'));
        await v2SkillsRead(); await v2SkillOpen('hatchabot-writing');
        const next = v2SkillChange('replace'); runs.push(next); await until(() => pending.length === 2);
        a.updatedAt = '2026-11-15T18:02:00Z';
        pending[1](new Response(JSON.stringify(skillFileReply({ state: 'current', agentUpdatedAt: '2026-11-15T18:01:00Z' })))); await next;
        eq('a delayed reply cannot rewind a newer roster revision', a.updatedAt, '2026-11-15T18:02:00Z');
        ok('a later change requires a fresh preview', $('skillDetail').textContent.includes('changed again') && !$('skillDetail').querySelector('[data-skill-action]'));
      } finally { a.updatedAt = updatedAt; window.__reply = realFetch; for (const resolve of pending) resolve(new Response('{}')); await Promise.allSettled(runs); delete window.__override[path]; delete window.__override[file]; v2Close(); }
    },
    skillsPreviewDropsLateResults: async () => {
      const realFetch = window.__reply, pending = [], runs = [];
      window.__override['/v1/agents/a1/skills'] = skillReply(); window.__override['/v1/agents/a2/skills'] = skillReply();
      window.__intercept(['GET /v1/agents/a1/skills/hatchabot-writing/file', 'GET /v1/agents/a2/skills/hatchabot-writing/file'], () => window.__heldReply(resolve => pending.push(resolve)));
      const answer = index => pending[index](new Response(JSON.stringify(skillFileReply())));
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); const old = v2SkillOpen('hatchabot-writing'); runs.push(old);
        openV2Agent('a2', 'advanced'); await v2SkillsOpen('a2'); answer(0); await old;
        ok('another agent cannot receive old private instruction text', $('skillDetail').hidden && !$('skillDetail').textContent);
        const prior = v2SkillOpen('hatchabot-writing'); runs.push(prior); v2SkillsClose(); await v2SkillsOpen('a2'); answer(1); await prior;
        ok('close and reopen drops earlier instruction reads', $('skillDetail').hidden && !$('skillDetail').textContent);
        const last = v2SkillOpen('hatchabot-writing'); runs.push(last); v2SkillsForget(); answer(2); await last;
        ok('session invalidation clears private previews', !$('skillsDlg').open && !$('skillDetail').textContent);
      } finally { window.__reply = realFetch; for (const resolve of pending) resolve(new Response('{}')); await Promise.allSettled(runs); delete window.__override['/v1/agents/a1/skills']; delete window.__override['/v1/agents/a2/skills']; v2Close(); }
    },
    skillsAvailabilityStaysWithItsRuntime: async () => {
      const realFetch = window.__reply, pending = [], runs = [], a = v2Find('a1');
      const was = { runtimeRef: a.runtimeRef, updatedAt: a.updatedAt, person: pagePerson, away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, enrol: window.__sfEnrolShown, wanted: pageReloadWanted, reloads: window.__reloads };
      const answer = (entry, response = skillAvailabilityReply()) => entry.resolve(new Response(JSON.stringify(response)));
      window.__override['/v1/agents/a1/skills'] = skillReply(); window.__override['/v1/agents/a2/skills'] = skillReply();
      window.__intercept(['GET /v1/agents/a1/skills/status', 'GET /v1/agents/a2/skills/status'], (input, init) => window.__heldReply(resolve => pending.push({ path: String(input), resolve })));
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1');
        const first = v2SkillsCheck(); runs.push(first); await v2SkillsCheck();
        eq('a double press starts only one probe', pending.length, 1);
        openV2Agent('a2', 'advanced'); await v2SkillsOpen('a2'); const second = v2SkillsCheck(); runs.push(second);
        answer(pending[1], { status: 'not_running', skills: [] }); await second; answer(pending[0]); await first;
        ok('another agent cannot replace the current status', $('skillsAgent').textContent === v2Find('a2').name && $('skillsAvailability').textContent.includes('Start the agent'));
        const previous = v2SkillsCheck(); runs.push(previous); v2SkillsClose(); await v2SkillsOpen('a2');
        answer(pending[2]); await previous;
        ok('closing and reopening the same agent drops its old check', $('skillsAvailability').textContent.includes('Not checked'));
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); const beforeMove = v2SkillsCheck(); runs.push(beforeMove);
        a.runtimeRef = 'synthetic-replacement-runtime'; v2RefreshSheet(); answer(pending[3]); await beforeMove;
        ok('a runtime change drops an in-flight check', $('skillsAvailability').textContent.includes('Not checked'));
        const current = v2SkillsCheck(); runs.push(current); answer(pending[4]); await current;
        ok('a fresh check can report the new runtime', $('skillsAvailability').textContent.includes('Instructions available'));
        a.updatedAt = '2026-11-15T15:45:00Z'; v2RefreshSheet();
        ok('a later build or settings revision clears a cached check', $('skillsAvailability').textContent.includes('Not checked'));
        const beforeSave = v2SkillsCheck(); runs.push(beforeSave);
        $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').click();
        window.__answer = { 'PUT /v1/agents/a1/skills': [{ body: skillReply(['gog', 'hatchabot-writing']) }] };
        await v2SkillsSave(); answer(pending[5]); await beforeSave;
        ok('a pre-save availability reply cannot restore old results', $('skillsAvailability').textContent.includes('Not checked'));
        const ending = v2SkillsCheck(); runs.push(ending); pageSessionEnded(); answer(pending[6]); await ending;
        ok('session end clears and cannot restore availability', !$('skillsDlg').open && !$('skillsAvailability').textContent);
        pagePersonAway = false; pageSignedOut = false; pagePerson = 'availability-person-a';
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); const changing = v2SkillsCheck(); runs.push(changing);
        pagePersonIs('availability-person-b'); answer(pending[7]); await changing;
        ok('another account cannot inherit the earlier availability result', !$('skillsDlg').open && !$('skillsAvailability').textContent);
      } finally {
        v2SkillsClose(); pending.forEach(e => answer(e)); await Promise.allSettled(runs); window.__reply = realFetch; window.__answer = {};
        a.runtimeRef = was.runtimeRef; a.updatedAt = was.updatedAt;
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted; window.__reloads = was.reloads;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__sfEnrolShown = was.enrol;
        delete window.__override['/v1/agents/a1/skills']; delete window.__override['/v1/agents/a2/skills']; v2Close();
      }
    },
    voiceCardReadiness: async () => {
      const a = v2Find('a1'), role = a.role, state = a.state, slug = a.slug;
      const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      const media = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      let microphones = 0;
      const setMedia = (available) => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: available ? { getUserMedia() { microphones++; throw new Error('Microphone must not open automatically'); } } : undefined });
      const read = async (status) => {
        window.__override['/v1/agents/a1/voice'] = { status, provider: 'Example voice provider' };
        $('v2VoiceRecheck').click();
        await until(() => $('v2Voice')?.dataset.status === status);
      };
      try {
        a.state = 'RUNNING'; a.role = 'owner'; setMedia(true);
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        window.__override['/v1/agents/a1/voice'] = { status: 'configured', provider: 'Example voice provider' };
        openV2Agent('a1', 'advanced');
        ok('Talk Agent setup hint is visible during the check', $('v2Voice').textContent.includes('Set up Talk links voice to ' + slug + ' and uses voice credentials already available to this agent.'));
        await until(() => $('v2Voice')?.dataset.status === 'configured');
        eq('configured reports runtime evidence without claiming a tested call', $('v2Voice').querySelector('[role="status"]').textContent, 'Runtime reports voice configured; a call has not been tested.');
        ok('the provider and separate Telegram path are explained', $('v2Voice').textContent.includes('Example voice provider') && $('v2Voice').textContent.includes('Telegram voice-note transcription is separate'));
        ok('explicit configure and try controls', !$('v2VoiceConfigure').disabled && !$('v2VoiceTry').disabled);
        eq('opening and checking never requests the microphone', microphones, 0);
        for (const status of ['unconfigured', 'not_running', 'busy', 'unsupported', 'unavailable']) {
          await read(status);
          ok(status + ' does not offer a call', $('v2VoiceTry').disabled);
          eq(status + ' settings availability', $('v2VoiceConfigure').disabled, !['unconfigured', 'unavailable'].includes(status));
          ok(status + ' says more than a raw status', $('v2Voice').querySelector('[role="status"]').textContent.length > 25);
          ok(status + ' keeps the Talk Agent setup hint', $('v2Voice').textContent.includes('Set up Talk links voice to ' + slug));
          if (status === 'unconfigured') ok('unconfigured describes runtime evidence', $('v2Voice').textContent.includes('Runtime does not report a configured Talk provider.'));
          if (status === 'unavailable') ok('unavailable names Talk Agent and provider configuration', $('v2Voice').textContent.includes('Set up Talk can repair its agent selection; use Voice settings for provider configuration, then Recheck.'));
        }
        a.slug = 'voice<em>check</em>&"test"'; await read('configured');
        eq('the setup hint preserves the exact slug as text', $('v2Voice').querySelector('code').textContent, a.slug);
        ok('the slug cannot introduce markup', !$('v2Voice').querySelector('em'));
        a.slug = slug;
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
        await read('configured');
        ok('plain HTTP explains HTTPS and offers neither console action', $('v2Voice').textContent.includes('needs HTTPS') && $('v2VoiceConfigure').disabled && $('v2VoiceTry').disabled);
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        setMedia(false); await read('configured');
        ok('no microphone API leaves settings available, but no call', $('v2Voice').textContent.includes('does not offer microphone access') && !$('v2VoiceConfigure').disabled && $('v2VoiceTry').disabled);
        eq('no recording attempt, including failures', microphones, 0);
        a.role = 'user'; openV2Agent('a1', 'advanced');
        const reads = calls('GET', /\/v1\/agents\/a1\/voice$/).length;
        await v2LoadVoice('a1');
        ok('guests see no owner Voice card', !$('v2Voice'));
        eq('guest does not request owner readiness', calls('GET', /\/v1\/agents\/a1\/voice$/).length, reads);
      } finally {
        a.role = role; a.state = state; a.slug = slug; v2Close();
        if (secure) Object.defineProperty(window, 'isSecureContext', secure); else delete window.isSecureContext;
        if (media) Object.defineProperty(navigator, 'mediaDevices', media); else delete navigator.mediaDevices;
        delete window.__override['/v1/agents/a1/voice'];
      }
    },
    voiceSetupSavesAndKeepsItsContext: async () => {
      const realFetch = window.__reply, posted = [];
      const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      const media = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      const person = pagePerson;
      let microphones = 0;
      const path = (id) => '/v1/agents/' + id + '/voice';
      const answer = (n, body, status = 200) => posted[n].resolve(new Response(JSON.stringify(body), { status }));
      const show = async (id, body) => {
        window.__override[path(id)] = body;
        v2Close(); openV2Agent(id, 'advanced');
        await until(() => $('v2Voice')?.dataset.agent === id && $('v2Voice').dataset.status === body.status);
      };
      window.__intercept('POST /v1/agents/a1/voice', async (input, init = {}) => {
        const url = String(typeof input === 'string' ? input : input.url);
        if (/\/voice$/.test(url) && init.method === 'POST') return window.__heldReply(resolve => posted.push({ url, body: JSON.parse(init.body), resolve }));
        return realFetch(input, init);
      });
      try {
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia() { microphones++; throw new Error('No automatic microphone'); } } });
        await show('a1', { status: 'unconfigured', reason: 'agent' });
        eq('reading does not configure Talk', posted.length, 0);
        ok('missing owner has an actionable setup control', !$('v2VoiceSetup').disabled && $('v2Voice').textContent.includes('not linked to this agent'));
        const setting = v2SetupVoice('a1'); await until(() => posted.length === 1);
        await v2SetupVoice('a1');
        eq('duplicate setup is suppressed', posted.length, 1);
        eq('setup sends no keys or arbitrary configuration', posted[0].body, {});
        ok('controls wait for the setup result', [...$('v2Voice').querySelectorAll('button')].every(b => b.disabled));
        window.__override[path('a1')] = { status: 'configured', provider: 'Google' };
        answer(0, window.__override[path('a1')]); await setting;
        ok('successful setup rechecks and offers an explicit call', $('v2Voice').dataset.status === 'configured' && !$('v2VoiceTry').disabled);
        eq('setup does not request microphone access', microphones, 0);

        await show('a1', { status: 'unconfigured', reason: 'credentials' });
        ok('missing credentials explain the rebuild and expose key settings', $('v2Voice').textContent.includes('Rebuild the agent') && $('v2VoiceKeys'));
        $('v2VoiceKeys').click();
        await until(() => aiDlg.open && $('mediaKeyDrawer').open);
        ok('key settings opens the actual Connections drawer', !v2AgentDlg.open && $('mediaKeyDrawer').open);
        aiDlg.close();

        await show('a1', { status: 'unconfigured', reason: 'agent' });
        const stale = v2SetupVoice('a1'); await until(() => posted.length === 2);
        await show('a2', { status: 'unconfigured', reason: 'credentials' });
        answer(1, { status: 'configured', provider: 'Google' }); await stale;
        ok('an earlier setup cannot replace another agent', $('v2Voice').dataset.agent === 'a2' && $('v2Voice').dataset.status === 'unconfigured' && $('v2VoiceTry').disabled);

        await show('a1', { status: 'unconfigured', reason: 'agent' });
        const reopened = v2SetupVoice('a1'); await until(() => posted.length === 3);
        v2Close(); await show('a1', { status: 'unconfigured', reason: 'agent' });
        ok('reopening cannot submit a concurrent setup', $('v2VoiceSetup').disabled);
        window.__override[path('a1')] = { status: 'configured', provider: 'Google' };
        const beforeRead = calls('GET', path('a1')).length;
        answer(2, window.__override[path('a1')]); await reopened;
        eq('completion asks the mounted card to read once', calls('GET', path('a1')).length - beforeRead, 1);
        ok('a reopened card receives a fresh read after completion', $('v2Voice').dataset.status === 'configured' && !$('v2VoiceTry').disabled);

        await show('a1', { status: 'unconfigured', reason: 'agent' });
        const failed = v2SetupVoice('a1'); await until(() => posted.length === 4);
        answer(3, { error: 'Setup could not be verified.' }, 502); await failed;
        ok('a failed setup can be retried without claiming readiness', !$('v2VoiceSetup').disabled && $('v2VoiceTry').disabled);

        const obsolete = v2SetupVoice('a1'); await until(() => posted.length === 5);
        pagePerson = 'other-voice-owner';
        answer(4, { status: 'configured', provider: 'Google' }); await obsolete;
        eq('account change discards the old completion', $('v2Voice').dataset.status, 'saving');
        ok('every completion releases the local request guard', !voiceWrites.has('a1'));
        eq('none of the setup paths records audio', microphones, 0);
      } finally {
        window.__reply = realFetch; pagePerson = person;
        for (const item of posted) item.resolve(new Response('{"status":"unavailable"}', { status: 200 }));
        delete window.__override[path('a1')]; delete window.__override[path('a2')];
        v2Close(); if (aiDlg.open) aiDlg.close();
        if (secure) Object.defineProperty(window, 'isSecureContext', secure); else delete window.isSecureContext;
        if (media) Object.defineProperty(navigator, 'mediaDevices', media); else delete navigator.mediaDevices;
      }
    },
    voiceConsoleDestinations: async () => {
      seenReply('a1');
      const a = v2Find('a1'), media = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      const stem = '/v1/agents/a1', token = 'made-up-voice-token +/#';
      let microphones = 0;
      try {
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia() { microphones++; throw new Error('No automatic microphone'); } } });
        for (const [path, body] of Object.entries({ '/voice': { status: 'configured' }, '/console/access': { role: 'owner', console: 'token' }, '/gateway': { token }, '/console/pending': { pending: 0 } })) window.__override[stem + path] = body;
        if (consoleDlg.open) closeConsole();
        consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        openV2Agent(a.id, 'advanced');
        await until(() => $('v2Voice')?.dataset.status === 'configured');
        $('v2VoiceConfigure').click();
        const settings = stem + '/console-ui/settings/talk#token=' + encodeURIComponent(token);
        await until(() => $('consoleFrame').getAttribute('src') === settings);
        const frame = $('consoleFrame'), gateways = calls('GET', /\/v1\/agents\/a1\/gateway$/).length;
        ok('Configure opens settings in the existing console', consoleDlg.open && !v2AgentDlg.open);
        openV2Agent(a.id, 'advanced');
        await until(() => $('v2Voice')?.dataset.status === 'configured');
        $('v2VoiceTry').click();
        const chat = stem + '/console-ui/chat?session=' + encodeURIComponent('agent:' + a.slug + ':main') + '#token=' + encodeURIComponent(token);
        await until(() => frame.getAttribute('src') === chat);
        ok('Try reuses the same frame', $('consoleFrame') === frame);
        eq('and keeps its token without fetching another', calls('GET', /\/v1\/agents\/a1\/gateway$/).length, gateways);
        eq('the remembered URL follows the explicit view', consoleTabs.find(t => t.id === a.id).url, chat);
        await openGateway(a.id, a.slug, 'voice-settings');
        eq('cached Configure also navigates', frame.getAttribute('src'), settings);
        await openGateway(a.id, a.slug);
        eq('plain open preserves the cached place', frame.getAttribute('src'), settings);
        await openGateway(a.id, a.slug, '../other');
        eq('arbitrary view is refused', frame.getAttribute('src'), settings);
        ok('the page address never contains the credential', !location.href.includes('token='));
        closeConsole();
        window.__override[stem + '/console/access'] = { role: 'owner', console: 'identity' };
        await openGateway(a.id, 'different-agent', 'chat');
        const identityChat = stem + '/console-ui/chat?session=' + encodeURIComponent('agent:' + a.slug + ':main');
        eq('a new identity chat uses this agent and needs no token', $('consoleFrame').getAttribute('src'), identityChat);
        await openGateway(a.id, a.slug, 'voice-settings');
        eq('cached identity settings keep tokenless authentication', $('consoleFrame').getAttribute('src'), stem + '/console-ui/settings/talk');
        closeConsole();
        await openGateway(a.id, a.slug, 'voice-settings');
        eq('new identity settings route too', $('consoleFrame').getAttribute('src'), stem + '/console-ui/settings/talk');
        eq('opening either console view never requests the microphone', microphones, 0);
      } finally {
        v2Close(); if (consoleDlg.open) closeConsole(); consoleTabs = [];
        localStorage.removeItem('hb-console-tabs'); localStorage.removeItem('hb-console-last');
        if (media) Object.defineProperty(navigator, 'mediaDevices', media); else delete navigator.mediaDevices;
        for (const path of ['/voice', '/console/access', '/gateway', '/console/pending']) delete window.__override[stem + path];
      }
    },
    voiceReadsStayWithTheirView: async () => {
      seenReply('a2');
      const realFetch = window.__reply, pending = [];
      let holdConsole = false, consoleReply;
      const was = { person: pagePerson, away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, reloads: window.__reloads, wanted: pageReloadWanted };
      const answer = (entry, status, provider) => { const res = trackedAnswer(JSON.stringify({ status, provider }), { status: 200 }); entry.resolve(res); return res; };
      window.__intercept(['GET /v1/agents/a1/voice', 'GET /v1/agents/a2/voice', 'GET /v1/agents/a2/console/access'], async (input, init = {}) => {
        const path = String(typeof input === 'string' ? input : input.url);
        if (path === '/v1/agents/a1/voice' || path === '/v1/agents/a2/voice') return window.__heldReply(resolve => pending.push({ path, resolve }));
        if (holdConsole && path === '/v1/agents/a2/console/access') return window.__heldReply(resolve => { consoleReply = resolve; });
        return realFetch(input, init);
      });
      try {
        openV2Agent('a1', 'advanced'); await until(() => pending.length === 1);
        openV2Agent('a2', 'advanced'); await until(() => pending.length === 2);
        answer(pending[1], 'configured', 'Second provider');
        await until(() => $('v2Voice')?.dataset.status === 'configured');
        const first = answer(pending[0], 'configured', 'First provider'); await first.handled();
        ok('an old agent cannot replace this one', $('v2Voice').dataset.agent === 'a2' && $('v2Voice').textContent.includes('Second provider') && !$('v2Voice').textContent.includes('First provider'));
        const older = v2LoadVoice('a2'), newer = v2LoadVoice('a2');
        await until(() => pending.length === 4);
        answer(pending[3], 'unconfigured'); await newer;
        answer(pending[2], 'configured', 'Outdated provider'); await older;
        eq('the latest recheck wins', $('v2Voice').dataset.status, 'unconfigured');
        const closed = v2LoadVoice('a2'); await until(() => pending.length === 5);
        const oldCard = $('v2Voice'); v2Close();
        openV2Agent('a2', 'advanced'); await until(() => pending.length === 6);
        answer(pending[5], 'unconfigured'); await until(() => $('v2Voice')?.dataset.status === 'unconfigured');
        answer(pending[4], 'configured', 'Closed provider'); await closed;
        ok('a closed card stays untouched after reopening the same agent', !oldCard.textContent.includes('Closed provider') && $('v2Voice').dataset.status === 'unconfigured');

        window.__override['/v1/agents/a2/console/access'] = { role: 'owner', console: 'identity' };
        window.__override['/v1/agents/a2/console/pending'] = { pending: 0 };
        await openGateway('a2', v2Find('a2').slug, 'chat');
        const ending = v2LoadVoice('a2'); await until(() => pending.length === 7);
        const endingCard = $('v2Voice');
        pageSessionEnded();
        ok('session end closes every console frame', !consoleDlg.open && [...$('consoleFrames').querySelectorAll('iframe')].every(f => f.getAttribute('src') === 'about:blank'));
        ok('session end removes owner voice controls', !$('v2Voice') && !endingCard.querySelector('button') && endingCard.textContent.includes('Sign in again'));
        answer(pending[6], 'configured', 'Signed out provider'); await ending;
        ok('the ended session cannot restore its result', !$('v2Voice') && !endingCard.textContent.includes('Signed out provider'));
        // A console open can also still be waiting when the session ends. Its late access
        // result must not fetch the old owner's gateway credential or reopen the frame.
        pagePersonAway = false; pageSignedOut = false; holdConsole = true;
        const gatewayReads = calls('GET', /\/v1\/agents\/a2\/gateway$/).length;
        const opening = openGateway('a2', v2Find('a2').slug, 'voice-settings');
        await until(() => consoleReply);
        pageSessionEnded();
        consoleReply(new Response(JSON.stringify({ role: 'owner', console: 'token' }), { status: 200 }));
        await opening; holdConsole = false;
        ok('a late console response cannot reopen after logout', !consoleDlg.open && [...$('consoleFrames').querySelectorAll('iframe')].every(f => f.getAttribute('src') === 'about:blank'));
        eq('nor fetch the former session credential', calls('GET', /\/v1\/agents\/a2\/gateway$/).length, gatewayReads);
        pagePersonAway = false; pageSignedOut = false; pagePerson = 'voice-person-a';
        openV2Agent('a2', 'advanced'); await until(() => pending.length === 8);
        const previousCard = $('v2Voice');
        pagePersonIs('voice-person-b');
        const previous = answer(pending[7], 'configured', 'Previous account provider'); await previous.handled();
        ok('an account switch closes the sheet and drops its check', !v2AgentDlg.open && !previousCard.textContent.includes('Previous account provider'));
      } finally {
        window.__reply = realFetch; v2Close(); if (consoleDlg.open) closeConsole(); consoleTabs = [];
        for (const entry of pending) answer(entry, 'unavailable');
        delete window.__override['/v1/agents/a2/console/access']; delete window.__override['/v1/agents/a2/console/pending'];
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__reloads = was.reloads;
      }
    },
    // Console tabs and the quick switcher (Chris, 2026-10-07): one frame per open agent, switching never reloads.
    consoleMathStandardDeviation: async () => {
      await withConsoleMath(async ({ add }) => {
        const population = '\\sigma=\\sqrt{\\frac{1}{N}\\sum_{i=1}^{N}(x_i-\\mu)^2}';
        const sample = 's=\\sqrt{\\frac{1}{n-1}\\sum_{i=1}^{n}(x_i-\\bar{x})^2}';
        const raw = '**Standard deviation**\n\n$$' + population + '$$\n\nFor a sample:\n\n\\[' + sample + '\\]\n\nKeep this explanation.';
        // Markdown consumes the escaped display brackets. The raw message attribute still
        // retains them, just as the real OpenClaw bubble does.
        const m = add({ raw, html: '<p><strong>Standard deviation</strong></p><p>$$' + population + '$$</p><p>For a sample:</p><p>[' + sample + ']</p><p>Keep this explanation.</p>' });
        const heading = m.body.querySelector('strong'), explanation = m.body.lastElementChild;
        await until(() => m.body.querySelectorAll('math').length === 2);
        eq('both formulas retain their original TeX for accessibility', [...m.body.querySelectorAll('annotation[encoding="application/x-tex"]')].map(n => n.textContent), [population, sample]);
        eq('both have real fractions', m.body.querySelectorAll('math mfrac').length, 2);
        eq('both have real square roots', m.body.querySelectorAll('math msqrt').length, 2);
        eq('both have summation operators', [...m.body.querySelectorAll('math mo')].filter(n => n.textContent === '∑').length, 2);
        eq('both are display equations', m.body.querySelectorAll('math[display="block"]').length, 2);
        eq('raw source remains available to upstream Copy', m.bubble.dataset.messageText, raw);
        ok('markdown headings outside equations keep their nodes', m.body.querySelector('strong') === heading);
        ok('explanation outside equations keeps its node', m.body.lastElementChild === explanation);
        m.action.click(); eq('the existing message action remains wired', m.clicks(), 1);
        ok('the message action keeps its node', m.bubble.querySelector('.chat-copy-btn') === m.action);
      });
    },
    consoleMathMixedMarkdownAndStreaming: async () => {
      await withConsoleMath(async ({ add, d }) => {
        const raw = 'Inline $x^2$ and \\(y^2\\).\n\n**Result:** $$\\frac{1}{2}$$';
        const m = add({ raw, streaming: true, html: '<p>Inline $x^2$ and (y^2).</p><p><strong>Result:</strong> $$\\frac{1}{2}$$</p>' });
        const label = m.body.querySelector('strong');
        await sleep(150);
        eq('an active stream is not rewritten', m.body.querySelectorAll('math').length, 0);
        m.bubble.classList.remove('streaming');
        await until(() => m.body.querySelectorAll('math').length === 3);
        eq('only the display delimiter creates a block', m.body.querySelectorAll('math[display="block"]').length, 1);
        ok('mixed markdown keeps its original strong node', m.body.querySelector('strong') === label);
        // A retained bubble is reused by the upstream renderer for a changed message.
        m.bubble.dataset.messageText = 'Updated $z^3$.';
        m.body.replaceChildren(Object.assign(d.createElement('p'), { textContent: 'Updated $z^3$.' }));
        await until(() => m.body.querySelector('annotation')?.textContent === 'z^3');
        eq('replacement content has no stale equations', m.body.querySelectorAll('math').length, 1);
        m.group.hidden = true;
        m.bubble.dataset.messageText = 'Reopened $q_2$.';
        m.body.firstElementChild.textContent = 'Reopened $q_2$.';
        await sleep(150);
        m.group.hidden = false;
        await until(() => m.body.querySelector('annotation')?.textContent === 'q_2');
        // Unrelated mutations and a detached/reinserted retained pane must not render math twice.
        m.group.dataset.fixtureRevision = '2';
        const owner = m.group.parentNode; m.group.remove(); owner.appendChild(m.group);
        await sleep(150);
        eq('revealing and reattaching a retained message do not duplicate math', m.body.querySelectorAll('math').length, 1);
        ok('the original message action survives upstream content changes', m.bubble.querySelector('.chat-copy-btn') === m.action);
        m.action.click(); eq('the original action still works after updates', m.clicks(), 1);
      });
    },
    consoleMathRetainedNodesAndDetachedEdits: async () => {
      await withConsoleMath(async ({ add, d, pane }) => {
        const m = add({ raw: '$x+1$' });
        await until(() => m.body.querySelector('math'));
        const rendered = m.body.querySelector('.hb-math'), math = m.body.querySelector('math');
        m.bubble.classList.add('selected');
        m.group.classList.add('chat-group--latest-assistant');
        m.action.classList.add('copied'); m.action.disabled = true;
        const sibling = d.createElement('p'); sibling.textContent = 'Unrelated activity'; pane.appendChild(sibling);
        await sleep(150);
        ok('unrelated bubble, group, action and sibling changes retain the math wrapper', m.body.querySelector('.hb-math') === rendered);
        ok('unrelated changes retain the exact MathML node', m.body.querySelector('math') === math);
        const settledMarkup = m.body.innerHTML;
        m.bubble.classList.add('streaming');
        await sleep(150);
        eq('resuming a stream leaves its existing subtree untouched', m.body.innerHTML, settledMarkup);
        ok('resuming a stream preserves existing equation ownership', m.body.querySelector('.hb-math') === rendered && m.body.querySelector('math') === math);
        m.bubble.dataset.messageText = '$z+2$';
        await sleep(150);
        eq('a raw-source update during streaming does not restore old fragments', m.body.innerHTML, settledMarkup);
        m.body.replaceChildren(Object.assign(d.createElement('p'), { textContent: '$z+2$' }));
        await sleep(150);
        eq('new streaming content stays under upstream ownership', m.body.querySelectorAll('math').length, 0);
        m.bubble.classList.remove('streaming');
        await until(() => m.body.querySelector('annotation')?.textContent === 'z+2');
        eq('the new settled source renders once', m.body.querySelectorAll('math').length, 1);
        const textRoot = m.body, owner = m.group.parentNode;
        // A retained pane can change while detached, outside MutationObserver coverage.
        // The same raw attribute and root element must not make that replacement look cached.
        m.group.remove();
        const replacement = Object.assign(d.createElement('p'), { textContent: '$z+2$' });
        textRoot.replaceChildren(replacement);
        owner.appendChild(m.group);
        await until(() => replacement.querySelector('math'));
        ok('detached edits keep the upstream text root', m.bubble.querySelector('.chat-text') === textRoot);
        eq('a reattached replacement subtree is enhanced again', textRoot.querySelectorAll('math').length, 1);
        eq('detached edits preserve the authoritative raw source', m.bubble.dataset.messageText, '$z+2$');
      });
    },
    consoleMathCurrencyCodeAndRoles: async () => {
      await withConsoleMath(async ({ add, d }) => {
        const raw = 'Prices are $5 and $10; save $12.50. An escaped dollar: \\$20.\n\nInline code: \u0060$x^2$\u0060.\n\n\u0060\u0060\u0060tex\n$$\\frac{1}{2}$$\n\u0060\u0060\u0060\n\n[Keep $a+b$](https://example.invalid/notes).\n\nActual math: $x+1$.';
        const html = '<p>Prices are $5 and $10; save $12.50. An escaped dollar: $20.</p><p>Inline code: <code>$x^2$</code>.</p><pre><code>$$\\frac{1}{2}$$\n</code></pre><p><a href="https://example.invalid/notes">Keep $a+b$</a>.</p><p>Actual math: $x+1$.</p>';
        const m = add({ raw, html }), price = m.body.firstElementChild, code = m.body.querySelector('code'), pre = m.body.querySelector('pre'), link = m.body.querySelector('a');
        const user = add({ role: 'user', raw: '$u^2$', html: '<p>$u^2$</p>' });
        const tool = add({ role: 'tool', raw: '$t^2$', html: '<p>$t^2$</p>' });
        const unrelated = d.createElement('div'); unrelated.className = 'chat-text'; unrelated.textContent = '$o^2$'; d.body.appendChild(unrelated);
        await until(() => m.body.querySelector('math'));
        eq('only the ordinary assistant formula is rendered', [...m.body.querySelectorAll('annotation')].map(n => n.textContent), ['x+1']);
        eq('prices and escaped dollars stay plain', price.textContent, 'Prices are $5 and $10; save $12.50. An escaped dollar: $20.');
        ok('the price paragraph retains its node', m.body.firstElementChild === price);
        ok('inline code and fenced code retain their nodes', m.body.querySelector('code') === code && m.body.querySelector('pre') === pre);
        ok('code is never rendered', !code.querySelector('math') && !pre.querySelector('math'));
        ok('links retain their node and label', m.body.querySelector('a') === link && link.textContent === 'Keep $a+b$' && !link.querySelector('math'));
        eq('user formulas stay under user ownership', user.body.textContent, '$u^2$');
        eq('tool results stay under tool ownership', tool.body.textContent, '$t^2$');
        eq('unrelated page text is not processed', unrelated.textContent, '$o^2$');
        ok('no renderer nodes were inserted into user or tool messages', !user.body.querySelector('math') && !tool.body.querySelector('math'));
      });
    },
    consoleMathRawTexAndLitOwnership: async () => {
      await withConsoleMath(async ({ add, d }) => {
        const subscripts = add({ raw: '$$x _1 + y_ 2$$', html: '<p>$$x <em>1 + y</em> 2$$</p>' });
        const spacing = add({ raw: '~~Before~~ $$a~~b~~c$$ ~~After~~', html: '<p><s>Before</s> $$a<s>b</s>c$$ <s>After</s></p>' });
        const quoted = add({ raw: '> $$\n> x_i > 0\n> $$', html: '<blockquote><p>$$\nx_i &gt; 0\n$$</p></blockquote>' });
        const alignedTex = '\n\\begin{aligned}\n    x &= 1 \\\\\n    y &= 2\n\\end{aligned}\n';
        const aligned = add({ raw: '$$' + alignedTex + '$$', html: '<p>$$<br>\\begin{aligned}<br>    x &amp;= 1 \\<br>    y &amp;= 2<br>\\end{aligned}<br>$$</p>' });
        const matrixTex = '\\begin{pmatrix}1 & 2 \\\\ 3 & 4\\end{pmatrix}';
        const matrix = add({ raw: '$$' + matrixTex + '$$', html: '<p>$$\\begin{pmatrix}1 &amp; 2 \\ 3 &amp; 4\\end{pmatrix}$$</p>' });
        const retained = add({ raw: '$x+1$', html: '<p>$x<!--?lit$fixture$-->+1$</p>' });
        const paragraph = retained.body.firstElementChild, marker = paragraph.childNodes[1], before = paragraph.innerHTML;
        await until(() => subscripts.body.querySelector('math') && matrix.body.querySelector('math') && spacing.body.querySelector('math'));
        eq('Markdown strikethrough does not erase TeX spacing', spacing.body.querySelector('annotation').textContent, 'a~~b~~c');
        eq('surrounding strikethrough is preserved', [...spacing.body.querySelectorAll('s')].map(n => n.textContent), ['Before', 'After']);
        await until(() => quoted.body.querySelector('math'));
        eq('quoted formulas omit only Markdown container markers', quoted.body.querySelector('annotation').textContent, '\nx_i > 0\n');
        ok('the surrounding quote stays intact', !!quoted.body.querySelector('blockquote math'));
        await until(() => aligned.body.querySelector('math'));
        eq('paragraph indentation is preserved as TeX, not mistaken for a code block', aligned.body.querySelector('annotation').textContent, alignedTex);
        eq('Markdown emphasis does not erase TeX subscripts', subscripts.body.querySelector('annotation').textContent, 'x _1 + y_ 2');
        eq('both original subscripts become MathML', subscripts.body.querySelectorAll('math msub').length, 2);
        eq('matrix keeps the original double backslash row separator', matrix.body.querySelector('annotation').textContent, matrixTex);
        eq('matrix has two rendered rows', matrix.body.querySelectorAll('math mtable mtr').length, 2);
        eq('a formula crossing a Lit ownership marker is left readable', paragraph.innerHTML, before);
        ok('the original Lit marker is never removed or recreated', paragraph.childNodes[1] === marker && marker.nodeType === d.COMMENT_NODE);
        ok('the adapter does not cross the retained marker', !retained.body.querySelector('math'));
        // A newly finalized subtree without that marker can be enhanced normally.
        retained.body.replaceChildren(Object.assign(d.createElement('p'), { textContent: '$x+1$' }));
        await until(() => retained.body.querySelector('math'));
        eq('a later safe subtree renders once', retained.body.querySelectorAll('math').length, 1);
      });
    },
    consoleMathUntrustedAndMalformedTex: async () => {
      await withConsoleMath(async ({ add, frame }) => {
        const raw = '$\\href{javascript:window.__unsafeMath=1}{click}$\n\n$\\htmlClass{math-injected}{x}$\n\n$\\includegraphics{https://example.invalid/image.png}$\n\nInvalid: $\\frac{1}{$\n\nUnfinished: $$x+1\n\nValid: $v^2$.';
        const m = add({ raw });
        await until(() => [...m.body.querySelectorAll('annotation')].some(n => n.textContent === 'v^2'));
        ok('untrusted TeX cannot create a link or fetch an image', !m.body.querySelector('a, img, iframe, script'));
        ok('untrusted TeX cannot create arbitrary HTML classes', !m.body.querySelector('.math-injected'));
        eq('untrusted commands do not execute JavaScript', frame.contentWindow.__unsafeMath, undefined);
        ok('malformed TeX stays readable', m.body.textContent.includes('\\frac{1}{'));
        ok('an unfinished formula stays readable', m.body.textContent.includes('$$x+1'));
        eq('the raw source stays intact even on parse failures', m.bubble.dataset.messageText, raw);
      });
    },
    consoleApprovalStaysWithItsOpening: async () => {
      seenReply('a1');
      seenReply('a2');
      const realFetch = window.__reply;
      let answer, scanning = false, pendingAnswer;
      window.__intercept(['POST /v1/agents/a1/console/approve', 'GET /v1/agents/a1/console/pending'], (input, init = {}) => {
        const path = String(input);
        if (path === '/v1/agents/a1/console/approve') return window.__heldReply(resolve => { answer = resolve; });
        if (scanning && path === '/v1/agents/a1/console/pending') return window.__heldReply(resolve => { pendingAnswer = resolve; });
        return realFetch(input, init);
      });
      for (const id of ['a1', 'a2']) {
        window.__override['/v1/agents/' + id + '/console/access'] = { role: 'owner', console: 'identity' };
        window.__override['/v1/agents/' + id + '/console/pending'] = { pending: 0 };
      }
      try {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        await openGateway('a1', v2Find('a1').slug);
        const approving = approveConsoleBrowser($('consoleApproveBtn')); await until(() => answer);
        await openGateway('a2', v2Find('a2').slug);
        const frame = $('consoleFrame'), url = frame.getAttribute('src');
        answer(new Response(JSON.stringify({ approved: true }))); await approving;
        eq('a previous agent approval cannot blank the current voice/chat frame', frame.getAttribute('src'), url);
        await sleep(70);
        eq('its delayed reload cannot navigate the current frame either', frame.getAttribute('src'), url);
        scanning = true; answer = null;
        await openGateway('a1', v2Find('a1').slug);
        const checking = autoApproveConsole('a1'); await until(() => pendingAnswer);
        await openGateway('a2', v2Find('a2').slug);
        pendingAnswer(new Response(JSON.stringify({ pending: 1 }))); await checking;
        ok('a late pending read cannot submit approval after leaving its console', !answer);
      } finally {
        scanning = false; if (answer) answer(new Response(JSON.stringify({ approved: false })));
        window.__reply = realFetch; if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        for (const id of ['a1', 'a2']) for (const path of ['/console/access', '/console/pending']) delete window.__override['/v1/agents/' + id + path];
      }
    },
    consoleApprovalWatchEndsOnTheButton: async () => {
      seenReply('a1');
      // HB-1135: the approval watch over with nothing approved, for a browser not approved here before, leaves the
      // Approve button only while OpenClaw's pairing screen shows: a slow first pairing gets it (the screen coming
      // after the watch), a console that asks for no pairing (behind a trusted proxy) does not. Each page here is put
      // in the frame as srcdoc, which this page may read, as it may the real console; the check's own /v1 frame is an
      // error page it may not read, and gets the button.
      const slug = v2Find('a1').slug, OK = 'hb-console-ok:a1';
      const had = (() => { try { return localStorage.getItem(OK); } catch { return null; } })();
      const reads = () => calls('GET', /\/v1\/agents\/a1\/console\/pending$/).length;
      const btn = () => !$('consoleApproveBtn').hidden;
      const CHAT = '<main><h1>Chat</h1><p>Made-up conversation: nothing to approve here.</p></main>';
      // In another language, in a shadow root: what is read is the command every language's screen names.
      const PAIRING = '<div id="app"></div><script>document.getElementById("app").attachShadow({ mode: "open" }).innerHTML ='
        + ' "<h2>Gerätekopplung erforderlich</h2><p>Führe openclaw devices list auf dem Gateway-Host aus.</p>";<\/script>';
      const page = (html) => { $('consoleFrame').srcdoc = html; };
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
      const open = async (known) => {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        if (known) localStorage.setItem(OK, '1'); else localStorage.removeItem(OK);
        const before = reads();
        await openGateway('a1', slug);
        ok('opened, the button hidden', consoleDlg.open && !btn());
        return () => reads() - before >= 40;
      };
      try {
        // A console that asks for no pairing: its chat shows, nothing asked, and no button, then or a minute on.
        let over = await open(false);
        page(CHAT);
        await until(over, 120000);
        await sleep(62000);
        ok('no pairing asked, the chat shown: no button', !btn() && $('consoleCover').hidden);
        // A slow first load: the pairing screen comes after the watch, and the button with it.
        over = await open(false);
        page('<p></p>');
        await until(over, 120000);
        await sleep(5000);
        ok('nothing shown yet: no button', !btn());
        page(PAIRING);
        await until(btn, 10000);
        ok('the pairing screen came: the button', btn() && $('consoleCover').hidden);
        // A frame this page may not read (the check's own): the button, as before.
        over = await open(false);
        await until(over, 120000);
        await until(btn, 10000);
        ok('a frame not read: the button', btn());
        // The pending read fails: the button with the pairing screen, none with the chat.
        window.__answer = { 'GET /v1/agents/a1/console/pending': [{ status: 502, body: { error: 'Bad gateway, for the test.' } }] };
        await open(false);
        page(PAIRING);
        await until(btn, 20000);
        ok('the read failed, the pairing screen: the button, the console uncovered', $('consoleCover').hidden);
        window.__answer = { 'GET /v1/agents/a1/console/pending': [{ status: 502, body: { error: 'Bad gateway, for the test.' } }] };
        await open(true);
        page(CHAT);
        await sleep(64000);
        ok('the read failed, the chat shown: no button', !btn() && $('consoleCover').hidden);
        window.__answer = {};
        // Approved here before: no request is the usual case, and no button.
        over = await open(true);
        await until(over, 120000);
        await sleep(400);
        ok('known here: no button', !btn());
      } finally {
        window.__answer = {};
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        try { if (had === null) localStorage.removeItem(OK); else localStorage.setItem(OK, had); } catch {}
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleApprovalRemembersOnlyWhatItSaw: async () => {
      seenReply('a1');
      // HB-1278: a browser not approved here before is remembered as approved only once a request from it was approved,
      // or its console said it connected (OpenClaw's app's gateway snapshot). No request alone was a slow first load too:
      // remembered then, a later open had no cover, and no button when its pairing screen came. Pages as srcdoc, as in HB-1135's.
      const slug = v2Find('a1').slug, OK = 'hb-console-ok:a1';
      const had = (() => { try { return localStorage.getItem(OK); } catch { return null; } })();
      const reads = () => calls('GET', /\/v1\/agents\/a1\/console\/pending$/).length;
      const btn = () => !$('consoleApproveBtn').hidden;
      const remembered = () => localStorage.getItem(OK) === '1';
      const PAIRING = '<main><h2>Pairing required</h2><p>Run openclaw devices approve on the gateway host.</p></main>';
      // OpenClaw's app, as the console page holds it, saying where its gateway connection is.
      const app = (phase) => '<openclaw-app></openclaw-app><script>document.querySelector("openclaw-app").context = { gateway: { snapshot: { phase: '
        + JSON.stringify(phase) + ' } } };<\/script>';
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
      const open = async (html) => {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        localStorage.removeItem(OK);
        const before = reads();
        await openGateway('a1', slug);
        $('consoleFrame').srcdoc = html;
        return () => reads() - before >= 40;
      };
      try {
        // A slow first load: nothing asked in the watch, nothing connected. Not remembered; its pairing screen, later, brings the button.
        let over = await open('<p></p>');
        await until(over, 120000);
        await sleep(400);
        ok('nothing asked, nothing connected: not remembered', !remembered());
        $('consoleFrame').srcdoc = PAIRING;
        await until(btn, 10000);
        ok('its pairing screen came: the button, and still not remembered', btn() && !remembered());
        // Still connecting all the watch: not remembered either.
        over = await open(app('connecting'));
        await until(over, 120000);
        await sleep(400);
        ok('connecting: not remembered', !remembered());
        // Connected with nothing asked (approved before, its note here gone; or behind a trusted proxy): remembered, no button.
        // A page load is real work, through which virtual time can run on (webChatConsole), so the watch could end before
        // the page had loaded: its first look waits until the page says it connected, and what is waited on is the remembering.
        // The hold is a page load's, so it gets webChatConsole's bound for one (virtual time can jump minutes through it),
        // and a page that never says it connected fails as that, not as "timed out waiting for remembered" (review).
        const realFetch = window.__reply;
        let hold = true, said; // said: undefined while held, then whether the page said it connected
        window.__intercept('GET /v1/agents/a1/console/pending', async (input, init) => {
          if (hold) {
            hold = false;
            said = await until(() => consoleConnected($('consoleFrame')), 120000).then(() => true, () => false);
          }
          return realFetch(input, init);
        });
        try {
          over = await open(app('connected'));
          await until(() => said !== undefined, 130000).catch(() => { throw new Error('connected: the watch never asked whether anything was pending'); });
          ok('connected: the console page said it connected within a page load', said);
          await until(remembered, 20000);
          ok('connected: remembered', remembered());
          await until(over, 120000);
          await sleep(400);
          ok('connected: no button', !btn());
        } finally { window.__reply = realFetch; }
        // A request from it, approved: remembered, as before.
        window.__answer = { 'GET /v1/agents/a1/console/pending': [{ body: { pending: 1 } }], 'POST /v1/agents/a1/console/approve': [{ body: { approved: 1 } }] };
        await open(app('connecting'));
        await until(remembered, 20000);
        ok('a request approved: remembered', remembered());
      } finally {
        window.__answer = {};
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        try { if (had === null) localStorage.removeItem(OK); else localStorage.setItem(OK, had); } catch {}
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleApprovalFailedKeepsTheButton: async () => {
      seenReply('a1');
      // HB-1134: a request found that OpenClaw would not approve. The server says so (502), or an older one answered
      // 200 with nothing approved: either way this browser is not taken for approved, the console is not reloaded, and
      // the Approve button stays; pressed, it says why and stays.
      const slug = v2Find('a1').slug, OK = 'hb-console-ok:a1';
      const had = (() => { try { return localStorage.getItem(OK); } catch { return null; } })();
      const btn = () => !$('consoleApproveBtn').hidden;
      const approves = () => calls('POST', /\/v1\/agents\/a1\/console\/approve$/).length;
      const said = 'OpenClaw did not approve this browser. Try again in a moment; if it keeps failing, rebuild the agent (its timeline has what OpenClaw said).';
      // A reload sets the frame's address to about:blank and back within 50 ms, so the address read after is the same:
      // each time it is set is counted instead (HB-1134 review).
      const watching = [];
      const srcSets = (frame) => { let n = 0; const mo = new MutationObserver((recs) => { n += recs.length; }); mo.observe(frame, { attributes: true, attributeFilter: ['src'] }); watching.push(mo); return () => n; };
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 1 };
      try {
        for (const [what, answer] of [['a 502', { status: 502, body: { error: said } }], ['200 with nothing approved', { body: { approved: 0 } }]]) {
          window.__answer = { 'POST /v1/agents/a1/console/approve': [answer] };
          if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
          localStorage.removeItem(OK);
          const before = approves();
          await openGateway('a1', slug);
          const reloads = srcSets($('consoleFrame'));
          await until(btn, 20000);
          eq(what + ': asked once', approves() - before, 1);
          ok(what + ': this browser is not taken for approved', localStorage.getItem(OK) === null);
          ok(what + ': the console uncovered', $('consoleCover').hidden);
          await sleep(200);
          eq(what + ': the console not reloaded', reloads(), 0);
          ok(what + ': the button stays', btn());
        }
        window.__answer = { 'POST /v1/agents/a1/console/approve': [{ status: 502, body: { error: said } }, { body: { approved: 0 } }] };
        await approveConsoleBrowser($('consoleApproveBtn'));
        ok('pressed, a 502: its reason said', $('toastBox').textContent.includes('OpenClaw did not approve this browser'));
        ok('pressed, a 502: the button stays', btn());
        await approveConsoleBrowser($('consoleApproveBtn'));
        ok('pressed, nothing approved: said so, not "Nothing to approve"', $('toastBox').textContent.includes('This browser was not approved') && !$('toastBox').textContent.includes('Nothing to approve'));
        ok('pressed, nothing approved: the button stays', btn());
      } finally {
        for (const mo of watching) mo.disconnect();
        window.__answer = {};
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        try { if (had === null) localStorage.removeItem(OK); else localStorage.setItem(OK, had); } catch {}
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleApprovalNotSureWatchesThePairingScreen: async () => {
      seenReply('a1');
      // HB-1134 review: an approval that may not have been this browser's is not taken for one. Some requests refused
      // ({approved: 1, failed: 1}), or another approval (another tab's) took this browser's request first, so the
      // approval came back with nothing approved and nothing is waiting now: the console is loaded again and OpenClaw's
      // pairing screen looked for, which brings the button back; the chat showing brings none. Pressed, the same, and
      // a 409 "Nothing is waiting" just after another approval is no failure to show. Pages as srcdoc, as in HB-1135's.
      const slug = v2Find('a1').slug, OK = 'hb-console-ok:a1';
      const had = (() => { try { return localStorage.getItem(OK); } catch { return null; } })();
      const btn = () => !$('consoleApproveBtn').hidden;
      const approves = () => calls('POST', /\/v1\/agents\/a1\/console\/approve$/).length;
      const CHAT = '<main><h1>Chat</h1><p>Made-up conversation: nothing to approve here.</p></main>';
      const PAIRING = '<main><h2>Pairing required</h2><p>Run openclaw devices approve on the gateway host.</p></main>';
      const said = 'OpenClaw did not approve this browser. Try again in a moment; if it keeps failing, rebuild the agent (its timeline has what OpenClaw said).';
      const watching = [];
      const srcSets = (frame) => { let n = 0; const mo = new MutationObserver((recs) => { n += recs.length; }); mo.observe(frame, { attributes: true, attributeFilter: ['src'] }); watching.push(mo); return () => n; };
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      /** Opened for a browser not approved here before, showing the page html; pending: first for the first read, then after. */
      const open = async (html, first, then, approve) => {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        localStorage.removeItem(OK);
        window.__override['/v1/agents/a1/console/pending'] = { pending: then };
        window.__answer = { 'GET /v1/agents/a1/console/pending': [{ body: { pending: first } }], 'POST /v1/agents/a1/console/approve': approve };
        const before = approves();
        await openGateway('a1', slug);
        $('consoleFrame').srcdoc = html;
        const reloads = srcSets($('consoleFrame'));
        await until(() => approves() - before >= 1, 20000);
        return reloads;
      };
      try {
        // Two requests, this browser's the one refused: loaded again, its pairing screen brings the button back.
        let reloads = await open(PAIRING, 2, 2, [{ body: { approved: 1, failed: 1 } }]);
        await until(btn, 20000);
        ok('some refused, the pairing screen: the console reloaded', reloads() >= 2);
        ok('some refused: this browser is not remembered as approved', localStorage.getItem(OK) === null);
        ok('some refused: the console uncovered', $('consoleCover').hidden);
        // This browser's the one approved: the chat shows, and no button.
        // (The watch looks within 1.5 s of the reload, then each second: a chat 5 s on brought no button.)
        reloads = await open(CHAT, 2, 0, [{ body: { approved: 1, failed: 1 } }]);
        await sleep(5000);
        ok('some refused, the chat: reloaded, no button', reloads() >= 2 && !btn() && $('consoleCover').hidden);
        // Another approval took it first: a 502, and nothing waiting after. No button with the chat, one with the screen.
        reloads = await open(CHAT, 1, 0, [{ status: 502, body: { error: said } }]);
        await sleep(5000);
        ok('taken meanwhile, the chat: reloaded, no button', reloads() >= 2 && !btn() && $('consoleCover').hidden);
        reloads = await open(PAIRING, 1, 0, [{ status: 502, body: { error: said } }]);
        await until(btn, 20000);
        ok('taken meanwhile, the pairing screen: reloaded, the button', reloads() >= 2);
        // Pressed: the auto approval failed first (the button), then the press approves some and refuses some.
        reloads = await open(PAIRING, 1, 1, [{ status: 502, body: { error: said } }, { body: { approved: 1, failed: 1 } }]);
        await until(btn, 20000);
        eq('the auto approval failed: no reload', reloads(), 0);
        await approveConsoleBrowser($('consoleApproveBtn'));
        ok('pressed, some refused: not said to be approved, asked to press again if it still asks', $('toastBox').textContent.includes('Approved one of the 2 browsers waiting — if this one still asks, press Approve again.'));
        ok('pressed, some refused, the pairing screen: reloaded, and the button back', reloads() >= 2 && btn());
        // Pressed just after another approval took it: 409 "Nothing is waiting", and nothing waiting. No failure said.
        reloads = await open(CHAT, 1, 1, [{ status: 502, body: { error: said } }, { status: 409, body: { error: 'Nothing is waiting for approval. Open the console first — it asks once per browser.' } }]);
        await until(btn, 20000);
        window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
        $('toastBox').textContent = '';
        void approveConsoleBrowser($('consoleApproveBtn')); // its watch goes on for a minute; the console's closing ends it
        await sleep(5000);
        ok('pressed, taken meanwhile: "Nothing is waiting" not said', !$('toastBox').textContent.includes('Nothing is waiting'));
        ok('pressed, taken meanwhile, the chat: reloaded, no button', reloads() >= 2 && !btn());
      } finally {
        for (const mo of watching) mo.disconnect();
        window.__answer = {};
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        try { if (had === null) localStorage.removeItem(OK); else localStorage.setItem(OK, had); } catch {}
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleApprovalUnreadIsAFailure: async () => {
      seenReply('a1');
      // HB-1134 review: after an approval that approved nothing, only a definite "nothing waiting" (pending: 0) is
      // taken for another approval having taken the request. A read that failed (the server's 502: it could read
      // neither OpenClaw's store nor its CLI, a runtime or runner failing) or an answer with no count is the failure
      // it was: the button and the reason, no reload.
      const slug = v2Find('a1').slug, OK = 'hb-console-ok:a1';
      const had = (() => { try { return localStorage.getItem(OK); } catch { return null; } })();
      const btn = () => !$('consoleApproveBtn').hidden;
      const approves = () => calls('POST', /\/v1\/agents\/a1\/console\/approve$/).length;
      const CHAT = '<main><h1>Chat</h1><p>Made-up conversation: nothing to approve here.</p></main>';
      const said = 'OpenClaw did not approve this browser. Try again in a moment; if it keeps failing, rebuild the agent (its timeline has what OpenClaw said).';
      const unread = 'Could not read which browsers are waiting for approval: OpenClaw did not answer. Try again in a moment; if it keeps failing, rebuild the agent.';
      const watching = [];
      const srcSets = (frame) => { let n = 0; const mo = new MutationObserver((recs) => { n += recs.length; }); mo.observe(frame, { attributes: true, attributeFilter: ['src'] }); watching.push(mo); return () => n; };
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 1 };
      try {
        for (const [what, after] of [['a read that failed', { status: 502, body: { error: unread } }], ['an answer with no count', { body: { pending: null } }]]) {
          if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
          localStorage.removeItem(OK);
          window.__answer = { 'GET /v1/agents/a1/console/pending': [{ body: { pending: 1 } }, after], 'POST /v1/agents/a1/console/approve': [{ status: 502, body: { error: said } }] };
          const before = approves();
          await openGateway('a1', slug);
          $('consoleFrame').srcdoc = CHAT; // the chat: only the failure, not the watch after a reload, brings the button
          const reloads = srcSets($('consoleFrame'));
          await until(btn, 20000);
          eq(what + ': asked once', approves() - before, 1);
          await sleep(200);
          eq(what + ': not reloaded', reloads(), 0);
          ok(what + ': not remembered', localStorage.getItem(OK) === null);
        }
        // Pressed: the approval could not read the requests, nor could the read after. Its reason, and the button stays.
        window.__answer = { 'POST /v1/agents/a1/console/approve': [{ status: 502, body: { error: unread } }], 'GET /v1/agents/a1/console/pending': [{ status: 502, body: { error: unread } }] };
        const reloads = srcSets($('consoleFrame'));
        $('toastBox').textContent = '';
        await approveConsoleBrowser($('consoleApproveBtn'));
        ok('pressed, unread: its reason said', $('toastBox').textContent.includes('Could not read which browsers are waiting'));
        ok('pressed, unread: the button stays, no reload', btn() && reloads() === 0);
      } finally {
        for (const mo of watching) mo.disconnect();
        window.__answer = {};
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        try { if (had === null) localStorage.removeItem(OK); else localStorage.setItem(OK, had); } catch {}
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleEscapeWhileOpening: async () => {
      const realFetch = window.__reply;
      let answer;
      window.__intercept('GET /v1/agents/a1/console/access', () => window.__heldReply(resolve => { answer = resolve; }));
      try {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        const opening = openGateway('a1', v2Find('a1').slug); await until(() => answer);
        consoleDlg.close(); consoleDlg.dispatchEvent(new Event('close'));
        answer(new Response(JSON.stringify({ role: 'owner', console: 'identity' }))); await opening;
        ok('Escape while opening cannot be undone by a late access response', !consoleDlg.open);
        ok('the canceled opening leaves no live frame', !consoleTabs.some(t => t.frame));
      } finally { window.__reply = realFetch; if (consoleDlg.open) closeConsole(); consoleUnloadAll(); consoleTabs = []; localStorage.removeItem('hb-console-tabs'); }
    },
    consoleVoiceStopsOnSwitch: async () => {
      seenReply('a1');
      seenReply('a2');
      const a = v2Find('a1'), b = v2Find('a2');
      const blank = async (frame) => {
        // The runner is a file URL; its failed /v1 iframe is an opaque error
        // document. Install a same-origin stand-in for the proxied runtime.
        const tab = consoleTabs.find(t => t.frame === frame), fresh = document.createElement('iframe');
        fresh.id = 'consoleFrame'; fresh.title = 'Synthetic agent console';
        const loaded = new Promise(resolve => fresh.addEventListener('load', resolve, { once: true }));
        fresh.srcdoc = '<!doctype html><body>Made-up console</body>';
        frame.replaceWith(fresh); tab.frame = fresh; await loaded;
        return fresh;
      };
      for (const agent of [a, b]) {
        window.__override['/v1/agents/' + agent.id + '/console/access'] = { role: 'owner', console: 'identity' };
        window.__override['/v1/agents/' + agent.id + '/console/pending'] = { pending: 0 };
      }
      try {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        await openGateway(a.id, a.slug);
        let frame = await blank($('consoleFrame'));
        let stopped = 0, beforeHidden = false;
        frame.contentWindow.__hatchabotStopTalk = () => { stopped++; beforeHidden = !frame.hidden; return { active: true, stopped: true, done: Promise.resolve(true) }; };
        await openGateway(b.id, b.slug);
        eq('a voice call retires once before its frame is hidden', [stopped, beforeHidden], [1, true]);
        ok('successful voice retirement preserves the cached conversation', frame.isConnected && frame.hidden && consoleTabs.find(t => t.id === a.id).frame === frame);
        await openGateway(a.id, a.slug);
        frame.contentWindow.__hatchabotStopTalk = () => ({ active: false, stopped: true, done: Promise.resolve(true) });
        await openGateway(b.id, b.slug);
        ok('an idle conversation stays cached', frame.isConnected && frame.hidden);
        await openGateway(a.id, a.slug);
        delete frame.contentWindow.__hatchabotStopTalk;
        const pane = frame.contentDocument.createElement('openclaw-chat-pane'); pane.state = { realtimeTalkActive: true }; frame.contentDocument.body.append(pane);
        await openGateway(b.id, b.slug);
        ok('an older document with an active call but no stop hook is unloaded', !frame.isConnected && !consoleTabs.find(t => t.id === a.id).frame);
        await openGateway(a.id, a.slug); frame = await blank($('consoleFrame'));
        frame.contentWindow.__hatchabotStopTalk = () => ({ active: true, stopped: true, done: Promise.reject(new Error('Synthetic stop failure')) });
        await openGateway(b.id, b.slug); await sleep(0);
        ok('asynchronous retirement failure unloads only its own voice frame', !frame.isConnected && consoleTabs.find(t => t.id === b.id).frame === $('consoleFrame'));
      } finally {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        for (const agent of [a, b]) for (const path of ['/console/access', '/console/pending']) delete window.__override['/v1/agents/' + agent.id + path];
      }
    },
    consoleSavedTabsAreValidated: async () => {
      seenReply('a1');
      const a = v2Find('a1');
      const prior = localStorage.getItem('hb-console-tabs');
      try {
        for (const raw of ['null', '{}', 'true', '"a1"', '["a1","a1",null,{},"missing"]']) {
          if (consoleDlg.open) closeConsole();
          consoleUnloadAll(); consoleTabs = [];
          localStorage.setItem('hb-console-tabs', raw);
          await openGateway(a.id, a.slug);
          ok('console opens with malformed remembered tabs: ' + raw, consoleDlg.open);
          eq('only one valid tab is restored: ' + raw, consoleTabs.map(t => t.id), [a.id]);
          eq('the remembered list is repaired', JSON.parse(localStorage.getItem('hb-console-tabs')), [a.id]);
          closeConsole(); consoleTabs = [];
          localStorage.setItem('hb-console-tabs', raw);
          await openConsoleHome();
          ok('the Consoles shortcut also recovers: ' + raw, consoleDlg.open);
        }
      } finally {
        if (consoleDlg.open) closeConsole();
        consoleUnloadAll(); consoleTabs = [];
        if (prior === null) localStorage.removeItem('hb-console-tabs'); else localStorage.setItem('hb-console-tabs', prior);
      }
    },
    consoleTabs: async () => {
      seenReply('a1');
      seenReply('a2');
      const list = await (await fetch('/v1/agents')).json();
      const mine = list.filter((x) => (x.role ? x.role === 'owner' : true) && x.state !== 'ARCHIVED' && !x.ops).slice(0, 3);
      ok('the stub has three agents of mine', mine.length === 3);
      const [A, B, C] = mine;
      for (const x of mine) window.__override['/v1/agents/' + (x.id) + '/console/access'] = { role: 'owner', console: 'identity' };
      // Nothing to approve: an approval reloads a frame, which is not what this checks.
      for (const x of mine) window.__override['/v1/agents/' + (x.id) + '/console/pending'] = { pending: 0 };
      try { localStorage.removeItem('hb-console-tabs'); } catch {}
      const frames = () => [...document.querySelectorAll('#consoleFrames iframe')];
      const tabNames = () => [...document.querySelectorAll('#consoleTabBar .ctabgo span')].map((e) => e.textContent);
      try {
        await openGateway(A.id, A.slug);
        await until(() => consoleDlg.open);
        const aFrame = document.getElementById('consoleFrame');
        const aSrc = aFrame.getAttribute('src');
        ok('one tab, for the first agent', eq('tabs', tabNames(), [A.name]) ?? true);
        await openGateway(B.id, B.slug);
        eq('two tabs, in the order opened', tabNames(), [A.name, B.name]);
        ok('the second is shown, the first kept loaded behind it: ' + JSON.stringify({ same: document.getElementById('consoleFrame') === aFrame, hidden: aFrame.hidden, src: aFrame.getAttribute('src'), aSrc, n: frames().length }), document.getElementById('consoleFrame') !== aFrame && aFrame.hidden && aFrame.getAttribute('src') === aSrc);
        ok('the gold is on the active tab only', document.querySelectorAll('#consoleTabBar .ctab.on').length === 1 && document.querySelector('#consoleTabBar .ctab.on').textContent.includes(B.name));
        const accessCalls = calls('GET', new RegExp('/v1/agents/' + (A.id) + '/console/access$')).length;
        document.querySelector('#consoleTabBar [data-id="' + (A.id) + '"]').click();
        await until(() => document.getElementById('consoleFrame') === aFrame);
        ok('switching back shows the same frame: no reload', !aFrame.hidden && aFrame.getAttribute('src') === aSrc && calls('GET', new RegExp('/v1/agents/' + (A.id) + '/console/access$')).length === accessCalls);
        eq('the title follows', document.getElementById('consoleTitle').textContent, A.name);
        // ⌘K / Ctrl+K: type part of a name, Enter.
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
        ok('Ctrl+K opens the switcher', !document.getElementById('consoleSwitcher').hidden && document.activeElement === document.getElementById('cswInput'));
        const inp = document.getElementById('cswInput');
        inp.value = C.name.slice(0, Math.max(3, Math.ceil(C.name.length / 2))); inp.dispatchEvent(new Event('input'));
        ok('it narrows to the name typed', [...document.querySelectorAll('#cswList [data-id]')].some((b) => b.dataset.id === C.id));
        while (document.querySelector('#cswList .sel')?.dataset.id !== C.id) inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await until(() => tabNames().length === 3 && consoleAgentId === C.id);
        ok('Enter opened it in a third tab, and closed the switcher', document.getElementById('consoleSwitcher').hidden && consoleAgentId === C.id);
        // × on the active tab: it goes, and the most recently used one comes back.
        document.querySelector('#consoleTabBar [data-x="' + (C.id) + '"]').click();
        await until(() => consoleAgentId === A.id);
        eq('closing a tab', tabNames(), [A.name, B.name]);
        eq('its frame went with it', frames().length, 2);
        // Closing the console unloads everything; the tabs come back, cold, next time.
        closeConsole();
        ok('every frame is unloaded when the console closes', frames().every((f) => f.getAttribute('src') === 'about:blank') && frames().length === 1);
        await openGateway(B.id, B.slug);
        await until(() => consoleDlg.open);
        eq('the tabs are remembered', tabNames(), [A.name, B.name]);
        ok('the other loads only when picked', document.querySelector('#consoleTabBar [data-id="' + (A.id) + '"]').closest('.ctab').classList.contains('cold') && frames().length === 1);
      } finally {
        if (consoleDlg.open) closeConsole();
        for (const x of mine) delete window.__override['/v1/agents/' + (x.id) + '/console/access'];
        for (const x of mine) delete window.__override['/v1/agents/' + (x.id) + '/console/pending'];
        consoleTabs = []; try { localStorage.removeItem('hb-console-tabs'); } catch {}
      }
    },
    // The header's Consoles button (Chris, 2026-10-07): the first time, the Hatchabot agent with the switcher open; after that, the one you used last.
    consolesButton: async () => {
      seenReply('a14');
      seenReply('a1');
      const list = await (await fetch('/v1/agents')).json();
      const mgr = list.find((x) => x.ops), other = list.find((x) => !x.ops && (x.role ? x.role === 'owner' : true) && x.state !== 'ARCHIVED');
      ok('the stub has a manager and another agent', !!mgr && !!other);
      for (const x of [mgr, other]) { window.__override['/v1/agents/' + x.id + '/console/access'] = { role: 'owner', console: 'identity' }; window.__override['/v1/agents/' + x.id + '/console/pending'] = { pending: 0 }; }
      try { localStorage.removeItem('hb-console-tabs'); localStorage.removeItem('hb-console-last'); } catch {}
      try {
        ok('a Consoles button in the header', !!document.querySelector('#v2HubActions #v2ConsoleBtn'));
        document.getElementById('v2ConsoleBtn').click();
        await until(() => consoleDlg.open && consoleAgentId === mgr.id);
        ok('the first time: the Hatchabot agent, with the switcher open', !document.getElementById('consoleSwitcher').hidden);
        consoleSwitcherPick(other.id);
        await until(() => consoleAgentId === other.id);
        closeConsole();
        document.getElementById('v2ConsoleBtn').click();
        await until(() => consoleDlg.open && consoleAgentId === other.id);
        ok('after that: back to the one used last, no switcher', document.getElementById('consoleSwitcher').hidden);
        closeConsole();
        await sleep(50);
        ok('no other panel in front: ' + [...document.querySelectorAll('dialog[open]')].map((d) => d.id).join(','), !document.querySelector('dialog[open]'));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
        await until(() => consoleDlg.open && !document.getElementById('consoleSwitcher').hidden);
        ok('Ctrl+K on the home screen opens the console with the switcher', consoleAgentId === other.id);
      } finally {
        if (consoleDlg.open) closeConsole();
        for (const x of [mgr, other]) { delete window.__override['/v1/agents/' + x.id + '/console/access']; delete window.__override['/v1/agents/' + x.id + '/console/pending']; }
        consoleTabs = []; try { localStorage.removeItem('hb-console-tabs'); localStorage.removeItem('hb-console-last'); } catch {}
      }
    },
    // A console's own address (Chris, 2026-10-07): #console=<slug> opens it, the bar shows it, the tab is named after it.
    consoleAddress: async () => {
      seenReply('a1');
      const list = await (await fetch('/v1/agents')).json();
      const A = list.find((x) => !x.ops && (x.role ? x.role === 'owner' : true) && x.state !== 'ARCHIVED');
      const key = A.slug || A.id;
      window.__override['/v1/agents/' + A.id + '/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/' + A.id + '/console/pending'] = { pending: 0 };
      const title = document.title, opened = []; const realOpen = window.open;
      window.open = (u) => { opened.push(u); return null; };
      try {
        // Start clean: an earlier scenario can leave a console open or the
        // same #console= address in the bar, and setting an address already
        // there fires no hashchange — the open then never happens (it failed
        // 2 of 12 CI runs, 2026-10-09).
        if (consoleDlg.open) closeConsole();
        await until(() => !consoleOpening, 20000);
        history.replaceState(null, '', location.pathname + location.search);
        // A console closed just before (as the scenario before this one
        // ends): Chrome fires the dialog's close event at its next frame,
        // and when that frame came between setting the address and its
        // hashchange, the late event cleared the address and nothing opened
        // (timed out once on GitHub's runner, 2026-10-10). That order, made
        // certain: the close event is sent right after the address is set.
        await openGateway(A.id, A.slug);
        await until(() => consoleDlg.open && consoleAgentId === A.id);
        closeConsole();
        location.hash = '#console=' + key;
        consoleDlg.dispatchEvent(new Event('close'));
        // Opening chains several awaited steps (wake, health, access): slower
        // machines (GitHub's runners) need more than the usual 8 s (2026-10-09).
        await until(() => consoleDlg.open && consoleAgentId === A.id, 20000);
        ok('the address opened its console', true);
        ok('the browser tab is named after it: ' + document.title, document.title.startsWith(A.name));
        ok('no New tab button (the owner, 2026-11-09)', !document.getElementById('consoleNewTab') && ![...consoleDlg.querySelectorAll('.console-bar button')].some((b) => /new tab/i.test(b.textContent)));
        closeConsole();
        await until(() => !location.hash.includes('console='));
        eq('closing gives the page its title back', document.title, title);
        await openGateway(A.id, A.slug);
        await until(() => location.hash === '#console=' + encodeURIComponent(key));
        ok('opening one any other way puts its address in the bar', true);
        // Esc closes the dialog without closeConsole(): its close event takes
        // the address out. Headless Chrome sends that event with a frame it
        // may never draw here, so it is sent at once (a second one is harmless).
        consoleDlg.close();
        consoleDlg.dispatchEvent(new Event('close'));
        ok('Esc takes the address out', !location.hash.includes('console='));
        eq('Esc gives the page its title back', document.title, title);
        await openGateway(A.id, A.slug);
        await until(() => consoleDlg.open && location.hash.includes('console='));
        location.hash = '#console=no-such-agent-here';
        await until(() => !location.hash.includes('no-such'));
        ok('an unknown name is said, not opened', consoleAgentId === A.id);
      } finally {
        window.open = realOpen;
        if (consoleDlg.open) closeConsole();
        delete window.__override['/v1/agents/' + A.id + '/console/access']; delete window.__override['/v1/agents/' + A.id + '/console/pending'];
        consoleTabs = []; try { localStorage.removeItem('hb-console-tabs'); localStorage.removeItem('hb-console-last'); history.replaceState(null, '', location.pathname + location.search); } catch {}
      }
    },
    // The owner's console on a rebuilt agent: no token in the address (Hatchabot names them); on one not rebuilt, the token as before.
    ownerConsoleIdentity: async () => {
      seenReply('a1');
      const gateways = calls('GET', /\/v1\/agents\/a1\/gateway$/).length;
      try {
        window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
        const a = (await (await fetch('/v1/agents')).json()).find((x) => x.id === 'a1');
        await openGateway('a1', a.slug);
        await until(() => document.getElementById('consoleDlg').open);
        const src = document.getElementById('consoleFrame').getAttribute('src');
        ok('no token in the address: ' + src, !src.includes('#token') && src.startsWith('/v1/agents/a1/console-ui/chat?session='));
        eq('the token was not fetched', calls('GET', /\/v1\/agents\/a1\/gateway$/).length, gateways);
        ok('the settings gear is back for the owner', document.getElementById('consoleGearBtn').style.display !== 'none');
        closeConsole();
        window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'token' };
        window.__override['/v1/agents/a1/gateway'] = { port: 19100, token: 'made-up-console-token' };
        await openGateway('a1', a.slug);
        await until(() => document.getElementById('consoleDlg').open);
        ok('not rebuilt: the token rides in the fragment as before', document.getElementById('consoleFrame').getAttribute('src').endsWith('#token=made-up-console-token'));
        // The address bar keeps its address in the browser's history: never the token's (HB-0023).
        ok('the address bar carries no token: ' + location.hash, !location.href.includes('token') && location.hash.includes('console='));
      } finally {
        if (document.getElementById('consoleDlg').open) closeConsole();
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/gateway'];
      }
    },
    // 2026-11-19: the console's bar keeps its gear and chat-app links as icons, each still named; the console is resized by dragging an edge, and the size is kept.
    consoleIconsAndResize: async () => {
      seenReply('a1');
      const KEY = 'hb-console-size';
      try {
        localStorage.removeItem(KEY); consoleApplySize(NaN, NaN);
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, botUsername: 'test_helper_bot', deepLink: 'https://t.me/test_helper_bot', otherChannels: [{ kind: 'discord', deepLink: 'https://discord.com/users/1' }] } : x);
        window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
        await refresh(false);
        const a = v2Find('a1'); await openGateway(a.id, a.slug);
        await until(() => consoleDlg.open && $('consoleChans').children.length === 2);
        const gear = $('consoleGearBtn');
        eq('the gear is an icon alone', gear.textContent.trim(), '');
        eq('the gear keeps its name', gear.getAttribute('aria-label'), "This agent's settings");
        const chans = [...$('consoleChans').querySelectorAll('button')];
        eq('the chat-app links are icons alone', chans.map((b) => b.textContent.trim()), ['', '']);
        eq('each chat-app link keeps its name', chans.map((b) => b.getAttribute('aria-label')), ['Open this agent in Telegram', 'Open this agent in Discord']);
        ok('each chat-app link draws its mark', chans.every((b) => b.querySelector('svg')));
        const grip = (edge) => consoleDlg.querySelector('.cgrip[data-edge="' + edge + '"]');
        const fire = (el, type, x, y) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: x, clientY: y }));
        if (innerWidth > 700 && innerHeight > 560) {
          const r0 = consoleDlg.getBoundingClientRect();
          const cx = r0.left + r0.width / 2, cy = r0.top + r0.height / 2;
          const w = Math.max(480, Math.round(r0.width) - 120), h = Math.max(360, Math.round(r0.height) - 80);
          fire(grip('br'), 'pointerdown', r0.right, r0.bottom);
          ok('the consoles let the pointer through while dragging', consoleDlg.classList.contains('resizing') && getComputedStyle($('consoleFrame')).pointerEvents === 'none');
          fire(grip('br'), 'pointermove', cx + w / 2, cy + h / 2);
          fire(grip('br'), 'pointerup', cx + w / 2, cy + h / 2);
          const r1 = consoleDlg.getBoundingClientRect();
          ok('a corner drag sets both sides: ' + Math.round(r1.width) + 'x' + Math.round(r1.height), Math.abs(r1.width - w) <= 1 && Math.abs(r1.height - h) <= 1);
          ok('it stays centred, the edge under the pointer', Math.abs(r1.right - (cx + w / 2)) <= 1 && Math.abs(r1.bottom - (cy + h / 2)) <= 1);
          ok('the drag is over', !consoleDlg.classList.contains('resizing') && getComputedStyle($('consoleFrame')).pointerEvents !== 'none');
          eq('the size is kept in this browser', JSON.parse(localStorage.getItem(KEY)), [w, h]);
          fire(grip('r'), 'pointerdown', r1.right, cy);
          fire(grip('r'), 'pointermove', innerWidth + 500, cy);
          fire(grip('r'), 'pointerup', innerWidth + 500, cy);
          const r2 = consoleDlg.getBoundingClientRect();
          ok('a side drag stops at the window: ' + Math.round(r2.width), r2.left >= 0 && r2.right <= innerWidth && Math.abs(r2.width - (innerWidth - 16)) <= 1);
          ok('a side drag leaves the height alone', Math.abs(r2.height - h) <= 1);
          fire(grip('b'), 'pointerdown', cx, r2.bottom);
          fire(grip('b'), 'pointermove', cx, cy + 10);
          fire(grip('b'), 'pointerup', cx, cy + 10);
          ok('it never gets too small to use', Math.abs(consoleDlg.getBoundingClientRect().height - 360) <= 1);
          closeConsole();
          consoleApplySize(NaN, NaN); consoleResizeRestore();
          await openGateway(a.id, a.slug);
          await until(() => consoleDlg.open);
          ok('the kept size comes back', Math.abs(consoleDlg.getBoundingClientRect().height - 360) <= 1);
          grip('br').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          const r3 = consoleDlg.getBoundingClientRect();
          ok('a double-click gives the usual size back', Math.abs(r3.width - r0.width) <= 1 && Math.abs(r3.height - r0.height) <= 1 && localStorage.getItem(KEY) === null);
        } else {
          ok('no resize handles on a phone', getComputedStyle(grip('br')).display === 'none');
          localStorage.setItem(KEY, '[900,700]'); consoleResizeRestore();
          const r = consoleDlg.getBoundingClientRect();
          ok('a kept size never applies on a phone', r.width <= innerWidth && r.height <= innerHeight && r.width !== 900);
        }
      } finally {
        if (consoleDlg.open) closeConsole();
        try { localStorage.removeItem(KEY); } catch {}
        consoleApplySize(NaN, NaN);
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/console/access'];
        consoleTabs = []; try { localStorage.removeItem('hb-console-tabs'); localStorage.removeItem('hb-console-last'); history.replaceState(null, '', location.pathname + location.search); } catch {}
        await refresh(false);
      }
    },
    // 2026-11-10: Sharing → someone on this Hatchabot, no link. Google and password accounts told apart;
    // one who has it already is not offered; the share goes by id and the members list follows.
    webChatSharePerson: async () => {
      window.__answer['POST /v1/agents/a1/web-chat/people'] = [{ status: 201, body: { userId: 'acct-robin', webChat: true, name: 'Robin' } }];
      try {
        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: {}, account: true, webChat: false }];
        window.__override['/v1/agents/a1/web-chat/people'] = { people: [
          { userId: 'user-sam', kind: 'google', label: 'sam@example.com', shared: false },
          { userId: 'acct-sam', kind: 'password', label: 'sam@example.com', shared: false },
          { userId: 'acct-robin', kind: 'password', label: 'Robin', username: 'robin', shared: false },
          { userId: 'acct-jo', kind: 'password', label: 'Jo', shared: true }] };
        openV2Agent('a1', 'sharing');
        const row = await until(() => { const r = document.getElementById('tgShareRow'); return r && !r.hidden ? r : null; });
        const opts = [...document.querySelectorAll('#tgSharePerson option')].map((o) => o.textContent);
        eq('who is offered', opts.slice(1), ['sam@example.com · Google', 'sam@example.com · password', 'Robin (robin) · password']);
        ok('the row sits above Invite…', row.compareDocumentPosition(document.getElementById('tgInviteRow')) & Node.DOCUMENT_POSITION_FOLLOWING);
        document.getElementById('tgShareBtn').click();
        await until(() => document.getElementById('tgShareNote').textContent.includes('Choose who'));
        eq('nothing sent without a choice', calls('POST', /\/web-chat\/people$/).length, 0);
        const reads = calls('GET', /\/v1\/agents\/a1\/members$/).length;
        document.getElementById('tgSharePerson').value = 'acct-robin';
        document.getElementById('tgShareBtn').click();
        const sent = await until(() => calls('POST', /\/v1\/agents\/a1\/web-chat\/people$/)[0]);
        eq('shared by id', sent.body, { userId: 'acct-robin' });
        await until(() => calls('GET', /\/v1\/agents\/a1\/members$/).length > reads);
        ok('the members list is read again', true);
        v2Close();
        // Nobody to offer: no row.
        window.__override['/v1/agents/a1/web-chat/people'] = { people: [{ userId: 'acct-jo', kind: 'password', label: 'Jo', shared: true }] };
        const asks = calls('GET', /\/web-chat\/people$/).length;
        openV2Agent('a1', 'sharing');
        await until(() => calls('GET', /\/web-chat\/people$/).length > asks);
        await sleep(50);
        ok('everyone has it: no row', document.getElementById('tgShareRow').hidden);
      } finally {
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents/a1/members']; delete window.__override['/v1/agents/a1/web-chat/people'];
      }
    },
    // The owner's Members list: a badge on who has web chat, and the switch — turning it ON repeats the rights warning.
    webChatToggle: async () => {
      window.__answer['PUT /v1/agents/a1/members/user-sam/web-chat'] = [{ body: { userId: 'user-sam', webChat: true } }];
      window.__answer['PUT /v1/agents/a1/members/user-jo/web-chat'] = [{ body: { userId: 'user-jo', webChat: false } }];
      try {
        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: {}, account: true, webChat: false },
          { userId: 'user-sam', displayName: 'Sam', role: 'user', status: 'active', channelUserId: '12', identities: {}, account: true, webChat: false },
          { userId: 'user-jo', displayName: 'Jo', role: 'user', status: 'active', identities: {}, account: true, webChat: true },
          { userId: 'member-1', displayName: 'Lee', role: 'user', status: 'active', channelUserId: '13', identities: {}, account: false, webChat: false }];
        openV2Agent('a1', 'sharing');
        const rows = await until(() => { const r = [...document.querySelectorAll('#tgMemberList .pair')]; return r.length === 4 ? r : null; });
        const [, sam, jo, lee] = rows;
        ok('Jo carries the web chat badge', !!jo.querySelector('.chip.webchat') && !sam.querySelector('.chip.webchat'));
        ok('a web-only member is not told to message a bot', !jo.textContent.includes("hasn't messaged yet"));
        ok('no switch for someone who cannot sign in here', !byText('#tgMemberList .pair:nth-child(4) button', 'web chat') && !lee.textContent.includes('Allow web chat'));
        const allow = [...sam.querySelectorAll('button')].find((b) => b.textContent.includes('Allow web chat'));
        ok('an Allow web chat switch for Sam', !!allow);
        window.__confirmAnswer = false;
        allow.click(); await sleep(100);
        const said = window.__confirms.at(-1) || '';
        ok("it says the rights first — a member's, like a Telegram member: " + said,
          /a member's rights, exactly like a Telegram member/.test(said) && /ask it to use its tools, but not schedule tasks or change its settings/.test(said));
        ok('no longer says it hands over your rights', !/your rights|hand your laptop/.test(said));
        ok("the badge says a member's rights", /a member's rights/.test(jo.querySelector('.chip.webchat').title));
        eq('declined: nothing sent', calls('PUT', /\/web-chat$/).length, 0);
        window.__confirmAnswer = true;
        allow.click();
        const on = await until(() => calls('PUT', /\/v1\/agents\/a1\/members\/user-sam\/web-chat$/)[0]);
        eq('turned on', on.body, { on: true });
        const asked = window.__confirms.length;
        const off = await until(() => [...document.querySelectorAll('#tgMemberList .pair')].map((r) => [...r.querySelectorAll('button')].find((b) => b.textContent.includes('Turn off web chat'))).find(Boolean));
        off.click();
        const offCall = await until(() => calls('PUT', /\/v1\/agents\/a1\/members\/user-jo\/web-chat$/)[0]);
        eq('turned off', offCall.body, { on: false });
        eq('turning off does not ask', window.__confirms.length, asked);
      } finally {
        window.__confirmAnswer = true;
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents/a1/members'];
      }
    },
    // The invite dialog's third way, with its warning; a link only when asked for. An agent in no chat app gets the web way alone.
    inviteWebChat: async () => {
      try {
        const first = calls('POST', /\/v1\/agents\/a1\/invites$/).length;
        window.__promptAnswer = '';
        window.__answer = { 'POST /v1/agents/a1/invites': [
          { status: 201, body: { code: 'PLAIN', path: '/join/PLAIN' } },
          { status: 201, body: { code: 'WEBCHAT', path: '/join/WEBCHAT', url: 'https://hb.example/join/WEBCHAT' } }] };
        await invite('a1', 'Homework Helper');
        await until(() => inviteDlg.open);
        const web = document.getElementById('invWeb');
        ok('the web way shows', !web.hidden && web.textContent.includes('Chat on the web.'));
        ok("it says what they get, briefly: a member's rights", /with a member's rights: no scheduling, no settings/.test(web.textContent) && web.textContent.replace(/\s+/g, ' ').trim().length < 300);
        ok('no longer says it hands over your rights', !/your rights|hand your laptop/.test(web.textContent));
        eq('only the plain invite so far', calls('POST', /\/v1\/agents\/a1\/invites$/).slice(first).map((c) => c.body), [{}]);
        document.getElementById('invWebBtn').click();
        await until(() => !document.getElementById('invWebLink').hidden);
        eq('the web chat invite', calls('POST', /\/v1\/agents\/a1\/invites$/)[first + 1].body, { webChat: true });
        eq('its link', document.getElementById('invWebLink').textContent, 'https://hb.example/join/WEBCHAT');
        inviteDlg.close();
        const piano = agents.find((a) => a.name === 'Piano Practice');
        const posts = calls('POST', /\/invites$/).length;
        window.__promptAnswer = null; // a Telegram question would cancel the invite
        await invite(piano.id, piano.name);
        await until(() => inviteDlg.open);
        ok('no chat-app part for an agent in no chat app', document.getElementById('invApps').hidden && !document.getElementById('invWeb').hidden);
        eq('nothing minted until asked', calls('POST', /\/invites$/).length, posts);
        inviteDlg.close(); inviteDlg.dispatchEvent(new Event('close'));
        eq('closing a web-only invitation also forgets its opening', inviteOpening, null);
      } finally {
        window.__promptAnswer = null; window.__answer = {};
        if (inviteDlg.open) inviteDlg.close();
      }
    },
    // Access promises (2026-09-30): the Telegram invite opens a knock window
    // when copied, "Let them in again" asks for a handle when the app is not
    // known, removal says scheduled tasks live on, and the Hatchabot agent
    // offers nobody a way in.
    accessPromises: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const hb = list.find((a) => a.ops);
      const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      let copied;
      try {
        // HB-0480: Chrome's virtual clock can exhaust until() while the native
        // clipboard still waits on real time. Control only that OS boundary;
        // the real button, copyText and invitation guards remain under test.
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          writeText: async (text) => { copied = text; },
        } });
        window.__promptAnswer = '@maria_k';
        window.__answer = {
          'POST /v1/agents/a1/invites': [{ status: 201, body: { code: 'TGCODE', path: '/join/TGCODE', for: 'maria_k' } }],
          'POST /v1/agents/a1/invites/TGCODE/knock-window': [{ status: 200, body: { open: true, minutes: 30, for: 'maria_k' } }] };
        await invite('a1', 'Homework Helper');
        await until(() => inviteDlg.open);
        const dlg = document.getElementById('inviteDlg').textContent.replace(/\s+/g, ' ');
        ok('the member wording says what chat reaches: ' + dlg.slice(0, 240), dlg.includes("they can't change its settings here, but through chat they can use everything the agent can"));
        ok('the Telegram way promises a knock, never an automatic admit', dlg.includes('holds the door open for 30 minutes') && dlg.includes('Nobody is let in without that tap'));
        ok('names who it is for', dlg.includes("Only @maria_k's message is shown"));
        eq('no window until it is sent', calls('POST', /\/knock-window$/).length, 0);
        const message = inviteOpening.message;
        byText('#inviteDlg button', 'Copy Telegram invite').click();
        await until(() => calls('POST', /^\/v1\/agents\/a1\/invites\/TGCODE\/knock-window$/).length === 1);
        eq('the real copy helper receives this invitation', copied, message);
        await until(() => document.getElementById('toastBox').textContent.includes('Alerts'));
        inviteDlg.close();

        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: {}, account: true, webChat: false },
          { userId: 'member-late', displayName: 'Maria', role: 'user', status: 'active', identities: {}, account: false, webChat: false }];
        // Asked for their @handle at the press (HB-1439; memberReopenAsksForAnOptionalHandle has the rest).
        window.__answer = { 'POST /v1/agents/a1/members/member-late/reopen': [
          { status: 200, body: { reopened: true, minutes: 30, on: ['telegram'], for: 'maria_k' } }] };
        openV2Agent('a1', 'sharing');
        const again = await until(() => byText('#tgMemberList button', 'Let them in again'));
        ok('its tooltip says which app: ' + again.title, again.title.includes('the app they joined with') && again.title.includes('@handle'));
        again.click();
        await until(() => calls('POST', /member-late\/reopen$/).length === 1);
        eq('sent with their handle', calls('POST', /member-late\/reopen$/)[0].body, { handle: 'maria_k' });
        await until(() => document.getElementById('toastBox').textContent.includes('for @maria_k only'));
        window.__confirmAnswer = false;
        byText('#tgMemberList button', 'Remove').click(); await sleep(100);
        ok('removal says their scheduled tasks keep running', (window.__confirms.at(-1) || '').includes('keeps running; check Schedule'));
        eq('declined: nobody removed', calls('DELETE', /\/members\//).length, 0);
        window.__confirmAnswer = true;
        v2Close();

        // The manager: no members block, no Invite, no "Let them in", no "Who can reach it".
        window.__override['/v1/agents'] = list.map((a) => a.ops ? { ...a, botUsername: 'HbBot', deepLink: 'https://t.me/x', webOnly: false } : a);
        window.__override['/v1/agents/' + hb.id + '/channels'] = { channels: [{ kind: 'telegram', displayName: 'Hatchabot', youAreLinked: true, rooms: { mode: 'members' }, people: [] }], imageSupports: [], spare: {} };
        await refresh(false);
        pairings[hb.id] = [{ code: 'K1', kind: 'telegram', id: '77', meta: { firstName: 'Stranger' } }];
        openV2Agent(hb.id, 'sharing');
        const pane = document.getElementById('v2Pane');
        ok('Sharing says it is yours alone: ' + pane.textContent.replace(/\s+/g, ' ').slice(0, 200), pane.textContent.includes('yours alone') && !pane.querySelector('#tgMembersBlock'));
        openV2Agent(hb.id, 'messaging');
        const card = await until(() => { const c = document.querySelector('#v2Chans .v2chan'); return c && c.textContent.includes('Stranger') ? c : null; });
        ok('a knock on it offers "That\'s me", not "Let them in"', !!byText('#v2Chans button', "That's me") && !byText('#v2Chans button', 'Let them in'));
        ok('no "Who can reach it" for it', !card.textContent.includes('Who can reach it'));
        v2Close();
        // Nor on the home screen's join list or the agent's notices: the server answers 400 (review, 2026-10-09).
        renderV2Joins();
        const joins = document.getElementById('v2JoinList');
        ok('the join list has the knock: ' + joins.textContent.replace(/\s+/g, ' ').slice(0, 160), joins.textContent.includes('Stranger'));
        ok('but no "Let them in" for the manager', !byText('#v2JoinList button', 'Let them in'));
        ok('nor in its notices', !agentNotices(v2Find(hb.id)).includes('Let them in'));
      } finally {
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard); else delete navigator.clipboard;
        if (secure) Object.defineProperty(window, 'isSecureContext', secure); else delete window.isSecureContext;
        window.__promptAnswer = null; window.__answer = {}; window.__confirmAnswer = true;
        if (inviteDlg.open) inviteDlg.close();
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents/a1/members'];
        delete window.__override['/v1/agents'];
        if (hb) { delete window.__override['/v1/agents/' + hb.id + '/channels']; delete pairings[hb.id]; }
        await refresh(false);
      }
    },
    // Share a copy (2026-09-30): the file says what it mentions about people before it is saved; MEMORY.md is its own question.
    sharePersonal: async () => {
      scenarioReply('POST /v1/agents/a1/recover-context', { started: true, conversations: 1, messages: 12 }, 202);
      const prev = window.__reply;
      const asked = [];
      try {
        const personal = { emails: 2, phones: 1, tokens: 0, more: 0, hits: [
          { where: 'AGENTS.md', line: 3, kind: 'email', sample: 'ann@example.com' },
          { where: 'Scheduled task “Digest”', line: 1, kind: 'phone', sample: '416-555-0123' }] };
        window.__intercept('GET /v1/agents/a1/export', async (input, init) => {
          const url = String(typeof input === 'string' ? input : input.url);

          asked.push(url);
          return new Response(new Blob(['x']), { status: 200, headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="homework-helper.template.hatchabot"',
            'x-hatchabot-personal': encodeURIComponent(JSON.stringify(personal)) } });
        });
        openV2Agent('a1', 'sharing');
        const btn = await until(() => byText('#v2Pane button', 'Share a copy'));
        ok('the button says what the copy is: ' + btn.title, /instructions and scheduled tasks, without its bot, members or conversations\. Read it before you send it/.test(btn.title) && !/safe to email/i.test(btn.title));
        // Esc on the MEMORY.md question stops it: confirm() made Esc mean "without MEMORY.md" (review, 2026-10-09).
        btn.click();
        await until(() => choiceDlg.open);
        ok('asked about MEMORY.md in plain words: ' + document.getElementById('choiceText').textContent, document.getElementById('choiceText').textContent.includes('MEMORY.md (its summary notes) may contain personal facts'));
        choiceDlg.close(); await sleep(100);
        eq('Esc: nothing exported', asked.length, 0);
        window.__confirmAnswer = false; // leave MEMORY.md out, then don't save
        btn.click();
        await until(() => choiceDlg.open);
        byText('#choiceBtns button', 'Instructions and tasks only').click();
        await until(() => document.getElementById('toastBox').textContent.includes('Not saved'));
        const said = window.__confirms.slice(-1);
        ok('then said what the copy mentions: ' + said[0], said[0].includes('This copy mentions 2 email addresses and 1 phone number — read it before you send it.'));
        ok('and where', said[0].includes('AGENTS.md, line 3: ann@example.com') && said[0].includes('Scheduled task “Digest”, line 1: 416-555-0123'));
        ok('without MEMORY.md: ' + asked[0], asked[0].endsWith('?excludeMemory=1'));
        window.__confirmAnswer = true;
        btn.click();
        await until(() => choiceDlg.open);
        byText('#choiceBtns button', 'Also MEMORY.md').click();
        await until(() => document.getElementById('toastBox').textContent.includes('Saved homework-helper.template.hatchabot'));
        ok('with MEMORY.md this time', asked.length === 2 && !asked[1].includes('excludeMemory'));
        // Recover context: Cancel and Esc start nothing; a choice says which (review, 2026-10-09).
        const rec = () => calls('POST', /\/recover-context$/).length, r0 = rec();
        let p = recoverContext('a1', 'Test Agent');
        await until(() => choiceDlg.open);
        choiceDlg.close(); await p;
        p = recoverContext('a1', 'Test Agent');
        await until(() => choiceDlg.open);
        byText('#choiceBtns button', 'Cancel').click(); await p;
        eq('Esc and Cancel: not started', rec() - r0, 0);
        p = recoverContext('a1', 'Test Agent');
        await until(() => choiceDlg.open);
        byText('#choiceBtns button', 'Also the current one').click(); await p;
        eq('started, with the current conversation', calls('POST', /\/recover-context$/).at(-1).body, { includeLive: true });
      } finally {
        window.__reply = prev; window.__confirmAnswer = true;
        if (choiceDlg.open) choiceDlg.close();
        try { v2Close(); } catch {}
      }
    },
    // Send to someone here: the count and the places show in the dialog before anything leaves.
    sendScan: async () => {
      try {
        window.__override['/v1/agents/a1/export/scan'] = { emails: 13, phones: 2, tokens: 0, more: 12, hits: [
          { where: 'AGENTS.md', line: 4, kind: 'email', sample: 'owner@example.com' },
          { where: 'AGENTS.md', line: 9, kind: 'phone', sample: '(416) 555-0199' }] };
        openSendAgent('a1', 'Homework Helper');
        const scan = document.getElementById('sendScan');
        await until(() => scan.textContent.includes('read it before you send it'));
        ok('the count: ' + scan.textContent.replace(/\s+/g, ' ').slice(0, 120), scan.textContent.includes('This copy mentions 13 email addresses and 2 phone numbers — read it before you send it.'));
        ok('where, behind a toggle', !!scan.querySelector('details') && scan.querySelector('details').textContent.includes('AGENTS.md, line 4: owner@example.com') && scan.querySelector('details').textContent.includes('…and 12 more'));
        ok('the scan leaves MEMORY.md out, as the send does', calls('GET', /\/v1\/agents\/a1\/export\/scan$/).at(-1).url.includes('excludeMemory=1'));
        ok('the dialog no longer promises safe contents', !/safe contents/i.test(document.getElementById('sendAgentDlg').textContent));
      } finally {
        delete window.__override['/v1/agents/a1/export/scan'];
        if (sendAgentDlg.open) sendAgentDlg.close();
      }
    },
    // HB-1938: a copy with its sole instruction omitted names the file in each flow.
    shareOmittedInstruction: async () => {
      const reason = 'SOUL.md (link target is outside the shared files)';
      const brief = { filesNotCopied: [reason], hits: [], emails: 0, phones: 0, tokens: 0 };
      const answers = window.__answer, prompt = window.__promptAnswer, confirm = window.__confirmAnswer;
      const scanPath = '/v1/agents/a1/export/scan';
      try {
        window.__override[scanPath] = brief;
        openSendAgent('a1', 'Garden');
        await until(() => $('sendScan').textContent.includes(reason));
        window.__answer = { 'POST /v1/agents/a1/send': [{ status: 201, body: brief }] };
        $('sendToEmail').value = 'reader@example.com';
        await doSendAgent();
        ok('Send names the instruction omitted from the delivered copy', $('toastBox').textContent.includes(reason));
        window.__confirmAnswer = false;
        const response = new Response('', { headers: { 'x-hatchabot-personal': encodeURIComponent(JSON.stringify(brief)) } });
        ok('Share asks before saving the copy', !await personalCheck(response));
        ok('the file and reason appear in the download confirmation', window.__confirms.at(-1).includes(reason));
        window.__promptAnswer = 'Garden copy';
        window.__answer = { 'POST /v1/agents/a1/derive': [{ status: 201, body: brief }],
          'POST /v1/agents/a1/clone': [{ status: 201, body: { name: 'Garden copy', memoryNotCopied: [reason] } }] };
        await deriveChild('a1', 'Garden');
        ok('Derive names the omitted instruction', $('toastBox').textContent.includes(reason) && $('toastBox').textContent.includes('Child'));
        await cloneAgent('a1', 'Garden');
        ok('Clone names the omitted instruction', $('toastBox').textContent.includes(reason) && $('toastBox').textContent.includes('Cloned'));
      } finally {
        delete window.__override[scanPath];
        window.__answer = answers; window.__promptAnswer = prompt; window.__confirmAnswer = confirm;
        if (sendAgentDlg.open) sendAgentDlg.close();
      }
    },
    // HB-0117: a configured copy whose AGENTS.md the agent changed itself travels without that change, and both ways of sharing say so.
    shareEdited: async () => {
      const prev = window.__reply;
      try {
        const brief = { emails: 0, phones: 0, tokens: 0, more: 0, hits: [], edited: ['AGENTS.md'] };
        window.__intercept('GET /v1/agents/a1/export', async (input, init) => {
          const url = String(typeof input === 'string' ? input : input.url);

          return new Response(new Blob(['x']), { status: 200, headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="homework-helper.template.hatchabot"',
            'x-hatchabot-personal': encodeURIComponent(JSON.stringify(brief)) } });
        });
        window.__confirmAnswer = false;
        const n0 = window.__confirms.length;
        await saveFromServer('/v1/agents/a1/export?excludeMemory=1', 'agent-template.json', personalCheck);
        const said = window.__confirms.slice(n0);
        ok('the download asks once, naming the edited file: ' + said[0], said.length === 1 && said[0].includes('Its AGENTS.md was changed outside the Files editor') && said[0].includes('without those changes'));
        ok('and mentions no people', !said[0].includes('This copy mentions'));
        ok('Cancel: not saved', document.getElementById('toastBox').textContent.includes('Not saved'));
        window.__override['/v1/agents/a1/export/scan'] = brief;
        openSendAgent('a1', 'Homework Helper');
        const scan = document.getElementById('sendScan');
        await until(() => scan.textContent.includes('changed outside the Files editor'));
        ok('the send dialog says it too: ' + scan.textContent.replace(/\s+/g, ' ').slice(0, 160), scan.textContent.includes('The copy mentions no email addresses') && scan.textContent.includes('open AGENTS.md in its Files and save it there'));
        // A copy with no edits says nothing of them.
        window.__override['/v1/agents/a1/export/scan'] = { ...brief, edited: [] };
        sendAgentDlg.close();
        openSendAgent('a1', 'Homework Helper');
        await until(() => scan.textContent.includes('The copy mentions no email addresses'));
        ok('no edits: no note', !scan.textContent.includes('Files editor'));
      } finally {
        window.__reply = prev; window.__confirmAnswer = true;
        delete window.__override['/v1/agents/a1/export/scan'];
        if (sendAgentDlg.open) sendAgentDlg.close();
      }
    },
    // Asleep (2026-09-30): the tile says opening it wakes it — so opening it wakes it, in the console, saying so.
    asleepTileWakes: async () => {
      seenReply('a1');
      try {
        const list = await (await fetch('/v1/agents')).json();
        window.__answer['POST /v1/agents/a1/wake'] = [{ body: { ...list.find(a => a.id === 'a1'), state: 'RUNNING' } }];
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, state: 'STOPPED', hibernatedAt: new Date().toISOString() } : a);
        window.__override['/v1/agents/a1/health'] = { reachable: true, status: 'healthy' };
        await refresh(false);
        const t = tile('Homework Helper');
        ok('the tile says it is asleep', !!t && v2Status(agents.find((a) => a.id === 'a1')).label === 'Asleep — wakes when someone writes to it, or when you open it');
        t.click();
        await until(() => document.getElementById('consoleDlg').open);
        ok('it says it is waking it', document.getElementById('consoleCover').textContent.includes('Waking it up'));
        await until(() => calls('POST', /\/v1\/agents\/a1\/wake$/).length === 1);
        ok('not the settings sheet', !v2AgentDlg.open);
        await until(() => (document.getElementById('consoleFrame').getAttribute('src') || '').startsWith('/v1/agents/a1/console-ui/chat'), 12000);
      } finally {
        if (document.getElementById('consoleDlg').open) closeConsole();
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/health'];
        await refresh(false);
      }
    },
    // Health (2026-09-30): the gateway answering is not its AI source answering.
    healthAiSource: async () => {
      try {
        const hAgo = (h) => new Date(Date.now() - h * 3600000).toISOString();
        window.__override['/v1/agents/a1/health'] = { reachable: true, status: 'healthy', pluginErrors: [],
          aiSource: { name: 'Claude Max (household)', lastAnsweredAt: hAgo(5), refusingSince: hAgo(2), refusal: 'refused' } };
        // Overview → Checks → ❤️ Check health (the classic ⋯ → ❤️ Health went with the classic look, v2.155.0).
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2HealthSlot'));
        byText('#v2AgentDlg button', 'Check health').click();
        const body = document.getElementById('healthBody');
        ok('it opens in the Overview', document.getElementById('v2HealthSlot').contains(body) && !document.getElementById('v2HealthSlot').hidden);
        await until(() => body.textContent.includes('AI source'));
        ok('not "Responding" while its source refuses: ' + body.textContent.replace(/\s+/g, ' ').slice(0, 160), body.textContent.includes('Up, but its AI source is not answering') && !body.textContent.includes('Responding'));
        ok('refused since, and when it last answered', /refused \(rate-limited\) since 2h ago/.test(body.textContent) && body.textContent.includes('last answered 5h ago'));
        ok('it says what it checks', document.getElementById('healthDlgBody').textContent.includes('Checks its gateway and chat connection, and when its AI source last answered'));
        window.__override['/v1/agents/a1/health'] = { reachable: true, status: 'healthy', pluginErrors: [], aiSource: { lastAnsweredAt: hAgo(2) } };
        await loadHealth();
        await until(() => body.textContent.includes('Responding'));
        ok('answering: last answered: ' + body.textContent.replace(/\s+/g, ' ').slice(0, 160), /AI source\s*last answered 2h ago/.test(body.textContent.replace(/\s+/g, ' ')));
      } finally {
        delete window.__override['/v1/agents/a1/health'];
        try { v2Close(); } catch {}
      }
    },
    // Health (review, 2026-10-22): a Discord or Slack bot that lost its connection is named.
    healthDiscordDisconnected: async () => {
      try {
        window.__override['/v1/agents/a1/health'] = { reachable: true, status: 'degraded', ok: true, pluginErrors: [], disconnected: ['discord'] };
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2HealthSlot'));
        byText('#v2AgentDlg button', 'Check health').click();
        const body = document.getElementById('healthBody');
        await until(() => body.textContent.includes('Discord connected'));
        ok('the Discord row says disconnected: ' + body.textContent.replace(/\s+/g, ' ').slice(0, 160), /Discord connected\s*disconnected/.test(body.textContent.replace(/\s+/g, ' ')));
        ok('and it is listed as a problem', v2HealthProblems({ reachable: true, status: 'degraded', disconnected: ['slack'] }).includes('Slack is not connected'));
      } finally {
        delete window.__override['/v1/agents/a1/health'];
        try { v2Close(); } catch {}
      }
    },
    // Audit 2026-10-22 (B22): past the first 20 the server sends a count, the worst first; the page counts them all.
    healthLintCountsAll: async () => {
      try {
        const findings = [{ severity: 'error', checkId: 'gateway.bind', message: 'the gateway listens on every address' }]
          .concat(Array.from({ length: 19 }, (_, i) => ({ severity: 'info', checkId: 'note.' + i, message: 'note ' + i })));
        const h = { reachable: true, status: 'healthy', ok: false, doctor: { findings, checksRun: 40, mutedCount: 0, omittedCount: 5 } };
        window.__override['/v1/agents/a1/health'] = h;
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2HealthSlot'));
        byText('#v2AgentDlg button', 'Check health').click();
        const body = document.getElementById('healthBody');
        await until(() => body.textContent.includes('Config warnings'));
        const t = body.textContent.replace(/\s+/g, ' ');
        ok('the count is all 25, not the 20 sent: ' + t.slice(0, 200), /Config warnings\s*25 findings/.test(t));
        ok('the error is listed first', t.indexOf('gateway.bind') >= 0 && t.indexOf('gateway.bind') < t.indexOf('note.0'));
        ok('and the rest are counted, not dropped', t.includes('… and 19 more'));
        ok('Alerts count them all too', v2HealthProblems(h).some((x) => x.startsWith('25 settings to fix')));
      } finally {
        delete window.__override['/v1/agents/a1/health'];
        try { v2Close(); } catch {}
      }
    },
    // HB-1047: a settings check with no usable answer is not "clean", in the panel or in Check all.
    healthLintUnread: async () => {
      const healthy = { status: 'healthy', reachable: true, doctor: { ok: true, findings: [], checksRun: 12, mutedCount: 0, omittedCount: 0, complete: true } };
      const empty = { status: 'healthy', reachable: true, doctor: { findings: [], checksRun: 0, mutedCount: 0, omittedCount: 0, complete: false } };
      try {
        window.__override['/v1/agents/a1/health'] = empty;
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2HealthSlot'));
        byText('#v2AgentDlg button', 'Check health').click();
        const body = document.getElementById('healthBody');
        await until(() => body.textContent.includes('Config lint'));
        const t = () => body.textContent.replace(/\s+/g, ' ');
        ok('an empty answer is not clean: ' + t().slice(0, 200), t().includes('Config lint not checked') && !t().includes('checks clean'));
        window.__override['/v1/agents/a1/health'] = { status: 'healthy', reachable: true }; // the check could not run at all
        await loadHealth();
        await until(() => !t().includes('checks clean') && t().includes('Config lint'));
        ok('a missing one is said too', t().includes('Config lint not checked'));
        window.__override['/v1/agents/a1/health'] = healthy;
        await loadHealth();
        await until(() => t().includes('checks clean'));
        ok('a complete run is clean', t().includes('12 checks clean'));
        v2Close();
        ok('no alert for it', v2HealthProblems(empty).length === 0);
        // Check all: never "their settings are clean" while one was not read.
        const running = agents.filter((a) => a.state === 'RUNNING' && v2Mine(a));
        for (const a of running) window.__override['/v1/agents/' + a.id + '/health'] = healthy;
        window.__override['/v1/agents/' + running[0].id + '/health'] = empty;
        await v2CheckAllAgents();
        const said = () => document.getElementById('v2CheckAll').textContent.replace(/\s+/g, ' ');
        ok('Check all says one was not read: ' + said(), said().includes("all answered, but 1 agent's settings could not be checked") && !said().includes('settings are clean'));
        window.__override['/v1/agents/' + running[0].id + '/health'] = healthy;
        await v2CheckAllAgents();
        ok('and clean when all were read: ' + said(), said().includes('all answered, and their settings are clean'));
      } finally {
        for (const a of agents) delete window.__override['/v1/agents/' + a.id + '/health'];
        try { v2Close(); } catch {}
        v2ClearChecks();
      }
    },
    // Chat → Memory (2026-09-30): a turn that changed nothing is not "Saved".
    checkpointNothingNew: async () => {
      try {
        window.__answer = { 'POST /v1/agents/a1/checkpoint': [{ status: 200, body: { ok: true, saved: false, nothingNew: true, note: 'It found nothing new to save — its memory files are unchanged.' } }] };
        await checkpointAgent('a1', 'Homework Helper');
        const t = document.getElementById('toastBox').textContent;
        ok('says it found nothing new: ' + t, t.includes('found nothing new to save') && !t.includes('Saved'));
      } finally {
        window.__answer = {};
      }
    },
    // Settings promises (2026-09-30): what the AI source says about sharing and helper calls; the disk warning; an unpriced model.
    // (The classic look's rate-limit banner went with it, v2.155.0: a limited source is on each of its agents' tiles.)
    sourcePromises: async () => {
      const savedProfiles = profiles;
      try {
        // The dialog paints from the page's own list (it is fetched with the fleet).
        window.__override['/v1/ai-profiles'] = profiles = [{ id: 'p1', name: 'Claude token', vendor: 'anthropic', kind: 'subscription', credential: 'setup-token', mine: true,
          ownerId: 'o1', model: 'claude-sonnet-5', models: [], shared: true, defaultSource: true }];
        await openAiDlg('ai');
        const list = await until(() => { const el = document.getElementById('aiList'); return el && el.textContent.includes('Claude token') ? el : null; });
        ok('the checkbox is Helper calls', list.textContent.includes('Helper calls') && !list.textContent.includes('Management'));
        const helper = [...list.querySelectorAll('label')].find((l) => l.textContent.includes('Helper calls'));
        ok('its tooltip says what it is used for: ' + helper.title, /small background calls \(like picking icons\)/.test(helper.title));
        ok('sharing no longer promises they never see it', !list.textContent.includes('never see it'));
        ok('it says their agents hold the key', list.textContent.includes('Their agents hold it, so someone determined can read it from their own agent'));
        ok('and how to take it back', list.textContent.includes('un-share, move their agents, and replace the token'));
        aiDlg.close();
      } finally {
        delete window.__override['/v1/ai-profiles'];
        profiles = savedProfiles;
        if (aiDlg.open) aiDlg.close();
      }
    },
    diskWarning: async () => {
      try {
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, diskOver: { bytes: 12.4e9, warnBytes: 10e9, measuredAt: new Date().toISOString() } } : a);
        await refresh(false);
        openV2Agent('a1', 'overview');
        const why = await until(() => [...document.querySelectorAll('.v2why li')].find((li) => li.textContent.includes('GB of storage')));
        ok('Alerts says how big: ' + why.textContent, why.textContent.includes('it uses 12.4 GB of storage (the warning is at 10 GB)'));
        v2Close();
        // The security check lists who is over.
        window.__override['/v1/security/posture'] = { comparedToPrior: false, changes: { added: [], removed: [] }, report: { install: [], agents: [],
          limits: { agentCap: 0, liveAgents: 14, remainingAgents: 0, accountCapExempt: true, diskWarnGB: 10, overDisk: [{ id: 'a1', name: 'Homework Helper', bytes: 12.4e9, measuredAt: new Date().toISOString() }] } } };
        await loadPosture();
        const out = document.getElementById('postureOut').textContent;
        ok('a full server leaves the owner no room', out.includes('Room for 0 more'));
        ok('the owner is exempt from the account cap', out.includes('Machine owner exempt from the per-account cap'));
        ok('the check says it is measured: ' + out, out.includes('Disk warning at 10 GB per agent (measured daily)'));
        ok('and names the agent over it', out.includes('Homework Helper uses 12.4 GB'));
      } finally {
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents']; delete window.__override['/v1/security/posture'];
        await refresh(false);
      }
    },
    // A hosted Hatchabot takes Claude by API key only (2026-09-30): no Claude plan option in Settings or the setup guide.
    hostedClaudeByApiKey: async () => {
      const savedConfig = appConfig, savedProfiles = profiles, savedAccount = myAccount;
      const kindSel = document.getElementById('aiKind');
      const planOpt = kindSel.querySelector('option[value="subscription"]');
      try {
        ok('a home install offers the Claude plan', !!planOpt);
        window.__override['/v1/config'] = { ...appConfig, managed: { by: 'Example Cloud' }, claudePlan: false };
        await loadConfig();
        await openAiDlg('ai');
        ok('Settings → AI sources offers no Claude plan', ![...kindSel.options].some((o) => o.value === 'subscription' || /subscription|setup.token/i.test(o.textContent)));
        eq('the form opens on API key', kindSel.value, 'api_key');
        ok('no setup-token field', document.getElementById('aiTokenRow').style.display === 'none' && document.getElementById('aiKeyRow').style.display === '');
        const note = document.getElementById('aiHostedNote');
        ok('it says how: ' + note.textContent, !note.hidden && note.textContent.includes('connect Claude with an API key from') && note.textContent.includes('console.anthropic.com'));
        aiDlg.close();
        // The setup guide's first step, for an owner with no source yet.
        profiles = []; myAccount = { ...myAccount, hostOwner: true };
        setupOpen = true; renderSetup();
        const setup = document.getElementById('setup');
        ok('the guide asks for an API key, not a setup token', !!document.getElementById('setupApiKey') && !document.getElementById('setupToken')
          && !setup.textContent.includes('claude setup-token') && !setup.textContent.includes('Use my Claude subscription'));
        document.getElementById('setupApiKey').value = 'sk-ant-api-made-up';
        window.__answer['POST /v1/ai-profiles'] = [{ status: 201, body: { id: 'p2', ownerId: 'o1', name: 'My Claude',
          vendor: 'anthropic', kind: 'api_key', model: $('setupModel').value, createdAt: new Date().toISOString() } }];
        byText('#setup button', 'Connect Claude').click();
        const made = await until(() => calls('POST', /^\/v1\/ai-profiles$/).pop());
        eq('it makes an API-key source', { kind: made.body.kind, vendor: made.body.vendor }, { kind: 'api_key', vendor: 'anthropic' });
        ok('and sends no token', !('oauthToken' in made.body));
      } finally {
        delete window.__override['/v1/config'];
        appConfig = savedConfig; profiles = savedProfiles; myAccount = savedAccount; setupOpen = false;
        if (planOpt && !kindSel.querySelector('option[value="subscription"]')) kindSel.insertBefore(planOpt, kindSel.firstChild);
        document.getElementById('aiHostedNote').hidden = true;
        if (aiDlg.open) aiDlg.close();
        renderSetup();
      }
    },
    // ---- public access (docs/public-access.md) --------------------------------
  });
