/**
 * @fileoverview Domain types for the ChEMBL service layer. The flat `Molecule`,
 * `Activity`, `Target`, and `DrugInfo` shapes are the normalized view the tools
 * consume — numeric fields are coerced from upstream JSON strings to
 * `number | null` at the service boundary (absent → `null`, never `0`), and
 * nested upstream structures (`molecule_structures`, `molecule_properties`,
 * `target_components`, `target_component_synonyms`) are flattened here.
 * @module services/chembl/types
 */

/** Structure-search modes routed by `chembl_search_molecules`. */
export type SearchType = 'name' | 'exact' | 'similarity' | 'substructure';

/**
 * A compound as surfaced by search / molecule fetch. Numeric props are coerced
 * from upstream strings; absent → `null`.
 */
export interface Molecule {
  /** Calculated AlogP lipophilicity, e.g. 1.31. */
  alogp: number | null;
  /** Canonical SMILES from `molecule_structures.canonical_smiles`. */
  canonical_smiles: string | null;
  /** Full molecular formula, e.g. "C9H8O4". */
  full_molformula: string | null;
  /**
   * Max clinical phase: 4 = approved (kept after a withdrawal), 3–1 = trial phase,
   * 0.5 = early phase 1, −1 = clinical with the phase unknown; `null` when ChEMBL
   * records no clinical development. The cheap druggability signal.
   */
  max_phase: number | null;
  /** ChEMBL molecule ID, e.g. "CHEMBL25". */
  molecule_chembl_id: string;
  /** Molecule type, e.g. "Small molecule". */
  molecule_type: string | null;
  /** Molecular weight of the free base, e.g. 180.16. */
  mw_freebase: number | null;
  /** Lipinski rule-of-five violation count. */
  num_ro5_violations: number | null;
  /**
   * The parent of the molecule's family — the ID ChEMBL files the salts and other
   * alternate forms under: `molecule_hierarchy.parent_chembl_id`, or the record's
   * own ID when ChEMBL records no hierarchy (it is then its family's parent). Never
   * `active_chembl_id`, which can name a different molecule (a prodrug's metabolite).
   */
  parent_chembl_id: string;
  /** Preferred name, e.g. "ASPIRIN". `null` for many research compounds. */
  pref_name: string | null;
  /** QED weighted drug-likeness score, 0–1. */
  qed_weighted: number | null;
  /** Tanimoto similarity percent — present only on `search_type=similarity` results. */
  similarity?: number | null;
  /** Standard InChIKey — chain to pubchem for richer chemistry. */
  standard_inchi_key: string | null;
}

/**
 * One bioactivity measurement — the compound↔target↔assay link. `standard_*` is
 * the normalized comparable view; the raw upstream fields are carried alongside.
 */
export interface Activity {
  /** Depositor or curator comment on the result, e.g. "Not Active" — often the only result when `standard_value` is null. */
  activity_comment: string | null;
  /** ChEMBL activity row ID. */
  activity_id: number;
  /** ChEMBL assay ID — pass to chembl_get_assay for provenance. */
  assay_chembl_id: string;
  /** Assay description text. */
  assay_description: string | null;
  /** Assay type: B=binding, F=functional, A=ADMET, T=toxicity, P=physicochemical, U=unclassified. */
  assay_type: string | null;
  /** UniProt accession of the assay's variant protein. `null` when no variant is recorded, and for "UNDEFINED MUTATION". */
  assay_variant_accession: string | null;
  /** The assay's recorded variant, e.g. "T315I", "L858R,T790M", "UNDEFINED MUTATION". `null` when none is recorded. */
  assay_variant_mutation: string | null;
  /** BioAssay Ontology assay format, e.g. "single protein format", "cell-based format"; "assay format" when none was assigned. Not the target type. */
  bao_label: string | null;
  /** ChEMBL's data-validity annotation, e.g. "Outside typical range". `null` when unannotated. */
  data_validity_comment: string | null;
  /** ChEMBL document ID of the measurement's source publication or deposited dataset. */
  document_chembl_id: string | null;
  /** Publication year of the source document. `null` when it has none, as for deposited datasets. */
  document_year: number | null;
  /** ChEMBL molecule ID for the measured compound. */
  molecule_chembl_id: string;
  /** Compound preferred name. `null` for many research compounds. */
  molecule_pref_name: string | null;
  /** Family parent of the measured compound — the ID its salts and alternate forms are filed under (`include_alternate_forms` reads by it); the compound's own ID when it is the parent. */
  parent_molecule_chembl_id: string | null;
  /** −log10(molar potency); the rank field. `null` when underivable. */
  pchembl_value: number | null;
  /** ChEMBL's `potential_duplicate` flag: 1 → `true` (likely a repeat citation of an earlier document's value), 0 → `false` (not proof of independence), absent → `null`. */
  potential_duplicate: boolean | null;
  /** Original relation string from upstream. */
  relation: string | null;
  /** Standardized relation: "=", ">", "<", etc. */
  standard_relation: string | null;
  /** Standardized activity type: "IC50" | "Ki" | "EC50" | … — the comparability key. */
  standard_type: string | null;
  /** Standardized units, e.g. "nM". */
  standard_units: string | null;
  /** Standardized value. Absent measurement → `null`, never `0`. */
  standard_value: number | null;
  /** ChEMBL target ID the compound was measured against. */
  target_chembl_id: string;
  /** Target organism, e.g. "Homo sapiens". */
  target_organism: string | null;
  /** Target preferred name. */
  target_pref_name: string | null;
  /** Original (pre-standardization) activity type string from upstream. */
  type: string | null;
  /** Original units string from upstream. */
  units: string | null;
  /** Original value string from upstream — not coerced. */
  value: string | null;
}

