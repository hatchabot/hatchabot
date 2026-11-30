// hatchabot-gateway-tool
//
// One call of a tool on an agent's RUNNING gateway, as a conversation makes
// it: OpenClaw's POST /tools/invoke. The live tests run this inside the
// agent's container (scripts/live-lib.mjs `gatewayTool`, scripts/candidate-gate.sh):
//
//   docker exec -i <container> node - <tool> '<args as JSON>' <agent slug> < scripts/gateway-tool.cjs
//
// A new `openclaw …` process is not the same test: it finds plugins the
// gateway never loaded, and a search passed that way while the running agent's
// failed (HB-1598). The gateway's secret is read from its own config in the
// container and is never printed.
//
// Prints one line of JSON:
//   { status, ok, error?, text, data?, isError? }
//     status   the HTTP status
//     ok       the gateway ran the tool (a provider's refusal still comes with ok)
//     error    why the gateway did not run it
//     text     the tool result's text, shortened
//     data     the result's own fields, when it has them (details, or text that is JSON)
//     isError  the tool said it failed
// Exit: 0 printed; 2 bad request; 21 cannot ask this way; 22 the gateway did not answer.
const fs = require("fs"), path = require("path");
const env = process.env;
const done = (code, msg) => { if (msg) process.stderr.write(String(msg).slice(0, 300)); process.exit(code); };
const [tool, rawArgs, slug] = process.argv.slice(2);
if (!/^[a-z][a-z0-9_]{0,63}$/.test(String(tool || ""))) done(2, "bad tool name");
if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(String(slug || ""))) done(2, "bad agent slug");
let args;
try { args = JSON.parse(rawArgs || "{}"); } catch { done(2, "the arguments are not JSON"); }
if (!args || typeof args !== "object" || Array.isArray(args)) done(2, "the arguments are not an object");
if (typeof fetch !== "function") done(21, "this runtime's node has no fetch");
const home = env.HOME || "/home/node";
const cfgPath = env.OPENCLAW_CONFIG_PATH || path.join(env.OPENCLAW_STATE_DIR || path.join(home, ".openclaw"), "openclaw.json");
let cfg;
// No parse detail: it can quote the file, credential and all.
try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch (e) { done(21, "gateway config unreadable (" + String((e && e.code) || (e && e.name) || "error") + ")"); }
const gw = (cfg && cfg.gateway) || {}, a = gw.auth || {};
const mode = a.mode || (a.token ? "token" : a.password ? "password" : "none");
let secret = "";
if (mode === "token") secret = typeof a.token === "string" ? a.token : (env.OPENCLAW_GATEWAY_TOKEN || "");
else if (mode === "password" || mode === "trusted-proxy") secret = typeof a.password === "string" ? a.password : (env.OPENCLAW_GATEWAY_PASSWORD || "");
else if (mode !== "none") done(21, "gateway auth mode is not supported");
if (mode !== "none" && !secret) done(21, "no gateway secret");
const port = Number(env.GW_PORT || gw.port) || 18789;
const short = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").slice(0, n);
(async () => {
  let res;
  try {
    res = await fetch("http://127.0.0.1:" + port + "/tools/invoke", {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { authorization: "Bearer " + secret } : {}) },
      body: JSON.stringify({ tool, args, agentId: slug, sessionKey: "agent:" + slug + ":main" }),
      signal: AbortSignal.timeout(Number(env.TOOL_TIMEOUT_MS) || 90000),
    });
  } catch (e) { done(22, "gateway did not answer (" + short((e && e.cause && e.cause.code) || (e && e.name) || "error", 80) + ")"); }
  let body = null;
  try { body = JSON.parse((await res.text()).slice(0, 4 * 1024 * 1024)); } catch { /* said by its status */ }
  const out = { status: res.status, ok: !!(body && body.ok === true), text: "" };
  if (!out.ok) {
    const e = body && body.error;
    out.error = short(e && typeof e === "object" ? [e.type, e.code, e.message].filter(Boolean).join(" ") : e, 300);
  } else {
    const r = body.result && typeof body.result === "object" ? body.result : {};
    const t = Array.isArray(r.content) ? r.content.map((x) => (x && x.type === "text" ? String(x.text || "") : "")).join("\n") : (typeof body.result === "string" ? body.result : "");
    out.text = t.slice(0, 6000);
    let d = r.details && typeof r.details === "object" ? r.details : null;
    if (!d) { try { const j = JSON.parse(t); if (j && typeof j === "object") d = j; } catch { /* not JSON: its text is all there is */ } }
    if (!d && (typeof r.provider === "string" || r.error)) d = r;
    if (d) { const s = JSON.stringify(d); if (s.length <= 20000) out.data = d; }
    if (r.isError === true || (d && d.error)) out.isError = true;
  }
  process.stdout.write(JSON.stringify(out) + "\n");
  process.exit(0);
})().catch(() => done(1, "the tool call failed"));
