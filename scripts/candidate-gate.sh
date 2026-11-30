#!/usr/bin/env bash
# Candidate gate: is this runtime image safe to try on a real agent?
#
#   scripts/candidate-gate.sh <image tag> [--profile <AI source>] [--keep]
#   e.g.  scripts/candidate-gate.sh hatchabot-runtime:2026.9.6
#
# Runs on the Hatchabot host, against the live control plane the CLI is
# signed in to. It makes one web-only agent named gate-<time>, pins it to the
# candidate (hatchabot image try), and checks every place Hatchabot reads or
# writes OpenClaw's own formats (docs/embedder-and-openclaw-port-design.md,
# "The rest of the 2026.9 port"): the config it wrote is accepted, memory
# search indexes and answers, the CLI JSON shapes it parses, the files it reads,
# the console address. Then what a new OpenClaw can take away without a word
# (HB-1601): every plugin Hatchabot relies on is still on the agent, and one
# web search through its running gateway is answered by the provider it was
# built for (one Brave query when the fleet has a key). Two real model turns: an ask, and one practice, whose
# transcript must be where Practice reads it and counted once (HB-1418): that
# step only warns (⚠), and its last lines say whether Practice may move to this
# OpenClaw or stays where it is. The agent is deleted at the end, pass or fail
# (--keep leaves it for a look).
#
# Exit status: 0 only if every step passed (a warning is no failure). Then: try
# it on one agent.
set -uo pipefail
HB="${HATCHABOT_CLI:-hatchabot}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PRACTICE=""
TAG=""; PROFILE=""; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -*) echo "unknown option $1"; exit 2 ;;
    *) TAG="$1"; shift ;;
  esac
done
[ -n "$TAG" ] || { echo "usage: scripts/candidate-gate.sh <image tag> [--profile <AI source>] [--keep]"; exit 2; }

NAME="gate-$(date +%m%d-%H%M%S)"
NONCE="$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
PASS=0; FAILED=0; WARNED=0; RESULTS=()
step() { STEP="$1"; STEP_T=$(date +%s); printf '▸ %s … ' "$1"; }
ok()   { PASS=$((PASS + 1)); RESULTS+=("✓ $STEP"); echo "ok ($(( $(date +%s) - STEP_T ))s)"; }
bad()  { FAILED=$((FAILED + 1)); RESULTS+=("✗ $STEP — $1"); echo "FAILED — $1"; }
# Said, never counted against the image: the practice turn (HB-1418), a check
# this checkout could not run, and DuckDuckGo not answering this machine.
warn() { WARNED=$((WARNED + 1)); RESULTS+=("⚠ $STEP — $1"); echo "WARNING — $1"; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const v=JSON.parse(s);console.log(String(($1)(v)??''))}catch(e){console.log('')}})"; }
# `docker exec` in the agent's container, as the agent (uid 1000, HOME on the volume).
inagent() { docker exec "$CONTAINER" bash -lc "$1" 2>&1; }

DONE=0
cleanup() {
  [ "$DONE" = 1 ] && return
  if [ "$KEEP" = 1 ]; then echo "kept: $NAME"; return; fi
  $HB delete "$NAME" --yes >/dev/null 2>&1 && echo "cleaned up: $NAME deleted" || true
}
trap cleanup EXIT

echo "Candidate gate — image $TAG, agent $NAME, nonce $NONCE"
echo

step "the image is on this machine and says which OpenClaw it runs"
VERSION="$(docker image inspect "$TAG" --format '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}' 2>/dev/null)"
ENGINE="$(docker image inspect "$TAG" --format '{{ index .Config.Labels "org.hatchabot.embed-engine" }}' 2>/dev/null)"
[ -n "$VERSION" ] && ok || { bad "no such image, or no openclaw-version label"; exit 1; }
[ "$ENGINE" = none ] || ENGINE=baked
# Memory search keys moved under memory.search in 2026.8 (configWriter.ts memoryKeyPrefix).
if [ "$(printf '%s\n%s\n' "2026.8.0" "$VERSION" | sed 's/-/~/' | sort -V | sed -n 1p)" = "2026.8.0" ]; then MEMKEY="memory.search"; else MEMKEY="agents.defaults.memorySearch"; fi
echo "  OpenClaw $VERSION · engine $ENGINE · memory keys under $MEMKEY"