/** A protein/complex/cell-line/organism target component. */
export interface TargetComponent {
  /** UniProt accession, e.g. "P00533". */
  accession: string | null;
  /** Gene symbols flattened from component synonyms where syn_type starts with GENE_SYMBOL. */
  gene_symbols: string[];
}

/** A target — resolves a protein into the ChEMBL target ID get_bioactivities needs. */
export interface Target {
  /** Protein components with their UniProt accessions and gene symbols. */
  components: TargetComponent[];
  /** Organism, e.g. "Homo sapiens". */
  organism: string | null;
  /** Preferred name, e.g. "Epidermal growth factor receptor". */
  pref_name: string | null;
  /** ChEMBL target ID, e.g. "CHEMBL203". */
  target_chembl_id: string;
  /** Target type: "SINGLE PROTEIN" | "PROTEIN COMPLEX" | "CELL-LINE" | "ORGANISM" | … */
  target_type: string | null;
}

/** A drug mechanism of action joined to its molecular target. */
export interface Mechanism {
  /** Action type, e.g. "INHIBITOR" | "AGONIST" | "ANTAGONIST". */
  action_type: string | null;
  binding_site_comment: string | null;
  direct_interaction: boolean | null;
  mechanism_comment: string | null;
  /** Mechanism of action, e.g. "Epidermal growth factor receptor erbB1 inhibitor". */
  mechanism_of_action: string | null;
  /** The form of the drug's family the mechanism is recorded on, e.g. a salt. */
  molecule_chembl_id: string | null;
  /** Sources for this mechanism, in upstream order. */
  refs: DrugReference[];
  selectivity_comment: string | null;
  /** ChEMBL target ID the mechanism acts on. */
  target_chembl_id: string | null;
  variant_accession: string | null;
  variant_mutation: string | null;
}

/** One form of a family an indication is recorded on, at that form's own highest phase for it. */
export interface IndicationForm {
  /** Max clinical phase this form reached for the indication. */
  max_phase_for_ind: number | null;
  /** The form's ChEMBL molecule ID — the parent, a salt, or another alternate form. */
  molecule_chembl_id: string;
}

/**
 * A clinical indication for a drug's family: one per (`mesh_id`, `efo_id`) pair
 * across its forms, at the highest phase any form reached for it.
 */
export interface Indication {
  /** EFO ontology ID, e.g. "EFO:0003060". */
  efo_id: string | null;
  /** EFO term, e.g. "non-small cell lung carcinoma". */
  efo_term: string | null;
  /** The forms of the family the indication is recorded on, in upstream order, each at its own phase. */
  forms: IndicationForm[];
  /** Max clinical phase reached for THIS indication, the highest across `forms`. */
  max_phase_for_ind: number | null;
  /** MeSH heading, e.g. "Carcinoma, Non-Small-Cell Lung". */
  mesh_heading: string | null;
  /** MeSH descriptor ID, e.g. "D002289". */
  mesh_id: string | null;
  /** Distinct sources across this indication's selected rows, in first-seen order. */
  refs: DrugReference[];
}

