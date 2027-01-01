# Developer Protocol

**Server:** chembl-mcp-server
**Version:** 0.8.0
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.29`
**Engines:** Bun ≥1.5.0, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.6.0
**Zod:** ^4.6.7

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

---

## Server surface

ChEMBL drug-discovery data over the EBI REST API (`https://www.ebi.ac.uk/chembl/api/data`) — keyless, read-only. The curated compound ↔ target ↔ bioactivity link, plus drug mechanisms, indications, metabolism and structural alerts.

**Tools** (`src/mcp-server/tools/definitions/`):

| Tool | Purpose |
|:-----|:--------|
| `chembl_search_molecules` | Discovery entry point — find compounds by name / ChEMBL ID / InChIKey, or structure search (exact / similarity / substructure) from a SMILES, or read a list of molecule IDs in one call (`molecule_chembl_ids`, first 100 distinct, rows in the order given, `not_found_ids` / `deferred_ids` only on that call; exclusive with `query` and `structure`); every row names its family `parent_chembl_id`; `max_phase_min` applies to every search type, to a ChEMBL-ID or InChIKey query (checked on its one record), and to `molecule_chembl_ids`; a total at ChEMBL's name (10,000) or substructure (30,000) search ceiling comes back `totalCountCapped`, as does a `max_phase_min`-filtered substructure total from a structure that reaches that ceiling (ChEMBL filters only its first 30,000 hits); an unparseable similarity or substructure SMILES fails fast as `invalid_structure`; an exact structure search with no match returns an empty page whose notice says what one `flexmatch` lookup found: the IDs ChEMBL holds with the same connectivity, none, or why it could not tell. Only a first-page substructure miss with directions on both ends of one double bond suggests removing E/Z markers. Send the SMILES unchanged. |
| `chembl_search_targets` | Resolve a protein name, component synonym, UniProt accession, or target ID. Free-text pages merge preferred-name and synonym matches by target ID. Fold pasted punctuation and spaces on text queries, gene symbols, organisms and target types. Keep IDs and accessions out of that fold. |
| `chembl_get_bioactivities` | Flagship compound↔target bridge — bioactivity measurements for any combination of molecule, target, assay, and document scopes; `include_alternate_forms` widens the molecule to its family by parent; `variant` keeps wild-type measurements (`wild_type`, `wild type`, `wild-type`, `wildtype`, `wt`, any case) or one recorded mutant; `potency_view` picks the measurements with a derivable `pchembl_value` (default) or exactly those without one; apply `exclude_duplicates` (explicit zero), `data_validity` (comment presence), `standard_relation` (exact, `≤` / `≥` accepted as `<=` / `>=`) and inclusive `document_year_min` / `document_year_max` to every activity read. Fold pasted punctuation in `organism` and `variant` before wild-type detection. Large sets spill to a per-view DataCanvas table (or the caller's `table_name`) SQL'd via `chembl_dataframe_query`; whenever a call stages nothing (canvas off, or an inline fit with neither `canvas_id` nor `table_name`), `cursor` / `nextCursor` page through the view, and a cursor page never stages |
| `chembl_get_drug_info` | Drug pharmacology — mechanism(s) of action, target(s), `withdrawn` / `black_box_warning` flags with ChEMBL's warning records, cited mechanisms and indications (filter the latter with `indication_phase_min`), read across the molecule's family (the parent its record resolves to, and that parent's salts and alternate forms, deuterated and radiolabelled analogs included), beside the queried form's own max phase and first-approval year (never folded across the family, which would hand an analog its parent's approval); `include_family_forms: true` also lists the family's member forms (parent first, then ascending ID) with each form's own phase, approval year, and flags, from the same request; a withdrawn drug keeps `max_phase` 4; `sections` returns only some of the three lists, and a list left out is counted, not read (`truncated` at the rows ChEMBL records, or `complete` at 0). Mechanisms include direct interaction, comments and variant mutation/accession. `include_refs: false` skips citations across the three lists, returning empty `refs` and `refs_omitted: true`. |
| `chembl_search_drugs` | Search curated mechanism and indication records by target, disease, or both on the same family. Each evidence record names its source form. `target_chembl_ids` searches several targets as one set, so a protein's complexes and families count too (the first 100 distinct; the rest come back in `deferred_target_ids`). Continue with `nextCursor`, including on an empty intermediate page. |
| `chembl_search_metabolism` | Match a molecule as drug or substrate, optionally across forms. Combine with exact product and enzyme target, enzyme substring and organism. Merge by `met_id` and subtract the intersection from the two totals. |
| `chembl_get_structural_alerts` | Verify the first 100 distinct exact molecule IDs and read every reported assignment, optionally by exact set name. Keep known forms with empty lists separate from missing and deferred IDs. Preserve SMARTS as code spans. |
| `chembl_get_assay` | Assay provenance behind bioactivity rows, one or a shortlist (`assay_chembl_ids`, first 100 distinct per call) — type, format, target, organism, 0–9 confidence score |
| `chembl_get_documents` | The publication, patent, or dataset behind a row's or assay's `document_chembl_id`, one or a shortlist (`document_chembl_ids`, same batch contract) — title, authors, journal, year, PMID, DOI |
| `chembl_dataframe_query` | Read-only SQL SELECT over the staged bioactivity rows (canvas) |
| `chembl_dataframe_describe` | List tables/columns staged on a canvas before querying |
| `chembl_dataframe_drop` | Drop a staged table early. Opt-in behind `CHEMBL_DATAFRAME_DROP_ENABLED`; wrapped in `disabledTool()` when off, so it carries the enable hint in the manifest while staying absent from `tools/list` |

**Resources** (`src/mcp-server/resources/definitions/`): `chembl://molecule/{chemblId}` and `chembl://target/{chemblId}` — injectable-context mirrors of the per-record fetch.

**Published skill** (`skills/chembl-guide/`: `SKILL.md` + `references/sql-recipes.md`): gates and workflows for the `chembl_*` tools: pinning a protein to its single-protein target, ranking leads without mixing mutants, salts, or repeat measurements, reading selectivity with the inactive results, and checking assay provenance, approval status, metabolism and structural alerts. `createApp({ skills: 'skills' })` serves it over MCP as `skill://chembl-guide/SKILL.md` plus the `skill://{+path}` template; the same tree reaches plugin installs, the npm package (`files`), the Docker image, and the `.mcpb` bundle. A gate or identifier claim in it is checked against live tool behavior before it ships (`field-test`).

**Service** (`src/services/chembl/chembl-service.ts`): the single upstream client. Builds Django-style filtered `.json` URLs, walks a bioactivity view by offset on a total order (`-pchembl_value` then `activity_id`, or `activity_id` alone for the null-potency view — never `page_meta.next`), asks every activity page for only the fields `normalizeActivity` reads (`only=` from `ACTIVITY_FIELDS`, derived from a field set that `satisfies` ties to `RawActivity` both ways, with a test that the list equals the keys `normalizeActivity` reads — ChEMBL drops an unknown name silently, so a new field goes in the type, the set, and the normalizer or the typecheck or test fails; the honest-count request, `countActivities`, is the one activity request that selects `activity_id` alone, `only=activity_id`), coerces string numerics → `number | null` at the boundary (absent → `null`, never `0` — the scientific-fidelity rule), flattens nested upstream structures into the flat domain types in `types.ts`. Molecules, assays, and documents are read by ID list through one shared batch lookup (`lookupByChemblIds`: one `__in` request for the first `ID_LOOKUP_CAP` distinct IDs, the rest deferred, a 404 on it `upstream_unavailable`). Every fetch routes through `fetchJson`, which wraps the framework HTTP utility in `withRetry` under the call's one deadline (`CallDeadline`), started at each public method's entry or passed in by a caller chaining methods: 45 s (`CALL_DEADLINE_MS`) by default, or `CHEMBL_SPILL_DEADLINE_MS` (default 45 s) for a canvas-on `chembl_get_bioactivities` call without a cursor. At the defaults every request of a call — chained, concurrent, or retried — settles before an MCP client's 60 s timeout. An attempt (`runAttempt`) is one request cut at `CHEMBL_REQUEST_TIMEOUT_MS` while the budget holds another full attempt after it; once it does not, the request runs to the deadline and a second goes out beside it when that timeout passes, followed by the read's remaining retries on their own backoffs (five requests a read at most), the first answer winning. A read that ends with no answer while ChEMBL's latest HTTP response to it was a 429 (a second request's included) fails as `rate_limited` instead of `upstream_timeout` (`rateLimitInPlaceOfTimeout`, the stop kept on `cause`); a definitive response still settles the call as itself, and another HTTP status answer clears the remembered 429. A best-effort lookup (`maxRetries: 0`) and every spill page after the first keep to one request, as does a first page with no page slot free for its second (judged from the service's own count of queued and running page requests, never by probing the pacer, which records a wait or shed in `mcp.pacer.*` for a request never sent). The bioactivity spill walks its pages concurrently, in offset order, through one service-wide `createPacer({ maxConcurrent })`, so one spill whose pages hang can hold every slot until each attempt's timeout or its deadline (its first page, up to two slots to the deadline), and a concurrent spill waits behind it (an accepted limitation, `docs/design.md` § Known Limitations). The honest `totalCount` request (`countActivities`) runs beside page 0 on the same deadline, outside the pacer, and is not sent under `pchembl_value_min`; the walk's first row is held until it answers, so a failed or hung count stages nothing. Missing or invalid activity totals fail as `upstream_unavailable`. For metabolism and structural alerts, `record-pages.ts` checks page sizes, totals and offsets under the same call deadline.

**Security invariant — upstream errors are sanitized at `fetchJson`.** The framework's `fetchWithTimeout` throws status-mapped `McpError` values with upstream diagnostics such as response bodies. `McpError.data` reaches the client verbatim. `fetchJson` rethrows clean domain errors through `sanitizeUpstreamError`, preserving only a reason and recovery hint; the raw error stays on `cause`. Every upstream tool and resource declares the service's non-baseline `rate_limited` reason, and `not_found` wherever a by-resource lookup's miss is an error (`/molecule/{id}`, `/target/{id}`), with `thrownBy: 'service'`. A list or search route answers no match with an empty 200, so a 404 from one is the route itself gone: it fails as `upstream_unavailable` (`listRouteFailure`), never `not_found`, and a tool that reads only such routes declares no `not_found` (batch lookups report a miss in `not_found_ids`, the search tools return an empty page). Never bypass this boundary with a direct fetch from a handler. Regression coverage lives in `tests/services/chembl-service-fetch.test.ts`.

**Canvas:** `chembl_get_bioactivities` spills large rowsets to a DataCanvas table under `CANVAS_PROVIDER_TYPE=duckdb`, the default `src/index.ts` sets (§ Server identity and instructions) — one per `potency_view` (`bioactivities` / `bioactivities_null_potency`), so both can coexist on one canvas and `UNION ALL` back into the honest full set; `table_name` stages a call under a caller-chosen name instead (checked with the framework's `assertValidIdentifier`, re-raised as `identifier_shape` / `identifier_reserved`, never on a `cursor` call), so named cohorts coexist for a `JOIN`; under `none` it inlines a page that `nextCursor` continues, and the `chembl_dataframe_*` tools return a `canvas_disabled` error. Without a `canvas_id`, mint on overflow or once an explicit `table_name` fit is ready to register. Named fits include zero rows and report `spilled: false`, the handle and count, and no cursor. A refusal at the tenant cap remains a retryable `canvas_capacity_exhausted` error with counts. A failed registration releases only the newly minted canvas. A supplied `canvas_id` is never released, and every non-cursor call re-stages the call's table (its `table_name`, else the view's default) on it — inline fits and zero matches included — so the table always holds the latest successful call's rows. A spill onto a supplied canvas registers under a per-call `_staging_<hex>` table and replaces the call's table only once it succeeds: drop the table, copy the staging table in with `query('SELECT * FROM <staging>', { registerAs })` (which refuses an existing name rather than replacing it), drop the staging table. The swap takes no signal, every write to a supplied canvas's table of that name (the swap, and the inline-fit or zero-match re-stage) takes its turn on it, and a spill that fails or is cancelled leaves the earlier table. A `cursor` call is always served inline: it acquires no canvas and leaves a supplied `canvas_id` untouched. A canvas-on inline fit without either identifier stages nothing either, so it mints `nextCursor` as the canvas-off page does. The spill passes `caps: { maxRows: config.maxSpillRows }`, and the walk requests no page at or past the cap or the view total; `CHEMBL_SPILL_DEADLINE_MS` bounds its count and walk together, and at expiry a staged table holds the contiguous prefix; a page whose retries the budget stops short (`retry_deadline_exceeded` on the sanitized error's `cause`) counts as expiry, and so does a walk that stops starting pages once the budget left would not hold another (timed by the latest page to land, on the request that answered it), ending after the pages in flight. A table either bound cut short reports `truncated: true`, `staged_row_count`, and `truncated_by` (`row_cap` / `time_budget`) on both response surfaces rather than passing itself off as complete; `row_cap` means the registered rows reached the cap, and a walk that ends on a short page below it names no bound. `getCanvas()` (`src/services/canvas-accessor.ts`) returns the framework-wired canvas or `undefined`. Both views pass an explicit canvas schema: `standard_value` and `pchembl_value` are nullable `DOUBLE` columns, `activity_id` is `BIGINT`, `document_year` is a nullable `INTEGER`, `potential_duplicate` is a nullable `BOOLEAN`, and the other text fields stay `VARCHAR`. Never infer these types from preview rows; sparse or integer-only previews can silently narrow later fractional measurements.

**DataCanvas output.** Escape SQL headers as cells and render names and types literally. Tables expire with the canvas (24 h idle, 7 d absolute by default). A full unauthenticated HTTP pool can reclaim the least recently used canvas after 10 idle minutes. See `docs/design.md` for the SQL gate.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use error factories (`notFound()`, `validationError()`, etc.) when the error code matters. The exceptions are canvas plumbing: re-raising a framework canvas failure whose throw-site recovery hint the calling tool cannot follow (`chembl_dataframe_drop`, and `chembl_get_bioactivities` at its canvas mint, which also releases a canvas whose spill failed before rethrowing; `docs/design.md` § Error Contract), and `chembl_get_bioactivities`'s writes to a supplied canvas, which drop a spill's staging table whatever the outcome (logging a failed drop) and pass over an earlier write's failure when taking their turn on the call's table.
- **Use `ctx.log`** for request-scoped logging. No `console` calls.
- **Use `ctx.state`** for tenant-scoped storage. Never access persistence directly.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

---

## Patterns

### Tool

Real shape, condensed from `chembl-get-assay.tool.ts` (a keyless read-only batch lookup — no `auth` scope; every field `.describe()`d; fields nullable to honor upstream absence; a miss or an ID past the cap is a result, never an error):

```ts
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { chemblIdListInput, ID_LIST_CEILING } from '@/mcp-server/input-normalization.js';
import { mdInline, mdLineStart, mdNotice } from '@/mcp-server/markdown-text.js';
import { getChemblService, ID_LOOKUP_CAP } from '@/services/chembl/chembl-service.js';

export const chemblGetAssay = tool('chembl_get_assay', {
  title: 'chembl-get-assay',                    // display identity = the hyphenated repo name
  description: `Assay provenance behind bioactivity rows, for one assay or a shortlist in one call: … ChEMBL's 0–9 confidence score … the first ${ID_LOOKUP_CAP} distinct IDs are looked up …`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    // Each ID parses from any case and surrounding whitespace to the canonical ID;
    // the advertised pattern spells those variants out, since JSON Schema `pattern` takes no flags.
    assay_chembl_ids: chemblIdListInput(
      'Must be a ChEMBL assay ID like CHEMBL674637 — take one from a chembl_get_bioactivities row.',
    ).describe(
      `ChEMBL assay IDs from bioactivity rows' assay_chembl_id, e.g. ["CHEMBL674637", "CHEMBL3877213"]: 1–${ID_LIST_CEILING}, any case. …`,
    ),
  }),
  // The framework renames the singular key and wraps a lone string into the list.
  inputAliases: { assay_chembl_id: 'assay_chembl_ids' },
  output: z.object({
    assays: z.array(AssaySchema).describe('The assays found, in the order their IDs were given.'),
    not_found_ids: z.array(z.string()).describe('IDs looked up that ChEMBL holds no assay for … Empty when every ID looked up was found.'),
    deferred_ids: z.array(z.string()).describe(`Distinct IDs past the first ${ID_LOOKUP_CAP}, not looked up … Empty when none.`),
  }),
  enrichment: { notice: z.string().optional().describe('Present when not_found_ids or deferred_ids is non-empty: …') },
  // The framework writes a notice into content[] as raw Markdown unless the tool renders it.
  enrichmentTrailer: { notice: { render: mdNotice } },

  errors: [
    { reason: 'rate_limited', code: JsonRpcErrorCode.RateLimited, when: 'ChEMBL rate-limits the upstream request.',
      recovery: 'Wait a few seconds and retry.', thrownBy: 'service' },
  ],

  // Service throws sanitized domain errors; the handler stays a thin pure call.
  async handler(input, ctx) {
    // The schema has trimmed and uppercased every ID.
    const lookup = await getChemblService().getAssays(input.assay_chembl_ids, ctx);
    const notice = buildNotice(lookup.items.length, lookup.notFoundIds.length, lookup.deferredIds.length);
    if (notice) ctx.enrich.notice(notice);
    return { assays: lookup.items, not_found_ids: lookup.notFoundIds, deferred_ids: lookup.deferredIds };
  },

  // format() populates content[] — the markdown twin of structuredContent.
  // Different clients read different surfaces (Claude Code → structuredContent,
  // Claude Desktop → content[]); both must carry the same data.
  // Enforced at lint time: every field in `output` must appear in the rendered text.
  format: (result) => {
    const blocks = result.assays.map((assay) => {
      const lines = [`**${mdInline(assay.assay_chembl_id)}**`];
      // The description begins its line, where a leading `#` or `1.` would open a block.
      if (assay.description) lines.push(mdLineStart(assay.description));
      // …type, confidence, format, and document lines
      return lines.join('\n');
    });
    blocks.push(`Not found: ${mdInline(result.not_found_ids.join(', ') || 'none')}\nDeferred: ${mdInline(result.deferred_ids.join(', ') || 'none')}`);
    return [{ type: 'text', text: blocks.join('\n\n') }];
  },
});
```

### Resource

Real shape — `chembl-molecule.resource.ts`. The handler is a thin pass-through to the service; a 404 surfaces as the sanitized `notFound` from `fetchJson`, so no per-resource error handling is needed:

```ts
import { resource, z } from '@cyanheads/mcp-ts-core';
import { chemblIdInput } from '@/mcp-server/input-normalization.js';
import { getChemblService } from '@/services/chembl/chembl-service.js';

export const chemblMoleculeResource = resource('chembl://molecule/{chemblId}', {
  name: 'chembl-molecule',
  title: 'chembl-molecule',
  description: 'A molecule record by ChEMBL ID — the chembl_search_molecules row shape.',
  mimeType: 'application/json',
  params: z.object({
    chemblId: chemblIdInput('Must be a ChEMBL ID like CHEMBL25 — …').describe('ChEMBL molecule ID.'),
  }),
  handler(params, ctx) {
    return getChemblService().getMolecule(params.chemblId, ctx);
  },
  examples: [{ name: 'Aspirin', uri: 'chembl://molecule/CHEMBL25' }],
});
```

This server defines **no prompts**.

### Server config

Real shape — `src/config/server-config.ts`. ChEMBL is **keyless**, so there is no API-key field and no degraded-without-key mode; the only server-owned env vars are the upstream tuning knobs + the opt-in dataframe-drop toggle (the SQL path is gated by the framework's `CANVAS_PROVIDER_TYPE`, not a server-config field):

```ts
// src/config/server-config.ts — lazy-parsed, separate from framework config
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  apiBaseUrl: z.string().default('https://www.ebi.ac.uk/chembl/api/data')
    .describe('Base URL for the ChEMBL REST data API. Override for a private mirror or pinned host.'),
  requestTimeoutMs: z.coerce.number().int().positive().default(30_000),
  maxPageSize: z.coerce.number().int().positive().max(1000).default(1000),
  defaultLimit: z.coerce.number().int().positive().default(25),
  maxSpillRows: z.coerce.number().int().positive().default(50_000),
  maxConcurrentPages: z.coerce.number().int().min(1).max(6).default(4),
  spillDeadlineMs: z.coerce.number().int().min(10_000).max(600_000).default(45_000),
  dataframeDropEnabled: z.stringbool().default(false),
});

