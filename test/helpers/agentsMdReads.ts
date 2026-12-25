/**
 * The AGENTS.md docs syncs' reads (src/orchestrator/files/agentsMd.ts, by
 * readWholeCoreFile, HB-2061): the checked read of the whole file, never
 * through a link, as text (syncDataSourceDocs) or as its bytes in base64
 * (syncMemoryBudget), where `cat` read it before. A fake that stands in for
 * the agent's AGENTS.md answers them.
 */
export const DOCS_SYNC_READ = /^node - "[^"]*\/AGENTS\.md" <<'HB_CORE_TEXT'\n/;
/** The memory budget sync's read: the file's bytes, as base64. */
export const BUDGET_READ = /^node - "[^"]*\/AGENTS\.md" <<'HB_CORE_BASE64'\n/;

/** The same read of any workspace file as text (syncInstallDocs reads TOOLS.md so, HB-2061). */
export const WHOLE_TEXT_READ = /^node - "[^"]*\/agent\/[\w.-]+" <<'HB_CORE_TEXT'\n/;

/** Either docs sync's read of AGENTS.md. */
export const isAgentsMdSyncRead = (script: string): boolean => DOCS_SYNC_READ.test(script) || BUDGET_READ.test(script);

/** The answer to either read, for an AGENTS.md that holds `content`, in the form the read asks. */
export function agentsMdSyncAnswer(script: string, content: string | Buffer) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  return { code: 0, stdout: BUDGET_READ.test(script) ? bytes.toString('base64') : bytes.toString('utf8'), stderr: '' };
}
