  const readInstalledNotes = async () => {
    const key = 'hb-release-notes-seen', previous = localStorage.getItem(key);
    const route = 'GET /v1/release-notes', previousReply = window.__routes[route];
    const stamp = window.HATCHABOT_VERSION, known = releaseNotesServerVersion, lastRead = releaseNotesSeenHere;
    const dlg = $('releaseNotesDlg'), body = $('releaseNotesBody');
    const doc = 'docs/troubleshooting/' + 'long-file-name-'.repeat(12) + '.md';
    const releases = [
      ['1.10.0-rc.2', '2026-01-03', 'Check the new settings.'],
      ['1.10.0-rc.1', '2026-01-02', 'Reload the app.'],
      ['1.9.0', '2026-01-01', 'Back up this machine.'],
    ].map(([version, date, upgrade]) => ({ version, date, sections: [
      { heading: 'Upgrading', body: '- ' + upgrade },
      { heading: 'Changed <em>' + version + '</em>', body: '- Read [the guide](' + doc + ') and run `<i>' + version + '</i>`. Literal <b>sample</b> and **<em>sample</em>**.' },
    ] }));
    const still = document.createElement('style');
    still.textContent = '#releaseNotesDlg { animation:none !important; transition:none !important }';
    document.head.append(still);
    try {
      window.HATCHABOT_VERSION = '1.10.0';
      releaseNotesServerVersion = undefined;
      localStorage.setItem(key, '1.9.0'); readSeenRelease(); renderReleaseVersion();
      ok('a numeric upgrade marks the visible footer version', $('footerVersion').textContent.includes('New'));
      scenarioReply(route, { error: 'The installed CHANGELOG.md could not be read.' }, 503);
      $('v2AvatarBtn').click(); $('v2Ver').click();
      await until(() => dlg.open && body.textContent.includes('could not be read'));
      eq('a failed read keeps the previous version', localStorage.getItem(key), '1.9.0');
      dlg.querySelector('.v2pback').click();
      scenarioReply(route, { version: releases[0].version, releases });
      $('footerVersion').click();
      await until(() => dlg.open && body.querySelector('li code'));
      const articles = [...body.querySelectorAll('article')];
      eq('all three releases have their own date, headings and upgrade note, in order', articles.map(article =>
        [...article.querySelectorAll('h3,h4,li')].map(el => el.textContent)), releases.map(r => [
          r.version + ' · ' + r.date, 'Upgrading', r.sections[0].body.slice(2), r.sections[1].heading,
          'Read the guide (' + doc + ') and run <i>' + r.version + '</i>. Literal <b>sample</b> and <em>sample</em>.',
        ]));
      eq('each literal command has its own code span', articles.map(a => a.querySelector('li code')?.textContent),
        releases.map(r => '<i>' + r.version + '</i>'));
      eq('bold markup stays literal inside each strong element', articles.map(a => {
        const strong = a.querySelector('li strong');
        return [strong?.textContent, strong?.childElementCount];
      }), releases.map(() => ['<em>sample</em>', 0]));
      ok('heading, prose, link and code markup stay text', !body.querySelector('em,b,i,a'));
      const bounds = dlg.getBoundingClientRect(), notes = body.getBoundingClientRect();
      eq('the width check runs without the slide animation', getComputedStyle(dlg).animationName, 'none');
      ok('the note body is visible', body.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        && notes.width > 0 && notes.height > 0 && notes.top < innerHeight && notes.bottom > 0);
      ok('the panel fits the viewport', bounds.left >= -1 && bounds.right <= innerWidth + 1);
      ok('the entire note fits the panel horizontally', dlg.scrollWidth <= dlg.clientWidth + 1 && body.scrollWidth <= body.clientWidth + 1);
      eq('the footer shows the running release and clears New', $('footerVersion').textContent,
        'Hatchabot v' + releases[0].version + (DEV ? ' · dev' : ''));
      eq('the running release is remembered', localStorage.getItem(key), releases[0].version);
      dlg.querySelector('.v2pback').click();
      ok('Back returns to the home page', !dlg.open);
    } finally {
      if (dlg.open) dlg.close();
      still.remove();
      if (previousReply === undefined) delete window.__routes[route]; else window.__routes[route] = previousReply;
      window.HATCHABOT_VERSION = stamp;
      releaseNotesServerVersion = known; releaseNotesSeenHere = lastRead;
      if (previous === null) localStorage.removeItem(key); else localStorage.setItem(key, previous);
      renderReleaseVersion();
    }
  };
  Object.assign(T, {
    footerReleaseNotes: async () => { await readInstalledNotes(); },
  });
  Object.assign(P, {
    phoneReleaseNotes: async () => { await readInstalledNotes(); },
  });
