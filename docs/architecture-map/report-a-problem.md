# Architecture map: Report a problem

Part of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.

## Report a problem

The person describes the problem; Hatchabot gathers facts (version, install
kind, platform, doctor output, recent failures, the agent's state and log
tail), masks private details, and builds a GitHub issue link. Nothing is sent by
Hatchabot. The manager can read the installed source to diagnose first and save
a draft. See `docs/field-reports.md`.

- `src/orchestrator/diagnostics/problemReport.ts` — `buildReport`, `redactForPublic` (`maskPaths`, `judgePath`, `systemKeep`, `afterSpace`, `maskQueryValue`, `maskAddress`, `maskName`, `maskSshWords`, `maskCredentialForms`, `maskQuotedPassAndKey`, `maskDockerAuth`, `maskCredentialsField`, `maskWords`, `maskUsers`, `maskPeople`, `isDefaultName`), `endpointIdentity`, `issueUrl`, `searchSource`, `SEARCH_WORKER`, `SEARCH_LIMITS`, `readSource`, `sourcePath`, `realInside`, `matchKnownProblems`, `knownProblems`, `playbookOrder`: facts, masking, the link, the source the manager may read (links checked by where they lead; searches bounded in a worker), and the playbook entries a symptom or a draft may be (equal scores go by the newest "Fixed in", then title, never by which file holds an entry).
- `src/orchestrator/diagnostics/playbook.ts` — `PLAYBOOK`, `playbookAreas`, `areaBody`, `playbookStamp`, `playbookParts`, `playbookText`, `ARCHITECTURE_MAP`, `mapAreas`, `mapText`: the troubleshooting playbook as the known-problem check and the source search read it: `docs/troubleshooting.md` is its index, and its entries are in the area files the index names under `docs/troubleshooting/`, read in the index's order as the one file they were cut from (HB-1632), each entry with its file (`playbookParts`), which a draft's known problems and `check_known_problem` name; `problemReport.ts`'s `packFiles` gives the search the index's head and those files as one part of the pack. This map the same way: `docs/architecture-map.md` is its index, its sections in the files it names under `docs/architecture-map/`.
- `src/orchestrator/diagnostics/headings.mjs` — `headingLevels`, `headingStarts`, `cutAtHeadings`, `entryChunks`: the one splitter of the playbook and the map at their `## ` and `### ` headings, none in a code fence, for every reader (`playbook.ts`, `problemReport.ts` and its search's worker, which runs `headingLevels`' own source) and for `scripts/docs-archive.mjs` (HB-1632).
- `src/orchestrator/diagnostics/problemReports.ts` — `createProblemReports`, `ProblemReports`, `ReportCaller`, `reportFacts`, `reportRedaction`, `reportAgents`, `reportView`, `installKind`, `FAILURE_EVENT`, `PERSON_KEYS`: the Report a problem service (HB-0808), built once in `registerRoutes` and on the route context as `ctx.problemReports`: the facts a report carries, the private names and known credentials a draft is masked with, a draft made, edited (masked before it is kept) and masked again as it leaves.
- `src/api/ops/problemReportRoutes.ts` — `registerProblemReportRoutes`, `'/v1/problem-reports'`, `'/v1/problem-reports/:id'`, `'/v1/problem-reports/:id/sent'`, `'/v1/diagnostics'`, `'/v1/known-problems'`, `'/v1/source'`, `'/v1/source/search'`, `NewReport`, `EditReport`: drafts, diagnostics, known problems and source routes.
- `src/mgmt/restTools.ts` — `'get_diagnostics'`, `'search_source'`, `'read_source'`, `'prepare_problem_report'`: the manager's tools for it.
- `src/ops/opsAgent.ts` — `Settings questions, and reporting a bug in Hatchabot`: the manager's instructions for it.
- `src/domain/redact.ts` — `redactSecrets`, `redactCredentialFields`, `maskKnownValues`: key masking shared with logs; `quotedFieldMasker`: a quoted name's value in any quoting, read in code; `maskKeyMaterial` (`keyRunEnd`, `isKeyLine`, `maskPuttyKeys`, `ppkBlock`, `prefixShape`): whole key blocks, PuTTY key files and base64, for a public report only; `isShellFolder`: `PWD=` holds a folder, not a password.
- `src/store/store.ts` — `problem_reports`, `ProblemReportRow`: where drafts are stored.
- `web/app/start.js` — `openReport`, `reportCreate`, `reportOpenIssue`, `reportFromHash`: the review panel.