/**
 * Retrieval state of one secondary list on a composed {@link DrugInfo}. The three
 * states a caller must be able to tell apart:
 *
 * - `complete` — every row ChEMBL records is present. An empty array here is a
 *   fact about the molecule.
 * - `truncated` — the single-request page cap bounded the list, so the array is a
 *   prefix of `*_total_count` rows; or the caller left the list out, so it was
 *   counted, not read — no row fetched, `*_total_count` rows recorded.
 * - `failed` — the upstream request did not succeed ({@link ListFailure} says
 *   why), so the empty array is unknown data, NOT evidence that no rows exist.
 */
export type ListStatus = 'complete' | 'truncated' | 'failed';

/**
 * Why a `failed` list failed: `timeout` — the request ran out of time (its
 * per-attempt timeout or the call's budget) before ChEMBL returned the list;
 * `upstream_error` — ChEMBL answered with an error, or could not be reached.
 */
export type ListFailure = 'timeout' | 'upstream_error';

/** One source ChEMBL cites for a mechanism, indication, or warning. */
export interface DrugReference {
  /** The source's identifier within its type, e.g. a DailyMed set ID or a PubMed ID. */
  ref_id: string | null;
  /** Source type, e.g. "DailyMed", "FDA", "WHO", "PubMed". */
  ref_type: string | null;
  /** Link to the source. */
  ref_url: string | null;
}

/** One withdrawal or boxed-warning record ChEMBL files on a form of a drug. */
export interface Warning {
  /** EFO ID of the adverse effect, e.g. "EFO:0000712". */
  efo_id: string | null;
  /** EFO term of the adverse effect, e.g. "stroke". */
  efo_term: string | null;
  /** The form of the drug's family the record is filed on — the parent, or a salt or other alternate form. */
  molecule_chembl_id: string | null;
  /** The sources ChEMBL cites, in upstream order. */
  refs: DrugReference[];
  /** Toxicity class, e.g. "cardiotoxicity". */
  warning_class: string | null;
  /** Where it applies — a country, a semicolon-joined list of them, "Worldwide", or a region such as "European Union". */
  warning_country: string | null;
  /** Why the drug was withdrawn. ChEMBL records none on a boxed warning. */
  warning_description: string | null;
  /** "Withdrawn" or "Black Box Warning". */
  warning_type: string | null;
  /** Year of the withdrawal. ChEMBL records none on a boxed warning. */
  warning_year: number | null;
}

/** One member of a drug's family, as ChEMBL records it on that form's own molecule record. */
export interface FamilyForm {
  black_box_warning: boolean | null;
  first_approval: number | null;
  max_phase: number | null;
  molecule_chembl_id: string;
  pref_name: string | null;
  withdrawn: boolean | null;
}

/**
 * Drug pharmacology for one molecule: its own record (phase and approval year
 * included), joined to the regulatory flags, mechanisms, indications, and warnings
 * ChEMBL records across its family (the parent and its alternate forms).
 */
