# Architecture map: Live-test failure evidence

Part of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.

## Live-test failure evidence

- `scripts/browser-live-helpers.mjs` — `CHROMIUM_PROCESS_PROBE`, `chromiumProcessCheck`, `browserSession`, `runBrowserScenarios`: Chromium process identity, same-origin browser-session authentication, and reliable setup/cleanup failure status for the browser live test.
- `scripts/skills-scenarios.mjs` — `runSkillsScenarios`, `skillsDiagnosticTail`: bounded command evidence emitted before disposable-agent cleanup, with explicit phase labels and credential/content redaction; imports do not load the installation environment or start live work.