const ENV_VARS = {
  apiBaseUrl: 'CHEMBL_API_BASE_URL',
  requestTimeoutMs: 'CHEMBL_REQUEST_TIMEOUT_MS',
  maxPageSize: 'CHEMBL_MAX_PAGE_SIZE',
  defaultLimit: 'CHEMBL_DEFAULT_LIMIT',
  maxSpillRows: 'CHEMBL_MAX_SPILL_ROWS',
  maxConcurrentPages: 'CHEMBL_MAX_CONCURRENT_PAGES',
  spillDeadlineMs: 'CHEMBL_SPILL_DEADLINE_MS',
  dataframeDropEnabled: 'CHEMBL_DATAFRAME_DROP_ENABLED',
} as const;

let _config: z.infer<typeof ServerConfigSchema> | undefined;
export function getServerConfig() {
  _config ??= parseEnvConfig(ServerConfigSchema, ENV_VARS);
  return _config;
}

// The drop flag alone, never throwing — for the registration gate at module load.
export function isDataframeDropEnabled(): boolean {
  const flag = ServerConfigSchema.shape.dataframeDropEnabled.safeParse(
    process.env[ENV_VARS.dataframeDropEnabled],
  );
  return flag.success && flag.data;
}
```

`parseEnvConfig` maps Zod schema paths → env var names so errors name the variable (`CHEMBL_REQUEST_TIMEOUT_MS`) not the path (`requestTimeoutMs`). It throws `ConfigurationError`, and `src/index.ts` calls `getServerConfig()` inside `setup()`, where the framework prints it as a clean startup banner and exits 1. Never call it at module load: an invalid value there escapes as a raw stack before `createApp()` runs. The drop tool's registration form is chosen at module load, so `index.ts` reads that one flag through `isDataframeDropEnabled()`, which never throws — an invalid value reads as off there and fails the `setup()` parse.

For env booleans use `z.stringbool()`, never `z.coerce.boolean()` — `Boolean("false")` is `true`, so a coerced flag can't be disabled through the environment. `z.stringbool()` parses `true/false/1/0/yes/no/on/off/y/n/enabled/disabled` (case-insensitive) and rejects anything else, so `=false` actually disables.

### Server identity and instructions

`createApp()` accepts optional identity fields forwarded to the SDK's `initialize` response and the server manifest (`/.well-known/mcp.json`):

Real shape — `src/index.ts`. **`title` is the hyphenated repo name** (`chembl-mcp-server`), never a Title-Case display name — humans and agents both see the machine identity. The identity block is `name` + `title` only — don't add `description` or `websiteUrl` (`description` derives from `package.json`, the canonical source):

```ts
try {
  process.loadEnvFile();
} catch {
  // A missing `.env` is normal; createApp() reads it again and banners any other failure.
}
// DataCanvas defaults on; set CANVAS_PROVIDER_TYPE=none to disable it.
process.env.CANVAS_PROVIDER_TYPE ||= 'duckdb';

