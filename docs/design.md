# chembl-mcp-server — Design

> Formalizes [`docs/idea.md`](./idea.md) into a buildable spec. The MCP surface is the contract;
> everything below it grounds implementation in the [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)
> framework and the live ChEMBL REST API (probed against `www.ebi.ac.uk/chembl/api/data/` during design).

Display identity is the hyphenated repo name **`chembl-mcp-server`** on every surface (`createApp()`
`name`/`title`, manifest `name`, docs headers) — never a Title-Cased "ChEMBL MCP Server".

---

## MCP Surface

### Tools

| Tool | Summary | readOnlyHint | openWorldHint | Key inputs | Output shape |
|---|---|---|---|---|---|
| `chembl_search_molecules` | Discovery entry point. Find compounds by name / ChEMBL ID / InChIKey, or run a structure search (exact \| similarity \| substructure) from a SMILES. `search_type` defaults to `name`; `structure` is required when `search_type` is `exact`, `similarity`, or `substructure`. At least one of `query`, `structure`, or `molecule_chembl_ids` must be supplied; `molecule_chembl_ids` (the first 100 distinct IDs, one `/molecule.json?molecule_chembl_id__in=…&only=…` request, rows in the order given) cannot be combined with `query` or `structure`. Each `search_type` reads one of `query` and `structure`, and only `similarity` reads `similarity_threshold`; an input the chosen type ignores is named in the notice rather than dropped silently. `exact` matches ChEMBL's canonical SMILES: a miss is an empty page, and its notice says what one `flexmatch` lookup found: the compounds ChEMBL holds with the same connectivity, none, or why it could not tell. A miss never fails as `not_found`. A first-page `substructure` miss suggests the marker-free SMILES only when directional bonds mark both ends of the same double bond, including across branches and ring closures. Send the input unchanged. | `true` | `true` | `query?`, `structure?`, `molecule_chembl_ids?`, `search_type` (default `name`), `similarity_threshold?` (integer 40–100, default 70), `max_phase_min?` (applies to every `search_type`, to an ID or InChIKey `query`, and to `molecule_chembl_ids`), `limit` (cap 100; up to 10,000 clamps to 100 with a notice), `cursor?` | `{ molecules[], nextCursor?, not_found_ids[]?, deferred_ids[]? }` (the two ID lists present only on a `molecule_chembl_ids` call) — ChEMBL ID, pref_name, canonical SMILES, formula, MW, AlogP, RO5 violations, QED, max_phase, family parent_chembl_id, (similarity score 0–100 when structure search); `totalCount`/`totalCountCapped`/`truncated`/`shown`/`cap` via enrichment — `totalCountCapped` marks a total equal to ChEMBL's name (10,000) or substructure (30,000) search ceiling, a lower bound, with a notice on every page of that search; ChEMBL applies `max_phase_min` to only the first 30,000 substructure hits, so a filtered substructure total from a structure that reaches that ceiling is a lower bound too, flagged the same way |
| `chembl_get_bioactivities` | **Flagship.** Bioactivity measurements scoped by molecule, target, assay, or source document. Combine any of the four IDs to require every supplied predicate. An empty scope raises `missing_filter`. `include_alternate_forms` (default `false`) fetches `/molecule/{molecule_chembl_id}`, resolves its parent by the shared rule (§ Domain types), and swaps `molecule_chembl_id` for `parent_molecule_chembl_id` in the shared filter params, so the count, both views, cursor pages, and the spill read the whole family; set without `molecule_chembl_id` it is an `alternate_forms_without_molecule` error. IDs reach the filters trimmed and uppercased (Design Decisions, input normalization); without `include_alternate_forms`, a `molecule_chembl_id` that is no ChEMBL ID is a `not_a_chembl_id` error, since the exact filter could only answer zero rows. Filters by standard_type (exact, case included — a zero-row result triggers one best-effort `standard_type__iexact` lookup that names a recorded case variant in the notice), potency, assay type (a code or ChEMBL's name for it, mapped to the code), organism, and assay variant (`variant`: wild type, read as `wild_type`, `wild type`, `wild-type`, `wildtype`, or `wt` in any case (`parseVariant`, one anchored regex) → `assay_variant_mutation__isnull=true`; any other value, with the spaces beside `,` / `/` removed → `assay_variant_mutation__iexact`, the whole recorded string — ChEMBL refuses `contains` / `startswith` / `regex` on the field). `potency_view` selects which side of the `pchembl_value` presence split is retrieved: `potency_ranked` (default, `pchembl_value__isnull=false`, ranked most-potent-first with ties broken on `activity_id`) or `null_potency` (`pchembl_value__isnull=true`, the rows the ranked view excludes, in `activity_id` order). Either view is walked by offset on that total order. `totalCount` spans both (a separate `limit:1` call selecting `activity_id` alone, no isnull filter, sent beside page 0 on the call's one deadline; not sent when `pchembl_value_min` is set, where it equals the view total from page 0). Large sets spill to DataCanvas, one table per view (or under the caller's `table_name`), capped at `CHEMBL_MAX_SPILL_ROWS`; a new canvas is minted on spill or explicit `table_name`, and a supplied `canvas_id` has the call's table re-staged on every non-cursor call, a spill replacing its table only once it succeeds. `table_name` is trimmed and lowercased (blank reads as omitted), must pass the canvas's identifier rule (≤63 characters, not a reserved keyword; `identifier_shape` / `identifier_reserved` `ValidationError`s before any upstream request), and is ignored on a `cursor` call. Whenever a call stages nothing (the canvas off, or an inline fit with neither `canvas_id` nor `table_name`), `cursor` / `nextCursor` walk the view a page at a time; a cursor page is always served inline and never stages, canvas or not. | `true` | `true` | at least one of `molecule_chembl_id?` / `target_chembl_id?` / `assay_chembl_id?` / `document_chembl_id?`, `include_alternate_forms` (default `false`), `standard_type?`, `pchembl_value_min?`, `assay_type?`, `organism?`, `variant?`, `exclude_duplicates?`, `data_validity?`, `standard_relation?`, `document_year_min?`, `document_year_max?`, `potency_view` (default `potency_ranked`), `limit` (cap 1,000; up to 10,000 clamps to 1,000 with a notice), `canvas_id?`, `table_name?` (names the staged table), `cursor?` | `{ activities[], totalCount, potency_view, spilled, canvas_id, table_name, staged_row_count, truncated, truncated_by, canvasDisabled, nextCursor? }` per-measurement: molecule (ID, name, family parent), target, assay (ID, type, description, BAO format, variant mutation + accession), standard_type/relation/value/units, pchembl_value, raw type/value/units/relation, activity_comment, data_validity_comment, potential_duplicate, source document ID + year (assay confidence comes from `chembl_get_assay`, the paper from `chembl_get_documents`) |
| `chembl_search_targets` | Resolve a protein/gene/UniProt accession → ChEMBL target ID that `get_bioactivities` needs. At least one of `query`, `accession`, or `gene_symbol` must be supplied; omitting all fails as `missing_input` (`InvalidParams`). A `query` that is a ChEMBL target ID in any case (`CHEMBL203`) routes to the exact `target_chembl_id` filter and reads that one target, since no preferred name contains `CHEMBL`; a text query merges the preferred-name and component-synonym predicates by target ID. With `gene_symbol`, the text query narrows the preferred name. Legacy cursors finish their original walk. | `true` | `true` | `query?` (a name, or a target ID), `accession?` (uppercased), `gene_symbol?`, `organism?`, `target_type?` (uppercased), `limit` (cap 100; up to 10,000 clamps to 100 with a notice), `cursor?` | `{ targets[], nextCursor? }` — target_chembl_id, pref_name, target_type, organism, component accessions + gene symbols; `totalCount`/`truncated`/`shown`/`cap` via enrichment |
| `chembl_get_drug_info` | Pharmacology for a drug (molecule): mechanism(s) of action, molecular target(s), action type, max phase, first-approval year, withdrawal and boxed-warning status with ChEMBL's warning records, cited indications and mechanisms. `indication_phase_min` filters source rows before their family merge. `sections` selects which of the three lists are read; a list left out is counted with a one-row request instead (§ Design Decisions). `molecule_chembl_id` comes from `chembl_search_molecules`. Both flags and every list are read across the molecule's family by `parent_molecule_chembl_id`, the parent its own record resolves to — a parent and its salt get the same flags and lists. `max_phase` and `first_approval` are the queried form's own record, since the family holds deuterated and radiolabelled analogs. A withdrawn drug keeps `max_phase` 4, so `withdrawn` and `warnings` say whether it is on a market. | `true` | `true` | `molecule_chembl_id` (from `chembl_search_molecules`, any case, or a standard InChIKey), `indication_phase_min?`, `sections?` (any of `mechanisms`, `indications`, `warnings`; omitted or empty reads all three), `include_refs?` (default `true`), `include_family_forms?` (boolean, default `false`) | `{ molecule_chembl_id, parent_molecule_chembl_id, pref_name, max_phase, first_approval, withdrawn, black_box_warning, refs_omitted?, mechanisms[], mechanisms_status, mechanisms_total_count, mechanisms_failure, indications[], indications_status, indications_total_count, indications_rows_fetched, indications_failure, warnings[], warnings_status, warnings_total_count, warnings_failure, family_forms?, family_forms_status?, family_forms_total_count?, family_forms_failure? }` (the four `family_forms*` keys present only when `include_family_forms` is true; the forms come from the same family request, whose `only=` names the identity fields too, the parent first, then ascending ChEMBL ID, the queried form merged in by ID, status from the family read) — each mechanism and warning names the form it is recorded on, each indication is one (`mesh_id`, `efo_id`) pair at its highest phase with the forms it is recorded on, each at its own phase; each list carries its own `complete`\|`truncated`\|`failed` state + count (a list left out by `sections` is an empty array, `truncated` at the rows ChEMBL records for it, or `complete` at 0 when it records none), and a failed one says whether it timed out, so an empty array is never ambiguous; a family read that failed or was cut short is disclosed in the notice, and a flag it leaves unknown is `null`, never `false` |
| `chembl_search_drugs` | Search curated mechanisms, indications or evidence pairs within a common parent family. A protein's mechanisms can sit on a complex or family that contains it, so `target_chembl_ids` searches several targets as one set. | `true` | `true` | `target_chembl_id?`, `target_chembl_ids?` (up to 1,000; the first 100 distinct, with `target_chembl_id`, are searched), `indication?`, `max_phase_min?`, `limit?`, `cursor?` | `matches[]`, optional `nextCursor`, optional `deferred_target_ids`, nullable `totalCount` |
| `chembl_search_metabolism` | Match drug or substrate, product, enzyme or organism. Require at least one filter and combine all supplied filters. | `true` | `true` | `molecule_chembl_id?`, `include_alternate_forms?` (default false), `metabolite_chembl_id?`, `target_chembl_id?`, `enzyme_name?`, `organism?`, `limit?` (default 25, cap 100), `cursor?` | `{ pathways[], parent_chembl_id?, nextCursor?, totalCount, notice? }` in ascending `met_id` order |
| `chembl_get_structural_alerts` | Read reported alerts for exact forms. | `true` | `true` | `molecule_chembl_ids` (1–1,000, singular alias `molecule_chembl_id`), `alert_set?` (case-insensitive exact name) | `{ results[{ molecule_chembl_id, alerts[{ alert_id, alert_name, set_name, smarts, priority }] }], alert_set?, not_found_ids[], deferred_ids[], notice? }` |
| `chembl_get_assay` | Assay detail by assay ChEMBL ID, for one assay or a shortlist in one call — provenance behind bioactivity rows (type, format, target, organism, confidence, source document). `assay_chembl_ids` come from bioactivity rows' `assay_chembl_id` field; the singular `assay_chembl_id` is an input alias. | `true` | `true` | `assay_chembl_ids` (1–1,000 IDs from bioactivity rows, any case; the first 100 distinct are looked up) | `{ assays[], not_found_ids[], deferred_ids[] }` — each assay `{ assay_chembl_id, description, assay_type, assay_type_description, bao_label, target_chembl_id, organism, assay_cell_type, assay_tissue, assay_strain, confidence_score, confidence_description, document_chembl_id }` (every field but the ID nullable) — confidence_score is ChEMBL's 0–9 scale (9 = direct single protein target, 8 = homologous single protein, 7–4 = protein complexes or multiple proteins, 3–1 = a non-protein, subcellular, or non-molecular target, 0 = no target assigned yet, with `target_chembl_id` then a placeholder such as `Unchecked` or `ADMET`); `assays` come back in request order, an ID ChEMBL holds no assay for lands in `not_found_ids`, and IDs past the cap in `deferred_ids`, with a notice |
| `chembl_get_documents` | Document detail by document ChEMBL ID, for one document or a shortlist in one call — the publication, patent, or deposited dataset behind a measurement or assay, so it can be cited. `document_chembl_ids` come from a bioactivity row's or assay record's `document_chembl_id`; the singular `document_chembl_id` is an input alias. | `true` | `true` | `document_chembl_ids` (1–1,000 IDs, any case; the first 100 distinct are looked up) | `{ documents[], not_found_ids[], deferred_ids[] }` — each document `{ document_chembl_id, doc_type, title, authors, journal, year, volume, issue, first_page, last_page, pubmed_id, doi, patent_id }` (every field but the ID nullable; `pubmed_id` a digit string; `doc_type` is `PUBLICATION`, `PATENT`, `DATASET`, or `BOOK`); the lists follow the batch contract of `chembl_get_assay` |
| `chembl_dataframe_query` | Run read-only SQL `SELECT` over the bioactivity rows `chembl_get_bioactivities` staged on a canvas (rank, group, dedupe, aggregate across the **full** set). Every returned row is on both `structuredContent` and `content[]`, so the caller sizes the result in the SQL (projected columns, `LIMIT`); the canvas row limit is the only server-side ceiling (`truncated`), and `ORDER BY` a unique column with `LIMIT`/`OFFSET` written into the query pages past it. | `true` | `false` | `canvas_id`, `sql` | `{ rows[], row_count, truncated }` — `truncated` signals the SQL result was row-capped by the canvas (not the spill) |
| `chembl_dataframe_describe` | List tables + columns staged on a canvas, so the agent can write correct SQL before calling `chembl_dataframe_query`. | `true` | `false` | `canvas_id` | `{ tables[] }` — name, kind (`table`\|`view`), row_count, columns (name + type) |
| `chembl_dataframe_drop` | Drop a named staged table from a canvas (`instance.drop`). **Opt-in** behind `CHEMBL_DATAFRAME_DROP_ENABLED=true` (default off) and **conditionally registered** — absent from `tools/list` when the flag is off. Off by default because the canvas's sliding TTL already reclaims staged tables; the tool only matters when an agent wants to free a large table early within a long session. | `false` | `false` | `canvas_id`, `table_name` | `{ dropped }` — `true` if the table existed and was dropped, `false` if the live canvas holds no table by that name; an unknown or expired `canvas_id` fails as `canvas_not_found` |

**12 tools** include nine ChEMBL reads and three DataCanvas tools. Eleven register by default.
`chembl_dataframe_drop` requires explicit opt-in because the canvas already expires.

### Resources

| URI template | Returns |
|---|---|
| `chembl://molecule/{chemblId}` | A molecule record by ChEMBL ID — the same shape a `chembl_search_molecules` row carries (ID, names, structures, properties, max_phase, family `parent_chembl_id`). Convenience injectable-context mirror of the per-molecule fetch. |
| `chembl://target/{chemblId}` | A target record by ChEMBL target ID — pref_name, type, organism, component accessions + gene symbols. |

Both are read-only, URI-addressable, and fully covered by the tool surface (a tool-only client never
needs them) — they exist only as injectable context for clients that support resources. `{chemblId}`
is a ChEMBL ID in any case, read as the uppercase ID (`chembl://molecule/chembl25` → `CHEMBL25`); anything
else is rejected before a fetch. **Shipped in v1** as optional convenience.

### Prompts

**None in v1.** The surface is data/action-oriented; the canonical workflows (below) are short tool
chains an agent composes directly, not multi-step templates worth shipping as prompts. The cross-server
chain guidance lives in `createApp()` `instructions` instead (see Config).

---

## Overview

`chembl-mcp-server` exposes [ChEMBL](https://www.ebi.ac.uk/chembl/) — EBI's manually-curated database
of bioactive drug-like molecules — over MCP. ChEMBL's unique value is the **curated link between
compounds, protein targets, and measured bioactivity** (IC50/Ki/EC50), plus mechanisms,
indications, metabolism and structural alerts. The upstream is one keyless REST provider at
`https://www.ebi.ac.uk/chembl/api/data/`; everything is keyed by **ChEMBL IDs** (`CHEMBL25` = aspirin,
`CHEMBL203` = EGFR target) and resources are richly filterable with Django-style `field__op=` query
params (e.g. `standard_type=IC50&pchembl_value__gte=6`).

The server fills the gap between three existing fleet servers: `pubchem` knows a compound's *structure
and properties*, `openfda` knows an *approved drug's label and adverse events*, and `protein`/uniprot
know a *target's structure and function* — but none connects **"which compounds hit this target, how
potently, in what assay,"** the core of early drug discovery and pharmacology. The audience is
medicinal chemists, pharmacologists, cheminformaticians, and computational biologists doing target
validation or lead finding.

Primary agent workflows:

1. **Target → leads** — resolve a UniProt accession to a ChEMBL target, then pull the most potent
   compounds active against it (`chembl_search_targets` → `chembl_get_bioactivities`).
2. **Compound → target profile / selectivity** — what does this compound hit, and how hard
   (`chembl_get_bioactivities` by molecule, ranked on `pchembl_value`).
3. **Drug pharmacology** — mechanism of action, molecular target, and indications for a known drug
   (`chembl_search_molecules` → `chembl_get_drug_info`).
4. **Structure search** — find compounds similar to / containing a query structure
   (`chembl_search_molecules` with `search_type`).
5. **Cite a measurement** — resolve a row's `document_chembl_id` to its paper or patent
   (`chembl_get_documents`), then to the abstract through a PubMed server.

`chembl_get_bioactivities` is the 80% tool and the reason the server exists: a target like a kinase
carries tens of thousands of measurements (confirmed: EGFR `CHEMBL203` has 58,847 in total, 26,600 of
them IC50), so it pairs an inline preview with a DataCanvas spill that the agent SQLs via
`chembl_dataframe_query`.

## Requirements

**Functional**

- Find compounds by name, ChEMBL ID, InChIKey, or structure (exact / similarity / substructure).
- Read measurements by molecule, target, assay or document. Filter by standard type, potency,
  assay type, organism, variant, duplicate flag, validity comment, relation and document year.
  Rank on `pchembl_value`. Each row carries its activity and data-validity
  comments, its assay variant, and its source document for citation.
- Resolve a protein (UniProt accession / gene symbol / name) to the ChEMBL target ID downstream tools need.
- Return drug pharmacology: mechanism(s) of action, target(s), action type, max phase, first-approval,
  withdrawal and boxed-warning status with ChEMBL's warning records, indications.
- Return assay provenance (type, format, target, organism, confidence) for assay ChEMBL IDs, one or a shortlist.
- Resolve document ChEMBL IDs to the publication, patent, or dataset (title, authors, journal, year, PMID,
  DOI) behind a measurement or assay, one or a shortlist, so it can be cited.
- Trace conversions by drug, substrate, metabolite, enzyme or organism. Check reported structural alerts for exact forms.
- Stage large bioactivity views or explicitly named cohorts and expose read-only SQL over staged rows.

**Non-functional / constraints**

- **No auth.** ChEMBL is keyless; server runs `MCP_AUTH_MODE=none` for stdio, no scopes on tools.
- **Rate limits.** ChEMBL is generous but unspecified; be a good citizen — a `User-Agent`, modest
  default `limit` (25), the framework's `withRetry` with ~1–2 s backoff on 429/5xx, and at most
  `CHEMBL_MAX_CONCURRENT_PAGES` spill pages in flight across the whole server. Assays and documents
  look up by ID list through one `<entity>_chembl_id__in` request per call, capped at 100 IDs (EBI's
  front end refuses a request line over 4,094 bytes); other single-record fetches stay single calls.
- **Every call settles under the client's timeout.** MCP SDK clients abandon a request at 60 s by
  default. All the upstream requests of one tool or resource call — chained, concurrent, retried —
  share one deadline: 45 s (`CALL_DEADLINE_MS`), or `CHEMBL_SPILL_DEADLINE_MS` for a canvas-on
  `chembl_get_bioactivities` call without a cursor (its count and spill walk, whether or not the view
  ends up spilling). No request starts once it is spent. While the budget holds another full attempt
  after this one, an attempt is one request cut at `CHEMBL_REQUEST_TIMEOUT_MS`. Once it does not (at the
  defaults, from the first attempt on), the request keeps running to the expiry and a second goes out
  beside it when that timeout passes: the first answer wins and the other is cancelled, so a 36 s read
  lands and a hung one is still asked for again. The second uses up no retry: when it fails it is sent
  again beside the first, on the backoffs that would have followed a cut, so a read sends five requests
  at most. A best-effort lookup (no retries) and every spill page after the first keep to one request, cut
  at the timeout or at what is left, as does a spill's first page when no page slot is free for its
  second. `withRetry`'s `deadlineMs` ends the ladder at the expiry, or before an exponential backoff that
  would outlast it.
  Either stop fails as the retryable `upstream_timeout`, with one exception: when the read ends with no
  answer and ChEMBL's latest HTTP response to it was a 429 (a second request's included, which the
  attempt otherwise drops while the first request runs on), it fails as `rate_limited` instead, with the
  stop kept as its cause. A `Retry-After` wait that would outlast the budget still rethrows the attempt's
  own error (e.g. `rate_limited`) unless the attempt's other request is still running, whose outcome then
  stands, and a definitive response (404, 400) from either request still settles the call as itself. Any
  other HTTP status answer (a 503) clears the remembered rate limit; a timeout or dropped connection
  leaves it. A caller's cancellation still surfaces as cancelled.
- **Licensing / attribution.** ChEMBL data is **CC BY-SA 3.0**. Share-alike binds downstream
  *redistribution* of the data, not serving it via MCP; the practical obligation is **attribution in
  output** — carry a source/attribution line. Surface it in `instructions` and/or per-tool output.
- **Data fidelity (scientific data).** Never fabricate a missing potency. A measurement without a
  `standard_value` is `null`, never `0`. Numeric fields arrive from ChEMBL as **strings** — coerce at
  the service boundary, and a non-numeric/absent value coerces to `null`, not a silent default.
- **Freshness.** Live API; no local mirror in v1 (the corpus is large but per-query filters keep
  payloads bounded, and the analytical path is the canvas, not a mirror).

**Out of scope (v1)**

- Compound registration / standardization / any write to ChEMBL (read-only database).
- ATC classification, abstracts and full text, and the cell-line and tissue resources — not part of the
  compound↔target↔activity workflow. A document's PMID or DOI reaches the abstract through a PubMed or
  Crossref server.
- A local bulk mirror (MirrorService) and 3D/conformer structure data — deferred.

## Data Model

ChEMBL identifiers are all opaque `CHEMBL\d+` strings, but they name **different entity classes** —
an agent must not pass a molecule ID where a target ID is expected. How each is obtained is the
load-bearing detail:

| ID | Format | Names | Obtained from |
|---|---|---|---|
| Molecule ChEMBL ID | `CHEMBL\d+` | a compound/drug | `chembl_search_molecules` rows; a bioactivity row's `molecule_chembl_id` |
| Target ChEMBL ID | `CHEMBL\d+` | a protein/complex/cell-line/organism target | `chembl_search_targets` rows (an ID given as its `query` reads that target); a bioactivity row's `target_chembl_id` |
| Assay ChEMBL ID | `CHEMBL\d+` | an assay | a bioactivity row's `assay_chembl_id` (input to `chembl_get_assay`) |
| Document ChEMBL ID | `CHEMBL\d+` | a publication, patent, deposited dataset, or book | a bioactivity row's or an assay record's `document_chembl_id` (input to `chembl_get_documents`) |
| `canvas_id` | opaque 10-char | a DataCanvas holding a staged view | returned by `chembl_get_bioactivities` on spill, a named first fit or a re-stage on a supplied canvas |

Because the four ID classes share the `CHEMBL\d+` shape, the **field name** in every schema is the
disambiguator (`molecule_chembl_id` vs `target_chembl_id` vs `assay_chembl_id` vs `document_chembl_id`), and each `.describe()`
states which class and which tool emits it.

```ts
/** A compound as surfaced by search / molecule fetch. Numeric props are coerced from upstream strings; absent → null. */
interface Molecule {
  molecule_chembl_id: string;        // "CHEMBL25"
  pref_name: string | null;          // "ASPIRIN" — null for many research compounds
  canonical_smiles: string | null;   // from molecule_structures.canonical_smiles
  standard_inchi_key: string | null; // chain to pubchem for richer chemistry
  full_molformula: string | null;    // "C9H8O4"
  mw_freebase: number | null;        // 180.16  (upstream "180.16")
  alogp: number | null;              // 1.31
  num_ro5_violations: number | null; // Lipinski rule-of-five violations
  qed_weighted: number | null;       // 0.55  drug-likeness
  max_phase: number | null;          // 4 = reached approval (kept after a withdrawal), 3–1 trial, 0.5 early phase 1, −1 phase unknown, null = no clinical record
  molecule_type: string | null;      // "Small molecule"
  parent_chembl_id: string;          // family parent — see the parent rule below
  similarity?: number | null;        // percent — present only on search_type=similarity
}

/** One bioactivity measurement — the compound↔target↔assay link. standard_* is the normalized view; raw carried alongside. */
interface Activity {
  activity_id: number;
  molecule_chembl_id: string;
  molecule_pref_name: string | null;
  parent_molecule_chembl_id: string | null; // family parent — GROUP BY it to merge a drug with its salts
  target_chembl_id: string;
  target_pref_name: string | null;
  target_organism: string | null;
  assay_chembl_id: string;           // → chembl_get_assay
  assay_type: string | null;         // B=binding, F=functional, A=ADMET, …
  assay_description: string | null;
  bao_label: string | null;          // BioAssay Ontology format of the assay ("single protein format", "cell-based format"), not the target type
  standard_type: string | null;      // "IC50" | "Ki" | "EC50" | … — the comparability key
  standard_relation: string | null;  // "=", ">", "<"
  standard_value: number | null;     // 1270.0  (upstream "1270.0"); MISSING → null, never 0
  standard_units: string | null;     // "nM"
  pchembl_value: number | null;      // 5.90 = −log10(molar potency); the rank field. null when underivable
  // raw upstream fields carried alongside (before standardization):
  type: string | null;               // original activity type string from upstream
  value: string | null;              // original value string from upstream (not coerced)
  units: string | null;              // original units string from upstream
  relation: string | null;           // original relation string from upstream
  activity_comment: string | null;   // "Not Active" — often the only result when standard_value is null
  data_validity_comment: string | null;   // "Outside typical range", "Manually validated", …
  potential_duplicate: boolean | null;    // true = likely a repeat citation of an earlier document's value; false does not prove independence; null = no flag recorded
  assay_variant_mutation: string | null;  // "T315I", "L858R,T790M", "UNDEFINED MUTATION"; null = none recorded
  assay_variant_accession: string | null; // UniProt accession of the variant; null for UNDEFINED MUTATION
  document_chembl_id: string | null; // source publication or deposited dataset — the citation
  document_year: number | null;      // null for deposited datasets
}

/** A target — resolves a protein into the ChEMBL target ID get_bioactivities needs. */
interface Target {
  target_chembl_id: string;          // "CHEMBL203"
  pref_name: string | null;          // "Epidermal growth factor receptor"
  target_type: string | null;        // "SINGLE PROTEIN" | "PROTEIN COMPLEX" | "CELL-LINE" | "ORGANISM" | …
  organism: string | null;           // "Homo sapiens"
  components: Array<{
    accession: string | null;        // UniProt accession "P00533"
    gene_symbols: string[];          // flattened from target_component_synonyms where syn_type startsWith GENE_SYMBOL
  }>;
}

/**
 * Retrieval state of one secondary list on a composed DrugInfo. `truncated` covers a list the
 * page cap bounded and a list the caller left out of `sections`, which is counted, not read.
 */
type ListStatus = 'complete' | 'truncated' | 'failed';

/** Why a 'failed' list failed: it ran out of time, or ChEMBL answered with an error / was unreachable. */
type ListFailure = 'timeout' | 'upstream_error';

/** Citation attached to a mechanism, indication, or warning. Each field can be absent upstream. */
interface DrugReference {
  ref_type: string | null;
  ref_id: string | null;
  ref_url: string | null;
}

/** One withdrawal or boxed-warning record ChEMBL files on a form of a drug. */
interface Warning {
  warning_type: string | null;           // "Withdrawn" | "Black Box Warning"
  warning_class: string | null;          // toxicity class, "cardiotoxicity"
  warning_country: string | null;        // a country, a ";"-joined list, "Worldwide", or a region
  warning_year: number | null;           // withdrawal year; null on a boxed warning
  warning_description: string | null;    // why it was withdrawn; null on a boxed warning
  efo_id: string | null;                 // the adverse effect
  efo_term: string | null;
  molecule_chembl_id: string | null;     // the form the record is filed on
  refs: DrugReference[];                 // "DailyMed", "FDA", "PubMed", …
}

/** Drug pharmacology — one molecule's own record (phase and approval year), joined to the flags and lists recorded across its family. */
interface DrugInfo {
  molecule_chembl_id: string;            // as the molecule's own record writes it
  parent_molecule_chembl_id: string;     // the family parent every list and the family flags read were requested by
  pref_name: string | null;
  max_phase: number | null;              // this form's own phase, never the family's highest; a withdrawal keeps 4
  first_approval: number | null;         // this form's own approval year, never the family's earliest
  withdrawn: boolean | null;             // any form withdrawn in at least one country; null = unknown, never a guessed false
  black_box_warning: boolean | null;     // any form carries a boxed warning; null = unknown, never a guessed false
  refs_omitted?: true;                  // only with include_refs: false
  mechanisms: Array<{
    molecule_chembl_id: string | null;   // the form the mechanism is recorded on
    target_chembl_id: string | null;
    mechanism_of_action: string | null;  // "Epidermal growth factor receptor erbB1 inhibitor"
    action_type: string | null;          // "INHIBITOR" | "AGONIST" | …
    direct_interaction: boolean | null;
    mechanism_comment: string | null;
    selectivity_comment: string | null;
    binding_site_comment: string | null;
    variant_mutation: string | null;
    variant_accession: string | null;
    refs: DrugReference[];
  }>;
  mechanisms_status: ListStatus;         // empty [] is authoritative only when 'complete'; 'truncated' with [] = left out by sections, or a full read whose total outran an empty page
  mechanisms_total_count: number | null; // upstream total; null when the fetch failed — never 0
  mechanisms_failure: ListFailure | null; // why a 'failed' list failed; null otherwise
  indication_phase_min?: number;        // echoed when the caller supplied a phase floor
  indications: Array<{                   // one per (mesh_id, efo_id) across the forms
    mesh_id: string | null;              // "D002289"
    mesh_heading: string | null;         // "Carcinoma, Non-Small-Cell Lung"
    efo_id: string | null;               // "EFO:0003060"
    efo_term: string | null;             // "non-small cell lung carcinoma"
    max_phase_for_ind: number | null;    // highest phase any form reached for THIS indication
    forms: Array<{                       // the forms it is recorded on, in upstream order
      molecule_chembl_id: string;
      max_phase_for_ind: number | null;  // THIS form's highest phase for the indication
    }>;
    refs: DrugReference[];               // distinct citations across the selected rows
  }>;
  indications_status: ListStatus;
  indications_total_count: number | null; // distinct when complete; upstream row total (upper bound) when truncated
  indications_rows_fetched: number | null; // upstream rows fetched, before merging; 0 when left out by sections; null when the fetch failed
  indications_failure: ListFailure | null;
  warnings: Warning[];                   // one per ChEMBL record, across the forms
  warnings_status: ListStatus;
  warnings_total_count: number | null;   // upstream row total; null when the fetch failed
  warnings_failure: ListFailure | null;
  /** Present only under `include_family_forms`: the family's forms, the parent first, then ascending ChEMBL ID. */
  family_forms?: Array<{
    molecule_chembl_id: string;
    pref_name: string | null;
    max_phase: number | null;            // THIS form's own phase
    first_approval: number | null;       // THIS form's own approval year
    withdrawn: boolean | null;
    black_box_warning: boolean | null;
  }>;
  family_forms_status?: ListStatus;
  family_forms_total_count?: number | null; // list length when complete; upstream total when truncated; null when failed
  family_forms_failure?: ListFailure | null;
}

/** The publication, patent, or deposited dataset behind a document ChEMBL ID. Every field but the ID is null when ChEMBL records none. */
interface Document {
  document_chembl_id: string;
  doc_type: string | null;               // "PUBLICATION" | "PATENT" | "DATASET" | "BOOK"
  title: string | null;
  authors: string | null;                // "Knight ZA, Shokat KM."
  journal: string | null;                // "J Med Chem"
  year: number | null;
  volume: string | null;
  issue: string | null;
  first_page: string | null;
  last_page: string | null;
  pubmed_id: string | null;              // a digit string, the form PubMed tools take (ChEMBL ships an integer)
  doi: string | null;                    // deposited datasets carry ChEMBL-minted 10.6019/ DOIs
  patent_id: string | null;              // "US-8470888-B2"
}
```

**One parent rule, derived where the molecule record is normalized.** `parent_chembl_id` is
`molecule_hierarchy.parent_chembl_id`, or the record's own `molecule_chembl_id` when ChEMBL records no
hierarchy — it is then its family's parent (rapacuronium `CHEMBL1201352` records none, and its one
mechanism sits on another form filed under it). `active_chembl_id` is never followed: a prodrug's active
metabolite is a different molecule. Every endpoint behind `chembl_search_molecules` and
`chembl://molecule` carries `molecule_hierarchy`, so every row names its parent, and both family reads —
`chembl_get_drug_info` and `chembl_get_bioactivities` under `include_alternate_forms` — take the parent
from the same normalized record. The family can hold isotope-labelled and deuterated analogs as well as
salts (sorafenib's holds donafenib, `CHEMBL4297490`), hence "alternate forms".

**Drug info keys every list off the molecule record, never the caller's string.** ChEMBL often records a
drug's mechanisms and approved indications on a salt (erlotinib `CHEMBL553` holds none of its own; its
EGFR mechanism sits on the hydrochloride `CHEMBL1079742`), so `getDrugInfo` fetches `/molecule/{id}`
first, then requests `/mechanism`, `/drug_indication`, `/drug_warning`, and the family's own `/molecule`
flags (`molecule_hierarchy__parent_chembl_id`) concurrently by `parent_molecule_chembl_id` — a
salt's ID passed there matches nothing — under the call's one deadline. The lists in `sections` are
read in full; each list left out is counted with a one-row request on the same resource, concurrently.
The flags never come from the warnings list, so they are the same whatever `sections` holds. The family's flags fold
into `withdrawn` and `black_box_warning` (`true` when any form carries one: ChEMBL flags a withdrawal on a parent
while its salt stays unflagged, and a boxed warning on a salt while the parent does not). A flag is
`false` only when every form was read and none carries it; a family read that failed or hit the page cap
leaves it `null` and the notice says so. With `include_family_forms`, the same family read also names each form's ID, name, phase, and approval year (no extra request) and returns them as `family_forms`: the parent first, then ascending ChEMBL ID, with the queried form's own record merged in by ID; a failed read lists the queried form alone with status `failed`. `max_phase` and `first_approval` are the queried form's own
record, never folded: the family holds deuterated and radiolabelled analogs, and its highest phase would
read asandeutertinib (`CHEMBL6068008`, phase 2) as osimertinib's approved drug. A family records an indication once per
form, often at different phases, so rows sharing a (`mesh_id`, `efo_id`) pair merge into one at the
highest phase, listing each form at its own highest phase — the family maximum alone would hand
sorafenib's deuterated analog donafenib (`CHEMBL4297490`, phase 2 for hepatocellular carcinoma) the
tosylate's phase 4. A row with neither ID has nothing to match on and stays its own.
`indication_phase_min` applies to upstream `max_phase_for_ind` before the merge. Only selected rows
contribute forms, phases, and citations. The molecule lookup costs one round trip before the
lists start. A caller cancellation
while the lists are in flight fails the call as the cancellation, never as two failed lists.