export interface DrugInfo {
  /**
   * Whether any form of the family carries a boxed warning. `null` when no form
   * read carries one and the family read failed or was cut short.
   */
  black_box_warning: boolean | null;
  /**
   * Every form of the family, the queried one included: the parent first, then
   * ascending ChEMBL ID. Present only when the caller asked for the forms; the
   * four `family_forms*` keys come together.
   */
  family_forms?: FamilyForm[];
  /** Why `family_forms` is `failed`; `null` otherwise. */
  family_forms_failure?: ListFailure | null;
  /** Retrieval state of `family_forms`: `failed` leaves the queried form alone in it. */
  family_forms_status?: ListStatus;
  /** The forms ChEMBL records for the family: the list length when `complete`, the upstream total when `truncated`, `null` when `failed`. */
  family_forms_total_count?: number | null;
  /**
   * How the family's forms were read for `withdrawn` and `black_box_warning` —
   * `failed` means the queried form's own record answered alone. The tool reports
   * it in its notice rather than as an output field.
   */
  family_read: { failure: ListFailure | null; status: ListStatus };
  /**
   * Year of first approval the queried form's own record writes, never the family's
   * earliest: ChEMBL files deuterated analogs under their parent. `null` if it records none.
   */
  first_approval: number | null;
  /** The minimum phase applied to the indication rows, when requested. */
  indication_phase_min?: number;
  /** Clinical indication(s). Empty is authoritative only when `indications_status` is `complete`. */
  indications: Indication[];
  /** Why `indications` failed; `null` unless `indications_status` is `failed`. */
  indications_failure: ListFailure | null;
  /**
   * Upstream indication rows fetched, before deduplication. When `truncated`, the
   * rows not fetched (`indications_total_count` minus this) bound the indications
   * missing. `null` when the fetch failed.
   */
  indications_rows_fetched: number | null;
  /** Retrieval state of `indications`. */
  indications_status: ListStatus;
  /**
   * The distinct indications when `complete`; ChEMBL's indication row total for the
   * family when `truncated`, an upper bound. `null` when the fetch failed — unknown,
   * never 0.
   */
  indications_total_count: number | null;
  /** The queried form's own max clinical phase ({@link Molecule.max_phase}), never the family's highest; a withdrawal keeps 4. */
  max_phase: number | null;
  /** Mechanism(s) of action. Empty is authoritative only when `mechanisms_status` is `complete`. */
  mechanisms: Mechanism[];
  /** Why `mechanisms` failed; `null` unless `mechanisms_status` is `failed`. */
  mechanisms_failure: ListFailure | null;
  /** Retrieval state of `mechanisms`. */
  mechanisms_status: ListStatus;
  /** Upstream mechanism total. `null` when the fetch failed — unknown, never 0. */
  mechanisms_total_count: number | null;
  /** ChEMBL molecule ID, as the molecule's own record writes it. */
  molecule_chembl_id: string;
  /** The family parent every list and the family flags read were requested by ({@link Molecule.parent_chembl_id}). */
  parent_molecule_chembl_id: string;
  /** Preferred name. */
  pref_name: string | null;
  /** Present only when the caller opted out of citations on every list. */
  refs_omitted?: true;
  /** Withdrawal and boxed-warning records. Empty is authoritative only when `warnings_status` is `complete`. */
  warnings: Warning[];
  /** Why `warnings` failed; `null` unless `warnings_status` is `failed`. */
  warnings_failure: ListFailure | null;
  /** Retrieval state of `warnings`. */
  warnings_status: ListStatus;
  /** Upstream warning total. `null` when the fetch failed — unknown, never 0. */
  warnings_total_count: number | null;
  /**
   * Whether any form of the family (isotope-labelled and deuterated analogs
   * included) was withdrawn from the market in at least one country. `null` when
   * no form read carries the flag and the family read failed or was cut short.
   */
  withdrawn: boolean | null;
}

/**
 * One page of a drug-info list: its normalized items, how many upstream rows they
 * came from, and the upstream `page_meta.total_count`. `rowCount` is what the
 * truncation check reads, since deduplication can leave fewer items than rows.
 */
export interface ListPage<T> {
  items: T[];
  rowCount: number;
  totalCount: number;
}

/** Assay provenance behind a bioactivity row. */
export interface Assay {
  /** Cell line or cell type the assay ran in, e.g. "A-431". */
  assay_cell_type: string | null;
  /** ChEMBL assay ID. */
  assay_chembl_id: string;
  /** Organism strain, e.g. "Sprague-Dawley". */
  assay_strain: string | null;
  /** Tissue the assay ran in, e.g. "Liver". */
  assay_tissue: string | null;
  /** Assay type code: B=binding, F=functional, A=ADMET, T=toxicity, P=physicochemical, U=unclassified. */
  assay_type: string | null;
  /** Human-readable assay type, e.g. "Binding". */
  assay_type_description: string | null;
  /** BioAssay Ontology format, e.g. "single protein format", "cell-based format". */
  bao_label: string | null;
  /** Human-readable confidence description. */
  confidence_description: string | null;
  /**
   * ChEMBL confidence score, 0–9: 9 = direct single protein target, lower =
   * homologous, complex, or non-protein targets, 0 = no target assigned yet
   * (ChEMBL's default, on the catch-all target). ChEMBL scores every assay.
   */
  confidence_score: number | null;
  /** Assay description text. */
  description: string | null;
  /** ChEMBL document ID of the publication or deposited dataset the assay comes from. */
  document_chembl_id: string | null;
  /** Assay organism. */
  organism: string | null;
  /** ChEMBL target ID the assay measures, when assigned. */
  target_chembl_id: string | null;
}

/**
 * The publication, patent, or deposited dataset behind a ChEMBL document ID —
 * what a bioactivity row or an assay record cites. Every field but the ID is null
 * when ChEMBL records none: a patent carries only its title, year, and patent number.
 */
