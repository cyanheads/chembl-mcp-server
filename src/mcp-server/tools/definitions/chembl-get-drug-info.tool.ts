/**
 * @fileoverview chembl_get_drug_info — pharmacology for a drug (molecule): the
 * queried form's own max phase and first-approval year, and, across the drug's
 * family (the parent the molecule record resolves to and its alternate forms),
 * mechanism(s) of action, molecular target(s), action type, withdrawal and
 * boxed-warning status with ChEMBL's warning records, and clinical indications
 * with max phase. The three lists and the family's flags follow the record
 * through Promise.allSettled; each list reports its retrieval state (complete /
 * truncated / failed) so a bounded or failed list can never read as an
 * authoritative empty one, and the notice says when the family read failed or was
 * cut short. A list the caller leaves out of `sections` is counted rather than
 * read and reports through the same three states, with the notice naming it.
 * With `include_family_forms` the response also lists the family's member forms,
 * read by the same request as the flags and reporting through the same states.
 * @module mcp-server/tools/definitions/chembl-get-drug-info
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { count } from '@/mcp-server/count-noun.js';
import { moleculeRefInput } from '@/mcp-server/input-normalization.js';
import { linkDestination, mdInline, mdLineStart, mdNotice } from '@/mcp-server/markdown-text.js';
import {
  DRUG_INFO_SECTIONS,
  type DrugInfoSection,
  getChemblService,
} from '@/services/chembl/chembl-service.js';
import type { DrugInfo, ListFailure, ListStatus } from '@/services/chembl/types.js';

const ReferencesSchema = z
  .array(
    z
      .object({
        ref_type: z
          .string()
          .nullable()
          .describe(
            'Source type, e.g. "DailyMed", "ClinicalTrials", or "PubMed". Null when absent.',
          ),
        ref_id: z
          .string()
          .nullable()
          .describe(
            'Identifier within the source as recorded, including comma-delimited trial IDs. Null when absent.',
          ),
        ref_url: z.string().nullable().describe('Link to the source. Null when absent.'),
      })
      .describe('One source ChEMBL cites for the record.'),
  )
  .describe('Sources cited for this record. Empty when none are cited or refs_omitted is true.');

const MechanismSchema = z
  .object({
    target_chembl_id: z
      .string()
      .nullable()
      .describe(
        'ChEMBL target ID the mechanism acts on — chain to chembl_get_bioactivities. Null when unspecified.',
      ),
    mechanism_of_action: z
      .string()
      .nullable()
      .describe(
        'Mechanism of action, e.g. "Epidermal growth factor receptor erbB1 inhibitor". Null when absent.',
      ),
    action_type: z
      .string()
      .nullable()
      .describe('Action type, e.g. "INHIBITOR", "AGONIST", "ANTAGONIST". Null when absent.'),
    molecule_chembl_id: z
      .string()
      .nullable()
      .describe(
        'The form of the drug the mechanism is recorded on — the parent, or one of its salts or other alternate forms. Null when ChEMBL names none.',
      ),
    direct_interaction: z
      .boolean()
      .nullable()
      .describe('Whether ChEMBL records a direct interaction with the target. Null when unknown.'),
    mechanism_comment: z.string().nullable().describe('Mechanism details, or null when absent.'),
    selectivity_comment: z.string().nullable().describe('Target selectivity, or null when absent.'),
    binding_site_comment: z
      .string()
      .nullable()
      .describe('Binding site details, or null when absent.'),
    variant_mutation: z
      .string()
      .nullable()
      .describe('Target mutation as recorded, e.g. T790M. Null when absent.'),
    variant_accession: z
      .string()
      .nullable()
      .describe('Accession of the variant protein, e.g. P00533. Null when absent.'),
    refs: ReferencesSchema,
  })
  .describe('One mechanism of action linked to its molecular target.');

const IndicationSchema = z
  .object({
    mesh_id: z
      .string()
      .nullable()
      .describe('MeSH descriptor ID, e.g. "D002289". Null when absent.'),
    mesh_heading: z
      .string()
      .nullable()
      .describe('MeSH disease heading, e.g. "Carcinoma, Non-Small-Cell Lung". Null when absent.'),
    efo_id: z
      .string()
      .nullable()
      .describe('EFO ontology ID, e.g. "EFO:0003060". Null when absent.'),
    efo_term: z
      .string()
      .nullable()
      .describe('EFO disease term, e.g. "non-small cell lung carcinoma". Null when absent.'),
    max_phase_for_ind: z
      .number()
      .nullable()
      .describe(
        'Max clinical phase reached for THIS indication (4 = approved, 3–1 = trial phase, 0.5 = early phase 1, −1 = phase unknown), the highest across the forms it is recorded on. Null when unknown.',
      ),
    forms: z
      .array(
        z
          .object({
            molecule_chembl_id: z
              .string()
              .describe(
                'A form of the drug the indication is recorded on — the parent, or one of its salts or other alternate forms.',
              ),
            max_phase_for_ind: z
              .number()
              .nullable()
              .describe(
                'Max clinical phase THIS form reached for the indication — a deuterated analog can sit lower than its parent. Null when unknown.',
              ),
          })
          .describe('One form the indication is recorded on, at its own phase.'),
      )
      .describe(
        'The forms of the drug the indication is recorded on, each with its own highest phase for it. Empty when ChEMBL names none.',
      ),
    refs: ReferencesSchema.describe(
      'Distinct sources from the rows included in this indication. Empty when none are cited or refs_omitted is true.',
    ),
  })
  .describe(
    'One clinical indication, listed once per MeSH/EFO pair across the drug and its alternate forms, with the highest phase reached for it and the phase each form reached.',
  );

const WarningSchema = z
  .object({
    warning_type: z
      .string()
      .nullable()
      .describe(
        '"Withdrawn" (pulled from the market where warning_country says) or "Black Box Warning" (a boxed warning on the label). Null when absent.',
      ),
    warning_class: z
      .string()
      .nullable()
      .describe(
        'Toxicity class, e.g. "cardiotoxicity", "hepatotoxicity". Null when ChEMBL records none.',
      ),
    warning_country: z
      .string()
      .nullable()
      .describe(
        'Where it applies: a country, a semicolon-separated list of them, "Worldwide", or a region such as "European Union". Null when absent.',
      ),
    warning_year: z
      .number()
      .nullable()
      .describe(
        'Year of the withdrawal, e.g. 2004. Null when ChEMBL records none, as on boxed warnings.',
      ),
    warning_description: z
      .string()
      .nullable()
      .describe(
        'Why the drug was withdrawn, e.g. "Risk for heart attack and stroke". Null when ChEMBL records none, as on boxed warnings.',
      ),
    efo_id: z
      .string()
      .nullable()
      .describe('EFO ID of the adverse effect, e.g. "EFO:0000712". Null when unmapped.'),
    efo_term: z
      .string()
      .nullable()
      .describe('EFO term of the adverse effect, e.g. "stroke". Null when unmapped.'),
    molecule_chembl_id: z
      .string()
      .nullable()
      .describe(
        'The form of the drug the record is filed on — the parent, or one of its salts or other alternate forms. Null when ChEMBL names none.',
      ),
    refs: ReferencesSchema,
  })
  .describe('One withdrawal or boxed-warning record ChEMBL files on a form of the drug.');

const FamilyFormSchema = z
  .object({
    molecule_chembl_id: z.string().describe('ChEMBL molecule ID of the form.'),
    pref_name: z
      .string()
      .nullable()
      .describe('Preferred name of the form, e.g. "OSIMERTINIB MESYLATE". Null when unnamed.'),
    max_phase: z
      .number()
      .nullable()
      .describe(
        "This form's own max clinical phase: 4 = approved, 3–1 = trial phase, 0.5 = early phase 1, −1 = clinical with the phase unknown. Null when ChEMBL records none for this form.",
      ),
    first_approval: z
      .number()
      .nullable()
      .describe("This form's own year of first approval. Null when it records none."),
    withdrawn: z
      .boolean()
      .nullable()
      .describe(
        'Whether ChEMBL flags this form as withdrawn from the market in at least one country. Null when unrecorded.',
      ),
    black_box_warning: z
      .boolean()
      .nullable()
      .describe(
        'Whether ChEMBL flags this form as carrying a boxed warning. Null when unrecorded.',
      ),
  })
  .describe('One form of the drug family, at its own record.');

const ListStatusSchema = z.enum(['complete', 'truncated', 'failed']);

const ListFailureSchema = z.enum(['timeout', 'upstream_error']).nullable();

/**
 * The one place a list's retrieval state is turned into per-list output-field
 * descriptions. `label` is the field prefix; the wording is identical for every
 * list so an agent learns the contract once. A mechanism or warning row is one
 * item, while indication rows merge across forms, so only the indication list
 * words its truncation by the rows fetched.
 */