**Mechanism detail and citations.** Read `variant_sequence` on the family mechanism request and keep
mutation and accession independently. Omit the sequence itself. Preserve direct interaction as true,
false or unknown and the three nullable comments. With `include_refs: false`, omit `mechanism_refs`,
`indication_refs` and `warning_refs` upstream. Return empty `refs`, mark `refs_omitted: true`,
add the retrieval hint and skip citation bullets. The default includes distinct reference triples
across merged indication rows.

**The three secondary lists carry their own retrieval state.** `mechanisms`, `indications`, and `warnings` are
fetched independently of the molecule record, so an empty array has three possible causes an agent must
be able to tell apart: ChEMBL records none (`complete`), the single-request page cap bounded the list
(`truncated`: the family's `page_meta.total_count` exceeds the rows fetched), or the fetch failed
(`failed`, count `null` — unknown, never `0`, the same fidelity rule the numeric coercion follows).
A full list read requires an array and a safe integer total at least as large as the array. Only
a nonempty page shorter than the request limit may supply its own count when `page_meta` is
entirely absent. Count-only reads always require a valid total. An unusable page or count fails
that section with a null count.
`*_failure` says why a list failed: `timeout` when the request ran out of time (a sanitized `Timeout`:
the attempt's own timeout, or the call's budget spent before, during, or between attempts), else
`upstream_error` — so a list that ran out of time is never worded as ChEMBL rejecting it. A
complete list's `*_total_count` is its array length — for indications, the distinct pairs after
deduplication; a truncated one reports the upstream row total, for indications an upper bound on the
distinct pairs. `indications_rows_fetched` carries the rows the page held: each row not fetched adds
at most one indication, so the truncation notice bounds the missing indications by total minus rows
fetched, and marks each shown indication's phase and forms as lower bounds. A list the caller left
out of `sections` is a fourth cause of an empty array: it was counted, not read, so it reports
`truncated` with `*_total_count` the rows ChEMBL records for it (`indications_rows_fetched` 0), or
`complete` at 0 when it records none, and the notice names the list and its count instead of blaming
the page cap. The `content[]`
line of an empty `truncated` list names no cause and defers to the notice: `format()` cannot see
`sections`, and a full read whose total outran an empty page is empty and `truncated` too. Each list is one request at `CHEMBL_MAX_PAGE_SIZE` rather than a page walk: a family's
indication rows run to the low hundreds at the extreme (211 for metformin's, the largest observed), which
one round trip covers, and `page_meta.total_count` rides back so a list that still overflows reports
itself truncated instead of passing itself off as complete.

**Reverse drug discovery matches source records.** `chembl_search_drugs` reads `/mechanism` by
target and `/drug_indication` by exact MeSH or ontology ID, or by a substring union of MeSH headings
and EFO terms. `max_phase_min` filters the mechanism's `max_phase` or the indication's
`max_phase_for_ind`. The separate `molecule_max_phase` comes from batching the returned source forms
through `/molecule` and can differ from either phase. A combined search joins the two filtered sources
by `parent_molecule_chembl_id` while preserving each record's form. It walks bounded mechanism windows
and resumes by source ID, so a window can return an empty page with a continuation. Exact single-route
searches report the upstream evidence-row count. The disease-text union and combined join report
`totalCount: null`. All reads share one deadline, and failure of a required branch fails the call.
`target_chembl_id` and `target_chembl_ids` form one set, repeats dropped, since ChEMBL can file a
protein's mechanism on a complex or family that contains it rather than on its single-protein target.
One distinct ID sends `target_chembl_id`; several send one `target_chembl_id__in`, and a target-only
`totalCount` spans every searched target, as every mechanism names exactly one. The first `ID_LOOKUP_CAP`
(100) distinct IDs are searched and the rest come back in `deferred_target_ids`, since the evidence
partitions by target and a second call returns exactly the remainder. The cursor's query key holds the
lone ID, or `sha256:` of the sorted set, so a reordered set continues the walk and a cursor stays one
size at any count. A disease query in the underscore form Open Targets and OLS use (`PREFIX_digits`,
`MONDO_0004979`) is read as `PREFIX:digits`, the form ChEMBL records in `efo_id`; no MeSH heading or
ontology term holds an underscore, so no title search loses a match to the rewrite. `canonicalDiseaseQuery`
also strips a leading `MESH:` / `MESH_` (any case) when a MeSH ID (`[CD]` + 6 or more digits) follows,
routing it to `mesh_id__iexact`; `MESH:xyz`, which holds no MeSH ID, stays a title search.
`diseaseFilters` folds Unicode punctuation (`normalizeSearchText`, `src/services/chembl/search-text.ts`)
in the title filters only, not on the input, so the cursor key keeps the indication as sent and a cursor
minted from an unnormalized indication still redeems. ChEMBL's `icontains` filters match U+2010–U+2015,
U+2212, U+2018/9, U+201C/D, and `\p{Zs}` exactly, and no stored heading, term, synonym, or name was found
to hold them. An empty page's
notice is the first that holds: a `nextCursor` says to continue; a cursor page that ends the walk says
the search is complete; a target-only search says no mechanism is recorded on the target (or on any of
the targets searched), naming a `max_phase_min` above −1 with the advice to lower it (−1 is the lowest
phase ChEMBL records on either source, so that floor filters nothing and the notice names neither), and
for one target adds the recipe of listing the protein's complexes and families through
`chembl_search_targets` into `target_chembl_ids`; an indication-only miss on an
ontology ID adds that `efo_id` holds IDs from several ontologies (EFO, MONDO, HP, Orphanet), so the
disease should be searched by name, after naming the ID an underscore-form query was read as, since a
name in that form (`covid_19`) is sent as one; any other miss gets the base notice.

**Canvas tables — `bioactivities` and `bioactivities_null_potency`.** When `chembl_get_bioactivities`
spills, the staged table holds flat `Activity` rows (coerced numerics) so SQL aggregates are honest.
Each `potency_view` stages its own table by default, and the two partition the match set exactly — run both
against one `canvas_id` and `UNION ALL` over the pair rebuilds the honest full rowset in SQL, without
ever putting the unrankable rows at the head of a potency-ranked stream. A call may instead stage under
`table_name`, so cohorts (JAK1 vs JAK2, wild type vs T790M, IC50 vs Ki) coexist on one canvas for a
`JOIN` in `chembl_dataframe_query`; a name already on the canvas (another cohort's, or the other view's
default) is replaced by the same atomic swap. Both tables carry the same
schema: the spill registers every field the handler yields — all **27 columns** available for SQL:
`activity_id`, `molecule_chembl_id`, `molecule_pref_name`, `parent_molecule_chembl_id`,
`target_chembl_id`, `target_pref_name`, `target_organism`, `assay_chembl_id`, `assay_type`,
`assay_description`, `bao_label`, `standard_type`, `standard_relation`, `standard_value` (DOUBLE),
`standard_units`, `pchembl_value` (DOUBLE), the raw upstream `type`, `value`, `units`, `relation`
(carried as-is, uncoerced strings), `activity_comment`, `data_validity_comment`,
`potential_duplicate` (BOOLEAN), `assay_variant_mutation`, `assay_variant_accession`,
`document_chembl_id`, and `document_year` (INTEGER). `activity_id` is BIGINT, the annotated columns carry the types shown, and every other column is VARCHAR.
Aggregate signal (median potency, distinct-compound count) MUST be computed in SQL over the full
table, never over the inline preview — merge a drug with its salts on `parent_molecule_chembl_id`,
count measurements over `WHERE potential_duplicate IS NOT TRUE` (`true` marks a likely repeat citation of an
earlier document's value; the test keeps a row whose flag is null, which `NOT potential_duplicate` drops), and rank on the `standard_*` / `pchembl_value` columns, not the
raw `type`/`value`/`units`/`relation` (those are present for audit but are not normalized for comparison).

## Services

| Service | Responsibility | Key methods |
|---|---|---|
| `ChemblService` (`src/services/chembl/chembl-service.ts`) | The single upstream client. Wraps `https://www.ebi.ac.uk/chembl/api/data/`; builds Django-style filtered URLs, fetches `.json`, walks a bioactivity view by offset, asking every activity page (inline, cursor, and spill alike) for only the 27 raw fields the per-measurement output reads (`only=`, from one field list the raw type and the normalizer are checked against — ChEMBL drops an unknown name with HTTP 200, so a missing one would read as a silent `null`; a page is about half the bytes of the 47-field default; the count request is the one activity request that selects `activity_id` alone, `only=activity_id`), **coerces string numerics → number/null at the boundary**, flattens nested structures (`molecule_structures`, `molecule_properties`, `target_components`) into the flat domain types above. Each method wraps its full fetch+parse in `withRetry` under one call deadline (`CallDeadline`), started at entry or passed in by a caller chaining methods; one `createPacer({ maxConcurrent })` per service caps the spill-page requests in flight across all calls. | `searchMolecules(opts)`, `structureSearch(opts)`, `countActivities(opts, deadline?, signal?)`, `streamActivities(opts, …)` (the sequential inline page walk) and `spillActivities(opts, walk)` (the concurrent, offset-ordered spill walk for spillover), each taking an optional cancel `signal` (`walk.signal` on the spill), `searchTargets(opts)`, `getMolecule(id)`, `getMechanisms(parentId)`, `getIndications(parentId)`, `getWarnings(parentId)`, `getDrugInfo(molId)`, `searchMetabolism(opts)`, `getStructuralAlerts(opts)`, `getMolecules(ids)`, `getAssays(ids)`, `getDocuments(ids)` — the last three share one batch lookup: the first 100 distinct IDs in one `<entity>.json?<entity>_chembl_id__in=…&limit=<count>` request (ChEMBL's default page is 20 rows; each names `only=` its entity's top-level fields, a molecule's seven in `MOLECULE_FIELDS`: `max_phase`, `molecule_chembl_id`, `molecule_hierarchy`, `molecule_properties`, `molecule_structures`, `molecule_type`, `pref_name`, with no similarity, flags, or approval year), records returned in request order, the IDs it dropped from a 200 as `notFoundIds`, the rest as `deferredIds`. Every list and search request routes its failure through `listRouteFailure`: those routes answer no match with an empty 200, so a 404 is the route itself gone and surfaces as `upstream_unavailable`, never `not_found`, and a tool that reads only such routes declares no `not_found` error. By-resource lookups (`/molecule/{id}`, `/target/{id}`) keep `not_found` for a real miss |
| `canvas-accessor` (`src/services/canvas-accessor.ts`) | Module-level holder for the optional `DataCanvas` wired in `createApp({ setup })`. `getCanvas()` returns `undefined` when canvas is disabled. | `setCanvas(core.canvas)`, `getCanvas()` |

`chembl_get_bioactivities` uses `spillover({ canvas, source: chembl.spillActivities(...), previewChars, tableName: <the call's table, or its staging table>, schema: ACTIVITY_CANVAS_SCHEMA, caps: { maxRows: CHEMBL_MAX_SPILL_ROWS }, signal })`
(with `previewChars = max(50_000, limit * 900)`: real rows serialize to 770–975 characters on
average, so the fit-vs-spill line sits at about `limit` average rows and a view much larger than
`limit` spills) — preview rows inline, the selected `potency_view`
staged as its own table (the view's default name, or the caller's `table_name`). The walk fetches the first page alone (it carries the view total), then
every remaining offset below the view total and `CHEMBL_MAX_SPILL_ROWS` through an ordered window of
`CHEMBL_MAX_CONCURRENT_PAGES` pending pages, yielding rows in offset order whatever order the pages
land in; each page request queues on the service's pacer inside its retry. The first page failure
abandons the walk's other pages. One `CHEMBL_SPILL_DEADLINE_MS` deadline covers the count and the walk:
at expiry the contiguous prefix stages with `truncated_by: 'time_budget'`, and with nothing fetched the
call fails as `upstream_timeout`. A page whose retries `withRetry` stops short of an exponential backoff
the budget cannot hold counts as expiry too: it fails while the deadline still has time left, and its sanitized
`upstream_timeout` carries `retry_deadline_exceeded` on `cause`. No page starts unless more of the
budget is left than the latest page to land took, timed by the request that answered it (queueing
included, failed attempts and their backoff not): once the budget would not hold another page, the walk ends after the
pages in flight and the prefix stages the same way, before the deadline expires. `spillover()` closes
its source on early return and failure, releasing pages still in flight. `previewChars` is a character budget on the drain buffer, so the
handler keeps the walk's first `limit` rows as they pass to `spillover()` and returns those, a full
`limit` on a spill however few rows the buffer held (see *Output Design Notes*). Without a
`canvas_id`, `spillover()` calls a canvas factory only after the view overflows the preview.
A first fit with a nonblank `table_name` acquires a canvas after the count and walk succeed.
Register all bounded rows under the declared schema, including an empty table on zero matches.
A failed registration releases the new canvas before the error propagates. If the tenant cap
prevents acquisition, the tool preserves the retryable refusal with its counts instead of
returning a partial preview.
A supplied `canvas_id` is acquired up front and re-staged on every non-cursor call. A spill goes
through `spillover()` under a per-call staging table (`_staging_<12 hex>`, derived from nothing the
caller chose, so any valid 63-character `table_name` fits). The walk runs outside the table's
write queue. Once the spill succeeds (a deadline-cut prefix included), the handler takes its
turn, drops the call's table, copies the
staging table in with `query('SELECT * FROM <staging>', { registerAs, preview: 0 })`, and drops the
staging table. `registerAs` refuses a name that exists (`register_as_clash`) rather than replacing
it, so the swap is drop-then-copy; it takes no signal, so a cancellation cannot land inside it, and
one already observed when it would begin drops the staging table and leaves the earlier table. A
failed registration rolls back its staging table. An inline
fit (zero rows included) is registered under the call's name with the declared schema, capped at
`CHEMBL_MAX_SPILL_ROWS`; one whose call was cancelled by the time it would write leaves the earlier
table. Every write onto a supplied canvas's table of that name, swap or re-stage, waits for the one before it,
so two calls on one name that finish together both land, the later one last; a failed write hands the
turn on. A minted canvas has no earlier table and spills straight to the call's name. A call always ends up under one table name (its `table_name`, else its view's default), so a second query under the
**same** name **replaces (overwrites)** its prior rows rather than appending to them, while every other
table on the canvas is left intact. `chembl_get_drug_info` fetches `getMoleculeApproval` first (its
failure fails the call), then composes `getMechanisms`, `getIndications`, `getWarnings`, and the family's
flags on the record's parent concurrently with `Promise.allSettled`, so one secondary list
failing degrades that list rather than tanking the call (a list left out of `sections` is counted in
place of the full read) — but
it degrades to `status: 'failed'` with a `null` count, never to a bare empty array that would read as
"ChEMBL records none". `getMechanisms` / `getIndications` / `getWarnings` return `ListPage<T>` (items, upstream rows
fetched, upstream `total_count`), which is what lets the composer classify each list `complete` /
`truncated` / `failed` even after deduplication leaves fewer items than rows. `chembl_search_targets` validates at least one of `query`,
`accession`, or `gene_symbol` is non-empty at the handler level — Zod marks all three optional for
form-client compatibility, but the handler throws `missing_input` when all are absent/blank.

**Target name walks merge two ordered pages.** A new free-text query reads ChEMBL's preferred-name
and component-synonym lists ordered by `target_chembl_id`. It consumes both branch positions when a
target appears in both lists. A separate intersection count gives the exact distinct total as the
two list counts minus their overlap. A versioned cursor carries the consumed positions so the next
page can use a different limit. Exact target IDs and standalone identifier filters keep their
single-list routes. An explicit `gene_symbol` matches an entire component synonym and limits any
accompanying text query to the preferred name. Legacy cursors keep their original single-list walk.

The first name page gives its two secondary requests at most eight seconds within the call's
deadline, without retries. If a secondary upstream read fails and the preferred-name read succeeds,
the response can disclose a preferred-only count and continue in that mode. Omit the cursor to
retry the merged search. An error during an established merged walk fails the page so its ordering
and total do not silently change.

**Metabolism.** `metabolism.ts` reads `/metabolism` by exact product and target, case-insensitive
enzyme substring and case-insensitive whole organism. A molecule adds ordered drug and substrate
reads plus an intersection count. Merge by `met_id`, consuming ties together. Sum both totals
minus their intersection. The cursor binds normalized filters, consumed offsets and last ID while
allowing a new limit. Keep drug, substrate and product IDs, substrate and product names, enzyme
and target, organism, conversion, comment, pathway ID and key, and every citation in `refs`.
Several records can share a `pathway_id`.

ChEMBL ignores the parent filter on this route. For `include_alternate_forms`, enumerate the
resolved parent’s forms, including parent and input ID, for both role filters. If the input molecule
is unknown, search its exact ID with a notice. A failed family read fails the call.

**Structural alerts.** `structural-alerts.ts` verifies the first 100 distinct IDs against `/molecule`
before walking `/compound_structural_alert` by ascending `cpd_str_alert_id`. Filter on
`alert__alert_set__set_name__iexact` when requested. Read set name and priority from `alert.alert_set`.
Keep known forms in request order even with zero matching assignments. An empty list establishes
neither screening coverage nor safety. Separate missing IDs from deferred ones.

Both tools share `record-pages.ts`. Require complete pages with valid totals and matching offsets
when supplied. Incomplete reads fail as `upstream_unavailable` under the call’s single deadline.

No `MirrorService` and no second upstream — ChEMBL is the only source, so there is no multi-source
fan-out or fallback chain.

## Config

`src/config/server-config.ts` — lazy `parseEnvConfig` over a Zod schema, env-var names mapped so errors
name the variable, not the path.

| Env var | Field | Required | Default | Purpose |
|---|---|---|---|---|
| `CHEMBL_API_BASE_URL` | `apiBaseUrl` | no | `https://www.ebi.ac.uk/chembl/api/data` | Override the upstream base (private mirror / pinned host). |
| `CHEMBL_REQUEST_TIMEOUT_MS` | `requestTimeoutMs` | no | `30000` | Per-attempt timeout for an upstream request, capped by what is left of the call's deadline (45 s, or `CHEMBL_SPILL_DEADLINE_MS` for a spill). Once the deadline has no room for another full attempt, the request runs to it, and a second goes out beside it when this timeout passes. A spill page is cut at it instead, unless it is the first and a page slot is free for that second request. |
| `CHEMBL_MAX_PAGE_SIZE` | `maxPageSize` | no | `1000` | Rows per upstream ChEMBL page. The bioactivity spill walks pages of this size; an inline bioactivity page (canvas off, or a cursor page) requests `min(limit, CHEMBL_MAX_PAGE_SIZE)` rows, since nothing past `limit` would be kept. |
| `CHEMBL_DEFAULT_LIMIT` | `defaultLimit` | no | `25` | Default `limit` applied when callers omit it; keeps preview sizes sane. |
| `CHEMBL_MAX_SPILL_ROWS` | `maxSpillRows` | no | `50000` | Hard ceiling on rows staged to a canvas table, and so on the upstream page walk behind it: no page is requested at or past it (50,000 rows = 50 ChEMBL page fetches at the 1,000-row page cap). Over the cap the response reports `truncated: true`, `truncated_by: 'row_cap'`. Deployment-shaped — a shared hosted instance tightens it, a local stdio session can raise it. |
| `CHEMBL_MAX_CONCURRENT_PAGES` | `maxConcurrentPages` | no | `4` | Spill-page requests in flight at once (1–6), shared by every call on the server through one pacer; each spill keeps at most this many pages pending, so concurrent calls interleave. |
| `CHEMBL_SPILL_DEADLINE_MS` | `spillDeadlineMs` | no | `45000` | Time budget for one spill's count and page walk (10,000–600,000). At expiry the fetched prefix stages with `truncated: true`, `truncated_by: 'time_budget'`; with nothing fetched the call fails as `upstream_timeout`. The default settles under a client's 60 s request timeout; raise it only for a client that waits longer. |
| `CANVAS_PROVIDER_TYPE` | (framework) | no | `duckdb` | DataCanvas provider for the bioactivity spill + SQL path. The framework defaults it to `none`; `src/index.ts` sets `duckdb` once `.env` is loaded. Set to `none` to disable it: `chembl_get_bioactivities` then inlines a preview but never spills, and `chembl_dataframe_*` return a "canvas disabled" error. |
| `CHEMBL_DATAFRAME_DROP_ENABLED` | `dataframeDropEnabled` | no | `false` | Opt-in toggle for the `chembl_dataframe_drop` tool. Off by default — the canvas's sliding TTL already reclaims staged tables, so the explicit drop is unnecessary in the common case. Set `true` only when agents need to free a large staged table early within a long session; the tool is conditionally registered, so it is absent from `tools/list` when this is off. `z.stringbool()` so `=false` actually disables. |

No API key — ChEMBL is keyless, so there is no degraded-without-key mode to document. The capability
gate is `CANVAS_PROVIDER_TYPE`: under `none`, the analytical SQL path is off and the flagship tool
returns the view a page at a time through `cursor` / `nextCursor` (documented in its description and
surfaced via `enrichment`).
`CHEMBL_DATAFRAME_DROP_ENABLED` is the only other toggle — a feature flag for the opt-in drop tool, not
a degraded mode.

`createApp({ instructions })` carries the cross-server chain guidance and the CC BY-SA attribution line
(session-level context, set once rather than repeated across every tool description).

## Implementation Order

Each step is independently buildable + testable.

1. **Config + identity** — `server-config.ts` (Zod schema, env mapping); set `createApp()`
   `name`/`title` to `chembl-mcp-server`, add `instructions` (cross-server chain + attribution), wire
   the `setup(core)` → `setCanvas(core.canvas)` callback. Delete the echo tool/resource/prompt scaffold.
2. **`ChemblService`** — URL builder, `.json` fetch + the offset page walk, the string→number/null
   coercion layer, nested-structure flattening into the flat domain types. Add the canvas-accessor
   module. Unit-test coercion (string "180.16" → 180.16; absent → null) and a sparse-payload case.
3. **`chembl_search_targets`** — needed first; it produces the target IDs the flagship consumes.
   Accession / gene-symbol / name / organism filters; flatten components + gene symbols.
4. **`chembl_search_molecules`** — name/ID/InChIKey search + the three structure modes via
   `search_type`. Coerce + surface `max_phase` on every row.
5. **`chembl_get_bioactivities`** — the flagship. molecule/target/assay/document at-least-one input gate; standard_type /
   pchembl / assay_type / organism / variant filters; `spillover()` to the call's table (the `potency_view`'s default, or `table_name`); inline preview;
   `enrichment` truncation/total + spill notice.
6. **`chembl_dataframe_query` + `chembl_dataframe_describe` + `chembl_dataframe_drop`** — the
   standardized 3-tool canvas surface (query + describe mandatory once step 5 emits a `canvas_id`; drop
   opt-in behind `CHEMBL_DATAFRAME_DROP_ENABLED`, conditionally registered so it is absent from
   `tools/list` when off).
7. **`chembl_get_drug_info`** — the molecule record, then a `Promise.allSettled` compose of the family's mechanisms, indications, warnings, and flags by its parent. With `include_family_forms` the flags read also names each form's ID, name, phase, and approval year and returns them as `family_forms`.
8. **`chembl_get_assay` + `chembl_get_documents`** — one `__in` list request each through the shared
   batch lookup; confidence decode on assays.
9. **Resources (optional)** — `chembl://molecule/{chemblId}`, `chembl://target/{chemblId}` if shipping in v1.
10. **Polish** — `format()` parity per tool, field `.describe()` audit, `devcheck`, field-test the flagship against a real kinase target.

## Workflow Analysis

The cross-tool ID hops are the heart of this server — each is made explicit in schemas (`.describe()`
states which tool emits the ID) so a weaker model chains correctly.

**W1 — Target → potent leads (the flagship path).** "What are the most potent inhibitors of EGFR?"

| # | Call | Why / what it emits |
|---|---|---|
| 1 | `chembl_search_targets({ accession: 'P00533' })` or `({ gene_symbol: 'EGFR', organism: 'Homo sapiens' })` | Resolves the protein → `target_chembl_id` (e.g. `CHEMBL203`). The accession comes from the `uniprot`/`protein` server. |
| 2 | `chembl_get_bioactivities({ target_chembl_id: 'CHEMBL203', standard_type: 'IC50', pchembl_value_min: 7 })` | Bioactivity rows for that target. 10,618 EGFR IC50 rows at pChEMBL ≥ 7 (of 26,600 IC50 measurements, 19,378 of which carry a `pchembl_value`) → **spills**; returns `canvas_id` + `bioactivities` table + inline top-N preview. |
| 3 | `chembl_dataframe_describe({ canvas_id })` then `chembl_dataframe_query({ canvas_id, sql })` | SQL the full set: `SELECT molecule_chembl_id, MEDIAN(pchembl_value) … GROUP BY molecule_chembl_id ORDER BY 2 DESC` — honest aggregate over all rows, not the preview. |

> **Correctness trap surfaced here:** mixing IC50 and Ki is invalid. The `standard_type` filter is
> prominent on `chembl_get_bioactivities` precisely so the agent ranks within one measurement type.

**W2 — Compound → target profile / selectivity.** "What does this compound hit?"

`chembl_search_molecules({ query: 'imatinib' })` → take `molecule_chembl_id` →
`chembl_get_bioactivities({ molecule_chembl_id })` ranked on `pchembl_value`. Same spill+SQL path when
the compound is promiscuous. To judge whether two measurements are comparable, take the
`assay_chembl_id`s from the rows → `chembl_get_assay` for type + confidence (one call for a shortlist).
To cite one, take its `document_chembl_id` → `chembl_get_documents` for the title, PMID, and DOI.

**W3 — Drug pharmacology.** "What is gefitinib for, and how does it work?"

`chembl_search_molecules({ query: 'gefitinib' })` → `molecule_chembl_id` (`CHEMBL939`) →
`chembl_get_drug_info({ molecule_chembl_id: 'CHEMBL939' })` → mechanism (EGFR inhibitor, `INHIBITOR`,
target `CHEMBL203`) + indications (non-small-cell lung carcinoma, max phase 4); `withdrawn` and `warnings`
say whether a phase-4 drug is still on a market. Distinct from
`openfda`'s label/adverse-event view. When the search ranks a salt first (`ERLOTINIB HYDROCHLORIDE`,
`CHEMBL1079742`, ahead of `CHEMBL553`), either ID returns the same family pharmacology, and the row's
`parent_chembl_id` names the parent to pass to `chembl_get_bioactivities` with
`include_alternate_forms` for the family's measurements.

**W4 — Cross-server identity (the payoff, documented in `instructions`).**

- UniProt accession (`uniprot`/`protein`) → `chembl_search_targets` → `chembl_get_bioactivities` — canonical.
- A molecule's `standard_inchi_key` → `pubchem` (`pubchem_search_compounds` by InChIKey) for richer chemistry / safety / interactions.
- A drug that reached approval (`max_phase: 4`, kept after a withdrawal) → `openfda` for the FDA label and real-world adverse events.
- A bioactivity row's `document_chembl_id` → `chembl_get_documents` → its `pubmed_id` → the `pubmed` server for the abstract.

## Design Decisions

- **Structure search consolidated under `chembl_search_molecules` via a `search_type` enum**
  (`name` \| `exact` \| `similarity` \| `substructure`) rather than three tools. ChEMBL exposes them as
  distinct endpoints (`/molecule/search` for name text, `/molecule/{id}` for an exact ChEMBL ID or InChIKey, `/molecule/{smiles}` for exact, `/similarity/{smiles}/{threshold}` for similarity, `/substructure/{smiles}` for substructure); the handler routes by `search_type`. Default is `name`. `structure` (SMILES string) is required for `exact`/`similarity`/`substructure`; `query` is required for `name`. `similarity_threshold` is an integer 40–100 (ChEMBL rejects values below 40); default 70, read only by `similarity` — a value other than the default on any other `search_type` is named as ignored in the notice, as are `query` on a structure search and `structure` on a name search. `max_phase_min` applies to every `search_type`: name and similarity searches filter upstream (`max_phase__gte`), a substructure search does too but over only its first 30,000 hits (so the call also reads the unfiltered total and flags a lower bound as `totalCountCapped`), and the exact lookup and the ChEMBL-ID / InChIKey lookup each return one record, so the filter is applied to it in the service (`passesMaxPhaseMin`). `/molecule/{smiles}` matches ChEMBL's canonical SMILES, and its one empty 404 covers three causes (a structure ChEMBL does not hold, a SMILES it cannot read, a held compound written another way), so a miss is an empty page carrying `exactStructureMiss`, never `not_found`. One `/molecule.json?molecule_structures__canonical_smiles__flexmatch=…` request tells the causes apart, and the notice words each: the IDs held with the same connectivity (`same_connectivity`), none (`not_held`, which the other keto or enol tautomer of a held compound reads as too, its InChIKey being different), no rows for a SMILES of several components (`multi_component`), an HTTP 400 naming an InChIKey failure (`no_inchi_key`), or a lookup that did not complete (`unresolved`). ChEMBL compares the query's InChIKey connectivity with each compound's parent, so a salt filed under its parent never matches as a whole, and no rows for one proves nothing; it sends the same 400 for an unreadable SMILES and for a valid one with no InChI (`*CC(=O)O`), so that 400 is never `invalid_structure`. `max_phase_min` on a miss draws no retry advice, since it filters a hit alone ("…so `max_phase_min=N` had nothing to filter"), and the notice says it was not applied to the matches it names; a filtered exact hit keeps its own notice. Keeps the discovery surface one tool. Handler validates at least one of `query`/`structure`/`molecule_chembl_ids` is present and that `structure` accompanies structure-mode `search_type` values — throws `missing_input` otherwise.
- **`chembl_get_bioactivities` is one bidirectional tool, not `get_compound_activities` +
  `get_target_activities`.** The molecule↔target bridge is symmetric and shares all filters; an
  at-least-one input gate accepts molecule, target, assay and document IDs in any combination.
  The handler returns `missing_filter` for an empty scope. ChEMBL ANDs every supplied predicate in count, spill and cursor queries.
  `activityFilterParams` applies the same predicates to the spelling check and both views.
  `exclude_duplicates: true` requires `potential_duplicate=0`, excluding null flags too.
  `data_validity` maps `with_comment` / `without_comment` to `data_validity_comment__isnull`
  false / true. A comment can mean `Manually validated`. Match trimmed `standard_relation`
  exactly after mapping `≤` / `≥` to `<=` / `>=`. Apply inclusive `document_year_min` and
  `document_year_max` (1900–2100) and echo normalized filters in `appliedFilters` and its trailer.
- **Input normalization.** `normalizeSearchText` folds Unicode dashes, curly quotes and space separators
  in disease titles, target text queries, gene symbols, organisms, target types, enzyme names and
  activity variants. Fold before wild-type recognition and mutation separator cleanup. IDs, accessions,
  SMILES, cursors and `standard_type` skip this fold. See `src/services/chembl/search-text.ts` and
  `src/mcp-server/input-normalization.ts`. ChEMBL's
  by-resource lookups (`/molecule/chembl941`) match a ChEMBL ID in any case, but every list filter
  matches exactly, so a lowercase ID or code would return an empty success. Each input schema
  parses a value to the form ChEMBL records before the handler sees it: ChEMBL IDs trimmed and
  uppercased, a blank optional value read as unset (`canvas_id` and `potency_view` included, the
  latter as its default); `accession` and `target_type` uppercased (every
  live accession and all target types are uppercase; ChEMBL answers `target_type__iexact` with HTTP
  500); `assay_type` mapped from a code or ChEMBL's name for it (`binding`, `ADMET`, `Unclassified`, …)
  to `B` / `F` / `A` / `T` / `P` / `U`. JSON Schema `pattern` takes no flags, so each advertised pattern
  spells the case and whitespace variants out (`^\s*[Cc][Hh][Ee][Mm][Bb][Ll]\d+\s*$`, the linear
  `^\s*(?:…\s*)?$` form on optional fields), and a schema-validating client refuses none of the forms the
  server maps. `standard_type` stays exact — ChEMBL holds distinct types that differ only by case
  (`Kd`/`KD`, `Inhibition`/`INHIBITION`, `Activity`/`activity`) — and on a zero-row result one
  `standard_type__iexact` request (`limit: 1`, no retry, on a 5 s budget of its own capped by what the
  call's deadline has left) names a recorded case variant in the notice; its failure or timeout leaves
  the plain zero-hit notice. `limit` above a tool's cap (100 for each search tool and 1,000 for
  bioactivities) is served at the cap with a notice, up to a schema ceiling of 10,000.
  A lowercase ChEMBL ID stays on the molecule name-search path, with or without `max_phase_min`. A
  canonical ChEMBL ID and a standard InChIKey in any case take the exact lookup path, with or without
  `max_phase_min`. Gene symbols, organisms and variants match case-insensitively.
- **Molecule references stay open where the molecule record resolves them.** `chembl_get_drug_info`'s
  `molecule_chembl_id`, and `chembl_get_bioactivities`'s under `include_alternate_forms`, go to
  `/molecule/{ref}`, which answers a ChEMBL ID in any case, an uppercase InChIKey, and a SMILES
  (`CC(=O)Oc1ccccc1C(=O)O` → `CHEMBL25`). Their schemas carry no ID pattern, so no call that resolves
  today is refused: a ChEMBL ID or InChIKey in any case is uppercased, and anything else passes trimmed,
  its case intact. Only the exact `molecule_chembl_id` filter (without `include_alternate_forms`) gates
  on the ChEMBL ID shape, as `not_a_chembl_id`, since nothing else can match it.
- **DataCanvas spill — bioactivities only.** It clears both gates: the data is *analytical* (agents run
  `GROUP BY` / `MEDIAN` over potency across thousands of rows) and *too big to inline* (a single target
  = thousands of measurements). Search/target/drug/assay results are discovery or single-record — they
  inline, no canvas. This is why only `chembl_get_bioactivities` emits a `canvas_id`.
- **The three `dataframe_*` tools are the standardized canvas surface, not scope creep.** The framework's
  DataCanvas contract defines a three-tool standard wherever a tool emits a `canvas_id`:
  `chembl_dataframe_query` (mandatory — a token with no query tool is dead output),
  `chembl_dataframe_describe` (required alongside it so the agent learns table/column names before
  writing SQL), and `chembl_dataframe_drop` (the **opt-in** third — drops a named staged table by name).
  Drop is **off by default** (`CHEMBL_DATAFRAME_DROP_ENABLED=false`) and **conditionally registered** —
  absent from `tools/list` when off — because the canvas already self-cleans: no staged table is
  registered with a TTL of its own, so each lives exactly as long as its canvas, which expires on its
  sliding TTL (`CANVAS_TTL_MS`, 24 h) or its absolute cap (`CANVAS_ABSOLUTE_CAP_MS`, 7 days).
  On unauthenticated HTTP a full pool can reclaim the least recently used canvas after 10 idle minutes. An
  explicit drop only earns its place when an agent wants to reclaim a large table early inside a long
  session. `idea.md` already names `chembl_dataframe_query` (Design Notes). These
  three are the only canvas additions beyond the 5-tool sketch (`chembl_get_documents` is the sixth data tool), and the drop tool keeps the `canvas_id` +
  `table_name` model unchanged — it operates on the same primitive, adding no new architecture.
- **Standardize, carry raw alongside.** Surface ChEMBL's `standard_*` + `pchembl_value` as the primary
  fields; carry the original `type`/`value`/`units` too. Rank on `pchembl_value`.
- **Numerics coerced to `number | null` at the service boundary.** ChEMBL returns numbers as JSON
  strings (`"180.16"`, `"5.90"`, `max_phase: "4.0"`). Coercing once in the service means schemas/output
  are clean numbers; a missing/non-numeric value becomes `null` (never `0`) — a potency the agent must
  see as absent, not zero. Honors the scientific-data fidelity rule.
- **`max_phase` on every molecule row.** The cheap druggability signal — lets the agent tell a drug that
  reached approval (phase 4, kept after a withdrawal: `chembl_get_drug_info`'s `withdrawn` and `warnings` say whether it is
  on a market) from a research compound (null; ChEMBL records no phase 0) without a follow-up call. `max_phase_min` is an
  optional search filter for the same reason.
- **No auth, no scopes.** Public keyless data over stdio; `MCP_AUTH_MODE=none`. Adding scopes would be
  ceremony with no security value.
- **Gene symbols and component synonyms.** Output `gene_symbols[]` flattens component synonyms
  with `syn_type` starting with `GENE_SYMBOL`. The `gene_symbol` filter accepts any exact
  component synonym, including aliases outside those output categories.
- **Resources optional, prompts none.** Tool-only clients can do everything; the molecule/target
  resources are pure convenience and the workflows are short chains, not template-worthy prompts.

## Error Contract

Most tools are simple reads — `sanitizeUpstreamError` maps an upstream failure by code (404 → `NotFound`
`not_found`, 429 → `RateLimited` `rate_limited`, timeout → `Timeout` `upstream_timeout`, rejected params →
`ValidationError` `invalid_query`, 5xx/network → `ServiceUnavailable` `upstream_unavailable`), and every
upstream tool and resource declares `rate_limited`, and `not_found` where a miss is an error, with
`thrownBy: 'service'`. A by-resource lookup (`/molecule/{id}`, `/target/{id}`) answers a real miss with a 404,
so a tool or resource that reads one keeps `not_found`. A list or search route answers no match with an
empty 200, so a 404 from one means the route itself is gone: it surfaces as `upstream_unavailable`
(`listRouteFailure`), never `not_found`, whose recovery would send the caller back to the same search, and
the tools that only read such routes declare no `not_found`. A miss on those is a result: an ID in
`not_found_ids` (`chembl_get_assay`, `chembl_get_documents`, `chembl_search_molecules` by ID list, `chembl_get_structural_alerts`) or an empty page (the search tools). The
same holds for the `/activity` count, inline and cursor pages, and spill pages, so
`chembl_get_bioactivities` keeps `not_found` only for the `/molecule/{id}` lookup that
`include_alternate_forms` makes. A list read that degrades instead of failing (`chembl_get_drug_info`'s
lists and family flags, the best-effort `standard_type` case-variant lookup, the lookup that explains an exact
structure miss) settles as `failed` / `upstream_error`, as no variant, or as `unresolved`, and logs a 404 as
`upstream_unavailable` too. One 500 is the caller's input, not an outage: `/similarity` and `/substructure`
answer a query SMILES they cannot parse with HTTP 500 and a JSON `error_message` naming the query
molecule (`Problem standardizing the query molecule`, `SanitizeMol(NoneType)`). On those two routes
only, a 500 whose captured body carries either marker is excluded from `withRetry`'s transient set (one
upstream attempt) and maps to `ValidationError` `invalid_structure`; the overloaded front end's HTML
500 page carries neither, so it keeps the retries and `upstream_unavailable`. These tools also declare a
domain failure:

