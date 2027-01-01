<div align="center">
  <h1>@cyanheads/chembl-mcp-server</h1>
  <p><b>Link compounds to protein targets, rank bioactivity (IC50/Ki/EC50), and explore drug mechanisms, indications, metabolism and structural alerts in ChEMBL via MCP. STDIO or Streamable HTTP.</b>
  <div>11 Tools (+1 opt-in) • 2 Resources</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.7.3-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/chembl-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/chembl-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/chembl-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/chembl-mcp-server/releases/latest/download/chembl-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22chembl-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fchembl-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://chembl.caseyjhand.com/mcp](https://chembl.caseyjhand.com/mcp)

</div>

---

## Overview

Search ChEMBL (EBI) by compound, structure or protein target. Rank measured bioactivity (IC50/Ki/EC50), check structural alerts, trace metabolism, and look up drug mechanisms and indications.

### Tools

| Tool | Description |
|:---|:---|
| `chembl_search_molecules` | Find compounds by name / ChEMBL ID / InChIKey, run a structure search (exact \| similarity \| substructure) from a SMILES, or read a list of molecule IDs in one call (`molecule_chembl_ids`). |
| `chembl_get_bioactivities` | Read bioactivity measurements by molecule or family, target, assay, source document, or any combination. Retrieve ranked or null-potency records. Large sets spill to a canvas. |
| `chembl_search_targets` | Resolve a preferred name, component synonym, UniProt accession, or ChEMBL ID to a target record. |
| `chembl_get_drug_info` | Drug pharmacology — mechanism(s) of action, molecular target(s), action type, withdrawal and boxed-warning status with ChEMBL's warning records, and clinical indications across the drug's salts and other alternate forms, beside the queried form's own max phase and first-approval year. `include_family_forms` also lists the family's member forms. |
| `chembl_search_drugs` | Find curated mechanisms by target and indications by disease, or match both within a drug family. Covering a protein means its complexes and families too (`target_chembl_ids`). |
| `chembl_search_metabolism` | Trace a drug or substrate to its metabolites, or find records by product, enzyme or organism. |
| `chembl_get_structural_alerts` | Check exact molecule forms for reported structural alerts and their SMARTS patterns. |
| `chembl_get_assay` | Assay provenance behind bioactivity rows, for one assay or a shortlist — type, target, organism, and ChEMBL's 0–9 confidence score. |
| `chembl_get_documents` | The publication, patent, or deposited dataset behind a bioactivity row's or assay's `document_chembl_id`, for one document or a shortlist — title, authors, journal, year, PubMed ID, and DOI to cite. |
| `chembl_dataframe_query` | Run a read-only SQL `SELECT` over the bioactivity rows staged on a canvas — rank, group, dedupe, aggregate across the full set. |
| `chembl_dataframe_describe` | List the tables and columns staged on a canvas, so you can write correct SQL before querying. |
| `chembl_dataframe_drop` | Drop a named staged table from a canvas. Opt-in via `CHEMBL_DATAFRAME_DROP_ENABLED=true` — absent from `tools/list` when off, since TTL already reclaims staged tables. |

### Resources

| Resource | Description |
|:---|:---|
| `chembl://molecule/{chemblId}` | A molecule record by ChEMBL ID — the same shape a `chembl_search_molecules` row carries. |
| `chembl://target/{chemblId}` | A target record by ChEMBL target ID — preferred name, type, organism, and component UniProt accessions + gene symbols. |

All resource data is also reachable via the tools, so tool-only MCP clients lose nothing. There are no prompts — the canonical workflows are short tool chains an agent composes directly, and the cross-server chain guidance ships as server-level `instructions` instead.

### Skills

| Skill | Description |
|:---|:---|
| `chembl-guide` | Gates and workflows for the `chembl_*` tools: pinning a protein to its single-protein target, ranking leads without mixing mutants or salts, reading selectivity with the inactive results, and checking assay provenance and approval status. Served as `skill://chembl-guide/SKILL.md`; also ships in plugin installs, the `.mcpb` bundle, the npm package, and the Docker image. |

## Capability reference

### `chembl_search_molecules` <sub>tool</sub>