const statusDescription = (label: 'mechanism' | 'indication' | 'warning') =>
  `Retrieval state of the ${label} list. "complete" = every row ChEMBL records for the molecule and its alternate forms is present, so an empty array is a fact about the molecule. "truncated" = the single-request page cap bounded the list, so the array ${label === 'indication' ? 'holds the indications of the rows fetched (indications_rows_fetched, fewer than indications_total_count)' : `is a prefix of ${label}s_total_count rows`}; or sections left the list out, so it was counted, not read: the array is empty and ${label}s_total_count is the rows ChEMBL records${label === 'indication' ? ' (indications_rows_fetched 0)' : ''}. "failed" = the list was not retrieved (the request ran out of time or ChEMBL answered with an error, as ${label}s_failure says), so the empty array is unknown data, NOT evidence that none exist — re-call chembl_get_drug_info to retry.`;

/** Per-list description of why a `failed` list failed. */
const failureDescription = (label: 'mechanism' | 'indication' | 'warning') =>
  `Why the ${label} list failed, when ${label}s_status is "failed": "timeout" = the request ran out of time before ChEMBL returned the list; "upstream_error" = ChEMBL answered with an error (a rate limit, a server error, a rejected request) or could not be reached. Null when the list did not fail.`;

/** The total of a list whose rows are its items, one to one. */
const rowTotalDescription = (label: 'mechanism' | 'warning') =>
  `Total ${label} rows ChEMBL holds for the molecule and its alternate forms. Exceeds the returned array length exactly when the status is "truncated". Null when the fetch failed — the count is unknown, never 0.`;