| Tool | `reason` | code | When | Recovery |
|---|---|---|---|---|
| `chembl_get_bioactivities` | `missing_filter` | `InvalidParams` | No molecule, target, assay or document scope supplied. | Supply one or more ChEMBL scope IDs. |
| `chembl_get_bioactivities` | `not_a_chembl_id` | `InvalidParams` | `molecule_chembl_id` is not a ChEMBL ID and `include_alternate_forms` is off, so the exact filter could match no measurement. | Find the compound with `chembl_search_molecules` and pass the `molecule_chembl_id` it returns. |
| `chembl_get_bioactivities` | `alternate_forms_without_molecule` | `InvalidParams` | `include_alternate_forms` set without `molecule_chembl_id`, so there was no molecule whose family to read. | Supply `molecule_chembl_id` (from `chembl_search_molecules`) alongside `include_alternate_forms`, or drop the flag to query the target alone. |
| `chembl_get_bioactivities` | `contradictory_potency_filter` | `InvalidParams` | `pchembl_value_min` supplied alongside `potency_view: 'null_potency'`, whose rows have no `pchembl_value` to compare against. | Drop `pchembl_value_min` to browse the null-potency measurements, or leave `potency_view` at `potency_ranked` to apply the floor. |
| `chembl_get_bioactivities` | `invalid_year_range` | `InvalidParams` | Minimum year exceeds maximum, checked before family resolution. | Use equal or ascending years or omit one bound. |
| `chembl_search_metabolism` | `missing_filter` | `InvalidParams` | No search filter supplied. | Supply a molecule, product, target, enzyme name or organism. |
| `chembl_search_metabolism` | `invalid_cursor` | `InvalidParams` | Invalid position or mismatched search. | Repeat the original filters or start over. |
| `chembl_get_bioactivities` | `canvas_capacity_exhausted` | `RateLimited` (retryable) | A spill or explicit name needs a fresh canvas at the tenant cap. `data` carries `cap` and `activeCount`. | Reuse a canvas, omit the name and narrow to an inline fit, or wait for expiry. |
| `chembl_get_bioactivities` | `identifier_shape` | `ValidationError` | `table_name`, trimmed and lowercased, is not 1–63 letters, digits, or underscores starting with a letter or underscore. Raised before any upstream request, and never on a `cursor` call. | Pass a name such as `jak1_ic50`, or omit it. |
| `chembl_get_bioactivities` | `identifier_reserved` | `ValidationError` | `table_name` is a reserved SQL keyword. Raised before any upstream request, and never on a `cursor` call. | Prefix it (`jak1_select`) or omit it. |
| `chembl_search_molecules` | `missing_input` | `InvalidParams` | None of `query`, `structure`, or `molecule_chembl_ids` supplied, or the `search_type` lacks the one it needs (`query` for `name`, `structure` for a structure mode). | Supply `query` for name/ID/InChIKey search, `structure` (SMILES) with an appropriate `search_type` for structure search, or `molecule_chembl_ids` to read known molecule IDs. |
| `chembl_search_molecules` | `conflicting_inputs` | `InvalidParams` | `molecule_chembl_ids` supplied with `query` or `structure`. | Send `molecule_chembl_ids` alone, or drop it to search by `query` or `structure`. |
| `chembl_search_molecules` | `invalid_structure` (service) | `ValidationError` | ChEMBL could not parse the SMILES of a `similarity` or `substructure` search (HTTP 500 naming the query molecule). Failed on the first attempt. | Check the SMILES for an atom over its valence (a carbon with five bonds), an unclosed ring-closure digit or parenthesis, or an aromatic ring that cannot be kekulized, then retry. |
| `chembl_search_targets` | `missing_input` | `InvalidParams` | None of `query`, `accession`, or `gene_symbol` supplied. | Supply at least one: `accession` (UniProt, e.g. `P00533`), `gene_symbol` (e.g. `EGFR`), or `query` (free-text name or ChEMBL target ID). |
| `chembl_search_drugs` | `missing_filter` / `invalid_cursor` | `InvalidParams` | Empty target and indication, or an invalid continuation. | Supply `target_chembl_id` or `target_chembl_ids` from `chembl_search_targets`, or a disease term or ID in `indication`. Continue with the issued cursor and the same filters. |
| `chembl_dataframe_query` / `chembl_dataframe_describe` / `chembl_dataframe_drop` | `canvas_disabled` | `InvalidParams` | The server runs with the canvas off (`CANVAS_PROVIDER_TYPE=none`), so no canvas exists. (`chembl_dataframe_drop` reaches this only when registered, i.e. `CHEMBL_DATAFRAME_DROP_ENABLED=true` but canvas is still off.) | The SQL path is off on this server; read the inline rows from `chembl_get_bioactivities` and page with its `nextCursor` (for `chembl_dataframe_drop`: the canvas is off, so no table was ever staged and there is nothing to drop). |
| `chembl_dataframe_drop` | `canvas_not_found` | `NotFound` | The `canvas_id` is unknown or its canvas expired, taking its tables with it. | Nothing is left to drop; check the `canvas_id` was copied exactly if the canvas should still be live. |
| `chembl_dataframe_drop` | `identifier_reserved` | `ValidationError` | `table_name` is a reserved SQL keyword, which no staged table can carry. | Nothing by that name exists to drop; list the staged tables with `chembl_dataframe_describe`. |

