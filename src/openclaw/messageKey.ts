/**
 * Which message an entry of an OpenClaw transcript holds, the same for every
 * copy of it (HB-2170, HB-2171).
 *
 * OpenClaw writes a conversation again when the source refuses the agent's
 * earlier thinking (its instructions, memory, tools or model changed since),
 * and when old tool output has to be cut: each entry from the first one
 * changed is appended once more, under a new id and the time of the repair,
 * and the ones it had stay (2026.9.8, rewriteTranscriptEntriesInSessionManager).
 * Known by its id alone, every call, turn, search and message in it was read
 * twice. The message itself is kept, but for its thinking, a tool result's
 * text and what OpenClaw masks in it, so it is known by that too:
 *
 *  - a reply: its own time, source and model, response id, how it ended and
 *    its token counts. The response id alone does not do: a local model server
 *    gives short ones out again. One with neither: its words, thinking left out.
 *  - what a person wrote: its own time and its words.
 *  - a tool's result: its own time and its call's id.
 *  - a compaction: its summary and the size before it; a prompt error: its data.
 *
 * OpenClaw masks a password or a link's key at each writing, a mask as well:
 * "sunflo…2291" is "***" in the copy, so both are read as one.
 *
 * One with nothing but its time and words to tell it by (no response id, no
 * tokens) is looked for in its own conversation only (`where`, from a reader
 * of several), as two may begin alike in the same millisecond. An entry that
 * does not say when its message was (older transcripts) has no key: "", known
 * by its id as before.
 *
 * The text of a function for the readers that run in the agent's container:
 * spliced into each of them, so they all tell a copy by the same rule.
 */
export const MESSAGE_KEY_SCRIPT = String.raw`
const messageKey = (e, where) => {
  const plain = (k, v) => typeof v === "string" ? v.replace(/\S{6}\u2026\S{4}/g, "***") : v;
  const hash = (v) => require("crypto").createHash("sha256").update(JSON.stringify(v, plain)).digest("base64");
  // OpenClaw's own words for a reply that was all thinking, in its copy; and a picture by its size.
  const words = (c) => !Array.isArray(c) ? c : c.filter((p) => p && !/thinking/.test(p.type || "") && p.text !== "[assistant reasoning omitted]")
    .map((p) => p.type === "text" ? p.text : [p.type, p.id, String(p.data || "").length]);
  if (e.type === "compaction") return e.summary ? hash([e.type, e.tokensBefore, e.summary]) : "";
  if (e.type === "custom") return e.data && e.data.timestamp > 0 ? hash([e.type, e.customType, e.data]) : "";
  const m = e.message;
  if (!m || typeof m !== "object" || !(m.timestamp > 0)) return "";
  if (m.role === "toolResult") return m.toolCallId ? hash([m.role, m.timestamp, m.toolCallId]) : "";
  if (m.role !== "user" && m.role !== "assistant") return "";
  const u = m.usage || {}, tokens = [u.input, u.output, u.cacheRead, u.cacheWrite].map((x) => x || 0);
  const said = m.responseId || tokens.some((x) => x) ? [] : [m.errorMessage, words(m.content), where];
  return hash([m.role, m.timestamp, m.provider, m.model, m.responseId, m.stopReason, tokens, ...said]);
};`;