const INDICATIONS_TOTAL_DESCRIPTION =
  'When the status is "complete", the number of distinct indications — the returned array length, rows recorded on several forms counted once. When "truncated", the indication rows ChEMBL holds for the molecule and its alternate forms, an upper bound on the distinct indications. Counts apply to the selected phase range. Null when the fetch failed — the count is unknown, never 0.';

const INDICATIONS_ROWS_FETCHED_DESCRIPTION =
  'Indication rows fetched from ChEMBL for the molecule and its alternate forms, before rows recorded on several forms merge. When the status is "truncated", each row not fetched (indications_total_count minus this) can add at most one indication, so that difference bounds the indications missing. Null when the fetch failed.';

/** What the tool returns: the service's drug info without its family-read state, which the notice reports. */
type DrugInfoOutput = Omit<DrugInfo, 'family_read'>;

/** "a", "a and b", "a, b, and c". */
const LIST_NAMES = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/**
 * Compose the single agent-facing notice from the three per-list states and the
 * family read. Everything writes here and nowhere else, so a truncation disclosure
 * can never be clobbered by a failure disclosure or the reverse — and the
 * research-compound reading is asserted only when the mechanism and indication
 * lists BOTH came back complete and empty, since an upstream failure is not
 * evidence about the molecule. A list missing from `sections` was counted, not
 * read: it is named with its count, and never described by the page cap.
 */