A malformed `cursor` on `chembl_search_drugs`, `chembl_get_bioactivities`, `chembl_search_molecules`, or
`chembl_search_targets` fails as `InvalidParams` with `data.reason: 'invalid_cursor'`, raised by the
framework's `decodeCursor` before any upstream request — ChEMBL answers an offset it cannot read with
HTTP 200 and some other page, so a forwarded bad cursor would return rows labelled as a different page. The
framework's recovery hint (omit `cursor`, or pass the previous `nextCursor` unchanged) fits, so no tool
redeclares the reason.

Canvas failures — an unknown or expired `canvas_id`, a missing table, invalid SQL, a rejected table
name — are raised by the DataCanvas primitive with a structured `data.reason` (`canvas_not_found`,
`missing_table`, `invalid_sql`, `non_select_statement`, `identifier_shape`, …) and usually a recovery
hint set at the throw site. A tool's declared recovery overrides a framework default, while
a failure-specific hint still wins. `chembl_dataframe_drop` re-raises `canvas_not_found` and
`identifier_reserved` with messages specific to dropping a table and keeps the original on
`cause`. `chembl_get_bioactivities` checks its own `table_name` with the canvas's
`assertValidIdentifier` before any upstream request and raises `identifier_shape` / `identifier_reserved`
under its own contract, since the framework's error carries the offending value, which a caller can make
80,000 characters long. Its `canvas_capacity_exhausted` hint explains how to avoid acquiring a
slot for a small view by leaving `table_name` unset.
`chembl_dataframe_describe` and `chembl_dataframe_query` keep the framework's hints, which fit them.