export interface Document {
  /** Author list as recorded, e.g. "Knight ZA, Shokat KM.". */
  authors: string | null;
  /** PUBLICATION, PATENT, DATASET, or BOOK. */
  doc_type: string | null;
  /** ChEMBL document ID. */
  document_chembl_id: string;
  /** DOI, e.g. "10.1021/jm501578n"; ChEMBL mints 10.6019/ DOIs for deposited datasets. */
  doi: string | null;
  /** First page as recorded, e.g. "10176". */
  first_page: string | null;
  /** Journal issue as recorded, e.g. "23". */
  issue: string | null;
  /** Journal abbreviation, e.g. "J Med Chem". */
  journal: string | null;
  /** Last page as recorded, e.g. "10191". */
  last_page: string | null;
  /** Patent number, e.g. "US-8470888-B2". */
  patent_id: string | null;
  /** PubMed ID as its digit string, the form PubMed tools take: ChEMBL ships an integer. */
  pubmed_id: string | null;
  /** Title as recorded. */
  title: string | null;
  /** Journal volume as recorded, e.g. "57". */
  volume: string | null;
  /** Publication year. */
  year: number | null;
}

/**
 * One batch lookup by ChEMBL ID: the records found, the IDs looked up that
 * ChEMBL holds no record of that entity for, and the IDs past the per-call cap
 * left for another call — each in the order the caller gave, every distinct ID
 * in exactly one of the three.
 */
export interface BatchLookup<T> {
  /** Distinct IDs past the cap, not looked up. */
  deferredIds: string[];
  /** The records found. */
  items: T[];
  /** IDs looked up with no record: unknown, or an ID of another entity type. */
  notFoundIds: string[];
}

/** Result envelope carrying the upstream `page_meta.total_count` alongside rows. */
export interface Page<T> {
  /** The rows for this request (already capped by the caller's limit). */
  items: T[];
  /** Upstream `page_meta.total_count` — total matches before the limit. */
  totalCount: number;
}

/**
 * What ChEMBL's `flexmatch` filter shows about a SMILES no compound has as its
 * canonical SMILES. The filter compares the connectivity layer of the SMILES's
 * InChIKey with each compound's parent:
 *
 * - `same_connectivity` — it matched `total` compounds, `moleculeIds` the first of
 *   them. A match can differ in notation, stereochemistry, isotopes, charge, or
 *   salt form.
 * - `not_held` — it matched none: no compound with that structure is recorded. The
 *   other keto or enol tautomer is a different structure, with its own InChIKey.
 * - `multi_component` — it matched none, but the SMILES has several components, and
 *   a salt ChEMBL files under its parent never matches as a whole. Unknown.
 * - `no_inchi_key` — ChEMBL could not derive an InChIKey: it cannot read the SMILES,
 *   or the structure has none (a wildcard or R-group atom, a very large molecule).
 * - `unresolved` — the request failed, ran out of time, or answered something else.
 */
export type ExactStructureMiss =
  | { kind: 'same_connectivity'; moleculeIds: string[]; total: number }
  | { kind: 'not_held' | 'multi_component' | 'no_inchi_key' | 'unresolved' };

/** A page of a molecule search, whose route may stop counting at a ceiling. */
export interface MoleculePage extends Page<Molecule> {
  /**
   * Set only on an exact structure search ChEMBL answered with 404: no compound
   * in ChEMBL has that canonical SMILES, and this is what a second lookup shows
   * about why. Absent on every other page, an exact hit `maxPhaseMin` dropped included.
   */
  exactStructureMiss?: ExactStructureMiss;
  /**
   * `totalCount` is a lower bound rather than a count: the search route's ceiling
   * (at least that many compounds match, and ChEMBL serves no row past it), or a
   * filtered substructure total ChEMBL took from only the first hits up to its
   * ceiling.
   */
  totalCountCapped: boolean;
}

/** Options for `searchMolecules` (name / ID / InChIKey lookup mode). */
export interface SearchMoleculesOptions {
  limit: number;
  maxPhaseMin?: number | undefined;
  /** Zero-based row to start the upstream window at. Defaults to 0. */
  offset?: number | undefined;
  query: string;
}