- Search names and synonyms with `search_type=name`. A canonical ChEMBL ID or a standard InChIKey in any letter case takes the single-record route, with or without `max_phase_min` (checked on the record, never sent upstream: a record below it, or with no recorded phase, is an empty page). A lowercase ChEMBL ID stays on the name-search route.
- `molecule_chembl_ids` reads a shortlist in one call: 1–1,000 ChEMBL molecule IDs in any case (an empty list reads as omitted), the first 100 distinct looked up in one request and returned in the order given. IDs ChEMBL holds no molecule for come back in `not_found_ids`, IDs past the first 100 in `deferred_ids`; both keys appear only on such a call. `max_phase_min` filters the rows (the notice counts those it left out; they are not `not_found_ids`). Exclusive with `query` and `structure` (`conflicting_inputs`, `-32602`); `search_type`, `similarity_threshold`, `limit`, and `cursor` do not apply and the notice names each one set. `totalCount` is the rows returned, there is no `nextCursor`.
- Structure search via `search_type`: `exact` (matches ChEMBL's canonical SMILES), `similarity` (Tanimoto ≥ `similarity_threshold`, integer 40–100, default 70), or `substructure` — supply `structure` as a SMILES. An exact miss returns an empty page whose notice names the compounds ChEMBL holds with the same connectivity (the compound in another notation, or another stereoisomer, isotope, charge, or salt form of it), says ChEMBL records none (the other keto or enol tautomer counts as a different structure), or says why it could not tell: a salt is matched only through its parent, and a SMILES that is unreadable or has no InChIKey cannot be looked up. Nothing fails as `not_found`.
- On a first-page `substructure` miss, the notice suggests a marker-free retry only if `/` or `\` marks both ends of the same double bond. The original search sends the SMILES unchanged. Removing the markers allows either geometry.
- `max_phase_min` restricts any search type to compounds at or above a max clinical phase (`4` keeps every drug that reached approval, withdrawn ones included, since `max_phase` stays 4 after a withdrawal). A `similarity_threshold` other than the default on a search type that ignores it is named as ignored in the notice. A SMILES ChEMBL cannot parse fails a similarity or substructure search on the first request as `invalid_structure`, not as an outage
- Every row carries `max_phase`, MW, AlogP, Lipinski rule-of-five violations, and QED; only `search_type=similarity` results carry a Tanimoto `similarity` percent — absent, not null, on other modes
- Every row also carries `parent_chembl_id`, the parent of its family: `ERLOTINIB HYDROCHLORIDE` (`CHEMBL1079742`) names `CHEMBL553`, and a compound with no recorded hierarchy names itself. A salt can rank ahead of its parent while holding a small share of the family's measurements
- Paginated via `nextCursor` / `cursor`, omitted (not null) on the last page — redeem a cursor with the same filters that minted it; a `limit` above 100 is served at 100, with a notice
- ChEMBL stops counting and paging a name search at 10,000 matches and a substructure search at 30,000; a total at that ceiling comes back as `totalCountCapped: true` with a notice that at least that many match and the rest are out of reach — narrow the query to get under it. ChEMBL applies `max_phase_min` to only the first 30,000 hits of a substructure search, so a filtered total from a structure that reaches that ceiling is also a lower bound, flagged the same way
- Chain `molecule_chembl_id` into `chembl_get_bioactivities` or `chembl_get_drug_info`

---

### `chembl_get_bioactivities` <sub>tool</sub>

- Supply at least one of `molecule_chembl_id`, `target_chembl_id`, `assay_chembl_id`, or `document_chembl_id`. Every supplied scope applies to the count, both potency views, cursor pages, and staged rows.
- `include_alternate_forms: true` widens `molecule_chembl_id` to its family — the parent and every salt and other alternate form ChEMBL files under it (imatinib `CHEMBL941`: 4,878 measurements alone, 5,802 across its forms); a salt's ID reaches the same family, and each row keeps the form it was measured on. The count, both views, cursor pages, and the spill read the same family; re-send the flag with a cursor. Without `molecule_chembl_id` the flag is an `alternate_forms_without_molecule` error
- IDs are matched in canonical form: `"chembl941"` and `"  CHEMBL941  "` read as `CHEMBL941`, and a value that is no ChEMBL ID (`"imatinib"`) fails with `-32602` before any request, routing to the search tools — for `molecule_chembl_id`, when `include_alternate_forms` is off and the value goes straight to the filter
- Filter by `standard_type` (IC50/Ki/EC50/…), `pchembl_value_min`, `assay_type`, `organism`, and `variant`; ranked on `pchembl_value` — comparable only within one `standard_type`
- `exclude_duplicates: true` keeps only explicit zero flags. To keep unknown flags too, leave it off and use `potential_duplicate IS NOT TRUE` in SQL. Neither proves independent measurements.
- `data_validity` selects `with_comment` (including `Manually validated`) or `without_comment`. `standard_relation` matches the trimmed qualifier exactly, with `≤` and `≥` accepted as `<=` and `>=`. Look for censored values in `null_potency`.
- `document_year_min` and `document_year_max` are inclusive integers from 1900 to 2100. Equal bounds select one year. Reversed bounds fail as `invalid_year_range`.
- These filters apply upstream before counting, paging or staging. `appliedFilters` shows the normalized values, including pasted dashes, quotes and spaces in `organism` and `variant` (`wild–type` selects wild type).
- `assay_type` takes a code (`B` / `F` / `A` / `T` / `P` / `U`) or ChEMBL's name for it (`binding`, `ADMET`, …) in any case. `standard_type` matches exactly, case included — ChEMBL holds distinct types that differ only by case (`Kd` / `KD`) — and when nothing matches, the notice names a case variant ChEMBL records under the same filters (`"ic50"` → `IC50`)
- `variant` separates wild-type from mutant potency: `"wild_type"` (also `"wild type"`, `"wild-type"`, `"wildtype"`, `"wt"`, any case) keeps the measurements that record no variant, and any other value matches the whole recorded variant case-insensitively (`"T315I"`, `"F508del"`, `"L858R,T790M"` in ChEMBL's order, `"UNDEFINED MUTATION"`) — `"L858R"` alone does not match `"L858R,T790M"`
- Each row carries `activity_comment` (e.g. `Not Active`, often the only result when no value was measured) and `data_validity_comment` (e.g. `Outside typical range`), the assay's `assay_variant_mutation`, `assay_variant_accession`, and `bao_label` (the assay format, not the target type), the family `parent_molecule_chembl_id` (merge a drug with its salts on it), ChEMBL's `potential_duplicate` flag (a likely repeat citation), and the source `document_chembl_id` and `document_year` for citation — pass the ID to `chembl_get_documents` for the paper
- `potency_view` selects `potency_ranked` (default, measurements with a derivable `pchembl_value`) or `null_potency` (the excluded rows); `pchembl_value_min` with `null_potency` is a `contradictory_potency_filter` error, and `totalCount` spans both views. A missing or invalid activity total fails the call as `upstream_unavailable`.
- Numerics are coerced to `number | null` at the service boundary — a missing potency reads as `null`, never `0`
- With DataCanvas enabled (default), large views spill automatically to `bioactivities` or `bioactivities_null_potency`. Set `table_name` to stage even a small or empty first view. Names are trimmed and lowercased, 1–63 letters, digits or underscores starting with a letter or underscore. Avoid reserved keywords.
- The spill fetches its pages `CHEMBL_MAX_CONCURRENT_PAGES` at a time (default 4) and stays inside a row cap, `CHEMBL_MAX_SPILL_ROWS` (default 50,000), and a time budget, `CHEMBL_SPILL_DEADLINE_MS` (default 45 s). When either bound stops it short of the view, the response reports `truncated: true`, `staged_row_count`, and `truncated_by` (`row_cap` or `time_budget`)
- The inline preview is always capped at `limit` (default 25) regardless of spill status; a `limit` above 1,000 is served at 1,000, with a notice
- Check `canvas_id`, `table_name` and `staged_row_count` for a staged table. A fit reports `spilled: false` even when staged, with the whole bounded view available in SQL and no cursor. A staged empty view has count 0.
- Pass the returned `canvas_id` back to stage another cohort under a different name. Reusing a name replaces its rows, even with zero matches. A failed or cancelled spill leaves the earlier table intact.
- At `canvas_capacity_exhausted`, reuse a canvas, omit `table_name` and narrow the view until it fits inline, or wait for a slot.
- With neither identifier, a first view that fits stays inline. Cursor pages and calls with `CANVAS_PROVIDER_TYPE=none` always stay inline and disclose any ignored `table_name`. Follow `nextCursor` as `cursor` with the same filters and `potency_view` until absent.

---

### `chembl_search_targets` <sub>tool</sub>

- Supply at least one of `accession` (UniProt, e.g. `P00533`), `gene_symbol`, or `query` (a free-text name, or a ChEMBL target ID in any case such as `CHEMBL203`, which reads that one target); narrow with `organism` and `target_type` — none supplied is a `missing_input` error
- A UniProt accession is the most precise input — chain it from a `uniprot`/`protein` server. `accession` and `target_type` are matched uppercase, the form ChEMBL records (`"p00533"` reads as `P00533`, `"single protein"` as `SINGLE PROTEIN`); `gene_symbol` and `organism` already match case-insensitively
- Each row carries target type, organism, and component UniProt accessions + gene symbols, flattened from ChEMBL's nested component synonyms
- Paginated via `nextCursor` / `cursor`, the same contract as `chembl_search_molecules`, `limit` clamp included
- Free-text `query` searches preferred names and component synonyms as substrings. Pasted Unicode dashes (U+2010–U+2015, U+2212), curly quotes (U+2018/U+2019, U+201C/U+201D), and space separators (`\p{Zs}`, e.g. U+00A0) in free text, `gene_symbol`, `organism` and `target_type` are folded to ASCII `-`, `'`, `"`, and a plain space before the filter is sent (IDs, accessions and cursors skip this fold). The zero-hit notice echoes the folded text. `gene_symbol` accepts any exact component synonym. With both inputs, `query` narrows the preferred name. Pass the target ID into `chembl_get_bioactivities` for measurements or `chembl_search_drugs` for curated mechanisms.

---

### `chembl_get_drug_info` <sub>tool</sub>

- Supply `molecule_chembl_id` (any case) or the molecule's standard InChIKey; returns mechanism(s) of action, molecular target(s), action type, max phase, first-approval year, `withdrawn` and `black_box_warning` flags with ChEMBL's warning records, and clinical indications with the max phase reached for each
- Both flags and every list cover the drug's family under `parent_molecule_chembl_id`, since ChEMBL often records a drug's mechanisms, approved indications, and warnings on a salt: erlotinib `CHEMBL553` and its hydrochloride return the same EGFR mechanism, recorded on `CHEMBL1079742`. Each mechanism and warning names the form it is recorded on; each indication appears once per MeSH/EFO pair at the highest phase any form reached, listing each form at its own phase (sorafenib's hepatocellular carcinoma is phase 4 on its tosylate `CHEMBL1200485`, phase 2 on its deuterated analog donafenib `CHEMBL4297490`)
- `max_phase` and `first_approval` are the queried form's own record, never the family's: ChEMBL files deuterated and radiolabelled analogs under their parent, so the family's highest phase would read asandeutertinib (`CHEMBL6068008`, phase 2) as its parent osimertinib's approved drug, and deutetrabenazine (approved 2017) would take tetrabenazine's 2008. A salt can record a lower phase than its parent (almitrine mesylate `CHEMBL3181957` is −1, almitrine 4); pass `parent_molecule_chembl_id` back for the parent's own
- `max_phase` 4 means the form reached approval and stays 4 after a withdrawal: `withdrawn` says whether any form of the family, deuterated analogs included, was pulled from a market in at least one country, and each `warnings` record (type `Withdrawn` or `Black Box Warning`) gives the class, country, year, reason, cited sources, and the form it is filed on. Read both before treating a phase-4 drug as on the market
- `sections` limits the call to some of the three lists, e.g. `["mechanisms"]` (any of `mechanisms`, `indications`, `warnings`; omitted or empty reads all three). A list left out is counted with a one-row request instead of read in full, and the header, `withdrawn`, and `black_box_warning` come back the same whatever it selects. Keep `warnings` in `sections` when judging market status
- A failed molecule lookup fails the call. A failed list read or unusable list count leaves that section `failed` with a null count. If the family read fails or is cut short, the notice explains why and a null flag remains unknown.
- Each list carries its own `mechanisms_status` / `indications_status` / `warnings_status` (`complete` / `truncated` / `failed`) next to a `*_total_count` — an empty array is authoritative only when the status is `complete`. `truncated` also means the list was left out by `sections`: the array is empty, `*_total_count` is the rows ChEMBL records, and `indications_rows_fetched` is 0; a left-out list ChEMBL records nothing for is `complete` at 0, and the notice names each list left out with its count. A failed list's `*_failure` says whether it ran out of time (`timeout`) or ChEMBL answered with an error (`upstream_error`); a truncated indication list reports `indications_rows_fetched`, which bounds the indications missing, and its shown phases and forms are lower bounds
- `include_family_forms: true` also returns `family_forms` — every form of the family (the parent, salts, stereoisomers, deuterated and radiolabelled analogs), the parent first, then ascending ChEMBL ID, each with its own name, `max_phase`, `first_approval`, `withdrawn`, and `black_box_warning` (osimertinib `CHEMBL3353410`: seven forms, four with no name, phase, or approval year; the mesylate `CHEMBL3545063` at phase 4 and asandeutertinib `CHEMBL6068008` at phase 2 with no approval year) — with `family_forms_status` / `family_forms_total_count` / `family_forms_failure` meaning what the list fields' do. A salt's ID returns the same list. No extra request; omitted, none of the four keys appears. When the family read fails or is cut short, `family_forms` holds the forms read, or the queried form alone
- Mechanisms include `direct_interaction` (null if unknown), `mechanism_comment`, `selectivity_comment`, `binding_site_comment`, `variant_mutation` and `variant_accession` where recorded. Use `target_chembl_id` and the reported mutation to look up variant measurements with `chembl_get_bioactivities`.
- Set `indication_phase_min: 4` for indications that reached approval. A merged indication carries distinct citations from the forms meeting the phase floor.
- Mechanisms, indications and warnings include source references by default. `include_refs: false` returns `refs: []` on each row and marks `refs_omitted: true`, preserving forms, phases, counts and list status.

---

### `chembl_search_drugs` <sub>tool</sub>

- Supply a target (`target_chembl_id`, `target_chembl_ids`), an `indication`, or both. An indication can be an exact identifier such as `D015464` or `EFO:0000339`, or a substring of a MeSH heading or EFO term. An underscore-form ontology ID such as `MONDO_0004979` is read as `MONDO:0004979`, and a MeSH ID with a `MESH:` or `MESH_` prefix (any case, e.g. `MESH:D015464`) as the bare ID; `MESH:xyz`, which holds no MeSH ID, stays a title search. For a title search, pasted Unicode dashes (U+2010–U+2015, U+2212), curly quotes (U+2018/U+2019, U+201C/U+201D), and space separators (`\p{Zs}`, e.g. U+00A0) are folded to ASCII `-`, `'`, `"`, and a plain space before the filter is sent. Search a disease by name when an ID misses, since ChEMBL's `efo_id` holds IDs from several ontologies (EFO, MONDO, HP, Orphanet).
- ChEMBL can file a drug's mechanism on a protein complex or family that contains the protein rather than on its single-protein target, so to cover a protein, pass every target `chembl_search_targets` returns for its UniProt accession in `target_chembl_ids` (up to 1,000 IDs, an empty list reads as omitted). They are searched as one set with `target_chembl_id`: the first 100 distinct are searched and the rest come back in `deferred_target_ids` to pass in another call
- `max_phase_min` filters the mechanism's `max_phase` and the indication's `max_phase_for_ind`. The separate `molecule_max_phase` describes the form that supplied each record. A combined search pairs records from the same family. Use `parent_molecule_chembl_id` to look up that family's pharmacology.
- `totalCount` counts evidence rows for a target-only or exact indication-ID search; a target-only count spans every searched target. A disease-text search or combined search reports `null`. Follow `nextCursor` to exhaustion, including after an empty intermediate page; a cursor page that ends the walk says "No further matches. The search is complete." `limit` is capped at 100.

---

### `chembl_search_metabolism` <sub>tool</sub>

- Supply at least one filter (`missing_filter` otherwise). `molecule_chembl_id` matches the drug **or** substrate on a record. Every other filter must also match.
- `include_alternate_forms: true` expands only that molecule to its family and returns the resolved `parent_chembl_id`. For an unknown molecule, the notice explains that only the exact ID was searched.
- Match an exact product (`metabolite_chembl_id`) or enzyme target (`target_chembl_id`). `enzyme_name` matches a substring and `organism` a whole name, both case-insensitive.
- `pathways` lists conversions with their forms, enzyme, organism, comments and `refs`. `totalCount` counts distinct records by `met_id`, even when several share a `pathway_id`. To trace another step, pass the product as `molecule_chembl_id`.
- Follow `nextCursor` as `cursor` with the same filters or start over on `invalid_cursor`. You can change `limit` (default 25, capped at 100).

---

### `chembl_get_structural_alerts` <sub>tool</sub>

- Pass 1–1,000 exact `molecule_chembl_ids` from molecule or activity rows, or use the singular alias `molecule_chembl_id`. The first 100 distinct IDs are checked in request order. Retry `deferred_ids` separately and check `not_found_ids` for missing molecules.
- Omit `alert_set` for all sets or supply an exact, case-insensitive set name such as `BMS`. Each known molecule in `results` carries all matching `alerts` with ID, name, SMARTS pattern, set name and set priority.
- `alerts: []` means ChEMBL reports no match under that filter. It establishes neither screening coverage nor safety. An incomplete read fails the batch.

---

### `chembl_get_assay` <sub>tool</sub>

- Supply `assay_chembl_ids` from `chembl_get_bioactivities` rows — one ID or a list of 1–1,000, any case; the singular `assay_chembl_id` is accepted as an alias. A value that is no ChEMBL ID fails with `-32602` before any request
- The first 100 distinct IDs go out as one upstream request and come back as `assays` in the order given; the rest are named in `deferred_ids` to pass in another call. An ID ChEMBL holds no assay for (a compound, target, or document ID included) lands in `not_found_ids` and the call still succeeds, with a notice
- Returns description, assay type (binding / functional / ADMET / toxicity), BioAssay Ontology format, the target measured, organism, cell type, tissue, strain, source `document_chembl_id`, and ChEMBL's 0–9 confidence score (9 = direct single protein target, 8 = homologous single protein, 7–4 = protein complexes or multiple proteins, 3–1 = a non-protein, subcellular, or non-molecular target, 0 = no target assigned yet, with `target_chembl_id` then a placeholder such as `Unchecked` or `ADMET`)
- Call it to judge whether two measurements are comparable before ranking them together

---

### `chembl_get_documents` <sub>tool</sub>

- Supply `document_chembl_ids` from the `document_chembl_id` of `chembl_get_bioactivities` rows or `chembl_get_assay` records — one ID or a list of 1–1,000, any case; the singular `document_chembl_id` is accepted as an alias
- The first 100 distinct IDs go out as one upstream request and come back as `documents` in the order given; the rest are named in `deferred_ids`. An ID ChEMBL holds no document for (an unknown ID, or a compound, target, or assay ID) lands in `not_found_ids` and the call still succeeds, with a notice
- Each document carries `doc_type` (`PUBLICATION`, `PATENT`, `DATASET`, or `BOOK`), `title`, `authors`, `journal`, `year`, `volume`, `issue`, `first_page`, `last_page`, `pubmed_id` (a digit string, the form a PubMed server takes), `doi`, and `patent_id`. Every field but the ID is null when ChEMBL records none: a patent carries no journal, PMID, or DOI, and 10.6019/ DOIs belong to datasets deposited with ChEMBL
- Chain `pubmed_id` or `doi` into a PubMed or Crossref server for the abstract

---

### `chembl_dataframe_query` <sub>tool</sub>

- Accepts a single read-only `SELECT` against a `canvas_id` from a `chembl_get_bioactivities` call that staged a table; writes, DDL, and non-SELECT statements are rejected by the framework SQL gate
- The SQL gate refuses `json_serialize_plan()` and `json_execute_serialized_sql()`. For the `histogram()` and `histogram_values()` table macros, use a bare or quoted table name or unquoted `memory.main.table`. Computed names and quoted three-part names are rejected.
- Reference each staged table by the name `chembl_get_bioactivities` returned — the `table_name` the call set, else `bioactivities` (potency_ranked) or `bioactivities_null_potency` (null_potency); calls staged under different names on one canvas can be `JOIN`ed; discover columns with `chembl_dataframe_describe` first
- Every row the SQL returns comes back on both `structuredContent.rows` and the `content[]` markdown table, so size the result in the SQL itself: project the columns you need and set a `LIMIT`
- The canvas engine's own query-result cap is the only server-side ceiling, disclosed as `truncated: true` with `row_count` rows returned; page past it with `ORDER BY` a unique column (e.g. `activity_id`) and `LIMIT`/`OFFSET` written into the query in place of any `LIMIT` it has — offsets reach rows beyond the cap
- Fails with `canvas_disabled` when the server runs with `CANVAS_PROVIDER_TYPE=none`

---

### `chembl_dataframe_describe` <sub>tool</sub>

- Supply a `canvas_id` from a `chembl_get_bioactivities` call that staged a table
- Returns each staged table/view with its row count, kind, and column names + types
- Fails with `canvas_disabled` when the server runs with `CANVAS_PROVIDER_TYPE=none`

---

### `chembl_dataframe_drop` <sub>tool</sub>

- Opt-in — registered only when `CHEMBL_DATAFRAME_DROP_ENABLED=true`; absent from `tools/list` when off, though it still appears in the server manifest carrying the enable hint
- Drops a named staged table by `canvas_id` + `table_name`; returns `dropped: true` if it existed, `false` if the live canvas holds no table by that name
- An unknown or expired `canvas_id` fails as `canvas_not_found` — an expired canvas has already freed its tables, so there is nothing left to drop
- A canvas frees all its tables at its sliding TTL (`CANVAS_TTL_MS`, default 24 h) or absolute cap (`CANVAS_ABSOLUTE_CAP_MS`, default 7 days). On unauthenticated HTTP, a full pool can reclaim the least recently used canvas after 10 idle minutes. Run `chembl_get_bioactivities` again to stage fresh data.
- Fails with `canvas_disabled` when the server runs with `CANVAS_PROVIDER_TYPE=none`

---

### `chembl://molecule/{chemblId}` <sub>resource</sub>

- Molecule record as `application/json` — the same shape a `chembl_search_molecules` row carries (ID, names, structures, properties, max clinical phase, family `parent_chembl_id`)
- `chemblId` is a ChEMBL ID in any case (`chembl://molecule/chembl25` reads as `CHEMBL25`); anything else is rejected before a fetch
- Fully covered by the tool surface — a convenience injectable-context mirror of the per-record fetch

---

### `chembl://target/{chemblId}` <sub>resource</sub>

- Target record as `application/json` — preferred name, type, organism, and component UniProt accessions + gene symbols
- `chemblId` is a ChEMBL ID in any case (`chembl://target/chembl203` reads as `CHEMBL203`); anything else is rejected before a fetch
- Fully covered by the tool surface — a convenience injectable-context mirror of the per-record fetch

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

ChEMBL-specific:

- Bidirectional bioactivity bridge — one tool serves both compound→target and target→compound, ranked on `pchembl_value`
- Structure search (exact / similarity / substructure) consolidated under one discovery tool via a `search_type` enum
- String → `number | null` numeric coercion at the service boundary — a missing potency becomes `null`, never `0`
- DataCanvas spill on the flagship tool — tens-of-thousands-of-row activity sets stream to a DuckDB table you inspect with `chembl_dataframe_describe` and query via `chembl_dataframe_query`
- Server-level `instructions` carry the cross-server chain guidance and the ChEMBL CC BY-SA 3.0 attribution requirement

Agent-friendly output:

- Bioactivities report the full filtered `totalCount`, normalized `appliedFilters` and whether the preview has a staged table.
- Molecule and target pages disclose `shown`, `cap` and `totalCount`. `totalCountCapped: true` marks a lower bound on molecule results. Follow `nextCursor` while present.
- Upstream requests and retries share one deadline (default 45 s). A timeout returns `upstream_timeout`, or `rate_limited` when ChEMBL’s latest response to that read was a 429. A staged view cut short by the deadline reports `truncated_by: "time_budget"`.
- Typed, recoverable errors — `missing_filter` / `missing_input` / `invalid_structure` / `not_a_chembl_id` / `alternate_forms_without_molecule` / `contradictory_potency_filter` / `canvas_disabled` / `canvas_capacity_exhausted` carry recovery hints, so callers correct the call without parsing prose
- Input-edge normalization — IDs, accessions, target types, and assay-type names are brought to the form ChEMBL records before any request, and each advertised input pattern admits the case and whitespace variants the server maps, so a JSON-Schema-validating client can send them too
- Markdown preserves literal text in SQL headers, table names, column names and types, including pipes in aliases. SMILES, InChIKeys and SMARTS render as code spans. ChEMBL text such as `[125I](R)-DOI` stays literal and citation URLs render as links.
- Never fabricates — normalization and `format()` preserve `null` potency / units; a missing measurement renders as "not reported", never `0`

## Getting started

### Public Hosted Instance

A public instance is available at `https://chembl.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "chembl-mcp-server": {
      "type": "streamable-http",
      "url": "https://chembl.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

ChEMBL is keyless — no API key or account is required.

Add the following to your MCP client configuration file:

```json
{
  "mcpServers": {
    "chembl-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/chembl-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "chembl-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/chembl-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "chembl-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/chembl-mcp-server:latest"]
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

The analytical SQL path (the `bioactivities` spill and the `chembl_dataframe_*` tools) runs on DuckDB by default; add `"CANVAS_PROVIDER_TYPE": "none"` to the `env` to turn it off.

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/chembl-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd chembl-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

4. **Configure environment:**

```sh
cp .env.example .env
# edit .env to override any defaults (all optional)
```

## Configuration

An invalid value of any variable, `CHEMBL_*` (validated by the Zod schema in `src/config/server-config.ts`) or the framework's, stops the server at startup with a configuration banner naming it. A blank value falls back to its default. ChEMBL is keyless, so every variable is optional.

| Variable | Description | Default |
|:---|:---|:---|
| `CANVAS_PROVIDER_TYPE` | DataCanvas provider for the bioactivity spill and the `chembl_dataframe_*` SQL tools. Set to `none` to disable it: large sets then inline a preview but never spill. | `duckdb` |
| `CHEMBL_API_BASE_URL` | Base URL for the ChEMBL REST data API. Override for a private mirror or pinned host. | `https://www.ebi.ac.uk/chembl/api/data` |
| `CHEMBL_REQUEST_TIMEOUT_MS` | Per-attempt timeout in milliseconds for an upstream ChEMBL request, capped by what is left of the call's time budget (45 s for most calls, `CHEMBL_SPILL_DEADLINE_MS` for a bioactivity spill). Once the budget has no room for another full attempt, the request runs to the budget's end instead, and a second one goes out beside it when this timeout passes. A spill page is cut at the timeout instead, unless it is the first and a page slot is free for that second request. | `30000` |
| `CHEMBL_MAX_PAGE_SIZE` | Rows per upstream ChEMBL page (max 1000). The bioactivity spill walks pages of this size; an inline bioactivity page requests its `limit`, capped at this size. | `1000` |
| `CHEMBL_DEFAULT_LIMIT` | Default result limit applied when callers omit it. | `25` |
| `CHEMBL_MAX_SPILL_ROWS` | Maximum rows in a staged bioactivity table. A table cut short at the cap reports `truncated: true` and `truncated_by: "row_cap"`. | `50000` |
| `CHEMBL_MAX_CONCURRENT_PAGES` | Most `chembl_get_bioactivities` spill-page requests in flight at once (1–6), shared by every call on the server. | `4` |
| `CHEMBL_SPILL_DEADLINE_MS` | Upstream budget in milliseconds for a canvas-enabled first bioactivity page, including the count (10000–600000). At expiry a staged prefix reports `truncated: true` and `truncated_by: "time_budget"`. | `45000` |
| `CHEMBL_DATAFRAME_DROP_ENABLED` | Register the opt-in `chembl_dataframe_drop` tool (absent from `tools/list` when off). | `false` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for the HTTP server. | `3010` |
| `MCP_SESSION_MODE` | HTTP session posture; `stateless`, `stateful`, or `auto` (resolves to `stateful`). Overrides the server's stateless declaration. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log failed calls' arguments and results with key-name redaction; secrets inside free-form values remain visible. | `false` |
| `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` | UTF-8 byte cap per logged input/result payload. | `16384` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL for traces and metrics, using `/v1/traces` and `/v1/metrics`. | — |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Explicit full endpoint for OTLP log export. Requires the optional log peers; included in the default Docker build. | — |

See [`.env.example`](./.env.example) for the full list of optional overrides.

Installed as a Claude Code plugin, a Codex plugin, or the Claude Desktop `.mcpb` bundle, the server takes the `CANVAS_PROVIDER_TYPE`, `CHEMBL_*`, and `MCP_LOG_LEVEL` settings above without an `env` block: the Claude Code plugin and the `.mcpb` bundle declare them as install options (in Claude Code, `/plugin configure` changes them later), Codex forwards them from the environment it runs in, and an option left blank keeps its default. The `.mcpb` bundle ships without DuckDB's native binding, so it fixes `CANVAS_PROVIDER_TYPE` to `none`, runs with the canvas off, and leaves out the options that only matter with it on (`CANVAS_PROVIDER_TYPE`, `CHEMBL_DATAFRAME_DROP_ENABLED`, `CHEMBL_MAX_SPILL_ROWS`, `CHEMBL_MAX_CONCURRENT_PAGES`, `CHEMBL_SPILL_DEADLINE_MS`); use an `npx` or `bunx` install for the SQL path.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security, changelog sync
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker build -t chembl-mcp-server .
docker run --rm -e MCP_TRANSPORT_TYPE=stdio chembl-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/chembl-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them. Dependency installation and security scanning run on the builder's native platform, with Bun's `--cpu` and `--os` selecting DuckDB bindings for the target `linux/amd64` or `linux/arm64` image. The slim runtime receives that production dependency tree, so the default DuckDB canvas works on either image architecture.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers tools/resources, serves `skills/`, and inits the ChEMBL service + the DataCanvas, which it defaults to DuckDB. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/input-normalization.ts` | Input-edge parsing shared by the tools and resources — ChEMBL IDs and ID lists, molecule references, `assay_type`, uppercase codes, the optional `canvas_id`, the `limit` clamp. |
| `src/mcp-server/markdown-text.ts` | The escape every upstream string passes through in `format()`, and every notice and applied-filter value in the trailer, so `content[]` reads back the field exactly. |
| `src/mcp-server/tools/definitions` | Tool definitions (`*.tool.ts`). Nine ChEMBL tools plus the three `chembl_dataframe_*` canvas tools. |
| `src/mcp-server/resources/definitions` | Resource definitions (`*.resource.ts`). Molecule and target record mirrors. |
| `src/services/chembl` | The single ChEMBL upstream client — URL builder, pagination, numeric coercion, nested-structure flattening, activity page stream, and the search-text punctuation fold (`search-text.ts`). |
| `src/services/canvas-accessor.ts` | Module-level holder for the optional `DataCanvas` wired in `createApp({ setup })`. |
| `skills/` | Agent skills the server publishes (`chembl-guide`). |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`/`AGENTS.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and resources in the `createApp()` arrays
- Wrap the ChEMBL API: validate raw → normalize to the flat domain type → return the output schema; never fabricate missing fields (absent numerics become `null`, never `0`)

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](./LICENSE) for details.