## Output Design Notes

- **Spill envelope.** `chembl_get_bioactivities` returns `{ activities: <preview>, totalCount,
  potency_view, spilled, canvas_id, table_name, staged_row_count, truncated, truncated_by,
  canvasDisabled, nextCursor? }`.
  `totalCount` is the honest full match count spanning both potency views, sourced from a separate
  `limit:1` count request that does NOT apply the `pchembl_value__isnull` filter the stream uses. It
  selects `activity_id` alone and runs beside page 0, not before it: the walk's first row is held until
  it answers; a zero count cancels page 0; a failed count fails the call and cancels the walk; a failed
  page 0 cancels the count. With `pchembl_value_min` no count is sent: a floor excludes every null
  `pchembl_value`, so `totalCount` is the view's `page_meta.total_count`. Missing or invalid totals on count or activity page reads fail as `upstream_unavailable`. The
  preview/canvas holds only the selected `potency_view`, echoed back on the output so the agent knows
  which half it has and can re-call for the other. `canvasDisabled` is `true` when
  the server runs with `CANVAS_PROVIDER_TYPE=none` (so no spill is possible and the inline rows are one
  page of the view, not the full set; `nextCursor` continues it). Surface the spill + the `standard_type`/filters-as-parsed via
  `ctx.enrich(...)` so both client surfaces (Claude Code `structuredContent`, Claude Desktop
  `content[]`) see them.