function buildNotice(
  id: string,
  info: DrugInfoOutput,
  familyRead: DrugInfo['family_read'],
  sections: ReadonlySet<DrugInfoSection>,
): string | undefined {
  const mechanisms = {
    label: 'mechanisms',
    noun: 'mechanism',
    requested: sections.has('mechanisms'),
    shown: info.mechanisms.length,
    // A mechanism row is one mechanism, so the rows fetched are the ones shown.
    rows: info.mechanisms.length,
    status: info.mechanisms_status,
    total: info.mechanisms_total_count,
    failure: info.mechanisms_failure,
  };
  const indications = {
    label: 'indications',
    noun: 'indication',
    requested: sections.has('indications'),
    shown: info.indications.length,
    rows: info.indications_rows_fetched,
    status: info.indications_status,
    total: info.indications_total_count,
    failure: info.indications_failure,
  };
  const warnings = {
    label: 'warnings',
    noun: 'warning',
    requested: sections.has('warnings'),
    shown: info.warnings.length,
    // A warning row is one warning, as a mechanism row is one mechanism.
    rows: info.warnings.length,
    status: info.warnings_status,
    total: info.warnings_total_count,
    failure: info.warnings_failure,
  };
  const lists = [mechanisms, indications, warnings];
  const clauses: string[] = [];
  if (info.refs_omitted) {
    clauses.push(
      'Source references were omitted by include_refs: false. Set include_refs to true to retrieve them.',
    );
  }
  const atPhaseMin =
    info.indication_phase_min === undefined
      ? ''
      : ` at phase ${info.indication_phase_min} or higher`;

  /**
   * A list that ran out of time was never turned away, so it is never worded as
   * ChEMBL rejecting it — one clause per kind of failure, naming its lists.
   */
  for (const kind of ['timeout', 'upstream_error'] as const) {
    const failed = lists.filter((list) => list.status === 'failed' && list.failure === kind);
    if (failed.length === 0) continue;
    const names = LIST_NAMES.format(failed.map((list) => list.label));
    const several = failed.length > 1;
    const subject = several ? 'those arrays are' : 'that array is';
    clauses.push(
      kind === 'timeout'
        ? `Upstream fetch timed out for ${names} — ${subject} empty because the ${several ? 'requests' : 'request'} ran out of time before ChEMBL returned ${several ? 'them' : 'it'}, not because ${id} has none recorded. Re-call chembl_get_drug_info to retry.`
        : `Upstream fetch failed for ${names} — ${subject} empty because ChEMBL returned an error or could not be reached, not because ${id} has none recorded. Re-call chembl_get_drug_info to retry.`,
    );
  }

  /**
   * The two flags fold the forms the family read returned into the queried form's
   * own record, so a read that never landed leaves that record answering alone,
   * and one the page cap cut short leaves forms unread. The phase and year are
   * the queried form's own either way.
   */
  if (familyRead.status === 'failed') {
    const cause =
      familyRead.failure === 'timeout'
        ? 'the request ran out of time'
        : 'ChEMBL returned an error or could not be reached';
    clauses.push(
      `The forms of ${id}'s family were not read (${cause}), so withdrawn and black_box_warning reflect only ${id}'s own record — a null flag is unknown, not false.${info.family_forms_status === undefined ? '' : ` family_forms lists only ${id}, not the whole family.`} Re-call chembl_get_drug_info to retry.`,
    );
  } else if (familyRead.status === 'truncated') {
    clauses.push(
      `The page cap read only some of the forms of ${id}'s family, so a null withdrawn or black_box_warning is unknown, not false.${info.family_forms_status === undefined ? '' : ` family_forms lists the forms read, not the ${info.family_forms_total_count ?? 'rest of the'} ChEMBL records for the family.`}`,
    );
  }

  for (const { label, requested, shown, rows, status, total } of lists) {
    // Both counts are non-null whenever the status is truncated; the check narrows the type.
    if (!requested || status !== 'truncated' || total === null || rows === null) continue;
    /**
     * An indication total counts rows, several of which merge into one indication,
     * so each unfetched row adds at most one indication — and can raise the phase
     * or add a form of one already shown.
     */
    clauses.push(
      label === 'indications'
        ? `Only ${shown} indications were returned — the single-request page cap fetched ${rows} of the ${total} indication rows ChEMBL records for this family${atPhaseMin}, so up to ${total - rows} more indications are not reachable through this tool, and each shown indication's max_phase_for_ind and forms are lower bounds: the rows not fetched can raise a phase or add a form.`
        : `Only ${shown} of ${total} ${label} were returned — the single-request page cap bounded the list, so the remaining ${total - shown} are not reachable through this tool.`,
    );
  }

  const leftOut = lists.filter((list) => !list.requested);
  const [first] = leftOut;
  if (first) {
    const several = leftOut.length > 1;
    // A count that failed is unknown; the failure clause above names it.
    const counts = leftOut.map(({ noun, total }) =>
      total === null
        ? `an unknown number of ${noun} rows`
        : `${count(total, `${noun} row`)}${noun === 'indication' ? atPhaseMin : ''}`,
    );
    clauses.push(
      `${LIST_NAMES.format(leftOut.map((list) => list.label))} ${several ? 'were' : 'was'} left out by sections, so ${several ? 'those arrays are' : 'that array is'} empty without being read: ChEMBL records ${LIST_NAMES.format(counts)} for this family. Add ${several ? "a list's name" : `"${first.label}"`} to sections to read it.`,
    );
  }

  // The research-compound reading is a claim about the molecule, so it is only
  // available when both pharmacology lists were actually retrieved and came back empty.
  if (
    info.indication_phase_min !== undefined &&
    indications.status === 'complete' &&
    indications.shown === 0
  ) {
    // A list left out is only counted, so omitting the floor alone would still count it.
    const recipe = indications.requested
      ? 'Omit indication_phase_min'
      : 'Omit indication_phase_min and add "indications" to sections';
    clauses.push(
      `No indications reached phase ${info.indication_phase_min} or higher for ${id}. ${recipe} to see all recorded indications.`,
    );
  } else if (
    info.indication_phase_min === undefined &&
    [mechanisms, indications].every((list) => list.status === 'complete' && list.shown === 0)
  ) {
    clauses.push(
      `No mechanisms or indications recorded for ${id} (max_phase ${info.max_phase ?? '—'}). It may be a research compound rather than an approved drug — use chembl_get_bioactivities to see what it hits.`,
    );
  }

  return clauses.join(' ') || undefined;
}