if [ "$ENGINE" = none ]; then
  step "the shared memory search service is on (the image has no engine of its own)"
  $HB embedder 2>&1 | grep -q 'engine running' && ok || { bad "start it first: $HB embedder start"; exit 1; }
fi

step "create a web-only agent from the CLI"
out=$($HB create "$NAME" --no-telegram --timeout 10 ${PROFILE:+--profile "$PROFILE"} \
  --persona "You are a gate-test agent. Follow instructions exactly. Answer with only what is asked, no extra words." 2>&1)
echo "$out" | grep -q "is RUNNING" && ok || { bad "$(echo "$out" | tail -1)"; echo; echo "Nothing else can run without the agent."; exit 1; }
SLUG=$($HB list --json | json "v=>(v.find(a=>a.name==='$NAME')||{}).slug")
[ -n "$SLUG" ] || SLUG="$(printf '%s' "$NAME" | tr 'A-Z' 'a-z')"

step "pin it to the candidate and rebuild (hatchabot image try)"
out=$($HB image try "$NAME" "$TAG" 2>&1)
if echo "$out" | grep -q "rebuilding"; then
  # A queued or checkpointing rebuild is still RUNNING before it leaves: the
  # first RUNNING seen was the OLD container, which the steps below then
  # inspected (night review, 2026-09-28). RUNNING counts once the agent has
  # been seen leaving (busy, or another state) — as `hbt rebuild --wait` does.
  st=""; left=0
  for i in $(seq 1 120); do
    row=$($HB list --json | json "v=>{const a=v.find(a=>a.name==='$NAME')||{};return (a.state||'')+' '+(a.busy?1:0)}")
    st="${row% *}"; busy="${row##* }"
    if [ "$left" = 0 ] && { [ "$st" != RUNNING ] || [ "$busy" = 1 ]; }; then left=1; fi
    [ "$st" = FAILED ] && break
    [ "$left" = 1 ] && [ "$st" = RUNNING ] && [ "$busy" = 0 ] && break
    sleep 5
  done
  [ "$st" = RUNNING ] && ok || bad "state is '${st:-missing}' after the rebuild"
elif echo "$out" | grep -q "already runs that image"; then
  # Gating the image agents already run (the release check, scripts/live.mjs):
  # the new agent was built on it, so there is nothing to switch. The next
  # step checks the container does run it.
  ok
else
  bad "$(echo "$out" | tail -1)"
fi
CONTAINER="$(docker ps --format '{{.Names}}' | grep -E "^(hatchabot|agentclaw)-${SLUG}-" | sed -n 1p)"
[ -n "$CONTAINER" ] || { echo "no running container for $SLUG"; exit 1; }

step "the container runs the candidate image, and openclaw --version agrees"
img="$(docker inspect "$CONTAINER" --format '{{.Config.Image}}')"
runs="$(inagent 'openclaw --version 2>/dev/null | sed -n 1p')"
# One word of the line, exactly: a match anywhere took 2026.9.80 for 2026.9.8.
[ "$img" = "$TAG" ] && printf '%s\n' "$runs" | tr -s ' \t' '\n\n' | sed -e 's/^[(v]*//' -e 's/[),;:]*$//' | grep -qxF -- "$VERSION" && ok || bad "image $img, runs '$runs'"

step "openclaw doctor accepts the config Hatchabot wrote (no errors; no post-upgrade findings)"
errs="$(inagent "openclaw doctor --lint --json --severity-min error 2>/dev/null" | json 'v=>(v.findings||[]).map(f=>f.checkId+": "+f.message).join(" | ")')"
post="$(inagent "openclaw doctor --post-upgrade --json 2>/dev/null" | json 'v=>(v.findings||[]).map(f=>JSON.stringify(f)).join(" | ")')"
[ -z "$errs" ] && [ -z "$post" ] && ok || bad "${errs:-}${errs:+ · }${post:-}"