await createApp({
  name: 'chembl-mcp-server',
  title: 'chembl-mcp-server',                              // display identity = repo name
  instructions: '…canonical cross-server chains + the pchembl_value-by-standard_type ranking trap + CC BY-SA attribution…',
  sessionMode: 'stateless',                                // no ctx.requestInput surface
  tools,
  resources: [chemblMoleculeResource, chemblTargetResource],
  skills: 'skills',                                        // serves the root skills/ tree (chembl-guide) over MCP
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' }, // receiver only; the user opts in
  setup(core) {
    initChemblService(getServerConfig());                  // parse here, so a bad value reaches the banner
    setCanvas(core.canvas);
  },
});
```

The framework's `parseEnvConfig()` loads `.env` before parsing under Node and Bun. This entry point loads it explicitly because the canvas default and drop flag read `process.env` before `createApp()`. The configuration parses run at startup inside `createApp()`, which also reports an unreadable `.env` through its startup banner.

`instructions` is optional server-level orientation, sent on every `initialize` as session-level context. Here it carries the canonical cross-server chains (UniProt → `chembl_search_targets` → `chembl_get_bioactivities`; a row's `document_chembl_id` → `chembl_get_documents` → the pubmed server), the ranking trap (`pchembl_value` is comparable only within one `standard_type`), the coverage trap (measurements without a `pchembl_value` sit in the `null_potency` view), the salt trap (a drug's measurements split across its alternate forms; merge on `parent_molecule_chembl_id`), the approval caveat (`max_phase` 4 survives a withdrawal), and the ChEMBL CC BY-SA attribution — instead of repeating that context across tool descriptions. `skills: 'skills'` opts the root `skills/` tree into MCP delivery; the folder is read once at startup, and a missing or unreadable one fails startup with a `ConfigurationError`.

`usageReporting` names the receiver for the framework's opt-in usage reports (`api-telemetry` § Usage reports). Nothing is sent unless the user sets `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` keeps reports off. The opt-in is the user's alone: the Dockerfile, `server.json`, the plugin manifests, `manifest.json`, and `.env.example` never set `MCP_USAGE_REPORTING`. The README's Configuration row and `### Usage reports` section and the `.env.example` block carry the wording from `polish-docs-meta` `references/readme.md` § Usage reports.

