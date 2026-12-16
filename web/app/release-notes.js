// The installed release notes and the version this browser last read.
/* offers: */
const releaseNotesSeenKey = 'hb-release-notes-seen';
let releaseNotesSeenHere, releaseNotesServerVersion;
function readSeenRelease() {
  try { releaseNotesSeenHere = localStorage.getItem(releaseNotesSeenKey); } catch { /* Keep this tab’s last read. */ }
}
// sort -V compares alternating non-digits and numbers. In these release
// labels the only punctuation is '.', which sorts after all ASCII letters.
function compareReleaseSuffix(a, b) {
  const runs = text => [...text.replaceAll('.', '{').matchAll(/([^0-9]*)([0-9]*)/g)];
  const left = runs(a), right = runs(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const lettersA = left[i]?.[1] ?? '', lettersB = right[i]?.[1] ?? '';
    if (lettersA !== lettersB) return lettersA > lettersB ? 1 : -1;
    const numberA = BigInt(left[i]?.[2] || 0), numberB = BigInt(right[i]?.[2] || 0);
    if (numberA !== numberB) return numberA > numberB ? 1 : -1;
  }
  return 0;
}
function releaseIsNewer(version, seen) {
  const pattern = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.]+))?$/;
  const next = pattern.exec(version), last = pattern.exec(seen);
  if (!next || !last) return !!next;
  const byCore = next[1].localeCompare(last[1], 'en', { numeric: true });
  if (byCore) return byCore > 0;
  if (!next[2] || !last[2]) return !next[2] && !!last[2];
  // The upgrade helper uses sort -V: compare without trailing dotted word
  // suffixes first, then the whole suffix, with a final bytewise tie-break.
  const stem = suffix => suffix.replace(/(?:\.[A-Za-z][A-Za-z0-9]*)+$/, '');
  const order = compareReleaseSuffix(stem(next[2]), stem(last[2])) || compareReleaseSuffix(next[2], last[2]);
  return order ? order > 0 : version > seen;
}
function renderReleaseVersion() {
  const version = releaseNotesServerVersion ?? window.HATCHABOT_VERSION;
  const unread = releaseIsNewer(version, releaseNotesSeenHere);
  const label = `Hatchabot v${version ?? '?'}${DEV ? ' · dev' : ''}`;
  for (const id of ['v2Ver', 'footerVersion']) {
    const button = $(id);
    button.disabled = !pagePerson || pagePersonAway;
    button.textContent = label + (unread ? ' · New' : '');
    button.setAttribute('aria-label', button.textContent + ' — What’s new');
  }
}

function releaseNoteBody(section, body) {
  let list;
  for (const block of body.split(/\n\s*\n|\n(?=- )/)) {
    if (!block.trim()) continue;
    const bullet = block.startsWith('- ');
    const line = document.createElement(bullet ? 'li' : 'p');
    if (bullet) {
      if (!list) { list = document.createElement('ul'); section.append(list); }
      list.append(line);
    } else { list = null; section.append(line); }
    // All file content goes into text nodes, including link labels and paths.
    const prose = bullet ? block.slice(2) : block;
    for (const part of prose.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g)) {
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
        const code = document.createElement('code'); code.textContent = part.slice(1, -1); line.append(code);
      } else if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
        const strong = document.createElement('strong'); strong.textContent = part.slice(2, -2); line.append(strong);
      } else line.append(part.replace(/\[([^\]\n]+)\]\((docs\/[^)\n]+)\)/g, '$1 ($2)'));
    }
  }
}

async function openReleaseNotes() {
  const dlg = $('releaseNotesDlg'), body = $('releaseNotesBody');
  renewDialogOpening(dlg);
  dlg.showModal();
  const request = openingRequest(dlg);
  body.textContent = 'Loading release notes…';
  try {
    const { version: runningVersion, releases } = await api('/v1/release-notes', { signal: request.signal, requestSession: request });
    if (!request.ok()) return;
    releaseNotesServerVersion = runningVersion;
    if (!releases.length) { renderReleaseVersion(); body.textContent = 'No releases are listed in the installed changelog.'; return; }
    body.replaceChildren();
    for (const { version, date, sections } of releases) {
      const article = document.createElement('article'), title = document.createElement('h3');
      title.textContent = version + ' · ' + date;
      article.append(title);
      for (const { heading, body: notes } of sections) {
        if (heading) {
          const subtitle = document.createElement('h4'); subtitle.textContent = heading; article.append(subtitle);
        }
        releaseNoteBody(article, notes);
      }
      body.append(article);
    }
    releaseNotesSeenHere = runningVersion;
    try { localStorage.setItem(releaseNotesSeenKey, runningVersion); } catch { /* Remember it in this tab. */ }
    renderReleaseVersion();
  } catch (e) {
    if (request.ok()) body.textContent = e.message;
  }
}
$('releaseNotesDlg').addEventListener('close', () => {
  if (!$('releaseNotesDlg').open) renewDialogOpening($('releaseNotesDlg'));
});
addEventListener('storage', e => {
  if (e.storageArea === localStorage && (e.key === releaseNotesSeenKey || e.key === null)) {
    readSeenRelease();
    renderReleaseVersion();
  }
});
registerPageHooks('releaseNotes', {
  accountIdentified: renderReleaseVersion, sessionEnded: renderReleaseVersion,
  accountDialogsClosing() { if ($('releaseNotesDlg').open) $('releaseNotesDlg').close(); },
});
registerActions({ openReleaseNotes });
readSeenRelease();
renderReleaseVersion();