step "memory search provider is under $MEMKEY and matches the engine"
prov="$(inagent "openclaw config get $MEMKEY.provider 2>/dev/null" | tr -d '\"[:space:]')"
if [ "$ENGINE" = none ]; then want="openai-compatible"; else want="local|openai-compatible"; fi
echo "$prov" | grep -qE "^($want)$" && ok || bad "$MEMKEY.provider is '$prov' (wanted $want)"

step "memory index and a semantic search that shares no keyword with the memory"
WS="/home/node/.openclaw/agents/$SLUG/agent"
inagent "printf '\n- The household tortoise is called Bartholomew-$NONCE and eats dandelions.\n' >> $WS/MEMORY.md" >/dev/null
idx="$(inagent "openclaw memory index --force --agent $SLUG 2>&1 | tail -3")"
stat="$(inagent "openclaw memory status --deep --agent $SLUG 2>&1")"
hit="$(inagent "openclaw memory search --agent $SLUG --json --query 'what reptile pet lives here and what does it eat' 2>/dev/null" | json 'v=>JSON.stringify(v)')"
if echo "$stat" | grep -qi 'Embeddings: *ready' && echo "$stat" | grep -qi 'Semantic vectors: *ready' && echo "$hit" | grep -q "Bartholomew-$NONCE"; then ok
else bad "index: $(echo "$idx" | tr '\n' ' ' | head -c 160) · status: $(echo "$stat" | grep -iE 'embeddings|vectors' | tr '\n' ' ') · hit: $(echo "$hit" | head -c 120)"; fi

step "ask: it answers (one real model turn on the candidate)"
# When it began: the practice turn below holds the usage reader to seeing it.
# By the container's clock, which the transcripts' times come from: in
# milliseconds, 13 digits; to the second from a date without %N (busybox,
# musl), which printed seconds alone were read as milliseconds, 1000 times too
# early (HB-1453); the machine's clock when it gives neither.
ASK_AT="$(docker exec "$CONTAINER" date +%s%3N 2>/dev/null)"
case "$ASK_AT" in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ;;
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ASK_AT="${ASK_AT}000" ;;
  *) ASK_AT="$(node -e 'process.stdout.write(String(Date.now()))')" ;;
esac
r=$($HB ask "$NAME" "Reply with exactly this token and nothing else: PING-$NONCE" 2>&1)
echo "$r" | grep -q "PING-$NONCE" && ok || bad "reply: $(echo "$r" | head -c 200)"

# Practice runs on one OpenClaw release, PRACTICE_OPENCLAW, the one where it was
# read that a run's transcript stays in the run's own state folder, which the
# usage sampler never reads (skillTrials.ts, HB-0933). One practice turn here,
# with this release let in, checks that again: a release may move the pin by
# hand once it holds; the gate never moves it (HB-1418). It only warns: on a
# release it does not run on, Practice refuses itself, in words of its own,
# so the image is no less ready for agents.
step "one practice turn: its transcript is where Practice reads it, and it is counted once"
# The release Practice stays on, read from its source as practice-check.ts would say it.
P_OC="$(sed -n "s/^export const PRACTICE_OPENCLAW = '\([^']*\)';.*/\1/p" "$ROOT/src/orchestrator/skills/skillTrials.ts" 2>/dev/null)"
if [ -x "$ROOT/node_modules/.bin/tsx" ]; then
  out="$(cd "$ROOT" && node_modules/.bin/tsx scripts/practice-check.ts "$CONTAINER" "$SLUG" "$VERSION" ${ASK_AT:+--ask-at "$ASK_AT"} 2>&1)"; rc=$?
  last="$(printf '%s\n' "$out" | tail -n 1)"
  # Its verdict is its last line when it ends with one, which starts "Practice " (0 holds, 1 does not,
  # 3 could not tell); anything else stopped it. A throw exits 1 too, its last line Node's version
  # (HB-1453): the error's own line says why.
  case "$rc:$last" in
    [013]:Practice\ *) PRACTICE="$last" ;;
    *) why="$(printf '%s\n' "$out" | grep -E '^[A-Za-z]*(Error|Exception)( \[[A-Z_]+\])?(:|$)' | tail -n 1)"
       [ -n "$why" ] || why="$(printf '%s\n' "$out" | grep -v -e '^Node\.js v' -e '^[[:space:]]*$' | tail -n 1)"
       why="${why:0:300}"
       PRACTICE="Practice stays on OpenClaw ${P_OC:-the release it runs on}: could not check: the practice check stopped (${why:-exit $rc})"; rc=stopped ;;
  esac
  [ "$rc" = 0 ] && { ok; echo "  $PRACTICE"; } || warn "$PRACTICE"
