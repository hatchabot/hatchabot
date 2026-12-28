import { SEED_OPTIONAL_MARK, SEED_STEP_MARK, seedStepLabel } from '../domain/seedOutput.js';
import type { ProvisionSpec } from '../providers/provider.js';
import { batchConfigCommands, buildConfigCommands, describeConfigCommands, seedInvocation, shellQuote, WORKSPACE_DIR_TEMPLATE } from './configWriter.js';

/** Render the script for a staged workspace and the safe name of each optional step. */
export const renderSeedScript: ProvisionSpec['renderSeedScript'] = (workspace, seedBase) => {
  const workspaceDir = WORKSPACE_DIR_TEMPLATE.replace('{slug}', workspace.configPatch.agentId);
  // The seed must be idempotent: rebuilds re-run it against a volume that
  // already holds a live workspace. Config sets are naturally re-runnable
  // (and SHOULD re-run — they re-apply current tokens/allowlists), but
  // `agents add` and the workspace file copies must not touch an existing
  // agent — overwriting MEMORY.md on rebuild would lobotomize it.
  const script: string[] = ['#!/usr/bin/env bash', 'set -euo pipefail',
    // Anything in here that reaches for npm (doctor repairing a plugin it
    // finds on the volume) must give up at once, not retry for minutes.
    // (The retry floor is set below its ceiling: npm refuses the pair
    // otherwise, "minTimeout is greater than maxTimeout".)
    'export npm_config_fetch_retries=0 npm_config_fetch_timeout=5000 npm_config_fetch_retry_mintimeout=1000 npm_config_fetch_retry_maxtimeout=5000',
    // The step that ends the seed names itself on stderr, so a failure
    // reads "seed failed at <step>", not the last thing any earlier,
    // optional step happened to print (the llama-cpp line that hid the
    // real cause for two attempts). Labels are
    // the redacted log form: no token ever appears in one.
    `trap 'echo "${SEED_STEP_MARK}$__hb_step" >&2' ERR`,
    '__hb_step=setup'];
  // $HOME is the volume, so anything the agent installs or configures for
  // itself persists. Make the conventional targets exist and be usable:
  //  - ~/.local/bin on PATH, so a tool it installs is runnable by name
  //  - npm's prefix in $HOME, so `npm i -g` works without root and persists
  // Written to .profile/.bashrc-adjacent state ONLY if absent, so an agent
  // that edits its own environment keeps the edit.
  script.push(
    'mkdir -p "$HOME/.local/bin" "$HOME/.config" "$HOME/.npm-global"',
    'grep -qs agentclaw-path "$HOME/.profile" 2>/dev/null || cat >> "$HOME/.profile" <<\'EOF\'',
    '# agentclaw-path: $HOME is a persistent volume — things you install here survive rebuilds.',
    'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"',
    'export NPM_CONFIG_PREFIX="$HOME/.npm-global"',
    'EOF',
  );
  // Python libraries go in ~/.openclaw/pylibs (HB-2201). The entrypoint's
  // PYTHONPATH does not have the agent's own commands find them: OpenClaw keeps
  // it from those, and it is set only when a container starts with the folder
  // there. A .pth in the user folder of the image's own Python names the folder
  // to every start of it. Its path holds the version, so that Python is asked
  // (-I: nothing the agent put there runs here). Ours alone, written once; no
  // Python, or a folder it cannot be written to, and the seed goes on.
  script.push(
    `__hb_pth="$(python3 -Ic 'import site; print(site.getusersitepackages())' 2>/dev/null || true)/hatchabot-pylibs.pth"`,
    `case "$__hb_pth" in "$HOME"/*) [ -s "$__hb_pth" ] || { mkdir -p "\${__hb_pth%/*}" && printf '%s\\n' "$HOME/.openclaw/pylibs" > "$__hb_pth"; } 2>/dev/null || true ;; esac`,
  );
  // A first build replaces what `agents add` is about to scaffold with the
  // files this agent was given (replaceScaffold): OpenClaw 2026.9 writes
  // its own SOUL.md, AGENTS.md and USER.md, and the copy-if-absent below
  // then kept those over a template's, a clone's and the manager's own
  // (2026-09-30). "First" = the workspace does not exist yet, or a first
  // build stopped before its files were in (the pending mark). Every
  // later build leaves the files alone, as before.
  const replace = new Set((workspace.replaceScaffold ?? []).filter((n) => n in workspace.files));
  const freshMark = `/home/node/.openclaw/.hatchabot-first-build-${workspace.configPatch.agentId}`;
  if (replace.size) {
    script.push(
      '__hb_fresh=0',
      `if [ ! -d ${shellQuote(workspaceDir)} ] || [ -f ${shellQuote(freshMark)} ]; then __hb_fresh=1; mkdir -p /home/node/.openclaw; : > ${shellQuote(freshMark)}; fi`,
    );
  }
  const cmds = batchConfigCommands(buildConfigCommands(workspace.configPatch));
  const labels = describeConfigCommands(cmds).map(seedStepLabel);
  // "Already so?" for a step's skipIf: the expression runs against the
  // parsed openclaw.json in ~20 ms, where the openclaw step it spares
  // costs 4–8 s on 2026.9 (2026-09-28). On read failure existing guards
  // see {}. Defaults that must preserve owner settings can skip on that failure.
  script.push(`hb_already() { node -e 'let c;try{c=JSON.parse(require("fs").readFileSync("/home/node/.openclaw/openclaw.json","utf8"))}catch{}let ok=false;try{ok=!!new Function("c","require","configUnreadable","return ("+process.argv[1]+")")(c??{},require,!c||typeof c!=="object"||Array.isArray(c))}catch{}process.exit(ok?0:1)' "$1"; }`);
  for (const [i, cmd] of cmds.entries()) {
    script.push(`__hb_step=${shellQuote(labels[i]!)}`);
    // Secrets reach openclaw through builtins and a private file, never
    // its command line (seedInvocation, 2026-09-30).
    const base = seedInvocation(cmd);
    // The marker carries only an index. Resolve its name from our own
    // commands afterwards: stdout/stderr and argument values can be secret.
    const warning = `echo '${SEED_OPTIONAL_MARK}${i}' >&2`;
    let line = cmd.optional ? `${base} || ${warning}` : base;
    if (cmd.marker) {
      const f = shellQuote(cmd.marker.file), v = shellQuote(cmd.marker.value);
      // Written only after the step worked; a non-optional failure still
      // ends the seed (set -e applies inside the then-block).
      // A marker that cannot be written only means the step runs again next time.
      const mark = `{ printf %s ${v} > ${f}; } 2>/dev/null || true`;
      const run = cmd.optional ? `if ${base}; then ${mark}; else ${warning}; fi` : `${base}; ${mark}`;
      line = `if [ "$(cat ${f} 2>/dev/null)" != ${v} ]; then ${run}; fi`;
    }
    if (cmd.skipIf) line = `if hb_already ${shellQuote(cmd.skipIf)}; then :; else ${line}; fi`;
    script.push(
      cmd.argv[0] === 'agents' && cmd.argv[1] === 'add'
        ? `if [ ! -d ${shellQuote(workspaceDir)} ]; then ${line}; fi`
        : line,
    );
    if (cmd.verify) script.push(`if hb_already ${shellQuote(cmd.verify)}; then :; else echo 'The chat-app route was not saved. Rebuild the agent before using this chat app.' >&2; false; fi`);
  }
  script.push('__hb_step=workspace', `mkdir -p ${shellQuote(workspaceDir)}`);
  for (const name of Object.keys(workspace.files)) {
    const dest = `${workspaceDir}/${name}`;
    // Nested seeds (skills/gog/SKILL.md) need their directory first; the
    // guard below only checks the FILE, so this stays overwrite-safe.
    if (name.includes('/')) {
      script.push(`mkdir -p ${shellQuote(dest.slice(0, dest.lastIndexOf('/')))}`);
    }
    const from = shellQuote(`${seedBase}/workspace/${name}`);
    script.push(replace.has(name)
      ? `if [ "$__hb_fresh" = 1 ] || [ ! -f ${shellQuote(dest)} ]; then cp ${from} ${shellQuote(dest)}; fi`
      : `[ -f ${shellQuote(dest)} ] || cp ${from} ${shellQuote(dest)}`);
  }
  if (replace.size) script.push(`rm -f ${shellQuote(freshMark)}`);

  const optionalWarnings = cmds.map((cmd) => {
    if (!cmd.optional) return undefined;
    return cmd.name ?? `openclaw ${cmd.argv.slice(0, 2).filter((v) => !v.startsWith('--')).join(' ')}`;
  });
  return { script: script.join('\n') + '\n', optionalWarnings, failureSteps: ['setup', ...labels, 'workspace'] };
};