- **`limit` bounds the inline rows on all three branches.** Spilled, fit inline, or canvas disabled,
  `activities` never exceeds `limit` — that is the field's advertised contract ("Maximum rows in the
  inline preview"). `spillover()` sizes its buffer by `previewChars`, a character budget whose 50,000
  floor holds ~55–70 average rows no matter how small `limit` is, so bounding the rows by shrinking that budget is
  not an option: the budget is what decides fit-vs-spill and feeds the overflow sentinel. The handler
  therefore returns the walk's first `limit` rows on both canvas branches, kept as they pass to
  `spillover()` rather than read back from its buffer (which can hold fewer than `limit` wide rows),
  and the canvas-disabled drain breaks at `limit`. SQL reaches the rest of a staged view.
  When nothing stages, follow `nextCursor`.
- **Stage on spill or explicit request.** With neither identifier, an inline fit or zero match
  consumes no canvas slot. An explicit `table_name` stages even an empty first view after the
  upstream reads succeed. A failed or cancelled registration releases only a newly minted canvas.
  With a supplied `canvas_id`,
  every non-cursor call re-stages the call's table (its `table_name`, else the selected view's default): an inline fit returns `spilled: false`
  alongside the `canvas_id`, `table_name`, and `staged_row_count` it wrote, and a zero match leaves an
  empty table with the declared schema, so neither `chembl_dataframe_describe` nor a `UNION ALL` of the
  two views can serve an earlier query's rows as current. A spill onto a supplied canvas replaces the
  call's table only once it succeeds, so an upstream failure or a cancellation mid-spill leaves the
  earlier table as it was. Tables under other names are never touched.
- **A cursor page is inline-only.** The canvas-off branch and every cursor page share one path: a
  count request (omitted under `pchembl_value_min`, and otherwise sent with the first page, not before
  it) plus pages of `min(limit, CHEMBL_MAX_PAGE_SIZE)` rows from the decoded offset, on the
  view's total order. With the canvas on, a supplied `cursor` takes that same path — no canvas is
  acquired, a supplied `canvas_id` is left as it was, and the notice says the page was not staged. A
  staged first page never returns a cursor. A fit without either identifier returns `nextCursor` at the
  offset its page ends at whenever rows remain, including a fit the time budget or the row cap cut
  short, and the next page takes the cursor path. `nextCursor` comes from the view's own
  `page_meta.total_count`; it is omitted on the last page and on an empty one, and a cursor past the end
  returns zero rows with a notice that the walk is complete.
- **A capped spill says so.** The spill is bounded by `caps: { maxRows: CHEMBL_MAX_SPILL_ROWS }` and by
  `CHEMBL_SPILL_DEADLINE_MS`; the walk requests no page at or past the cap. `staged_row_count` reports
  the rows actually registered, `truncated` is true exactly when a bound stopped the walk short of the
  view's `page_meta.total_count`, and `truncated_by` names it — `time_budget` when the budget ended the
  walk, `row_cap` when the registered rows reached the cap — so the table is read as a bounded slice,
  not the complete view, and aggregates over it as a sample. A walk that ends on a short page below the
  cap, before that total, names neither and reports `truncated: false`. All three are rendered by `format()` as well as carried in `structuredContent`; a cap
  without that disclosure is the same "capped rows read as complete" trap the canvas-disabled preview
  already avoids. An inline fit the deadline cut short without either identifier stages nothing, so it reports no truncation, but
  its notice names the time budget, and `nextCursor` continues the view from the end of its page.
- **`chembl_dataframe_query` renders every row it returns; the caller's SQL sizes the result.**
  `structuredContent.rows` and the `content[]` table carry the same rows in the same order. The only
  server-side ceiling is the canvas engine's row cap (`CANVAS_DEFAULT_ROW_LIMIT`), disclosed as
  `truncated`, and `format()` states it above the table (never below — a note under a long table is the
  first thing a reader loses). A caller bounds the result with projected columns and a `LIMIT`, and
  pages a truncated result with `ORDER BY` a unique column and `LIMIT`/`OFFSET` written into the query
  in place of any `LIMIT` it has: offsets reach rows past the canvas row cap, so no tool-level
  pagination parameter is needed. No description or note tells the caller to append a `LIMIT`, which
  DuckDB rejects after one already present.
  The gate refuses `json_serialize_plan()` and `json_execute_serialized_sql()`. The table macros
  `histogram()` and `histogram_values()` accept plain identifiers or literal table names such as
  `'bioactivities'` or `'main.bioactivities'`. Use `memory.main.bioactivities` unquoted for a
  catalog-qualified source. Computed names and quoted three-part strings are refused.
  The one-column `histogram` aggregate is unaffected.
- **Capped lists disclose truncation.** Molecule and target searches use
  `ctx.enrich.truncated({ shown, cap, guidance })` + `ctx.enrich.total(totalCount)`
  so the agent never treats a capped page as complete. The framework's default guidance ("Raise the cap or
  narrow with filters.") dead-ends at the maximum `limit` and omits `nextCursor`, so `chembl_search_molecules`
  and `chembl_search_targets` always pass guidance beginning with the clause(s) that apply (clamp, ignored
  input, name-walk) and ending `Showing N of M; pass nextCursor back as cursor for the next page.`
  (molecules appends its ceiling clause after it).
- **`format()` parity.** Each tool's `format()` renders every output field as markdown (bold ChEMBL IDs,
  potency tables) — not just a count — so `content[]`-only clients see the same data as
  `structuredContent` clients.
- **Upstream text renders inert in `content[]`.** ChEMBL's strings are Markdown-active: as of October
  2026, 828 assay descriptions contain `](` (`[125I](R)-DOI` renders as a link), and 761,386 SMILES do
  (`C[C@H](N)…`).
  So every upstream string a `format()` prints passes through the escape in
  `src/mcp-server/markdown-text.ts`, and a CommonMark parse of the line reads back the field exactly:
  - **Structures** (`canonical_smiles`, `standard_inchi_key` on `chembl_search_molecules`, `smarts` on `chembl_get_structural_alerts`) render as
    code spans from the framework's `markdown().inlineCode()`, which sizes the fence to the value; a
    null one renders `—`.
  - **Everything else** — names, descriptions, comments, types, organisms, units, IDs, and
    `chembl_dataframe_query` cells — takes `mdInline`, a backslash before only the characters that
    would become markup where they would (`*` and backticks anywhere; `_` except between two letters
    or digits, so `MONDO_0005148` stays as written; a tag- or autolink-shaped `<`; an `&` heading a
    character reference; `]` before `(` or `:`; a backslash before what it would escape). A line
    break is written as `&#10;` (`&#13;` for a CR), which a reader decodes back inside the line, so
    no value can start a new block. A value that begins a line — the assay description, a row's
    `standard_type`, a mechanism or MeSH heading after its list marker — takes `mdLineStart`, which
    also escapes a leading `#`, `>`, `-`, `+`, `1.`, `===`, or `~~~` that would open a block there.
  - **Notices and applied filters**, which quote the caller's input, are escaped in the enrichment
    trailer: the framework writes a `notice` as raw Markdown unless the definition renders it, so every
    tool that declares one sets `enrichmentTrailer.notice.render` to `mdNotice`, and the
    `chembl_get_bioactivities` filters trailer takes `mdInline` per value. `mdNotice` escapes the whole
    notice, then keeps a `*`, `_`, or backtick as written when the notice holds only one run of it,
    since a single run pairs with nothing: the `COUNT(*)` of a SQL example and a canvas ID that begins
    with `_` paste from `content[]` as they stand.
  - Escape SQL headers like cells, including pipes next to backslashes and embedded line breaks.
    Render described table names, column names and types literally. Keep bold around table names.
  - `structuredContent` is untouched: the escape runs in `format()` and the enrichment trailer only.