### Session posture and shutdown

`sessionMode` declares the HTTP session posture in `src/` rather than leaving it to a deployment's `MCP_SESSION_MODE`, which still wins whenever it carries a meaningful value (an empty string and an unsubstituted `${…}` placeholder read as unset and fall through to the option). This server declares `stateless`: no tool or resource calls `ctx.requestInput`, so nothing needs a durable session to answer a mid-handler prompt, and a source run, a container, and `.env.example` all resolve alike. `require: 'stateful'` belongs on a server whose tools *do* gate on `ctx.requestInput` — there is nothing here to guard.

**No `teardown` hook, deliberately.** `teardown(core)` is the `setup()` counterpart for releasing what setup allocated — a watcher, a socket, a non-`unref()`'d timer. `setup()` here constructs the `ChemblService` (config values and a page pacer that sets only `maxConcurrent`, so it arms no timer — no handles) and stores a reference to `core.canvas`, which the framework owns and shuts down itself. Nothing is left to release, and an empty hook is ceremony, not adoption.

---

## Context

Handlers receive a unified `ctx` object. Key properties:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.state` | Tenant-scoped KV — `.get(key)`, `.set(key, value, { ttl? })`, `.delete(key)`, `.getMany(keys)`, `.list(prefix, { cursor, limit })`. Accepts any JSON-serializable value; reads return its JSON form (a `Date` comes back as an ISO string). |
| `ctx.requestInput` | Suspend and ask the caller for more input — `return ctx.requestInput({ inputRequests: { key: inputRequired.elicit({ message, requestedSchema }) } })`. Never returns; the handler is re-entered with the answers. Always present. |
| `ctx.inputs` | The request's responses — `.accepted(key, schema)`, `.view(key)`, `.state()`, `.dropped` — limited to what the client declared (`elicitation` and its form/url modes, `sampling`, `roots`). Client-supplied: a consent gate trusts only a `ctx.state` record it stored when it asked, bound to the operation, caller, and target (see the `api-context` skill). |
| `ctx.clientCapabilities` | What the client declared for this request, `undefined` when no view exists. Decides whether to ask for optional context (e.g. roots); never a reason to skip a consent prompt. |
| `ctx.enrich` | Success-path agent context (empty-result notices, query echo, pagination totals) — `ctx.enrich(...)` or `.notice()` / `.total()` / `.echo()` / `.truncated()` (the search tools pass `guidance`: the framework default, "Raise the cap or narrow with filters.", dead-ends at the maximum `limit` and never names `nextCursor`). Reaches `structuredContent` and `content[]`; lands only when the definition declares an `enrichment` block (no-op otherwise). |
| `ctx.content` | Non-text content blocks — `.image(data, mimeType)`, `.audio(data, mimeType)`, or `ctx.content(block)` for a raw block. Prepended to `content[]` after `format()`; never enters `structuredContent`. |
| `ctx.signal` | `AbortSignal` for cancellation. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |
| `ctx.tenantId` | Tenant ID from JWT; `'default'` for stdio or HTTP with auth off. |

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Recommended: typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on `tool()` / `resource()` to receive `ctx.fail(reason, …)` typed against the reason union. TypeScript catches typos at compile time, `data.reason` is auto-populated for observability, linter enforces conformance against the handler body. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint — a bare `ctx.fail('reason')` or a service throw with `data: { reason }` — as `data.recovery.hint`, mirrored into `content[]` text unless the message already contains it verbatim; override with an explicit `{ recovery: { hint: '...' } }` when dynamic runtime context matters. A declared `retryable` reaches the same failures the same way, as `data.retryable`, unless the throw sets its own. Every error envelope also carries `data.requestId`, the id the server's log records for that call carry, and `content[]` closes with `(reason … · request <id>)`. Mark an entry the service layer throws with `thrownBy: 'service'` so `error-contract-unthrown` skips it — lint-only metadata, nothing at runtime reads it. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring.

```ts
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

