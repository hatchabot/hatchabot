/** Runs inside the agent container. The gateway secret, provider identities,
 * auth hints and raw errors stay there; only a fixed status leaves it. List is
 * local provider/configuration inspection, never a model turn or generation.
 * Contract: OpenClaw v2026.9.8 media-generate-tool-actions-shared.ts;
 * configured uses isCapabilityProviderConfigured, not an upstream auth test. */
export const IMAGE_AVAILABILITY_SCRIPT = String.raw`
// hatchabot-image-availability
const fs = require("fs"), path = require("path");
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
(async () => {
  const env = process.env, slug = String(env.SLUG || "");
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) || typeof fetch !== "function") return "unchecked";
  const home = env.HOME || "/home/node";
  const cfgPath = env.OPENCLAW_CONFIG_PATH || path.join(env.OPENCLAW_STATE_DIR || path.join(home, ".openclaw"), "openclaw.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const gw = (cfg && cfg.gateway) || {}, auth = gw.auth || {};
  const mode = auth.mode || (auth.token ? "token" : auth.password ? "password" : "none");
  let secret = "";
  if (mode === "token") secret = typeof auth.token === "string" ? auth.token : (env.OPENCLAW_GATEWAY_TOKEN || "");
  else if (mode === "password" || mode === "trusted-proxy") secret = typeof auth.password === "string" ? auth.password : (env.OPENCLAW_GATEWAY_PASSWORD || "");
  else if (mode !== "none") return "unchecked";
  if (mode !== "none" && !secret) return "unchecked";
  const port = gw.port === undefined ? 18789 : Number(gw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "unchecked";
  const timeout = Number(env.PROBE_TIMEOUT_MS);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 15000) return "unchecked";
  const response = await fetch("http://127.0.0.1:" + port + "/tools/invoke", {
    method: "POST", redirect: "error",
    headers: { "content-type": "application/json", ...(secret ? { authorization: "Bearer " + secret } : {}) },
    body: JSON.stringify({ tool: "image_generate", args: { action: "list" }, agentId: slug, sessionKey: "agent:" + slug + ":main" }),
    signal: AbortSignal.timeout(timeout),
  });
  // A missing/refused tool can be HTTP policy, not missing provider auth. Older
  // runtimes without this route also remain unchecked; never fall back to a turn.
  if (response.status !== 200) { await response.body?.cancel().catch(() => {}); return "unchecked"; }
  if (!response.body) return "unchecked";
  const reader = response.body.getReader(), chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 1024 * 1024) return "unchecked";
      chunks.push(Buffer.from(part.value));
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!record(body) || body.ok !== true || body.error !== undefined || !record(body.result) ||
      (body.result.isError !== undefined && body.result.isError !== false)) return "unchecked";
  const details = body.result.details;
  if (!record(details) || details.error !== undefined ||
      (details.kind !== undefined && details.kind !== "image_generation") ||
      !Array.isArray(details.providers) || details.providers.length > 256) return "unchecked";
  const providers = details.providers;
  // The pinned empty result omits kind; every nonempty list identifies it.
  if (providers.length && details.kind !== "image_generation") return "unchecked";
  // Presence of a model name or auth-env hint alone never proves configuration.
  if (!providers.every((p) => record(p) && typeof p.id === "string" && p.id.trim() &&
      p.id.length <= 128 && typeof p.configured === "boolean" && Array.isArray(p.modes) &&
      p.modes.length > 0 && p.modes.every((mode) => mode === "generate" || mode === "edit"))) return "unchecked";
  return providers.some((p) => p.configured && p.modes.includes("generate")) ? "present" : "missing";
})().catch(() => "unchecked").then((status) => process.stdout.write(JSON.stringify({ status })));
`;

/** All interpolated values are validated; the fixed script is encoded so no
 * shell metacharacters or credentials enter the command. No temp file remains. */
export function imageAvailabilityShell(slug: string, timeoutMs: number): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) throw new Error('unexpected agent slug');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000) throw new Error('unexpected probe timeout');
  const encoded = Buffer.from(IMAGE_AVAILABILITY_SCRIPT, 'utf8').toString('base64');
  return `SLUG='${slug}' PROBE_TIMEOUT_MS=${timeoutMs} node -e 'eval(Buffer.from("${encoded}", "base64").toString("utf8"))'`;
}