- **Never fabricate.** `format()` and normalization preserve `null` potency/units; a missing
  `standard_value` renders as "—"/"not reported", never `0`.
- **Attribution.** Carry the ChEMBL CC BY-SA attribution in `instructions` (and optionally an
  `enrichment` line) — the practical share-alike obligation.

## Known Limitations

- **Name and substructure searches stop at a ceiling.** `/molecule/search` stops at its 10,000-hit
  Elasticsearch result window and `/substructure` at 30,000 hits; each reports the ceiling as
  `page_meta.total_count` and serves no row at or past it (pyridine `c1ccncc1`: offset 29,999 returns
  one row, 30,000 none). `chembl_search_molecules` passes that total through unchanged, flags it
  `totalCountCapped: true`, and says on every page of the search — the past-the-end cursor included —
  that at least that many compounds match and the rest cannot be paged to; narrowing the query (a
  larger substructure, or a more specific name or `max_phase_min` on a name search) is the way through.
  A true count of exactly the ceiling reads the same, so the wording is "at least". ChEMBL applies
  `max_phase__gte` on `/substructure` to only the first 30,000 hits, so a filtered total can sit below
  the ceiling while hits past it go unexamined; the service reads the route's unfiltered total
  alongside the filtered page, and a structure that reaches the ceiling flags the filtered total
  `totalCountCapped` with a notice that qualifying compounds past those hits are missed. `/similarity`, the exact lookups,
  and `chembl_search_targets`' filtered `/target` list report exact counts when ChEMBL supplies them (`/target` pages past 15,000). When a secondary target-synonym read fails on a new walk, the notice limits the reported total to preferred-name matches. When the preferred-name response itself lacks a count, the notice identifies `totalCount` as the number shown and warns that more matches may exist.
- **Batch lookups cap distinct IDs.** `chembl_search_molecules` (with
  `molecule_chembl_ids`), `chembl_get_assay`, and `chembl_get_documents` look up to 100 distinct IDs per
  call through one `__in` list request, since EBI's front end refuses a request line over 4,094 bytes; IDs
  past the cap come back in `deferred_ids`. `chembl_get_structural_alerts` applies the same ID cap before walking assignments. Target records (`getTarget`) and the molecule resource
  (`getMolecule`) are one call each — their resources take one ID.
- **Activity sets are huge.** A popular target carries 10⁴–10⁵ measurements; with the canvas off
  (`CANVAS_PROVIDER_TYPE=none`, as in the `.mcpb` bundle) the flagship returns them a page at a time (at
  most 1,000 rows a call, through `cursor` / `nextCursor`) and cross-set aggregation is unavailable.
- **The spill is bounded, so the largest sets are sampled.** `CHEMBL_MAX_SPILL_ROWS` (default 50,000)
  caps the staged table and the upstream page walk behind it. Real single-protein targets fit under it
  (EGFR `CHEMBL203` has 21,342 measurements carrying a `pchembl_value`), but ChEMBL's catch-all targets
  do not — `CHEMBL612545` ("Unchecked") alone has 405,219, which uncapped would be 406
  upstream page fetches in one tool call. Over the cap the response reports `truncated: true`; narrowing
  with `standard_type` / `pchembl_value_min` is what brings a view back under it.
- **A large spill can outrun its time budget.** ChEMBL takes 3–9 s of server time per 1,000-row page,
  so even four pages at a time do not fit the 50,000-row cap inside the 45 s `CHEMBL_SPILL_DEADLINE_MS`
  default. Measured on EGFR `CHEMBL203`'s IC50 view (19,378 ranked rows): four pages at a time staged
  17,000 rows in the 45 s budget, one at a time 7,000. A view the budget cuts short stages its fetched
  prefix with `truncated_by: 'time_budget'`; narrowing the filters, or raising the budget for a client
  that waits past 60 s, reaches the rest.
- **A page that fails every retry near the budget's end can fail the spill or truncate it.** When its
  retries run out inside the budget, the call fails as `upstream_unavailable` with nothing staged, as
  any page that fails after its retries does; when the budget stops them first, the fetched prefix
  stages with `truncated_by: 'time_budget'`. The retry ladder's three backoffs total 7.9–13.1 s with
  jitter, so for a page that starts failing that close to the budget's end the jitter decides which: a
  page-two HTTP 500 under a 10 s `CHEMBL_SPILL_DEADLINE_MS` failed the call in 12 of 42 runs. Under the
  45 s default the same holds for a page that starts failing about 35 s into the walk.
- **`pchembl_value` sparsity.** Not every activity row has a derivable `pchembl_value` (non-standard
  types, censored relations). The default `potency_ranked` view excludes them via
  `pchembl_value__isnull=false` on the stream, while the honest `totalCount` (a separate `limit:1` count
  request selecting `activity_id` alone, without the isnull filter, and absent under `pchembl_value_min`)
  counts them. They are retrieved by re-calling with
  `potency_view: 'null_potency'`, which stages them by default as their own `bioactivities_null_potency` table —
  a separate call, not a merged stream, because ChEMBL sorts null-`pchembl_value` rows FIRST under the
  descending `order_by=-pchembl_value` and merging would put them back at the head of the ranked view.
  On these rows potency lives only in the raw `value`/`type`/`relation` fields.
- **Mixed measurement types.** ChEMBL aggregates IC50, Ki, EC50, etc.; comparing across types is a
  scientific error the server can warn about (prominent `standard_type` filter) but not prevent.
- **In-memory canvas.** Spilled tables live in a process-local, tenant-scoped canvas and are dropped on restart (DataCanvas v1) — re-fetch
  is cheap for public data, but a `canvas_id` doesn't survive a server restart.
- **No 3D / conformer data, and no abstracts or full text.** `chembl_get_documents` returns the citation
  fields; the abstract comes from a PubMed or Crossref server through the PMID or DOI.
- **Live-API latency / rate limits.** Unspecified upstream limits; `withRetry`, modest defaults, and the
  shared spill-page pacer mitigate, but a burst of large spills queues behind one in-flight ceiling, so
  each takes longer and the time budget cuts it shorter.
- **One stalled spill can hold every shared page slot.** The honest-count request sits outside the pacer:
  while it is in flight a call holds at most `CHEMBL_MAX_CONCURRENT_PAGES` page requests plus the count's
  one or two (retry or hedge) beside them, and no row stages until the count answers. A spill whose pages hang keeps up to all
  `CHEMBL_MAX_CONCURRENT_PAGES` slots of the server-wide pacer until each hung attempt's
  `CHEMBL_REQUEST_TIMEOUT_MS` timeout or that call's `CHEMBL_SPILL_DEADLINE_MS` deadline, whichever
  comes first. Its first page, whose failure fails the call, can hold two slots to the deadline: one for
  the request still running and one for the second, which goes out only if a slot is free when the timeout
  passes. A slot counts as free when the service's own count of queued and running page requests is below
  `CHEMBL_MAX_CONCURRENT_PAGES`. With none free (always, at `CHEMBL_MAX_CONCURRENT_PAGES=1`) the first page is cut and retried,
  which frees its slot but loses a page ChEMBL takes longer than the timeout over. A concurrent call's
  spill waits behind it and may be cut short by its own budget (`truncated_by: 'time_budget'`) — the
  accepted cost of one in-flight ceiling across calls.

## v1 Scope vs. Deferred

**Ships in v1**

- Nine ChEMBL tools, two read-only DataCanvas tools and opt-in `chembl_dataframe_drop` (see MCP Surface).
- `ChemblService` (single upstream client) + canvas-accessor; DataCanvas spill on the flagship.
- `chembl://molecule/{chemblId}` + `chembl://target/{chemblId}` resources.
- String→number/null numeric coercion; structure search (exact/similarity/substructure) under one tool;
  bidirectional bioactivity; `max_phase` on every molecule row.
- Cross-server chain guidance + CC BY-SA attribution via `createApp({ instructions })`.

**Deferred**

- Prompts (no template-worthy workflow yet).
- A local bulk **MirrorService** index (the corpus is large; revisit if live-API latency bites).
- 3D/conformer structures, abstracts and full text, ATC classification, cell-line/tissue resources.
- Write operations (compound registration/standardization) — out of scope by design; ChEMBL is read-only here.

---

## Decision record (for later sessions)