/** Options for `structureSearch` (exact / similarity / substructure). */
export interface StructureSearchOptions {
  limit: number;
  /** Keep only compounds whose recorded max clinical phase is at least this; a null phase never passes. */
  maxPhaseMin?: number | undefined;
  /** Zero-based row to start the upstream window at. Defaults to 0. */
  offset?: number | undefined;
  searchType: Extract<SearchType, 'exact' | 'similarity' | 'substructure'>;
  similarityThreshold: number;
  structure: string;
}

/** Branch offsets for a name walk. Preferred-only walks disclose the unavailable synonym lookup. */
export type TargetNamePosition =
  | { mode: 'merged'; preferredOffset: number; synonymOffset: number }
  | { mode: 'preferred_only'; preferredOffset: number };

/** One target page, with updated branch positions for a new-style name walk. */
export interface TargetPage extends Page<Target> {
  namePosition?: TargetNamePosition;
  /** ChEMBL omitted the preferred-name count, so totalCount is the number shown. */
  preferredCountUnavailable?: true;
}

/** Options for `searchTargets`. */
export interface SearchTargetsOptions {
  accession?: string | undefined;
  geneSymbol?: string | undefined;
  limit: number;
  /** A prior name page's branch positions. */
  namePosition?: TargetNamePosition | undefined;
  /** A prior single-route cursor's upstream offset, including legacy name walks. */
  offset?: number | undefined;
  organism?: string | undefined;
  /** Literal substring matched against preferred names and, for new name walks, component synonyms. */
  query?: string | undefined;
  /** One ChEMBL target ID, canonical uppercase — ChEMBL matches it exactly and case-sensitively. */
  targetChemblId?: string | undefined;
  targetType?: string | undefined;
}

/**
 * Which side of the `pchembl_value` presence split a bioactivity query retrieves.
 * The two views partition the same match set exactly and are never combined:
 * ChEMBL sorts null-`pchembl_value` rows FIRST under a descending
 * `order_by=-pchembl_value`, so a merged stream would lead with the unrankable
 * rows and defeat the potency ranking.
 *
 * - `potency_ranked` — measurements with a derivable `pchembl_value`
 *   (`pchembl_value__isnull=false`), ordered most-potent-first. The default.
 * - `null_potency` — measurements with no derivable `pchembl_value`
 *   (`pchembl_value__isnull=true`), reachable only by asking for them.
 */
export type PotencyView = 'potency_ranked' | 'null_potency';

/**
 * The assay-variant filter of a bioactivity query: the rows that record no variant,
 * or the rows whose recorded variant equals `mutation` case-insensitively — the
 * whole recorded string, so "L858R" never matches "L858R,T790M".
 */
export type VariantFilter = { kind: 'wild_type' } | { kind: 'mutation'; mutation: string };

/**
 * Options for activity counts and views. The caller sets at least one molecule,
 * target, assay, or document scope. ChEMBL ANDs all supplied scopes.
 * `offset` and `pageSize` shape the page walk.
 */
export interface GetActivitiesOptions {
  assayChemblId?: string | undefined;
  assayType?: string | undefined;
  dataValidity?: 'with_comment' | 'without_comment' | undefined;
  documentChemblId?: string | undefined;
  documentYearMax?: number | undefined;
  documentYearMin?: number | undefined;
  excludeDuplicates?: boolean | undefined;
  /**
   * The molecule scope: one form's own measurements (`form`, the
   * `molecule_chembl_id` filter), or every form's under a family parent (`family`,
   * the `parent_molecule_chembl_id` filter — pass a resolved
   * {@link Molecule.parent_chembl_id}; a salt's ID there matches nothing).
   */
  molecule?: { scope: 'form' | 'family'; id: string } | undefined;
  /**
   * Zero-based row of the view the stream starts at. Defaults to 0. The tool
   * derives it from a redeemed cursor; validate it before it gets here — ChEMBL
   * answers an offset it cannot read with page one rather than an error.
   */
  offset?: number | undefined;
  organism?: string | undefined;
  /**
   * Rows per upstream page, capped at `CHEMBL_MAX_PAGE_SIZE` and defaulting to it.
   * A walk that needs only a few rows asks for a page that size rather than
   * downloading a full page and discarding the rest.
   */
  pageSize?: number | undefined;
  pchemblValueMin?: number | undefined;
  /** Defaults to `potency_ranked` when omitted. */
  potencyView?: PotencyView | undefined;
  standardRelation?: string | undefined;
  standardType?: string | undefined;
  targetChemblId?: string | undefined;
  variant?: VariantFilter | undefined;
}