else
  PRACTICE="Practice stays on OpenClaw ${P_OC:-the release it runs on}: could not check: no node_modules/.bin/tsx in $ROOT: run npm ci there first"
  warn "$PRACTICE"
fi

step "sessions list --json has the shape the app reads (sessions[].updatedAt, key agent:$SLUG:main)"
s="$(inagent "openclaw sessions list --agent $SLUG --json 2>/dev/null" | json "v=>(v.sessions||[]).filter(s=>typeof s.updatedAt==='number'&&s.key==='agent:$SLUG:main').length")"
[ "${s:-0}" -ge 1 ] 2>/dev/null && ok || bad "no session with a numeric updatedAt and the main key"

step "the session records are readable the way the app reads them (sessions.json, or the agent's SQLite from 2026.8)"
# The same shell src/orchestrator/conversation/unread.ts sessionsReadShell() builds.
B="/home/node/.openclaw/agents/$SLUG"
recs="$(inagent "if [ -f $B/sessions/sessions.json ]; then cat $B/sessions/sessions.json; elif [ -f $B/agent/openclaw-agent.sqlite ]; then node -e 'const {DatabaseSync}=require(\"node:sqlite\");const db=new DatabaseSync(\"$B/agent/openclaw-agent.sqlite\",{readOnly:true});const out={};for(const r of db.prepare(\"select session_key,entry_json from session_nodes\").all()){try{out[r.session_key]=JSON.parse(r.entry_json)}catch(e){}}process.stdout.write(JSON.stringify(out));' 2>/dev/null; fi" | json "v=>{const e=v['agent:$SLUG:main'];return e&&typeof e.updatedAt==='number'?'ok':'no'}")"
[ "$recs" = ok ] && ok || bad "no main record with a numeric updatedAt ($recs)"

step "cron list --all --json has the shape the app reads (jobs[])"
c="$(inagent "openclaw cron list --agent $SLUG --all --json 2>/dev/null" | json 'v=>Array.isArray(v.jobs)?"array":"no"')"
[ "$c" = array ] && ok || bad "no jobs array"

step "models list --json has the shape the app reads (key strings, provider-qualified)"
m="$(inagent "openclaw models list --provider anthropic --all --json 2>/dev/null" | json 'v=>{const a=Array.isArray(v)?v:(v&&Array.isArray(v.models)?v.models:[]);return a.filter(x=>x&&typeof x.key==="string"&&x.key.startsWith("anthropic/")).length}')"
[ "${m:-0}" -ge 1 ] 2>/dev/null && ok || bad "no anthropic/* entries"