| Decision | Why |
|---|---|
| Curated searches and a shared canvas | DataCanvas spill on the flagship pulls in the standardized 3-tool canvas surface: `dataframe_query` (contractually required), `dataframe_describe` (required alongside it), and the opt-in `dataframe_drop` (off by default, env-gated, conditionally registered — TTL already handles cleanup). `chembl_dataframe_query` was already named in `idea.md`. `chembl_get_documents` is the ninth: every measurement row cites a `document_chembl_id` to report, and no other tool turns that ID into a paper, so a caller could not name a lead's source. `chembl_search_drugs` reads curated mechanisms and indications in reverse from a target or disease. |
| `chembl_get_documents` returns citation fields only, no abstract | The PMID or DOI reaches the abstract through a PubMed or Crossref server, and carrying it would nearly quadruple the payload of a lookup whose job is to cite. Document and literature endpoints were out of scope when the surface was sketched; the rows' own citation field argued otherwise. |
| `chembl_get_assay` and `chembl_get_documents` look up a list of IDs through one `__in` request, up to 100 distinct | A shortlist of assays or documents is the common call, and one request per ID cost a round trip each. `filter__in` is a list endpoint ChEMBL supports; the cap keeps the request line under EBI's 4,094-byte limit. The IDs past it come back in `deferred_ids` and a miss in `not_found_ids`, so neither is an error. A 404 on the batch request is the endpoint itself gone (`upstream_unavailable`), since a miss is an ID dropped from a 200. |
| Structure search = `search_type` enum on `chembl_search_molecules` | Three ChEMBL endpoints, one agent action ("find molecules") — consolidate, don't fan out. |
| `search_type` defaults to `name` | The most common case is name/ID/InChIKey lookup; callers opt in to structure modes explicitly. |
| `similarity_threshold` typed as integer 40–100 | ChEMBL's `/similarity` endpoint rejects thresholds below 40; exposing the validated range in the schema prevents silent 400 errors from the upstream. |
| ID and code inputs normalized in the schema, with patterns that spell out every variant | ChEMBL's list filters match exactly, so a lowercase ID or code returned an empty success; a pattern stating only the canonical form would have a JSON-Schema-validating client refuse the variants the server maps, since `pattern` takes no flags. |
| `standard_type` stays exact; a zero-row result gets one best-effort case-variant lookup | ChEMBL holds distinct types that differ only by case, so `__iexact` would change answers that are correct as sent. The lookup is one `limit: 1` request with no retry on a 5 s budget of its own, capped by the call's deadline, and its failure leaves the plain notice. The lookup runs after the walk ends, once `totalCount` is known (the count's zero, or under `pchembl_value_min` the view total from page 0), so the zero-row answer is already in hand when it starts and the short budget only bounds how long a hung lookup can hold it back; on the call's full deadline, the 30 s per-attempt timeout would. |
| Over-cap `limit` clamps with a notice instead of rejecting | A read with one obvious reading; a rejection only costs the caller a round trip. The 10,000 schema ceiling still bounds absurd input. |
| Drug info and bioactivity family-read molecule inputs carry no ID pattern | `/molecule/{ref}` resolves an InChIKey and a SMILES as well as a ChEMBL ID, so a pattern would refuse calls that answer correctly today. |
| Cross-field input gates enforced in handler, not Zod | Zod can't cleanly express a requirement spanning two `.optional()` fields. Runtime check with `ctx.fail('missing_filter'/'missing_input', …)` keeps the schema simple for form clients and produces a typed, recoverable error for agents. |
| Raw upstream fields named `type`/`value`/`units`/`relation` in `Activity` | Carried alongside `standard_*` for auditability and staged to the canvas with the rest of the row (the full `Activity` spills); analytical queries should still rank on the normalized `standard_*` / `pchembl_value` columns, not the raw ones. |
| `bioactivities` canvas table column list is explicit | Agents writing SQL against the canvas need the exact column names; prose-only was a gap that would cause repeated `invalid_sql` errors. |
| `CHEMBL_DEFAULT_LIMIT` config field | The same default (25) applies to all search tools; centralizing it in config avoids scattered magic numbers and lets operators tune for slower connections. |
| Bidirectional `chembl_get_bioactivities` with an at-least-one input gate | The compound↔target bridge is symmetric; one tool with a shared scope gate beats two near-duplicates, and accepting both together reaches the compound×target pair that neither single-sided tool could express. |
| Numerics coerced once in the service | ChEMBL ships numbers as strings; coercing at the boundary keeps schemas clean and absent→`null` honors scientific-data fidelity (never `0`). |
| DataCanvas defaults to `duckdb` in `src/index.ts`; the `.mcpb` fixes it to `none` | Cross-set aggregation on the flagship needs the canvas, and `@duckdb/node-api` is a direct dependency, so npm, `bunx`, and Docker installs already carry the native binding; the framework's own default stays `none`. The default is set after a plain `process.loadEnvFile()` so a `.env` value of `none` still wins; that load validates nothing, so every config error, the framework's and the server's, reaches `createApp()`'s banner. The bundle strips the native binding, so it pins `none` and pages inline rather than failing on its first spill. |
| Canvas only for bioactivities | Only that result is both analytical and oversized; search/drug/assay inline. |
| `potency_view` selects one view per call, never a merged stream | ChEMBL sorts null-`pchembl_value` rows FIRST under `order_by=-pchembl_value`, so any stream carrying both leads with the unrankable rows — the exact defect the potency filter was added to fix. Two calls staging two tables keeps the ranked view honest while making the excluded rows reachable, and a `UNION ALL` across the pair reconstructs the full set in SQL where arrival order does not matter. |
| Each view pages on a total order, walked by offset: `order_by=-pchembl_value&order_by=activity_id` for the ranked view, `order_by=activity_id` for the null-potency view | ChEMBL's order inside a `-pchembl_value` tie is not stable from one request to the next, so a tie group that straddles a page edge repeats some rows and drops others: CHEMBL203's default view (21,342 rows) repeated 138 measurements and dropped 138 before the tie-break, and `pchembl_value_min: 8` staged 5,816 rows holding 5,800 distinct `activity_id`s. The unique `activity_id` makes the order total. ChEMBL reads the two keys only as a repeated param (the comma form is HTTP 400), and `page_meta.next` writes them back as a Python list (`order_by=['-pchembl_value', 'activity_id']`, also HTTP 400), so the walk builds each page's URL from its offset and stops at a short page or the view's `page_meta.total_count`. Every null-potency row has a null `pchembl_value`, so only the primary key orders that view. |
| Drug info always reads the family; bioactivities reads it only under `include_alternate_forms` (default `false`) | A drug's pharmacology is one fact across its forms, and ChEMBL often files it on a salt, so a per-form drug-info read reported approved drugs as mechanism-less. Measurements are the opposite: widening every molecule-scoped call by default would change what existing calls return (imatinib `CHEMBL941` 4,878 → 5,802, its mesylate 902 → 5,802), so the family read is opt-in. A pass-through `parent_molecule_chembl_id` input was rejected: a salt's ID there matches nothing, an empty success. |
| Both family reads take the parent from the molecule record, never the caller's string or `active_chembl_id` | Keying off the record's canonical ID and resolved parent makes any identifier `/molecule/{id}` resolves work unchanged. A failed lookup fails the call (404 as `not_found`) rather than falling back to the one form, which would answer a different question. `active_chembl_id` names the active metabolite of a prodrug — a different molecule. |
| A potency floor on the null-potency view is an error, not an empty result | `pchembl_value__gte` and `pchembl_value__isnull=true` can only ever match zero rows. Returning empty would read as "ChEMBL has no such measurements"; silently dropping one filter would mask the caller's mistake. `contradictory_potency_filter` names the conflict and both ways out. |
| The spill cap is config (`CHEMBL_MAX_SPILL_ROWS`), not a hardcoded constant | The right ceiling is deployment-shaped: a shared hosted instance wants a tighter bound on per-request upstream fanout than a local stdio session doing bulk analysis. It sits alongside `maxPageSize`/`defaultLimit`, the other upstream-tuning knobs, and has a default that needs no attention. |
| The spill fetches its pages through an ordered window under one service-wide pacer | One page at a time at 3–9 s each outran the 60 s client timeout past about ten pages. Per-call concurrency without a shared limiter would multiply upstream load with concurrent calls, so the pacer bounds pages in flight across the server, and the window yields in offset order, so the staged table and preview match a sequential walk. The honest-count request is outside the pacer and starts with page 0 (run ahead of page 0, a slow `/activity` count spent most of the 45 s budget before the walk began); the walk's first row is held until it answers, not the later pages, so a failed or hung count mints no canvas and stages nothing, and under `pchembl_value_min` no count is sent. |
| The spill's time budget stages the fetched prefix rather than failing | Failing at the deadline discards pages already fetched; a disclosed partial (`truncated_by: 'time_budget'`) follows the row cap's choice of honest truncation over failure or silent incompleteness. A page whose retries `withRetry` stops before an exponential backoff the budget cannot hold counts the same: the budget ended it, though the deadline has not yet expired, and failing it lost the whole prefix (a page-two 500 under a 10 s budget failed at 4.8 s with 0 rows). A page whose retries run out inside the budget still fails the call, so near the budget's end the retry jitter decides which of the two a failing page gets (*Known Limitations*). |
| The spill walk starts no page the budget would not hold, timing a page by the latest one to land, by the request that answered it with its queueing | A page started with less budget left than pages take is abandoned at the deadline after ChEMBL has computed it (4 s stub pages under a 10 s budget: 9 page requests, 4 abandoned; with the stop 5 and none, the same 5,000 rows, 8.2 s instead of 10.0 s). A running maximum let a slow first page stop a 40,000-row walk at 13,000 rows, and counting a retried page's failed attempt and backoff cut a walk from 21,000 rows to 17,000; the cost kept is a first page slower than the budget it leaves, which ends the walk after it however fast later pages would be. |
| `truncated_by` names a bound only when that bound cut the walk | A walk that ends on a short page below the cap, before the `page_meta.total_count` ChEMBL reported, hit neither bound; labelling it `row_cap` sent the caller to narrow filters under a cap it never reached (90 rows staged under a 100-row cap read "Capped … CHEMBL_MAX_SPILL_ROWS=100"). The cap is read off the registered rows reaching it, not `spillover()`'s own `truncated` flag: the walk requests no page at or past the cap, so a cap hit exactly on a full last page ends the source there and `spillover()` reports nothing cut. |
| Every other call gets a constant 45 s budget (`CALL_DEADLINE_MS`), passed explicitly from method to method | The client's 60 s timeout is fixed whatever `CHEMBL_REQUEST_TIMEOUT_MS` is set to, so deriving the budget from it would track the wrong number; per-attempt timeouts × retries, and chained requests each with their own, ran past 60 s. A method takes an optional deadline so a caller chaining methods (a count beside a page) keeps them on one budget, with no per-context state to hold it. |
| An attempt the budget could not repeat in full keeps its request and sends a second beside it at `CHEMBL_REQUEST_TIMEOUT_MS`, instead of cutting it and retrying | At the defaults a 30 s cut left the retry under 15 s, so a read ChEMBL takes 31–45 s over could never land (18 `/drug_indication` reads on 2026-12-17 took 8.6–35.5 s, three past 30 s, none hung). Letting the request run alone would lose the recovery from a hung one, which a fresh request answers. The second takes the retries the cut would have gone on to, since the first may never settle; waiting on the first alone would turn a hung request and one 503 into a timeout. It is an extra request, five at most instead of four, so those retries keep their backoffs and the last goes out near 41 s; counted as one of them, it would end the retries near 35 s and lose a read whose upstream refuses until 38 s. Later spill pages keep the cut: their failure is a disclosed partial table, and a page that ran on would hold a slot other calls share. A first page keeps it too when no slot is free for the second request: queueing that request behind the slots hung first pages hold fails every one of those calls, where the retry answers them. |
| An exact-structure miss sends one `flexmatch` lookup to explain itself, and never returns its rows as matches | The exact route's 404 cannot tell a compound ChEMBL lacks from one written another way, and SMILES from elsewhere are rarely in ChEMBL's canonical form. `flexmatch` ignores salts, stereochemistry, and isotopes (tamoxifen returns 4 compounds, its citrate among them), so its rows are leads the notice names, not exact hits. The lookup makes one attempt on the call's own deadline, and its failure leaves the miss as answered. |
| No auth / no scopes | Public keyless data over stdio — scopes would be empty ceremony. |
| `chembl_dataframe_query` renders every row it returns on `content[]`; the result's size is the caller's SQL `LIMIT`, and the canvas row cap is the only server-side ceiling | A render budget cut `content[]` below `structuredContent.rows`, so content-only clients lost rows the caller had already bounded in SQL, and the hint to append a `LIMIT` fails on DuckDB when the query already ends in one. |
| `chembl_dataframe_query` takes no pagination parameter — paging a truncated result is `ORDER BY` a unique column with `LIMIT`/`OFFSET` written into the query | Offsets already reach rows beyond the canvas row cap (verified: `LIMIT 2000 OFFSET 10000` against a 19,378-row staged table returns exactly those 2,000). A second, tool-level knob would duplicate a mechanism the caller's own SQL already has. |
| `chembl_get_bioactivities` pages its inline rows with an offset cursor, and a cursor page never stages | With the canvas off, `limit` (max 1,000) was the only bound and nothing reached the rows past it: `totalCount` disclosed the gap but retrieval stopped there. The cursor's resume offset is the only field read back (`encodeCursor`/`decodeCursor`, the search tools' pattern; the minting `limit` rides along unread), redeemed with the filters and `potency_view` that minted it, and each page walks the view's tie-broken total order, so following `nextCursor` returns every `activity_id` once. A cursor page stays inline even with the canvas on: staging it would replace the call's table with one page of rows, while the first, cursor-less call already stages the whole view for SQL. A canvas-on first page that fits inline with neither identifier stages nothing either, so it mints a cursor the same way: a larger `limit` cannot reach rows past a 1,000-row page. |
| Mint a canvas on spill or explicit `table_name` and re-stage a supplied canvas on each non-cursor call | Unnamed inline fits leave tenant slots free. A named first cohort must be joinable regardless of its size. Replacing even an empty result prevents SQL from serving earlier rows as current. |
| `chembl_get_bioactivities` decides fit-vs-spill on `max(50_000, limit * 900)` characters and takes its inline rows from the walk's first `limit`, not from `spillover()`'s buffer | One budget cannot both hold `limit` wide rows and keep the fit line near `limit`: at 1,500 characters a row, CHEMBL203 Ki's 1,511-row null-potency view and CHEMBL1862 Ki's 1,146-row ranked view fit inline at `limit` 1000 and returned one page and a cursor with nothing staged, so neither view could be queried in SQL, and a buffer of 3,500-character rows still held only 432 of 1,000. Keeping the walk's first `limit` rows as they pass decouples the two: real rows average 770–975 characters, so 900 a row keeps the line at about `limit` rows, and every spill shows a full `limit`. |
| The free-slot check for a second request reads the service's own count of paced requests, not the pacer | The framework `Pacer` has no non-recording probe, and running an empty task through it counted a wait (slot free) or a shed (none) in `mcp.pacer.*` for a request never sent. |
| A read that ends unanswered after a 429 fails as `rate_limited`, with the stop on `cause` | The timeout only says the budget ran out; the rate limit names the wait the caller needs. A definitive response (404, 400) still settles the call as itself, and any other HTTP status answer clears the remembered 429. |
| `table_name` stages a call under a name of the caller's, and the swap's staging name no longer derives from the table name | Named cohorts (two targets, wild type vs a mutant, two `standard_type`s) coexist on one canvas for a `JOIN`. A `target_chembl_ids` list would put several targets under one row cap and time budget and could not hold two `standard_type` or `variant` slices; appending to one table would drop the rule that a table holds the latest call's rows. |
| `molecule_chembl_ids` on `chembl_search_molecules`, not a `chembl_get_molecules` tool | A second tool would duplicate `MoleculeSchema` and `format()`; an additive optional input mirrors `target_chembl_ids` on `chembl_search_drugs`, and the two ID lists appear in the output only on the call that supplied the input, so a client's `tools/list` view of every other call is unchanged. |
| An ID or InChIKey `query` with `max_phase_min` resolves to its one record and the filter is checked locally | Sending it to `/molecule/search` returned a ChEMBL ID's salts and padded an InChIKey with unrelated phase-4 drugs (58 extra at `max_phase_min` 4); the by-resource route has no filter, so the check lives in the service (`passesMaxPhaseMin`), as for the `exact` structure search. |
| `include_family_forms` is an opt-in boolean, and the family read's `only=` widens only when it is set | Widening `only=` unconditionally would change every default request URL; a separate forms request would add a call the family read already makes. An always-on `family_forms` key would show an unexpected key to a client validating output under `additionalProperties: false`. |
| A spill onto a supplied `canvas_id` registers under a per-call staging table and replaces the call's table only once it succeeds | A per-call name keeps a long upstream walk outside the write queue while serializing publication with other calls targeting the same table. `registerAs` refuses an existing name, so the swap is drop-then-copy: one copy of the staged rows, measured on DuckDB at medians of 3.7 ms for 70 rows, 4.5 ms for 1,000, 19 ms for 17,000, and 45 ms for 50,000, against upstream pages that take 3–9 s per 1,000 rows. The drop and the copy run without the call's signal, so a cancellation cannot leave the call's name with no table; an engine fault inside the copy is the one outcome that still can. Swaps onto one table take turns in-process: two that interleaved failed the second in 20 of 20 simultaneous DuckDB trials (`Table with name bioactivities does not exist!`). An inline fit's re-stage of that table takes the same turn: unqueued, a re-stage started across the moment of a swap failed a call in 32 of 62 DuckDB races, the spill in 22 (`register_as_clash`, or the table missing at the copy) and the re-stage itself in 13 (a catalog write-write conflict, or the table dropped mid-append); with the turn, none of 62 failed. |
| Non-primitive cells render as JSON, take the shared escape, and escape pipes | `String()` flattens a DuckDB STRUCT/LIST to `[object Object]`, which drops from `content[]` a value `structuredContent` carries in full. Escaping keeps one cell from breaking the table row it sits in; a line break is written as `&#10;` rather than folded to a space, which lost it. |
| Upstream strings are escaped in `format()` and the enrichment trailer, never in the value | `structuredContent` is the record as ChEMBL wrote it; a backslash written into the value would reach it. One leaf module serves every tool, so the rules cannot drift. |
| The escape marks only what CommonMark would read as markup, where it would | A backslash before every punctuation character would mangle what callers copy out of `content[]` — IDs, units, `[3H]` labels — for no rendering gain. `_` between two letters or digits can neither open nor close emphasis, and a `[` opens nothing until a `](` closes it. |
| Line breaks become character references, not hard breaks | A hard break drops the whitespace around it and leaves the next line free to open a heading or list item; `&#10;` keeps the value on one line and parses back to the same character. |
| Structures render as code spans, not escaped text | A SMILES is an identifier callers copy into other tools; an escaped one would carry backslashes, while a fence-sized span's literal is the SMILES byte for byte. |
| Drug info reports `withdrawn`, `black_box_warning`, and a `warnings` list beside `max_phase`, and leaves `max_phase` at ChEMBL's 4; the flags fold across the family, the phase and approval year stay the queried form's own | ChEMBL keeps phase 4 on a withdrawn drug, so phase alone read a drug pulled from a market as marketed; the flags and records say where, when, and why. The flags are family-level: ChEMBL flags a withdrawal on a parent while its salt stays unflagged and a boxed warning on a salt its parent lacks, and a flag a failed or cut-short family read could not settle is `null`, never a guessed `false`; each warning names the form it is filed on. The phase and year are not, for the reason indications keep each form's own phase: ChEMBL files deuterated and radiolabelled analogs under their protium or cold parent, so the family's highest phase and earliest year would read an investigational analog as its parent's approved drug (asandeutertinib, phase 2, as osimertinib's 4 / 2015) and move a later approval back to the parent's year (deutetrabenazine 2017 → 2008); across ChEMBL's 19,308 phased forms, 1,222 would change phase and 328 year. A salt that records a lower phase than its parent reads its own; `parent_molecule_chembl_id` re-queried gives the parent's. |
| `chembl_get_bioactivities` rows carry `parent_molecule_chembl_id`, `potential_duplicate`, and `bao_label`, in both staged tables | A leaderboard in SQL ranked a salt as its own compound and counted repeat citations of one measurement, and the fix cost one `chembl_search_molecules` call per shortlisted ID. All three are fields `/activity` already returns, so SQL can `GROUP BY` the parent and filter `potential_duplicate IS NOT TRUE` with no lookup; `potential_duplicate` is `BOOLEAN`, and `false` is not proof the measurement is independent. |
| `chembl_search_targets` reads a ChEMBL target ID given as `query` as that one target | The name match found nothing for an ID, and no preferred name contains `CHEMBL`, so routing it to the exact `target_chembl_id` filter loses no match. |
| `max_phase_min` applies to every `search_type`, an ID or InChIKey `query`, and `molecule_chembl_ids` | A phase filter silently ignored on a structure search returned unfiltered compounds as if filtered; ChEMBL's `/substructure` applies it to only its first 30,000 hits, so that filtered total is flagged a lower bound rather than passed off as exact. |
| `chembl_get_drug_info` reports a list left out by `sections` through the existing `ListStatus` values: `truncated` with a one-row count, or `complete` at 0 | A `not_requested` status member, or optional list fields, would change the advertised output schema within the stable 0.x line. The count keeps every absence claim true: an empty array never reads as "ChEMBL records none" unless the list was read or counted at 0, and the notice names the list and its row count. |
| `chembl_search_drugs` takes `target_chembl_ids` beside `target_chembl_id` instead of widening it | Widening an existing input's advertised type waits for a breaking window. The new optional list is additive: a protein's mechanisms can sit on a complex or family that contains it, so a caller passes every target `chembl_search_targets` returns for the accession and searches them as one set. |