/**
 * The per-list state line on the text surface, in the same `key: value | key: value`
 * idiom chembl_get_bioactivities uses — so a truncated or failed list reads as one
 * on `content[]`, not only in `structuredContent`.
 */
function renderListState(
  label: 'family_forms' | 'mechanisms' | 'indications' | 'warnings',
  list: {
    failure: ListFailure | null;
    /** Indication rows fetched; mechanisms and warnings carry no separate row count. */
    rows?: number | null;
    shown: number;
    status: ListStatus;
    total: number | null;
  },
): string {
  const { failure, rows, shown, status, total } = list;
  let head = `${label}_status: ${status} | ${label}_total_count: ${total ?? '—'}`;
  if (rows !== undefined) head += ` | ${label}_rows_fetched: ${rows ?? '—'}`;
  if (status === 'failed') {
    const why =
      failure === 'timeout'
        ? 'the request ran out of time before ChEMBL returned the list'
        : 'ChEMBL returned an error or could not be reached';
    return `${head} | ${label}_failure: ${failure ?? '—'}\n— not retrieved: ${why}, so this list is unknown, not empty. Re-call to retry.`;
  }
  if (status === 'truncated') {
    /**
     * A list truncated with no row fetched is one sections left out and only
     * counted, or a full read whose total outran an empty page. format() cannot
     * see sections, so the line names no cause; the notice, which can, does.
     */
    if ((rows ?? shown) === 0 && total !== null) {
      return `${head} — none read of the ${count(total, 'row')} ChEMBL records; the notice says why`;
    }
    return rows === undefined
      ? `${head} — showing ${shown} of ${total}; the remaining ${(total ?? 0) - shown} were not returned`
      : `${head} — showing ${shown}; the page cap fetched ${rows} of the ${total} rows, so up to ${(total ?? 0) - (rows ?? 0)} more were not returned, and the phases and forms shown are lower bounds`;
  }
  return head;
}

/** A flag on the header line, or — when unknown. */
const renderFlag = (flag: boolean | null) => (flag === null ? '—' : String(flag));

/** Sources nested under a drug pharmacology record. */
function renderReferences(refs: z.infer<typeof ReferencesSchema>, omitted = false): string[] {
  if (refs.length === 0) return omitted ? [] : ['  - no source recorded'];
  return refs.map((ref) => {
    const link = ref.ref_url === null ? '—' : `[source](<${linkDestination(ref.ref_url)}>)`;
    return `  - ${mdLineStart(ref.ref_type ?? '—')} ${mdInline(ref.ref_id ?? '—')} — ${link}`;
  });
}