step "devices list --json has pending[] and paired[]; the pending store is readable where this version keeps it"
# 2026.7: devices/pending.json. 2026.9: the state database's device_pairing_pending
# table (the file is gone — reading "absent" as "nobody waiting" left consoles on
# "Approve this browser"). The app's own shell must find one of them.
pf="$(inagent 'if [ -f "$HOME/.openclaw/devices/pending.json" ]; then echo file; elif [ -f "$HOME/.openclaw/state/openclaw.sqlite" ]; then node -e "const {DatabaseSync}=require(\"node:sqlite\");new DatabaseSync(process.argv[1],{readOnly:true}).prepare(\"select request_id,ts,refreshed_at_ms from device_pairing_pending\").all()" "$HOME/.openclaw/state/openclaw.sqlite" && echo database; else echo none; fi')"
d="$(inagent "openclaw devices list --json 2>/dev/null" | json 'v=>Array.isArray(v.pending)&&Array.isArray(v.paired)?"ok":"no"')"
[ "$d" = ok ] && echo "$pf" | grep -qE '^(file|database)$' && ok || bad "devices: $d · pending store: $pf"

# 2026.9 also moved chat pairing (requests + approvals) into the state database:
# with the files gone, a knock was invisible and the owner's first message was
# never claimed. The app's own list shell must find the store where it is.
step "chat pairing requests are readable where this version keeps them (file or database)"
pr="$(inagent 'if [ -f "$HOME/.openclaw/credentials/telegram-pairing.json" ]; then echo file; elif [ -f "$HOME/.openclaw/state/openclaw.sqlite" ]; then node -e "const {DatabaseSync}=require(\"node:sqlite\");const db=new DatabaseSync(process.argv[1],{readOnly:true});db.prepare(\"select request_id, code, meta_json from channel_pairing_requests where channel_key = ?\").all(\"telegram\");db.prepare(\"select entry from channel_pairing_allow_entries\").all()" "$HOME/.openclaw/state/openclaw.sqlite" && echo database; else echo none; fi')"
echo "$pr" | grep -qE '^(file|database)$' && ok || bad "pairing store: $pr"

step "the console answers at ?session=agent:$SLUG:main"
code="$(inagent "curl -s -o /dev/null -w '%{http_code}' 'http://127.0.0.1:18789/?session=agent:$SLUG:main'")"
[ "$code" = 200 ] && ok || bad "HTTP $code"

# 2026.9.6 passed the step above and still showed "Control UI did not start"
# in the browser: the page loaded, its app bundle (root-absolute links) did
# not. This one goes through Hatchabot's proxy, the way a browser does.
step "the console starts through the proxy (page, app script and config load)"
out=$($HB console "$NAME" --check 2>&1) && ok || bad "$(printf '%s' "$out" | tail -n 3 | tr '\n' ' ')"

step "the plugins the image says it carries are there, and web search is enabled"
chans="$(docker image inspect "$TAG" --format '{{ index .Config.Labels "org.hatchabot.channels" }}')"
baked="$(docker image inspect "$TAG" --format '{{ index .Config.Labels "org.hatchabot.plugins" }}')"
miss=""
for p in $(printf '%s' "$chans" | tr ',' ' '); do
  inagent "test -f /opt/hatchabot/plugins/$p/node_modules/@openclaw/$p/dist/index.js" >/dev/null || miss="$miss $p"
done
for pair in $(printf '%s' "$baked" | tr ',' ' '); do
  id="${pair%%=*}"; pkg="${pair#*=}"
  inagent "test -f /opt/hatchabot/plugins/$id/node_modules/$pkg/dist/index.js" >/dev/null || miss="$miss $id"
done
ddg="$(inagent 'openclaw plugins list --json 2>/dev/null' | json 'v=>{const a=Array.isArray(v)?v:(v.plugins||[]);const p=a.find(x=>x.id==="duckduckgo");return p?String(p.enabled):"absent"}')"
[ -z "$miss" ] && [ "$ddg" = true ] && ok || bad "missing in the image:${miss:- none} · duckduckgo plugin: $ddg"

# Whether this agent was built with a Brave key (the fleet's): said by its
# container's environment, yes or no, never the key.
BRAVE_KEY="$(inagent '[ -n "${BRAVE_API_KEY:-}" ] && echo yes || echo no' | tail -n 1)"

# Presence in the image is not the plugin on the agent: OpenClaw 2026.9 passed
# the step above while new agents with a Brave key got no Brave plugin
# (HB-1597). So the agent's own list is held to every plugin Hatchabot relies
# on (RELIED_PLUGINS, src/openclaw/configWriter.ts): one OpenClaw no longer
# bundles, or one the seed did not install, fails here by name (HB-1601).
step "every plugin Hatchabot relies on is on the agent: still bundled by this OpenClaw, or installed from the image"
if [ -x "$ROOT/node_modules/.bin/tsx" ]; then
  RELIED="$(mktemp)"
  if (cd "$ROOT" && node_modules/.bin/tsx scripts/relied-plugins.ts) > "$RELIED" 2>/dev/null && [ -s "$RELIED" ]; then
    bakedids="$(printf '%s' "$baked" | tr ',' '\n' | sed 's/=.*//' | paste -sd, -)"
    out="$(inagent 'openclaw plugins list --json 2>/dev/null' | node "$ROOT/scripts/core-live-helpers.mjs" plugins "$RELIED" \
      $([ "$BRAVE_KEY" = yes ] && echo --brave-key) --engine "$ENGINE" --baked "${chans:+$chans,}$bakedids")"
    [ "${out%%$'\t'*}" = pass ] && ok || bad "${out#*$'\t'}"
  else
    warn "could not check: scripts/relied-plugins.ts did not print the list in $ROOT"
  fi
  rm -f "$RELIED"
else
  # As the practice turn: a checkout that cannot run the check says so, and the search below still runs.
  warn "could not check: no node_modules/.bin/tsx in $ROOT: run npm ci there first"
fi

# The search itself, as a conversation makes it: the tool on the RUNNING
# gateway (scripts/gateway-tool.cjs), not a new `openclaw` process, which finds
# plugins the gateway never loaded (HB-1598). One query. With a Brave key the
# answer must be Brave's; without one DuckDuckGo's, which turns machines away
# at times: that is a warning, since it says nothing about the image.
NAMED="$(docker exec "$CONTAINER" node -e 'try{const c=JSON.parse(require("fs").readFileSync("/home/node/.openclaw/openclaw.json","utf8"));const p=c.tools&&c.tools.web&&c.tools.web.search&&c.tools.web.search.provider;if(typeof p==="string"&&/^[a-z0-9_-]{1,32}$/.test(p))process.stdout.write(p)}catch{}' 2>/dev/null)"
if [ -n "$NAMED" ]; then WANT="$NAMED"; elif [ "$BRAVE_KEY" = yes ]; then WANT=brave; else WANT=duckduckgo; fi
step "a web search through the agent's running gateway is answered by $WANT"
out="$(docker exec -i "$CONTAINER" node - web_search '{"query":"weather forecast","count":3}' "$SLUG" < "$ROOT/scripts/gateway-tool.cjs" 2>&1 \
  | node "$ROOT/scripts/core-live-helpers.mjs" search "$WANT")"
case "${out%%$'\t'*}" in
  pass) ok ;;
  warn) warn "${out#*$'\t'}" ;;
  *) bad "${out#*$'\t'}" ;;
esac

DONE=1
echo
echo "Results ($PASS passed, $FAILED failed$([ "$WARNED" = 0 ] || echo ", $WARNED warned")) for $TAG:"
printf '  %s\n' "${RESULTS[@]}"
[ -z "$PRACTICE" ] || echo "$PRACTICE"
if [ "$KEEP" = 1 ]; then echo "kept: $NAME (pinned to $TAG)"; else $HB delete "$NAME" --yes >/dev/null 2>&1 && echo "cleaned up: $NAME deleted"; fi
if [ "$FAILED" = 0 ]; then
  echo "✅ $TAG passes the gate. Next: try it on one real agent — hatchabot image try \"<agent>\" $TAG"
else
  echo "✗ $TAG is not ready. Not covered here (check by hand): the management agent's tool lockdown (it stays pinned and moves last)."
  exit 1
fi