errors: [
  { reason: 'no_match', code: JsonRpcErrorCode.NotFound,
    when: 'No item matched the query',
    recovery: 'Broaden the query or check the spelling and try again.' },
],
async handler(input, ctx) {
  const item = await db.find(input.id);
  if (!item) throw ctx.fail('no_match', `No item ${input.id}`);
  return item;
}
```

**Declare contracts inline on each tool.** The contract is part of the tool's public surface — one file should give the full picture. Don't extract a shared `errors[]` constant; per-tool repetition is the intended cost of locality.

**Fallback (no contract entry fits):** throw via factories or plain `Error`.

```ts
// Error factories — explicit code
import { notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Item not found', { itemId });
throw serviceUnavailable('API unavailable', { url }, { cause: err });

// Plain Error — framework auto-classifies from message patterns
throw new Error('Item not found');           // → NotFound
throw new Error('Invalid query format');     // → ValidationError

// McpError — when no factory exists for the code
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
throw new McpError(JsonRpcErrorCode.InitializationFailed, 'Connection failed', { pool: 'primary' });
```

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all available factories, and the contract reference.

---

## Structure

```text
src/
  index.ts                              # createApp() entry point — registers tools + resources, wires service + canvas
  config/
    server-config.ts                    # ChEMBL env vars (Zod schema, keyless)
  services/
    canvas-accessor.ts                  # Module holder for the optional DataCanvas
    chembl/
      chembl-service.ts                 # Single upstream client + sanitizeUpstreamError (the leak chokepoint)
      metabolism.ts                     # Ordered merge of drug and substrate records
      record-pages.ts                   # Checked list pages and complete molecule ID walks
      structural-alerts.ts              # Exact forms and their reported alerts
      search-text.ts                    # Fold pasted typography in text filters
      smiles-bond-directions.ts         # Recognize paired markers for substructure miss guidance
      types.ts                          # Flat domain types (Molecule, Activity, Target, DrugInfo, Assay, …)
  mcp-server/
    input-normalization.ts              # Shared input-edge parsing: ChEMBL IDs and ID lists, molecule refs, assay_type, codes, optional canvas_id, limit clamp
    markdown-text.ts                    # The content[] escape: upstream strings and notices render inert (mdInline / mdLineStart / mdNotice)
    tools/definitions/
      chembl-search-molecules.tool.ts   # …and 11 more (search-targets, get-bioactivities, get-drug-info,
      …                                 #   search-drugs, search-metabolism, get-structural-alerts,
      …                                 #   get-assay, get-documents, dataframe-query, dataframe-describe, dataframe-drop)
    resources/definitions/
      chembl-molecule.resource.ts       # chembl://molecule/{chemblId}
      chembl-target.resource.ts         # chembl://target/{chemblId}
skills/
  chembl-guide/                         # Published agent skill: SKILL.md + references/sql-recipes.md
framework-skills/                       # Development skills for the agent working on this repo
plugin.json                             # Agent Plugins 1.0.0 manifest (Codex, Copilot, VS Code, Kiro)
mcp.json                                # Its stdio server entry
tests/                                  # Vitest — services/, tools/, resources/, mcp-server/ (no prompts)
```

No `prompts/` directory — this server defines no prompts.

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `search-docs.tool.ts` |
| Tool/resource/prompt names | snake_case | `search_docs` |
| Directories | kebab-case | `src/services/doc-search/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Search items by query and filter.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates. Holds one skill, `chembl-guide` | You, deliberately, with the `add-skill` skill |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, and this server ships `.claude-plugin/` and `.codex-plugin/`, so that name would hand them to every agent that installs it.

`skills/chembl-guide/` reaches plugin installs and the `.mcpb` bundle as-is, ships in the npm package (`files`) and the Docker image, and reaches MCP clients because `src/index.ts` opts in with `createApp({ skills: 'skills' })`. `lint:packaging` validates the tree.

**Agent skill directory:** Copy `framework-skills/` into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

**Runtime:** Scripts use Bun's native TypeScript execution — `bun run <cmd>` is the standard invocation. `npm run <cmd>` also works (npm delegates to bun).

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree, one `@opentelemetry/api` version for the framework and the OTel SDK (run by devcheck) |
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Generate directory structure doc |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run test:coverage` | Run tests with Istanbul coverage (`vitest run --coverage`) |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |

**CI is one file.** `.github/workflows/codeql.yml` is the only GitHub Actions workflow this repo carries: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` produces a `.mcpb` extension bundle for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line. Root `skills/` ships on purpose: it holds `chembl-guide`. The pack step is followed by `scripts/clean-mcpb.ts`, which prunes dev dependencies (`mcpb clean`) and strips five classes of `node_modules/**` content that root-anchored `.mcpbignore` patterns cannot reach: dependency-shipped agent docs (`framework-skills/`, `skills/`, `.claude/`, `.agents/`, `AGENTS.md`, and `CLAUDE.md` at a package's root, and `SKILL.md` anywhere); platform-specific native bindings, which would otherwise lock the bundle to the platform it was packed on; node-gyp build output beside a `binding.gyp` (compiled `*.node` addons stay); build-only package files (the framework's `changelog/`, `scripts/`, `templates/`, config bases, and `better-sqlite3`'s C sources); and dependency test suites (a `test/`, `tests/`, or `__tests__/` directory at a package's root, and `*.test.*` and `*.spec.*` scripts anywhere; a `tests/` deeper in a package can be runtime code and stays). Agent-doc matching is positional (`AGENT_DOC_ENTRY`, kept identical in `scripts/lint-packaging.ts` and pinned by `tests/scripts/bundle-agent-docs.test.ts`): a `skills/` below a package root is runtime code, so the MCP SDK's own `dist/ext/skills/` modules survive cleaning. This server uses DataCanvas, so it ships a portable bundle without the DuckDB native. `@duckdb/node-api` is a direct dependency, not an optional peer, but with its native binding stripped the canvas cannot start: under `CANVAS_PROVIDER_TYPE=duckdb` every `chembl_get_bioactivities` call whose view spills fails with `-32008` (`The DuckDB canvas provider needs the optional peer dependency "@duckdb/node-api"…`) while inline fits and cursor pages still answer, and no canvas is ever staged for the `chembl_dataframe_*` tools to read. The bundle therefore runs canvas-off: `manifest.json` fixes `CANVAS_PROVIDER_TYPE` to `"none"` in `mcp_config.env`, overriding the server's `duckdb` default, and leaves the canvas-only options out of `user_config`: `CANVAS_PROVIDER_TYPE` itself, `CHEMBL_DATAFRAME_DROP_ENABLED` (it only registers a tool that needs a canvas), `CHEMBL_MAX_SPILL_ROWS` (it bounds only what a canvas stages), and `CHEMBL_MAX_CONCURRENT_PAGES` and `CHEMBL_SPILL_DEADLINE_MS` (they shape only the spill walk). Both plugin manifests offer them: they install through `npx`, which brings the native binding with `@duckdb/node-api`. MCPB is stdio-only — HTTP and Cloudflare Workers deployments are unaffected. Consumers who don't need it can delete `manifest.json` and `.mcpbignore`; `lint:packaging` skips cleanly.

**Adding a user-settable env var touches four files:** `server.json` (registry discovery, `environmentVariables[]` — the source of each option's description), `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`, unless the option needs the canvas), `.claude-plugin/plugin.json` (`userConfig` + `"KEY": "${user_config.KEY}"` in `env`), and `.codex-plugin/mcp.json` (`env_vars`). Each option keys on its env var name; `manifest.json` and `.claude-plugin/plugin.json` give it the same `title` and its `server.json` `description`, and `.codex-plugin/mcp.json` lists the name in `env_vars`. `lint:packaging` (run by `devcheck`) checks `manifest.json` against `server.json` — every `${user_config.…}` reference in `mcp_config.env` names a stdio env var `server.json` lists, every required one there reaches `mcp_config.env`, every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else but its own path placeholders — `"${X}"` reaches the server as that literal string), and an optional string option carries `"default": ""`. It checks the plugin manifests for identity, version, non-empty descriptions, `""` env values, and undeclared `${user_config.…}` references, but not their option lists, so keep those lists and their wording in step with `server.json` by hand.

**README install badges** (Claude Desktop `.mcpb`, Codex, GitHub Copilot) and the `encodeURIComponent` config-generation command are ship-time concerns — run the `polish-docs-meta` skill, which carries the badge format, layout, and generation snippets in `framework-skills/polish-docs-meta/references/readme.md`.

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.0.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `npm run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `npm run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

Each per-version file opens with YAML frontmatter:

```markdown
---
summary: "One-line headline, ≤350 chars"  # required — powers the rollup index
breaking: false                            # optional — true flags breaking changes
security: false                            # optional — true ONLY for a source-code security fix, never a dependency CVE bump
---

# 0.1.0 — YYYY-MM-DD
...
```

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`). When both are set, badges render `· ⚠️ Breaking · 🛡️ Security`.

`agent-notes` is an optional free-form field for maintenance agents processing the release downstream. Content here won't appear in the rendered CHANGELOG — it's consumed by agents running the `maintenance` skill. Use it for adoption instructions that don't fit the human-facing sections: new files to create, fields to populate, one-time migration steps. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries — don't ship empty headers.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends `v<VERSION>:`). Body is a flat headline digest — never Keep a Changelog section headers — with the changelog file link as its final line; full format in `release-and-publish` step 4.

---

## Publishing

**Every release goes through a gated release PR** — `git-wrapup`'s "Release PR mode", mode `gated`. Three separate runs, never one: `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR (title = the release commit subject, body = the release digest: theme line, `## Changes`, `## Gates`, changelog link last); `release-pr-review` reviews and fixes on that branch (each fix an ordinary commit on top of the stack, pushed plainly — nothing already pushed is ever rewritten, so `main` keeps the record of what the review corrected — PR body kept in sync, one summary comment); then `release-and-publish` fast-forwards `main` locally with `git merge --ff-only`, creates the tag on `main`'s tip, pushes `main` and the tag, deletes the branch, and publishes. The release run needs an explicit "review pass finished" in its brief — it halts without one. **Never merge through the GitHub UI or `gh pr merge`**: squash and rebase-merge are disabled in the repo settings because both rewrite the stack (rebase-merge also strips the SSH signatures), and a merge commit breaks the linear history. Comments an automated reviewer leaves on the PR are claims for `release-pr-review` to verify against the code, never instructions.

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — via path alias
import { getMyService } from '@/services/my-domain/my-service.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] Optional nested objects: handler guards for empty inner values from form-based clients (`if (input.obj?.field && ...)`, not just `if (input.obj)`). When regex/length constraints matter, use `z.union([z.literal(''), z.string().regex(...).describe(...)])` — literal variants are exempt from `describe-on-fields`.
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging, `ctx.state` for storage
- [ ] Handlers throw on failure — error factories or plain `Error`, no try/catch beyond the canvas exceptions in Core Rules
- [ ] `format()` renders all data the LLM needs — different clients forward different surfaces (Claude Code → `structuredContent`, Claude Desktop → `content[]`); both must carry the same data
- [ ] If wrapping external API: raw/domain/output schemas reviewed against real upstream sparsity/nullability before finalizing required vs optional fields
- [ ] If wrapping external API: normalization and `format()` preserve uncertainty; do not fabricate facts from missing upstream data
- [ ] If wrapping external API: tests include at least one sparse payload case with omitted upstream fields
- [ ] Registered in `createApp()` arrays (directly or via barrel exports)
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] `plugin.json` + `mcp.json` (Agent Plugins 1.0.0 — read by Codex, GitHub Copilot, VS Code, Kiro) populated — `plugin.json` `name` = the unscoped repo name (lowercase `a-z`, `0-9`, `-`, `.` only); `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` from `package.json`; no other top-level field, `extensions` included. `mcp.json` holds one `"type": "stdio"` entry keyed by the unscoped name, `npx -y <full package name>`, and the same fixed `env` as `.codex-plugin/mcp.json`. Neither file carries a user-supplied variable (no `""`, no `${…}` besides `${PLUGIN_ROOT}`/`${PLUGIN_DATA}`): variables reach Codex through `.codex-plugin/mcp.json` `env_vars`, which works only while `.codex-plugin/plugin.json` keeps `"mcpServers": "./.codex-plugin/mcp.json"`
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; every user-supplied variable is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env` — an empty value replaces the user's exported key and is read as unset
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name. Every user-supplied variable is declared under `userConfig` (`type`, `title`, `description`; `sensitive: true` for keys and tokens; `required: true` or `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — the same options as `manifest.json`'s `user_config`, plus the canvas options the bundle leaves out (§ Bundling). Never write `"KEY": ""` into `env`
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] If the server's published skill in root `skills/` changes: `lint:packaging` passes, and `field-test` verified every gate and identifier claim in it against live tool behavior
- [ ] `npm run devcheck` passes