export const chemblGetDrugInfo = tool('chembl_get_drug_info', {
  title: 'chembl-get-drug-info',
  description:
    'Drug pharmacology from ChEMBL: mechanisms of action with target variants, direct interaction flags and comments, indications and their phases, withdrawal and boxed-warning records, and the sources ChEMBL cites for each. Set include_refs to false to omit citations. The molecule_chembl_id can identify the parent, a salt, or another alternate form. Both flags and every list cover the family under parent_molecule_chembl_id, including isotope-labelled forms. max_phase and first_approval describe the queried form. Withdrawn drugs retain phase 4; read withdrawn and warnings for market status. Set indication_phase_min to filter indication rows before merging by MeSH/EFO pair. Each indication keeps the contributing forms, their own phases, and distinct references when requested. A mechanism\'s target_chembl_id chains into chembl_get_bioactivities. Set sections to return only some of the three lists; a list left out is counted, not read. Set include_family_forms to also list the member forms of the family (the parent, salts, stereoisomers, and deuterated or radiolabelled analogs) with the own phase, approval year, and flags of each. Each list marks its retrieval state: "complete" covers the selected rows, "truncated" hit the page cap or was left out by sections, and "failed" leaves the list and its count unknown; see the matching *_failure.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    indication_phase_min: z
      .number()
      .min(-1)
      .max(4)
      .optional()
      .describe(
        'Minimum recorded phase for indication rows, from −1 to 4 (4 = approved, 0.5 = early phase 1). Applied before rows merge. Omit for all indications.',
      ),
    include_family_forms: z
      .boolean()
      .optional()
      .describe(
        "Set true to also list the drug's family forms (the parent, its salts, stereoisomers, and deuterated or radiolabelled analogs) in family_forms, each at its own ID, name, phase, first-approval year, and flags, with family_forms_status, family_forms_total_count, and family_forms_failure. Default false: none of those four keys appears. Costs no extra request.",
      ),
    include_refs: z
      .boolean()
      .optional()
      .describe(
        'Include source references on mechanisms, indications and warnings. Defaults to true. False returns empty refs arrays and marks refs_omitted.',
      ),
    molecule_chembl_id: moleculeRefInput.describe(
      'ChEMBL molecule ID (from chembl_search_molecules), e.g. "CHEMBL939" for gefitinib, or the molecule\'s standard InChIKey, e.g. "XGALLCVXEZPNRQ-UHFFFAOYSA-N". A salt or other alternate form answers with its parent\'s family, the same as the parent.',
    ),
    sections: z
      .array(z.enum(DRUG_INFO_SECTIONS))
      .optional()
      .describe(
        'The lists to return, e.g. ["mechanisms"]: any of "mechanisms", "indications", and "warnings". Omit for all three. A list left out is counted, not read: its array comes back empty, "truncated" at the rows ChEMBL records for it, or "complete" when it records none. The header, withdrawn and black_box_warning included, is the same whatever this selects.',
      ),
  }),
  output: z.object({
    molecule_chembl_id: z
      .string()
      .describe("The ChEMBL molecule ID queried, as the molecule's own record writes it."),
    parent_molecule_chembl_id: z
      .string()
      .describe(
        "The parent of the queried molecule's family — the molecule itself when it is the parent or ChEMBL records no hierarchy for it. Both flags and every list cover this parent and every alternate form ChEMBL files under it (salts, isotope-labelled and deuterated analogs); max_phase and first_approval are the queried molecule's own — pass this ID as molecule_chembl_id for the parent's.",
      ),
    pref_name: z
      .string()
      .nullable()
      .describe('Preferred drug name, e.g. "GEFITINIB". Null when unnamed.'),
    max_phase: z
      .number()
      .nullable()
      .describe(
        "The queried form's own max clinical phase, as its ChEMBL record writes it: 4 = approved, 3–1 = trial phase, 0.5 = early phase 1, −1 = clinical with the phase unknown. Never the family's highest: ChEMBL files deuterated and isotope-labelled analogs under their parent, so the parent's phase would read an investigational analog as approved. A salt can record a lower phase than its parent — re-call with parent_molecule_chembl_id for the parent's own phase. A drug withdrawn from a market keeps 4: read withdrawn and warnings for that. Null when ChEMBL records no clinical development for this form.",
      ),
    first_approval: z
      .number()
      .nullable()
      .describe(
        "The queried form's own year of first approval, e.g. 2003 — never the family's earliest, which would hand a deuterated analog approved years later its parent's year. A withdrawal does not clear it: read withdrawn and warnings for that. Null when this form records none — unapproved, or the year is unknown (ChEMBL records a few drugs' year on a salt alone).",
      ),
    withdrawn: z
      .boolean()
      .nullable()
      .describe(
        "Whether any form of the drug's family has been withdrawn from the market in at least one country — the parent and every form ChEMBL files under it, salts and isotope-labelled and deuterated analogs included; warnings says where, when, and why, and each warning's molecule_chembl_id names the form it is filed on. The drug can still be marketed elsewhere, and a withdrawal never lowers max_phase. Null when no form read carries the flag and not every form could be read, as the notice then says — unknown, never a guessed false.",
      ),
    black_box_warning: z
      .boolean()
      .nullable()
      .describe(
        'Whether any form of the drug\'s family carries a boxed ("black box") warning on its label — the parent and every form ChEMBL files under it, salts and isotope-labelled and deuterated analogs included; warnings names the country and the label cited, and each warning\'s molecule_chembl_id names the form it is filed on. Null when no form read carries the flag and not every form could be read, as the notice then says — unknown, never a guessed false.',
      ),
    refs_omitted: z
      .literal(true)
      .optional()
      .describe(
        'Present only when include_refs is false. Empty refs arrays then say nothing about source availability.',
      ),
    mechanisms: z
      .array(MechanismSchema)
      .describe(
        'Mechanisms of action. Empty is authoritative only when mechanisms_status is "complete".',
      ),
    mechanisms_total_count: z.number().nullable().describe(rowTotalDescription('mechanism')),
    mechanisms_status: ListStatusSchema.describe(statusDescription('mechanism')),
    mechanisms_failure: ListFailureSchema.describe(failureDescription('mechanism')),
    indications: z
      .array(IndicationSchema)
      .describe(
        'Clinical indications in the selected phase range. Empty is authoritative only when indications_status is "complete". When "truncated", rows past the page cap can raise a phase or add a form or reference.',
      ),
    indication_phase_min: z
      .number()
      .optional()
      .describe('Minimum recorded phase selected on indication rows. Present only when supplied.'),
    indications_total_count: z.number().nullable().describe(INDICATIONS_TOTAL_DESCRIPTION),
    indications_rows_fetched: z.number().nullable().describe(INDICATIONS_ROWS_FETCHED_DESCRIPTION),
    indications_status: ListStatusSchema.describe(statusDescription('indication')),
    indications_failure: ListFailureSchema.describe(failureDescription('indication')),
    warnings: z
      .array(WarningSchema)
      .describe(
        'Withdrawal and boxed-warning records filed on the drug and its alternate forms, one per ChEMBL record. Empty is authoritative only when warnings_status is "complete".',
      ),
    warnings_total_count: z.number().nullable().describe(rowTotalDescription('warning')),
    warnings_status: ListStatusSchema.describe(statusDescription('warning')),
    warnings_failure: ListFailureSchema.describe(failureDescription('warning')),
    family_forms: z
      .array(FamilyFormSchema)
      .optional()
      .describe(
        'Present only when include_family_forms is true. Every form of the family under parent_molecule_chembl_id, the queried form included, the parent first and then ascending ChEMBL ID. A form can have no name, phase, or approval year. Complete only when family_forms_status is "complete"; when "failed", it holds the queried form alone.',
      ),
    family_forms_status: ListStatusSchema.optional().describe(
      'Present only when include_family_forms is true. Retrieval state of family_forms. "complete" = every form ChEMBL records for the family is listed. "truncated" = the single-request page cap bounded the read, so the list holds only the forms read (and the queried form). "failed" = the forms were not read (family_forms_failure says why), so family_forms is the queried form alone — NOT evidence that the family has no other forms; re-call chembl_get_drug_info to retry.',
    ),
    family_forms_total_count: z
      .number()
      .nullable()
      .optional()
      .describe(
        'Present only when include_family_forms is true. The forms ChEMBL records for the family: the length of family_forms when the status is "complete"; the upstream total, which exceeds the forms read, when "truncated". Null when the read failed — unknown, never 1.',
      ),
    family_forms_failure: ListFailureSchema.optional().describe(
      'Present only when include_family_forms is true. Why the forms read failed, when family_forms_status is "failed": "timeout" = the request ran out of time before ChEMBL returned the forms; "upstream_error" = ChEMBL answered with an error or could not be reached. Null when it did not fail.',
    ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        "Disclosure of anything the lists and the family-level fields do not say for themselves: omitted references, a list whose upstream fetch timed out or failed (so its emptiness means nothing), a list the page cap bounded, a list sections left out (with the rows ChEMBL records for it), a read of the family's forms that failed or was cut short (so withdrawn and black_box_warning may not cover every form), or — only when the mechanism and indication lists both came back complete and empty — that the molecule may be a research compound rather than a drug.",
      ),
  },

  enrichmentTrailer: { notice: { render: mdNotice } },
  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'ChEMBL has no record for the requested identifier or structure.',
      recovery:
        'Verify the ChEMBL ID / SMILES, or discover it via chembl_search_molecules or chembl_search_targets.',
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ChEMBL rate-limits the upstream request.',
      recovery: 'Wait a few seconds and retry.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    // An empty list asks for every section, as an omitted one does; a repeated name counts once.
    const sections = new Set(input.sections?.length ? input.sections : DRUG_INFO_SECTIONS);
    // The schema has trimmed the reference and uppercased a ChEMBL ID or InChIKey.
    const { family_read: familyRead, ...info } = await getChemblService().getDrugInfo(
      input.molecule_chembl_id,
      ctx,
      {
        includeFamilyForms: input.include_family_forms,
        includeRefs: input.include_refs,
        indicationPhaseMin: input.indication_phase_min,
        sections,
      },
    );
    // One notice writer for every list and the family read — independent writers
    // would clobber each other on the single notice string.
    const notice = buildNotice(info.molecule_chembl_id, info, familyRead, sections);
    if (notice) ctx.enrich.notice(notice);
    return info;
  },

  format: (result) => {
    const lines = [
      `**${mdInline(result.molecule_chembl_id)}** — ${mdInline(result.pref_name ?? '(unnamed)')}`,
    ];
    lines.push(
      `Max phase: ${result.max_phase ?? '—'} | First approval: ${result.first_approval ?? '—'} | Withdrawn: ${renderFlag(result.withdrawn)} | Black box warning: ${renderFlag(result.black_box_warning)}`,
    );
    lines.push(
      `Parent: ${mdInline(result.parent_molecule_chembl_id)} — the phase and approval year are this form's own; both flags and every list below cover the parent and its alternate forms unless the notice says a read failed or was cut short`,
    );
    lines.push('');
    if (result.refs_omitted) lines.push('refs_omitted: true', '');
    lines.push('### Mechanisms of action');
    lines.push(
      renderListState('mechanisms', {
        failure: result.mechanisms_failure,
        shown: result.mechanisms.length,
        status: result.mechanisms_status,
        total: result.mechanisms_total_count,
      }),
    );
    if (result.mechanisms.length === 0) {
      if (result.mechanisms_status === 'complete') lines.push('— none recorded');
    } else {
      // A list item's content begins a line, so its leading string takes the line-start escape.
      for (const m of result.mechanisms) {
        lines.push(
          `- ${mdLineStart(m.mechanism_of_action ?? '—')} (${mdInline(m.action_type ?? '—')}) → target ${mdInline(m.target_chembl_id ?? '—')} — recorded on ${mdInline(m.molecule_chembl_id ?? '—')}`,
        );
        if (m.direct_interaction !== null)
          lines.push(`  - direct_interaction: ${m.direct_interaction}`);
        for (const key of [
          'variant_mutation',
          'variant_accession',
          'mechanism_comment',
          'selectivity_comment',
          'binding_site_comment',
        ] as const) {
          const value = m[key];
          if (value !== null) lines.push(`  - ${key}: ${mdInline(value)}`);
        }
        lines.push(...renderReferences(m.refs, result.refs_omitted));
      }
    }
    lines.push('');
    lines.push('### Indications');
    if (result.indication_phase_min !== undefined) {
      lines.push(`indication_phase_min: ${result.indication_phase_min}`);
    }
    lines.push(
      renderListState('indications', {
        failure: result.indications_failure,
        rows: result.indications_rows_fetched,
        shown: result.indications.length,
        status: result.indications_status,
        total: result.indications_total_count,
      }),
    );
    if (result.indications.length === 0) {
      if (result.indications_status === 'complete') {
        lines.push(
          result.indication_phase_min === undefined
            ? '— none recorded'
            : `— no indications reached phase ${result.indication_phase_min} or higher`,
        );
      }
    } else {
      for (const i of result.indications) {
        const forms = i.forms
          .map((f) => `${mdInline(f.molecule_chembl_id)} (phase ${f.max_phase_for_ind ?? '—'})`)
          .join(', ');
        lines.push(
          `- ${mdLineStart(i.mesh_heading ?? '—')} [MeSH ${mdInline(i.mesh_id ?? '—')}] / EFO: ${mdInline(i.efo_term ?? '—')} [${mdInline(i.efo_id ?? '—')}] (max phase ${i.max_phase_for_ind ?? '—'}) — recorded on ${forms || '—'}`,
        );
        lines.push(...renderReferences(i.refs, result.refs_omitted));
      }
    }
    lines.push('');
    lines.push('### Warnings');
    lines.push(
      renderListState('warnings', {
        failure: result.warnings_failure,
        shown: result.warnings.length,
        status: result.warnings_status,
        total: result.warnings_total_count,
      }),
    );
    if (result.warnings.length === 0) {
      if (result.warnings_status === 'complete') lines.push('— none recorded');
    } else {
      for (const warning of result.warnings) {
        lines.push(
          `- ${mdLineStart(warning.warning_type ?? '—')} — class: ${mdInline(warning.warning_class ?? '—')} | country: ${mdInline(warning.warning_country ?? '—')} | year: ${warning.warning_year ?? '—'} | description: ${mdInline(warning.warning_description ?? '—')} | EFO: ${mdInline(warning.efo_term ?? '—')} [${mdInline(warning.efo_id ?? '—')}] | recorded on ${mdInline(warning.molecule_chembl_id ?? '—')}`,
        );
        lines.push(...renderReferences(warning.refs, result.refs_omitted));
      }
    }
    if (result.family_forms_status !== undefined) {
      const forms = result.family_forms ?? [];
      lines.push('');
      lines.push('### Family forms');
      lines.push(
        renderListState('family_forms', {
          failure: result.family_forms_failure ?? null,
          shown: forms.length,
          status: result.family_forms_status,
          total: result.family_forms_total_count ?? null,
        }),
      );
      for (const form of forms) {
        lines.push(
          `- ${mdLineStart(form.molecule_chembl_id)} — ${mdInline(form.pref_name ?? '(unnamed)')} | max phase: ${form.max_phase ?? '—'} | first approval: ${form.first_approval ?? '—'} | withdrawn: ${renderFlag(form.withdrawn)} | black box warning: ${renderFlag(form.black_box_warning)}`,
        );
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
