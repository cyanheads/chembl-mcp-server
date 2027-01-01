/**
 * @fileoverview The single upstream client for the ChEMBL REST data API. Builds
 * Django-style filtered URLs against `https://www.ebi.ac.uk/chembl/api/data`,
 * fetches `.json`, coerces string numerics → number/null at the boundary (absent
 * → null, never 0), and flattens nested upstream structures into the flat domain
 * types. Each method wraps its full fetch+parse in `withRetry`, and every request
 * of one call draws on that call's single time budget ({@link CallDeadline}). The
 * activity stream walks a view's pages by offset for the inline page; the spill
 * walk fetches them concurrently through a service-wide page limiter and yields
 * them in offset order.
 * @module services/chembl/chembl-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  rateLimited,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  defaultIsTransient,
  fetchWithTimeout,
  type Pacer,
  type RequestContext,
  requestContextService,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import type { ServerConfig } from '@/config/server-config.js';
import { type DrugSearchOptions, type DrugSearchResult, searchDrugRecords } from './drug-search.js';
import { type MetabolismOptions, searchMetabolism } from './metabolism.js';
import { CHEMBL_ID, INCHI_KEY } from './molecule-identifiers.js';
import { incompletePage, type ReadRecords } from './record-pages.js';
import { getStructuralAlerts, type StructuralAlertOptions } from './structural-alerts.js';
import type {
  Activity,
  Assay,
  BatchLookup,
  Document,
  DrugInfo,
  DrugReference,
  ExactStructureMiss,
  FamilyForm,
  GetActivitiesOptions,
  Indication,
  ListFailure,
  ListPage,
  ListStatus,
  Mechanism,
  Molecule,
  MoleculePage,
  Page,
  SearchMoleculesOptions,
  SearchTargetsOptions,
  StructureSearchOptions,
  Target,
  TargetComponent,
  TargetPage,
  Warning,
} from './types.js';

/**
 * Coerce an upstream value that ChEMBL ships as a JSON string (e.g. "180.16",
 * "4.0", "7.39") to a finite `number`. A missing, null, empty, or non-numeric
 * value becomes `null` — never `0`. This is the scientific-data fidelity rule:
 * an absent potency must read as absent.
 */
export function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Normalize an upstream value to a non-empty trimmed string, or `null`. */
function toStringOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * The hit ceilings of ChEMBL's capped search routes: `/molecule/search` stops at
 * its Elasticsearch result window and `/substructure` at its hit limit. Each
 * reports the ceiling as `page_meta.total_count` and serves no row at or past it,
 * so a total equal to one is a lower bound — a true count of exactly the ceiling
 * reads the same. `/substructure` applies a filter such as `max_phase__gte` to
 * only those first hits, so a filtered total under the ceiling is a lower bound
 * too whenever the unfiltered search reaches it. `/similarity`, the by-resource
 * lookups, and the filtered `/target` list (which pages past 15,000) report exact
 * counts.
 */
const NAME_SEARCH_CEILING = 10_000;
export const SUBSTRUCTURE_SEARCH_CEILING = 30_000;

/**
 * The `error_message` text ChEMBL's similarity and substructure routes answer a
 * query SMILES they cannot parse with, inside an HTTP 500 JSON body: `/similarity`
 * fails standardizing it, `/substructure` hands RDKit's sanitizer the `None` its
 * parser returned. An overloaded front end answers valid queries with a 500 too,
 * but as an HTML page carrying neither.
 */
const UNPARSEABLE_STRUCTURE_MARKERS = [
  'Problem standardizing the query molecule',
  'SanitizeMol(NoneType)',
] as const;

/**
 * The text ChEMBL's molecule list answers a `flexmatch` SMILES with, under HTTP 400,
 * when it derives no InChIKey from it. An unreadable SMILES and a valid one with no
 * InChI (`*CC(=O)O`) get the same body, so it never shows which.
 */
const NO_INCHI_KEY_MARKER = 'could not generate an inchi key';

/**
 * Whether a raw `fetchWithTimeout` failure is an HTTP `status` whose body holds one
 * of `markers` — read from the body the framework captured (`data.body`, its head
 * and tail), never from the message.
 */
function isFailureNaming(error: unknown, status: number, markers: readonly string[]): boolean {
  if (!(error instanceof McpError) || error.data?.status !== status) return false;
  const { body } = error.data;
  return typeof body === 'string' && markers.some((marker) => body.includes(marker));
}

/**
 * Whether a raw failure names an unparseable query structure. Meaningful only for a
 * request to the similarity or substructure route;
 * {@link JsonFetchOptions.structureQuery} scopes it.
 */
function isUnparseableStructure(error: unknown): boolean {
  return isFailureNaming(error, 500, UNPARSEABLE_STRUCTURE_MARKERS);
}

/**
 * Re-throw an upstream fetch failure as a clean, leak-free domain error.
 *
 * The framework's `fetchWithTimeout` throws a status-mapped {@link McpError} on
 * any non-2xx / timeout / network failure, and its `data` carries raw upstream
 * diagnostics — `statusCode`, `statusText`, `responseBody` (up to 500 bytes of the
 * upstream's error page), and `errorSource`. The framework ships `McpError.data`
 * verbatim to the client in
 * `structuredContent.error.data`, so letting that raw error escape leaks those
 * internals on a public server.
 *
 * This maps the framework error to a clean domain error by its `code`
 * (detected STRUCTURALLY via `err.code`, never by string-matching the drift-prone
 * message), with `data` reduced to a `reason` + recovery `hint` only. The raw
 * error rides as `cause` for server-side logs — `cause` is never serialized to
 * the client.
 *
 * A request to the similarity or substructure route (`scope.structureQuery`) maps
 * a 500 naming an unparseable query SMILES ({@link isUnparseableStructure}) to the
 * caller's `invalid_structure` rather than an outage.
 *
 * Always returns an `McpError` to throw; the caller does `throw sanitize(...)`.
 */
export function sanitizeUpstreamError(
  err: unknown,
  operation: string,
  scope: { structureQuery?: boolean | undefined } = {},
): McpError {
  // Non-McpError shouldn't occur (the framework wraps everything fetch throws),
  // but this is a trust boundary: never let an unknown error's fields reach the
  // client. Collapse anything unexpected into a clean ServiceUnavailable.
  if (!(err instanceof McpError)) {
    return serviceUnavailable('ChEMBL request failed.', {
      reason: 'upstream_unavailable',
      recovery: { hint: 'The ChEMBL API is unreachable. Retry shortly.' },
    });
  }

  if (scope.structureQuery && isUnparseableStructure(err)) {
    return validationError(
      'ChEMBL could not parse the query structure.',
      {
        reason: 'invalid_structure',
        recovery: {
          hint: 'Check the SMILES for an atom over its valence (a carbon with five bonds), an unclosed ring-closure digit or parenthesis, or an aromatic ring that cannot be kekulized, then retry.',
        },
      },
      { cause: err },
    );
  }

  // `cause: err` is the THIRD factory arg (options), NOT part of `data` — it
  // lands on native `Error.cause` for server logs and is never serialized to the
  // client. Putting the raw error in `data` would re-introduce the very leak.
  switch (err.code) {
    case JsonRpcErrorCode.NotFound:
      return notFound(
        'ChEMBL has no record for that identifier.',
        {
          reason: 'not_found',
          recovery: {
            hint: 'Verify the ChEMBL ID / SMILES, or discover it via chembl_search_molecules or chembl_search_targets.',
          },
        },
        { cause: err },
      );
    case JsonRpcErrorCode.InvalidParams:
    case JsonRpcErrorCode.ValidationError:
    case JsonRpcErrorCode.InvalidRequest:
      return validationError(
        'ChEMBL rejected the request parameters.',
        {
          reason: 'invalid_query',
          recovery: { hint: 'Check the identifier format and filter values, then retry.' },
        },
        { cause: err },
      );
    case JsonRpcErrorCode.Timeout:
      return timeout(
        'The ChEMBL request timed out.',
        {
          reason: 'upstream_timeout',
          recovery: { hint: 'Retry, or narrow the query with more filters / a lower limit.' },
        },
        { cause: err },
      );
    case JsonRpcErrorCode.RateLimited:
      return rateLimited(
        'ChEMBL rate-limited the request.',
        {
          reason: 'rate_limited',
          recovery: { hint: 'Wait a few seconds and retry.' },
        },
        { cause: err },
      );
    default:
      // 5xx, auth (unexpected on a keyless API), network errors — all "the
      // upstream/connection failed; retry later" from the client's view.
      return serviceUnavailable(
        'The ChEMBL API is currently unavailable.',
        {
          reason: 'upstream_unavailable',
          recovery: { hint: `Retry shortly. If it persists, ChEMBL may be down (${operation}).` },
        },
        { cause: err },
      );
  }
}

/**
 * The error to throw for a failed request to a list or search route: a sanitized
 * `notFound` becomes the outage it is, since those routes answer no match with an
 * empty 200 page, so a 404 means the route itself is missing — never a miss the
 * caller can fix by changing the input. Every other failure passes through as is.
 */
function listRouteFailure(err: unknown, operation: string): unknown {
  if (!(err instanceof McpError && err.code === JsonRpcErrorCode.NotFound)) return err;
  return serviceUnavailable(
    'The ChEMBL API is currently unavailable.',
    {
      reason: 'upstream_unavailable',
      recovery: { hint: `Retry shortly. If it persists, ChEMBL may be down (${operation}).` },
    },
    { cause: err },
  );
}

/**
 * The time budget for one tool or resource call's upstream requests, every
 * attempt and backoff included. MCP SDK clients give up on a request at 60 s by
 * default whatever this server's per-attempt timeout is, so the budget is a fixed
 * span under that bound rather than a multiple of CHEMBL_REQUEST_TIMEOUT_MS; the
 * 15 s left over cover the handler's own work and the response's trip back. The
 * bioactivity spill has its own budget, CHEMBL_SPILL_DEADLINE_MS.
 */
export const CALL_DEADLINE_MS = 45_000;

/**
 * The budget of the best-effort `standard_type` case-variant lookup, capped by
 * what the call has left. The call it serves has already answered zero rows; a
 * healthy lookup is one `limit: 1` request, so this bounds only how long a hung
 * one can hold that answer back.
 */
const STANDARD_TYPE_SPELLING_BUDGET_MS = 5_000;

/** The most compound IDs {@link ExactStructureMiss} names; its `total` counts the rest. */
const EXACT_MISS_MATCH_CAP = 25;

/** `withRetry`'s first backoff. ChEMBL's limits are unspecified, so a 429 or 5xx waits longer than the default 1 s. */
const RETRY_BASE_DELAY_MS = 1_500;

/** How often a read is sent again unless its {@link JsonFetchOptions} say otherwise, `withRetry`'s own default. */
const MAX_RETRIES = 3;

/**
 * One call's upstream time budget, as an absolute expiry. Every request the call
 * makes draws on the same instance, so chained and concurrent requests (a count
 * before a page, getDrugInfo's anchor and the requests it keys off it) share one budget rather than each
 * restarting the clock.
 */
export class CallDeadline {
  readonly budgetMs: number;
  readonly expiresAt: number;

  constructor(budgetMs: number) {
    this.budgetMs = budgetMs;
    this.expiresAt = Date.now() + budgetMs;
  }

  /** Milliseconds left, never negative. */
  get remainingMs(): number {
    return Math.max(0, this.expiresAt - Date.now());
  }

  get expired(): boolean {
    return this.remainingMs === 0;
  }
}

/** What ended a spill walk early: its first failed page, and whether the budget ended it. */
interface WalkFailure {
  atDeadline: boolean;
  error: unknown;
}

/** How {@link ChemblService.fetchJson} runs one request, beyond the call deadline every request draws on. */
interface JsonFetchOptions {
  /**
   * False keeps every attempt to one request cut at CHEMBL_REQUEST_TIMEOUT_MS, even
   * when the budget could not hold another full attempt after it. Defaults to true,
   * except that a request with `maxRetries: 0` never sends a second one.
   */
  hedge?: boolean;
  /** Requests after the first one; {@link MAX_RETRIES} when omitted. */
  maxRetries?: number;
  /** Runs once, with how long the request that answered took, its wait for a page slot included. */
  onAnswer?: (tookMs: number) => void;
  /** Queue each attempt on the spill-page limiter. */
  paced?: boolean;
  /** Replaces `ctx.signal`, for a walk that can abandon its own requests. */
  signal?: AbortSignal;
  /**
   * The request is a similarity or substructure search: a 500 naming an
   * unparseable query SMILES is the caller's input, so it is not retried and
   * fails as `invalid_structure`.
   */
  structureQuery?: boolean;
}

/** One {@link ChemblService.fetchJson} read, as its attempts share it. */
interface JsonRead {
  /** Attempts begun so far. */
  attempts: number;
  deadline: CallDeadline;
  /** Set once an attempt sends its second request, which takes every retry the read has left. */
  doubled: boolean;
  isTransient: (error: unknown) => boolean;
  /** How many attempts may follow the first. */
  maxRetries: number;
  operation: string;
  /**
   * The rate limit ChEMBL's latest HTTP response to this read was, kept while a
   * failure is dropped for the request still running beside it, or the read's
   * retries and budget run out unanswered. See {@link noteHttpFailure}.
   */
  rateLimit?: McpError | undefined;
  reqCtx: RequestContext;
  request: JsonFetchOptions;
  url: string;
}

/**
 * Records what a request's failure says of the read's latest HTTP response: a 429
 * becomes the read's {@link JsonRead.rateLimit}, any other failure that carries an
 * HTTP status clears it. A failure with no response (a timeout, a dropped
 * connection, the deadline's abort) leaves it alone, so only an answer from ChEMBL
 * moves it.
 */
function noteHttpFailure(read: JsonRead, error: unknown): void {
  if (!(error instanceof McpError)) return;
  if (error.code === JsonRpcErrorCode.RateLimited) read.rateLimit = error;
  else if (typeof error.data?.statusCode === 'number') read.rateLimit = undefined;
}

/**
 * The failure of a read that ended unanswered while ChEMBL's latest HTTP response
 * to it was a 429: the rate limit, which names the wait the caller needs, in place
 * of the timeout that only says the budget ran out. The ending stays on `cause`, so
 * {@link isRetryBudgetStop} still reads it. Any other failure, a definitive
 * response included, passes through.
 */
function rateLimitInPlaceOfTimeout(error: unknown, read: JsonRead): unknown {
  const { rateLimit } = read;
  if (!rateLimit || !(error instanceof McpError) || error.code !== JsonRpcErrorCode.Timeout) {
    return error;
  }
  return new McpError(JsonRpcErrorCode.RateLimited, rateLimit.message, rateLimit.data, {
    cause: error,
  });
}

/**
 * Whether a sanitized {@link ChemblService.fetchJson} failure is `withRetry`
 * stopping its ladder for the call's budget: at the expiry, or before an
 * exponential backoff that would outlast what is left. Either way the attempt's
 * error is replaced by a `retry_deadline_exceeded` timeout, which
 * {@link sanitizeUpstreamError} keeps on `cause`, one level further down when a
 * rate limit stands in for the timeout ({@link ChemblService.fetchJson}). The
 * first case lands while the budget still has time left, so
 * {@link CallDeadline.expired} alone misses it. A `Retry-After` wait that would
 * outlast the budget is not one: `withRetry` rethrows the attempt's own error for it.
 */
function isRetryBudgetStop(error: unknown): boolean {
  let cause = error instanceof Error ? error.cause : undefined;
  while (cause instanceof McpError) {
    if (cause.data?.reason === 'retry_deadline_exceeded') return true;
    cause = cause.cause;
  }
  return false;
}

/** Raw upstream molecule record (sparse — every field may be absent). */
interface RawMolecule {
  /** A JSON integer: 1 when the molecule carries a boxed warning, else 0. */
  black_box_warning?: number | null;
  first_approval?: number | null;
  max_phase?: string | number | null;
  molecule_chembl_id?: string;
  /** Null when ChEMBL records no hierarchy for the molecule. */
  molecule_hierarchy?: {
    active_chembl_id?: string | null;
    molecule_chembl_id?: string | null;
    parent_chembl_id?: string | null;
  } | null;
  molecule_properties?: {
    full_molformula?: string | null;
    mw_freebase?: string | null;
    alogp?: string | null;
    num_ro5_violations?: string | number | null;
    qed_weighted?: string | null;
  } | null;
  molecule_structures?: {
    canonical_smiles?: string | null;
    standard_inchi_key?: string | null;
  } | null;
  molecule_type?: string | null;
  pref_name?: string | null;
  similarity?: string | number | null;
  /** A JSON boolean: withdrawn from the market in at least one country. */
  withdrawn_flag?: boolean | null;
}

/** The fields of a molecule record the family-level drug-info flags fold, for each form. */
type RawFormFlags = Pick<RawMolecule, 'black_box_warning' | 'withdrawn_flag'>;

/**
 * Every key of {@link RawFormFlags}, tied to it both ways by `satisfies`. The
 * family read names these alone through `only=`, and ChEMBL drops a name it does
 * not know with HTTP 200 and no error, so a field missing here would read as null.
 */
const FORM_FLAG_FIELDS = Object.keys({
  black_box_warning: true,
  withdrawn_flag: true,
} satisfies Record<keyof RawFormFlags, true>);

/** The fields a family listing names beyond the flags when the caller asks for the forms themselves. */
type RawFormIdentity = Pick<
  RawMolecule,
  'first_approval' | 'max_phase' | 'molecule_chembl_id' | 'pref_name'
>;

/** Every key of {@link RawFormIdentity}, tied to it both ways as {@link FORM_FLAG_FIELDS} is. */
const FORM_IDENTITY_FIELDS = Object.keys({
  first_approval: true,
  max_phase: true,
  molecule_chembl_id: true,
  pref_name: true,
} satisfies Record<keyof RawFormIdentity, true>);

/** One form's regulatory flags, as {@link ChemblService.getDrugInfo} folds them across a family. */
interface FormFlags {
  black_box_warning: boolean | null;
  withdrawn: boolean | null;
}

/**
 * One row of the family listing: the flags, plus the identity fields — all `null`
 * when the request did not name them ({@link FORM_IDENTITY_FIELDS}).
 */
interface FamilyFormRead extends FormFlags {
  first_approval: number | null;
  max_phase: number | null;
  molecule_chembl_id: string | null;
  pref_name: string | null;
}

/**
 * A ChEMBL yes/no flag as a boolean — `withdrawn_flag` arrives as a JSON
 * boolean, `black_box_warning` and `potential_duplicate` as 1 or 0 — or `null`
 * when ChEMBL records neither.
 */
function toFlagOrNull(value: unknown): boolean | null {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return null;
}

function normalizeFormFlags(raw: RawFormFlags): FormFlags {
  return {
    black_box_warning: toFlagOrNull(raw.black_box_warning),
    withdrawn: toFlagOrNull(raw.withdrawn_flag),
  };
}

function normalizeFamilyFormRead(raw: RawFormFlags & RawFormIdentity): FamilyFormRead {
  return {
    ...normalizeFormFlags(raw),
    first_approval: toNumberOrNull(raw.first_approval),
    max_phase: toNumberOrNull(raw.max_phase),
    molecule_chembl_id: toStringOrNull(raw.molecule_chembl_id),
    pref_name: toStringOrNull(raw.pref_name),
  };
}

/** The numeric part of a ChEMBL ID, which orders `CHEMBL999` before `CHEMBL6068008`. */
const chemblIdNumber = (id: string) => Number.parseInt(id.replace(/\D/g, ''), 10);

/**
 * A family's member forms: the queried form's own record (the anchor, which wins
 * when the family read returned it too) merged by ID with the forms the read
 * returned. The parent comes first, then ascending ChEMBL ID. A row the read
 * returned without an ID is dropped, since it could not be told from another.
 */
function mergeFamilyForms(
  queried: FamilyForm,
  read: readonly FamilyFormRead[],
  parentChemblId: string,
): FamilyForm[] {
  const byId = new Map<string, FamilyForm>([[queried.molecule_chembl_id, queried]]);
  for (const row of read) {
    const { molecule_chembl_id: id, ...rest } = row;
    if (id !== null && !byId.has(id)) byId.set(id, { molecule_chembl_id: id, ...rest });
  }
  const rank = (form: FamilyForm) => (form.molecule_chembl_id === parentChemblId ? 0 : 1);
  return [...byId.values()].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      chemblIdNumber(a.molecule_chembl_id) - chemblIdNumber(b.molecule_chembl_id),
  );
}

/**
 * A family's flags from the forms read: each `true` when any of them carries it —
 * ChEMBL flags a withdrawal on the parent while a salt stays unflagged, and a
 * boxed warning on a salt while the parent does not. A flag is `false` only when
 * `everyForm` was read and none carries it; a failed or truncated family read
 * leaves it `null`, unknown rather than false. The phase and approval year are
 * never folded ({@link ChemblService.getDrugInfo}).
 */
function foldFamilyFlags(forms: readonly FormFlags[], everyForm: boolean): FormFlags {
  const flag = (values: Array<boolean | null>) =>
    values.includes(true) ? true : everyForm && values.every((v) => v === false) ? false : null;
  return {
    black_box_warning: flag(forms.map((f) => f.black_box_warning)),
    withdrawn: flag(forms.map((f) => f.withdrawn)),
  };
}

/** A source citation as ChEMBL records it on a drug pharmacology row. */
type RawDrugReference = Partial<DrugReference>;

function normalizeDrugReferences(refs?: RawDrugReference[] | null): DrugReference[] {
  return (refs ?? []).map((ref) => ({
    ref_type: toStringOrNull(ref.ref_type),
    ref_id: toStringOrNull(ref.ref_id),
    ref_url: toStringOrNull(ref.ref_url),
  }));
}

interface RawMechanism {
  action_type?: string | null;
  binding_site_comment?: string | null;
  direct_interaction?: number | null;
  mechanism_comment?: string | null;
  mechanism_of_action?: string | null;
  mechanism_refs?: RawDrugReference[] | null;
  molecule_chembl_id?: string | null;
  selectivity_comment?: string | null;
  target_chembl_id?: string | null;
  variant_sequence?: { accession?: string | null; mutation?: string | null } | null;
}

interface RawIndication {
  efo_id?: string | null;
  efo_term?: string | null;
  indication_refs?: RawDrugReference[] | null;
  max_phase_for_ind?: number | string | null;
  mesh_heading?: string | null;
  mesh_id?: string | null;
  molecule_chembl_id?: string | null;
}

/** Raw upstream drug-warning row: exactly the fields {@link ChemblService.getWarnings} reads. */
interface RawWarning {
  efo_id?: string | null;
  efo_term?: string | null;
  molecule_chembl_id?: string | null;
  warning_class?: string | null;
  warning_country?: string | null;
  warning_description?: string | null;
  warning_refs?: RawDrugReference[] | null;
  warning_type?: string | null;
  warning_year?: number | string | null;
}

/** Precompute both projections so opting out excludes citations on the upstream read too. */
function drugFields(fields: Record<string, true>) {
  const names = Object.keys(fields);
  const cited = names.join(',');
  const uncited = names.filter((key) => !key.endsWith('_refs')).join(',');
  return (includeRefs: boolean) => (includeRefs ? cited : uncited);
}

const mechanismFields = drugFields({
  action_type: true,
  binding_site_comment: true,
  direct_interaction: true,
  mechanism_comment: true,
  mechanism_of_action: true,
  mechanism_refs: true,
  molecule_chembl_id: true,
  selectivity_comment: true,
  target_chembl_id: true,
  variant_sequence: true,
} satisfies Record<keyof RawMechanism, true>);

const indicationFields = drugFields({
  efo_id: true,
  efo_term: true,
  indication_refs: true,
  max_phase_for_ind: true,
  mesh_heading: true,
  mesh_id: true,
  molecule_chembl_id: true,
} satisfies Record<keyof RawIndication, true>);

const warningFields = drugFields({
  efo_id: true,
  efo_term: true,
  molecule_chembl_id: true,
  warning_class: true,
  warning_country: true,
  warning_description: true,
  warning_refs: true,
  warning_type: true,
  warning_year: true,
} satisfies Record<keyof RawWarning, true>);

/** The lists {@link ChemblService.getDrugInfo} can return, in the order it returns them. */
export const DRUG_INFO_SECTIONS = ['mechanisms', 'indications', 'warnings'] as const;

/** One list {@link ChemblService.getDrugInfo} can return. */
export type DrugInfoSection = (typeof DRUG_INFO_SECTIONS)[number];

/** A missing array cannot establish an empty list. Only a short, populated page can stand on its own without metadata. */
function familyPage<T>(
  section: DrugInfoSection,
  rows: T[] | undefined,
  meta: RawPageMeta | undefined,
  limit: number,
) {
  if (Array.isArray(rows)) {
    const total = meta?.total_count;
    if (typeof total === 'number' && Number.isSafeInteger(total) && total >= rows.length) {
      return { rows, totalCount: total };
    }
    if (meta === undefined && rows.length > 0 && rows.length < limit) {
      return { rows, totalCount: rows.length };
    }
  }
  throw serviceUnavailable(`ChEMBL did not return a usable page of the family's ${section}.`, {
    reason: 'upstream_unavailable',
    recovery: { hint: 'Re-call chembl_get_drug_info to retry.' },
  });
}

/**
 * Each drug-info list's ChEMBL resource, and the row ID a count-only read of it
 * names alone through `only=`: ChEMBL keeps `page_meta.total_count` under `only=`,
 * so the count costs one row of one field.
 */
const DRUG_INFO_LISTS = {
  mechanisms: { resource: 'mechanism', idField: 'mec_id' },
  indications: { resource: 'drug_indication', idField: 'drugind_id' },
  warnings: { resource: 'drug_warning', idField: 'warning_id' },
} as const satisfies Record<DrugInfoSection, { idField: string; resource: string }>;

/** Raw upstream activity record: exactly the fields {@link normalizeActivity} reads. */
export interface RawActivity {
  activity_comment?: string | null;
  activity_id?: number;
  assay_chembl_id?: string;
  assay_description?: string | null;
  assay_type?: string | null;
  assay_variant_accession?: string | null;
  assay_variant_mutation?: string | null;
  bao_label?: string | null;
  data_validity_comment?: string | null;
  document_chembl_id?: string | null;
  document_year?: number | string | null;
  molecule_chembl_id?: string;
  molecule_pref_name?: string | null;
  parent_molecule_chembl_id?: string | null;
  pchembl_value?: string | null;
  /** A JSON integer: 1 when the value is likely a repeat citation, else 0. */
  potential_duplicate?: number | null;
  relation?: string | null;
  standard_relation?: string | null;
  standard_type?: string | null;
  standard_units?: string | null;
  standard_value?: string | null;
  target_chembl_id?: string;
  target_organism?: string | null;
  target_pref_name?: string | null;
  type?: string | null;
  units?: string | null;
  value?: string | null;
}

/**
 * Every key of {@link RawActivity}, checked in both directions by `satisfies`: a
 * field added to the type and left off here, or listed here and absent from the
 * type, fails the typecheck. An activity page carries ChEMBL's 47 fields unless
 * asked for fewer, so every page names these alone through `only=`
 * ({@link ChemblService.activityPageUrl}), about half the bytes of a whole page.
 * ChEMBL drops an `only=` name it does not know with HTTP 200 and no error, so a
 * field missing from the selection would read as a silent `null`.
 */
const ACTIVITY_FIELD_SET = {
  activity_comment: true,
  activity_id: true,
  assay_chembl_id: true,
  assay_description: true,
  assay_type: true,
  assay_variant_accession: true,
  assay_variant_mutation: true,
  bao_label: true,
  data_validity_comment: true,
  document_chembl_id: true,
  document_year: true,
  molecule_chembl_id: true,
  molecule_pref_name: true,
  parent_molecule_chembl_id: true,
  pchembl_value: true,
  potential_duplicate: true,
  relation: true,
  standard_relation: true,
  standard_type: true,
  standard_units: true,
  standard_value: true,
  target_chembl_id: true,
  target_organism: true,
  target_pref_name: true,
  type: true,
  units: true,
  value: true,
} satisfies Record<keyof RawActivity, true>;

/** The raw activity fields an activity page requests, in {@link RawActivity} order. */
export const ACTIVITY_FIELDS: readonly string[] = Object.keys(ACTIVITY_FIELD_SET);

/** One raw activity row as the flat domain {@link Activity}. Reads every field of {@link RawActivity} and no other. */
export function normalizeActivity(raw: RawActivity): Activity {
  return {
    activity_id: raw.activity_id ?? 0,
    molecule_chembl_id: raw.molecule_chembl_id ?? '',
    molecule_pref_name: toStringOrNull(raw.molecule_pref_name),
    parent_molecule_chembl_id: toStringOrNull(raw.parent_molecule_chembl_id),
    target_chembl_id: raw.target_chembl_id ?? '',
    target_pref_name: toStringOrNull(raw.target_pref_name),
    target_organism: toStringOrNull(raw.target_organism),
    assay_chembl_id: raw.assay_chembl_id ?? '',
    assay_type: toStringOrNull(raw.assay_type),
    assay_description: toStringOrNull(raw.assay_description),
    bao_label: toStringOrNull(raw.bao_label),
    standard_type: toStringOrNull(raw.standard_type),
    standard_relation: toStringOrNull(raw.standard_relation),
    standard_value: toNumberOrNull(raw.standard_value),
    standard_units: toStringOrNull(raw.standard_units),
    pchembl_value: toNumberOrNull(raw.pchembl_value),
    type: toStringOrNull(raw.type),
    value: toStringOrNull(raw.value),
    units: toStringOrNull(raw.units),
    relation: toStringOrNull(raw.relation),
    activity_comment: toStringOrNull(raw.activity_comment),
    data_validity_comment: toStringOrNull(raw.data_validity_comment),
    // A real boolean: the canvas stores a BOOLEAN column as Boolean(value).
    potential_duplicate: toFlagOrNull(raw.potential_duplicate),
    assay_variant_mutation: toStringOrNull(raw.assay_variant_mutation),
    assay_variant_accession: toStringOrNull(raw.assay_variant_accession),
    document_chembl_id: toStringOrNull(raw.document_chembl_id),
    document_year: toNumberOrNull(raw.document_year),
  };
}

/** Raw upstream target record. */
interface RawTarget {
  organism?: string | null;
  pref_name?: string | null;
  target_chembl_id?: string;
  target_components?: Array<{
    accession?: string | null;
    target_component_synonyms?: Array<{
      component_synonym?: string | null;
      syn_type?: string | null;
    }> | null;
  }> | null;
  target_type?: string | null;
}

/** Raw upstream page_meta — only `total_count` is read. */
interface RawPageMeta {
  total_count?: number;
}

/** Both the count and the view walk need an authoritative total to report coverage. */
function activityTotal(page: { page_meta?: RawPageMeta; activities?: unknown[] }): number {
  const total = page.page_meta?.total_count;
  if (
    total === undefined ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    (Array.isArray(page.activities) && total < page.activities.length)
  ) {
    throw incompletePage();
  }
  return total;
}

/**
 * A structure-search response: the similarity and substructure list envelope, or
 * the single molecule object the exact by-resource route answers with.
 */
type RawStructurePage = { molecules?: RawMolecule[]; page_meta?: RawPageMeta } & RawMolecule;

/**
 * The most distinct IDs one batch lookup by ChEMBL ID sends. ChEMBL's list
 * endpoints serve up to 1,000 rows a page, but EBI's front end refuses a request
 * line over 4,094 bytes with HTTP 400; 100 IDs, comma-joined as `URLSearchParams`
 * encodes them, beside the `limit` and the `only=` field list, take about 2 KB.
 */
export const ID_LOOKUP_CAP = 100;

/**
 * What a batch lookup by ChEMBL ID reads for one entity. ChEMBL names a list
 * resource's endpoint, ID field, and response key after its entity: `assay` is
 * `/assay.json`, filtered on `assay_chembl_id__in`, answering `{ assays: [...] }`.
 */
interface ChemblIdLookup<E extends string, Raw, T> {
  /** ChEMBL's entity name, e.g. `assay` or `document`. */
  entity: E;
  /** The raw fields `normalize` reads, `<entity>_chembl_id` among them: the `only=` selection. */
  fields: readonly string[];
  /** One matched raw record as its domain shape. */
  normalize: (raw: Raw) => T;
  /** The operation the request logs under, which an outage's recovery hint also names. */
  operation: string;
}

/** Raw upstream assay record: exactly the fields {@link normalizeAssay} reads. */
interface RawAssay {
  assay_cell_type?: string | null;
  /** Always present on a list record: it is what the lookup matched the record by. */
  assay_chembl_id: string;
  assay_organism?: string | null;
  assay_strain?: string | null;
  assay_tissue?: string | null;
  assay_type?: string | null;
  assay_type_description?: string | null;
  bao_label?: string | null;
  confidence_description?: string | null;
  confidence_score?: number | string | null;
  description?: string | null;
  document_chembl_id?: string | null;
  target_chembl_id?: string | null;
}

/**
 * Every key of {@link RawAssay}, tied to it both ways by `satisfies`, as
 * `ACTIVITY_FIELD_SET` is to {@link RawActivity}: ChEMBL drops an `only=` name it
 * does not know with HTTP 200, so a field missing here would read as a silent `null`.
 */
const ASSAY_FIELD_SET = {
  assay_cell_type: true,
  assay_chembl_id: true,
  assay_organism: true,
  assay_strain: true,
  assay_tissue: true,
  assay_type: true,
  assay_type_description: true,
  bao_label: true,
  confidence_description: true,
  confidence_score: true,
  description: true,
  document_chembl_id: true,
  target_chembl_id: true,
} satisfies Record<keyof RawAssay, true>;

/** The raw assay fields a lookup requests, in {@link RawAssay} order. */
export const ASSAY_FIELDS: readonly string[] = Object.keys(ASSAY_FIELD_SET);

/** One raw assay record as the flat domain {@link Assay}. Reads every field of {@link RawAssay} and no other. */
export function normalizeAssay(raw: RawAssay): Assay {
  return {
    assay_chembl_id: raw.assay_chembl_id,
    description: toStringOrNull(raw.description),
    assay_type: toStringOrNull(raw.assay_type),
    assay_type_description: toStringOrNull(raw.assay_type_description),
    bao_label: toStringOrNull(raw.bao_label),
    target_chembl_id: toStringOrNull(raw.target_chembl_id),
    organism: toStringOrNull(raw.assay_organism),
    assay_cell_type: toStringOrNull(raw.assay_cell_type),
    assay_tissue: toStringOrNull(raw.assay_tissue),
    assay_strain: toStringOrNull(raw.assay_strain),
    confidence_score: toNumberOrNull(raw.confidence_score),
    confidence_description: toStringOrNull(raw.confidence_description),
    document_chembl_id: toStringOrNull(raw.document_chembl_id),
  };
}

const ASSAY_LOOKUP: ChemblIdLookup<'assay', RawAssay, Assay> = {
  entity: 'assay',
  fields: ASSAY_FIELDS,
  normalize: normalizeAssay,
  operation: 'ChemblService.getAssays',
};

/** Raw upstream document record: exactly the fields {@link normalizeDocument} reads. */
interface RawDocument {
  authors?: string | null;
  doc_type?: string | null;
  /** Always present on a list record: it is what the lookup matched the record by. */
  document_chembl_id: string;
  doi?: string | null;
  first_page?: string | null;
  issue?: string | null;
  journal?: string | null;
  last_page?: string | null;
  patent_id?: string | null;
  /** An integer upstream. */
  pubmed_id?: number | string | null;
  title?: string | null;
  volume?: string | null;
  /** An integer upstream. */
  year?: number | string | null;
}

/** Every key of {@link RawDocument}, tied to it both ways by `satisfies`, as {@link ASSAY_FIELD_SET} is to {@link RawAssay}. */
const DOCUMENT_FIELD_SET = {
  authors: true,
  doc_type: true,
  document_chembl_id: true,
  doi: true,
  first_page: true,
  issue: true,
  journal: true,
  last_page: true,
  patent_id: true,
  pubmed_id: true,
  title: true,
  volume: true,
  year: true,
} satisfies Record<keyof RawDocument, true>;

/** The raw document fields a lookup requests, in {@link RawDocument} order. */
export const DOCUMENT_FIELDS: readonly string[] = Object.keys(DOCUMENT_FIELD_SET);

/**
 * A PubMed ID as its digit string, the form PubMed tools take. ChEMBL ships it as
 * an integer; a value that is not a positive whole number reads as `null`.
 */
function toPubmedIdOrNull(value: unknown): string | null {
  const pmid = toNumberOrNull(value);
  return pmid !== null && Number.isSafeInteger(pmid) && pmid > 0 ? String(pmid) : null;
}

/** One raw document record as the flat domain {@link Document}. Reads every field of {@link RawDocument} and no other. */
export function normalizeDocument(raw: RawDocument): Document {
  return {
    document_chembl_id: raw.document_chembl_id,
    doc_type: toStringOrNull(raw.doc_type),
    title: toStringOrNull(raw.title),
    authors: toStringOrNull(raw.authors),
    journal: toStringOrNull(raw.journal),
    year: toNumberOrNull(raw.year),
    volume: toStringOrNull(raw.volume),
    issue: toStringOrNull(raw.issue),
    first_page: toStringOrNull(raw.first_page),
    last_page: toStringOrNull(raw.last_page),
    pubmed_id: toPubmedIdOrNull(raw.pubmed_id),
    doi: toStringOrNull(raw.doi),
    patent_id: toStringOrNull(raw.patent_id),
  };
}

const DOCUMENT_LOOKUP: ChemblIdLookup<'document', RawDocument, Document> = {
  entity: 'document',
  fields: DOCUMENT_FIELDS,
  normalize: normalizeDocument,
  operation: 'ChemblService.getDocuments',
};

/**
 * The top-level fields of a raw molecule record {@link normalizeMolecule} reads
 * from a list or by-resource answer: {@link RawMolecule} less `similarity`, which
 * only the similarity endpoint sends, and the form flags and approval year the
 * drug-info reads take.
 */
type RawMoleculeRow = Omit<
  RawMolecule,
  'black_box_warning' | 'first_approval' | 'similarity' | 'withdrawn_flag'
>;

/**
 * Every key of {@link RawMoleculeRow}, tied to it both ways by `satisfies`, as
 * {@link ASSAY_FIELD_SET} is to {@link RawAssay}. ChEMBL returns a nested object
 * (`molecule_structures`, `molecule_properties`, `molecule_hierarchy`) whole
 * whatever dotted `only=` name asks for, so only top-level names go out.
 */
const MOLECULE_FIELD_SET = {
  max_phase: true,
  molecule_chembl_id: true,
  molecule_hierarchy: true,
  molecule_properties: true,
  molecule_structures: true,
  molecule_type: true,
  pref_name: true,
} satisfies Record<keyof RawMoleculeRow, true>;

/** The raw molecule fields a lookup requests, in {@link RawMoleculeRow} order. */
export const MOLECULE_FIELDS: readonly string[] = Object.keys(MOLECULE_FIELD_SET);

/**
 * One raw molecule record as the flat domain {@link Molecule}. The one place the
 * parent rule lives ({@link Molecule.parent_chembl_id}): every molecule surface and
 * both family-keyed reads (drug info, bioactivities across alternate forms) take
 * the parent from here.
 */
export function normalizeMolecule(raw: RawMolecule): Molecule {
  const structures = raw.molecule_structures ?? {};
  const props = raw.molecule_properties ?? {};
  const moleculeChemblId = raw.molecule_chembl_id ?? '';
  const molecule: Molecule = {
    molecule_chembl_id: moleculeChemblId,
    parent_chembl_id: toStringOrNull(raw.molecule_hierarchy?.parent_chembl_id) ?? moleculeChemblId,
    pref_name: toStringOrNull(raw.pref_name),
    canonical_smiles: toStringOrNull(structures.canonical_smiles),
    standard_inchi_key: toStringOrNull(structures.standard_inchi_key),
    full_molformula: toStringOrNull(props.full_molformula),
    mw_freebase: toNumberOrNull(props.mw_freebase),
    alogp: toNumberOrNull(props.alogp),
    num_ro5_violations: toNumberOrNull(props.num_ro5_violations),
    qed_weighted: toNumberOrNull(props.qed_weighted),
    max_phase: toNumberOrNull(raw.max_phase),
    molecule_type: toStringOrNull(raw.molecule_type),
  };
  // Only the similarity endpoint supplies a Tanimoto percent; every other
  // search mode omits the key, so absent stays absent rather than becoming null.
  if (raw.similarity != null) {
    molecule.similarity = toNumberOrNull(raw.similarity);
  }
  return molecule;
}

/**
 * The local `max_phase_min` check for a by-resource record, which has no filter
 * of its own: a recorded phase at or above `min`. A null phase never passes, even
 * at 0; no `min` keeps every record.
 */
export function passesMaxPhaseMin(molecule: Molecule, min: number | undefined): boolean {
  return min === undefined || (molecule.max_phase !== null && molecule.max_phase >= min);
}

const MOLECULE_LOOKUP: ChemblIdLookup<'molecule', RawMolecule, Molecule> = {
  entity: 'molecule',
  fields: MOLECULE_FIELDS,
  normalize: normalizeMolecule,
  operation: 'ChemblService.getMolecules',
};

/**
 * The ChEMBL upstream client. Holds the resolved config values and the spill-page
 * limiter; methods take the handler `Context` for correlated logging,
 * cancellation, and retry bindings, and an optional {@link CallDeadline} a caller
 * chaining several methods passes to keep them on one budget. Without one, each
 * method starts its own {@link CALL_DEADLINE_MS} budget at entry.
 */
export class ChemblService {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxPageSize: number;
  private readonly maxConcurrentPages: number;
  /**
   * Shared by every spill walk on this service, so CHEMBL_MAX_CONCURRENT_PAGES
   * bounds the page requests in flight across concurrent calls, not per call. It
   * sets only `maxConcurrent`, so it arms no timer and needs no teardown.
   */
  private readonly pagePacer: Pacer;
  /**
   * Requests this service has handed `pagePacer` that have not settled, queued or
   * running. The pacer is this service's alone and has no way to ask for a free slot
   * without recording a request, so {@link hasFreePageSlot} reads this instead.
   */
  private pacedRequests = 0;

  constructor(config: ServerConfig) {
    // Strip a trailing slash so URL joins are predictable.
    this.baseUrl = config.apiBaseUrl.replace(/\/+$/, '');
    this.timeoutMs = config.requestTimeoutMs;
    this.maxPageSize = config.maxPageSize;
    this.maxConcurrentPages = config.maxConcurrentPages;
    this.pagePacer = createPacer({
      name: 'chembl-spill-pages',
      maxConcurrent: config.maxConcurrentPages,
    });
  }

  // --- URL + fetch primitives -------------------------------------------

  /**
   * Build a `.json` resource URL with Django-style query params. An array value
   * repeats its key once per element, in order — the form ChEMBL reads a
   * multi-key `order_by` from.
   */
  private buildUrl(
    resource: string,
    params: Record<string, string | number | readonly string[] | undefined>,
  ): string {
    const url = new URL(`${this.baseUrl}/${resource}.json`);
    for (const [key, raw] of Object.entries(params)) {
      if (raw === undefined || raw === '') continue;
      if (typeof raw === 'object') {
        for (const value of raw) url.searchParams.append(key, value);
      } else {
        url.searchParams.set(key, String(raw));
      }
    }
    return url.toString();
  }

  /**
   * Fetch a single JSON resource through the full retry+parse pipeline.
   *
   * Wraps the fetch so any upstream failure is re-thrown as a clean, leak-free
   * domain error ({@link sanitizeUpstreamError}). Without this catch the raw
   * framework `McpError` — carrying `statusCode`, `responseBody`,
   * and the upstream URL in its `data` — would propagate to the client on a
   * public server. This is the single chokepoint for every ChEMBL call.
   *
   * Every attempt draws on `deadline`: no request starts once it is spent, and
   * `withRetry` stops its ladder at the expiry, or before an exponential backoff
   * that would outlast it — either surfacing as the retryable `upstream_timeout`,
   * its `retry_deadline_exceeded` cause kept for {@link isRetryBudgetStop}. A
   * `Retry-After` wait that would outlast the budget rethrows the attempt's own
   * error instead (e.g. `rate_limited`), since waiting out the window the upstream
   * named is still the caller's move, unless the attempt's other request is still
   * running: the outcome of that one then stands. When that outcome is the read
   * running out of time with no answer, and ChEMBL's latest HTTP response to the
   * read was a 429 (a second request's, dropped while the first ran on, included),
   * the read fails as that `rate_limited` rather than as the timeout
   * ({@link rateLimitInPlaceOfTimeout}); a definitive response still settles the call
   * as itself.
   *
   * {@link runAttempt} runs each attempt: one request, or two side by side once the
   * budget has no room for another full attempt, which `hedge: false` and
   * `maxRetries: 0` both hold to one. A read sends that second request once, on top of
   * its first and `maxRetries` more. A `paced` request queues on the spill-page
   * limiter, so a retry re-queues and the wait is charged to the budget;
   * `signal` replaces `ctx.signal` for a walk that can abandon its own requests;
   * `onAnswer` reports how long the request that answered took, so a walk can time a
   * page without its failed attempts; `structureQuery` marks a similarity or
   * substructure search, whose 500 for an unparseable query SMILES is neither retried
   * nor reported as an outage ({@link sanitizeUpstreamError}). A caller abort is
   * rethrown as the caller's reason, never sanitized into an upstream failure.
   */
  private async fetchJson<T>(
    url: string,
    operation: string,
    ctx: Context,
    deadline: CallDeadline,
    request: JsonFetchOptions = {},
  ): Promise<T> {
    /**
     * `Context extends RequestContext`, so the handler ctx is the parent directly —
     * a hand-copied field list would silently drop `sessionId` and the `extra`
     * correlation bag as the shape grows. The derived context exists only to label
     * `operation` for this fetch; the framework's log and error sinks project any
     * context down to the declared `RequestContext` fields before serializing, so
     * no handler machinery rides along.
     */
    const reqCtx = requestContextService.createRequestContext({
      operation,
      parentContext: ctx,
    });
    const isTransient = (error: unknown) =>
      // An unparseable query SMILES fails the same way on every attempt.
      !(request.structureQuery && isUnparseableStructure(error)) && defaultIsTransient(error);
    const maxRetries = request.maxRetries ?? MAX_RETRIES;
    const read: JsonRead = {
      attempts: 0,
      deadline,
      doubled: false,
      isTransient,
      maxRetries,
      operation,
      reqCtx,
      request,
      url,
    };
    try {
      if (deadline.expired) {
        throw timeout('The call spent its upstream time budget before this request started.', {
          budgetMs: deadline.budgetMs,
        });
      }
      return await withRetry(({ signal }) => this.runAttempt<T>(read, signal), {
        operation,
        context: reqCtx,
        baseDelayMs: RETRY_BASE_DELAY_MS,
        signal: request.signal ?? ctx.signal,
        deadlineMs: deadline.remainingMs,
        maxRetries,
        isTransient: (error) => !read.doubled && isTransient(error),
      });
    } catch (err) {
      ctx.signal.throwIfAborted();
      throw sanitizeUpstreamError(rateLimitInPlaceOfTimeout(err, read), operation, {
        structureQuery: request.structureQuery,
      });
    }
  }

  /**
   * One attempt at a read. While the budget holds another full attempt after this
   * one, it is a single request cut at CHEMBL_REQUEST_TIMEOUT_MS. Once it does not,
   * a cut would leave the retry less time than the read has already taken, so the
   * request runs on what the budget has left, and a second goes out beside it when
   * CHEMBL_REQUEST_TIMEOUT_MS passes unanswered: a slow read finishes on the first,
   * a hung one is answered by the second. The first may never settle, so the second
   * takes the read's remaining retries without using one up, and keeps the backoffs
   * they would have had after a cut: an upstream that refuses for a while is still
   * asked as late as it would have been. The first answer settles the attempt, as
   * does the first failure a retry would not change; a transient failure waits for
   * the side still running. Settling cancels whatever is left.
   *
   * Each request of a `paced` read takes its own page slot, and the second goes out
   * only into a free one. With none, the first is cut and the read retried as if the
   * budget could repeat it: hung requests would otherwise hold every slot to the
   * deadline, with each second request and every other call's page queued behind them.
   */
  private async runAttempt<T>(read: JsonRead, attemptSignal: AbortSignal): Promise<T> {
    const { deadline, isTransient, maxRetries, operation, reqCtx, request } = read;
    const hedge = (request.hedge ?? true) && maxRetries > 0;
    const settled = new AbortController();
    const attempt = AbortSignal.any([attemptSignal, settled.signal]);
    let secondRequest: ReturnType<typeof setTimeout> | undefined;
    let running = 0;
    const earlierAttempts = read.attempts++;
    try {
      const answer = await new Promise<{ body: T; tookMs: number }>((resolve, reject) => {
        const race = (side: Promise<{ body: T; tookMs: number }>) => {
          running += 1;
          side.then(resolve, (error: unknown) => {
            running -= 1;
            if (running === 0 || !isTransient(error)) reject(error);
          });
        };
        const startSecond = () => {
          // A deadline or caller abort can land in the same tick as the timer.
          if (attempt.aborted) return;
          if (request.paced && !this.hasFreePageSlot()) {
            reject(timeout('The request timed out with no page slot free for a second one.'));
            return;
          }
          read.doubled = true;
          race(
            withRetry(({ signal }) => ask(signal), {
              operation,
              context: reqCtx,
              baseDelayMs: RETRY_BASE_DELAY_MS * 2 ** earlierAttempts,
              signal: attempt,
              deadlineMs: deadline.remainingMs,
              maxRetries: maxRetries - earlierAttempts,
              isTransient,
            }),
          );
        };
        const ask = async (askSignal: AbortSignal, onRunToBudget?: () => void) => {
          const startedAt = Date.now();
          const send = async (signal: AbortSignal) => {
            // Read as the request goes out: a wait for a page slot has already been charged.
            const { remainingMs } = deadline;
            const runToBudget = hedge && remainingMs < 2 * this.timeoutMs + RETRY_BASE_DELAY_MS;
            // A second request with less time left than a backoff takes would only be abandoned.
            const secondHasTime = remainingMs > this.timeoutMs + RETRY_BASE_DELAY_MS;
            if (runToBudget && secondHasTime) onRunToBudget?.();
            const response = await fetchWithTimeout(
              read.url,
              runToBudget ? remainingMs : Math.min(this.timeoutMs, remainingMs),
              reqCtx,
              {
                signal,
                headers: { Accept: 'application/json', 'User-Agent': 'chembl-mcp-server' },
              },
            ).catch((error: unknown) => {
              noteHttpFailure(read, error);
              throw error;
            });
            return (await response.json()) as T;
          };
          const body = await (request.paced ? this.runPaced(send, askSignal) : send(askSignal));
          return { body, tookMs: Date.now() - startedAt };
        };
        race(
          ask(attempt, () => {
            secondRequest = setTimeout(startSecond, this.timeoutMs);
          }),
        );
      });
      request.onAnswer?.(answer.tookMs);
      return answer.body;
    } finally {
      clearTimeout(secondRequest);
      settled.abort();
    }
  }

  /** Run `task` on the spill-page limiter, counted in {@link pacedRequests} from the queue to its settling, cancelled while queued included. */
  private async runPaced<R>(
    task: (signal: AbortSignal) => Promise<R>,
    signal: AbortSignal,
  ): Promise<R> {
    this.pacedRequests += 1;
    try {
      return await this.pagePacer.run(task, { signal });
    } finally {
      this.pacedRequests -= 1;
    }
  }

  /**
   * Whether a page request sent now would take a slot without queueing. Reads
   * {@link pacedRequests} rather than probing the limiter, since the limiter
   * records any task it is handed in its wait, queue-depth, and shed metrics.
   */
  private hasFreePageSlot(): boolean {
    return this.pacedRequests < this.maxConcurrentPages;
  }

  /** {@link fetchJson} for a list or search route: a 404 fails as the outage it is ({@link listRouteFailure}). */
  private async fetchList<T>(
    url: string,
    operation: string,
    ctx: Context,
    deadline: CallDeadline,
    request?: JsonFetchOptions,
  ): Promise<T> {
    try {
      return await this.fetchJson<T>(url, operation, ctx, deadline, request);
    } catch (err) {
      throw listRouteFailure(err, operation);
    }
  }

  /**
   * Look records of one entity up by ChEMBL ID in a single list request — the
   * batch contract every by-ID-list tool shares. `ids` arrive canonical (trimmed
   * and uppercased by the input schema: ChEMBL's `__in` matches case-exactly), so
   * repeats collapse to their first occurrence here. The first
   * {@link ID_LOOKUP_CAP} distinct IDs go out as one
   * `/<entity>.json?<entity>_chembl_id__in=…&limit=<count>&only=<fields>` through
   * {@link fetchJson} on the caller's `deadline`, and the rest come back deferred.
   * `limit` is the looked-up count because ChEMBL's default page is 20 rows.
   * ChEMBL answers in its own order and drops, with HTTP 200, any ID it holds no
   * record of that entity for, so records go back in request order and misses are
   * the looked-up IDs no record matched. An upstream failure fails the lookup
   * whole: one request leaves no per-ID failure to report. A 404 on the request
   * is that failure too (`upstream_unavailable`, {@link listRouteFailure}), never
   * a not-found.
   */
  private async lookupByChemblIds<
    E extends string,
    Raw extends Partial<Record<`${E}_chembl_id`, string | null>>,
    T,
  >(
    lookup: ChemblIdLookup<E, Raw, T>,
    ids: readonly string[],
    ctx: Context,
    deadline: CallDeadline,
  ): Promise<BatchLookup<T>> {
    const distinct = [...new Set(ids)];
    const looked = distinct.slice(0, ID_LOOKUP_CAP);
    const idField = `${lookup.entity}_chembl_id` as const;
    const url = this.buildUrl(lookup.entity, {
      [`${idField}__in`]: looked.join(','),
      limit: looked.length,
      only: lookup.fields.join(','),
    });
    const body = await this.fetchList<Partial<Record<`${E}s`, Raw[]>>>(
      url,
      lookup.operation,
      ctx,
      deadline,
    );
    const byId = new Map<string, Raw>();
    for (const raw of body[`${lookup.entity}s` as const] ?? []) {
      const id = toStringOrNull(raw[idField]);
      if (id) byId.set(id, raw);
    }
    const items: T[] = [];
    const notFoundIds: string[] = [];
    for (const id of looked) {
      const raw = byId.get(id);
      if (raw) items.push(lookup.normalize(raw));
      else notFoundIds.push(id);
    }
    return { items, notFoundIds, deferredIds: distinct.slice(ID_LOOKUP_CAP) };
  }

  /**
   * Search curated mechanism and indication records on one upstream deadline. The
   * first {@link ID_LOOKUP_CAP} distinct targets are searched, the rest deferred.
   */
  async searchDrugs(options: DrugSearchOptions, ctx: Context): Promise<DrugSearchResult> {
    const deadline = new CallDeadline(CALL_DEADLINE_MS);
    return await searchDrugRecords(
      async (resource, params) => {
        ctx.signal.throwIfAborted();
        try {
          return await this.fetchJson(
            this.buildUrl(resource, params),
            'ChemblService.searchDrugs',
            ctx,
            deadline,
          );
        } catch (error) {
          if (!(error instanceof McpError)) throw error;
          const rejectedFormLookup =
            resource === 'molecule' && error.code === JsonRpcErrorCode.ValidationError;
          if (error.code !== JsonRpcErrorCode.NotFound && !rejectedFormLookup) throw error;
          throw serviceUnavailable(
            'The ChEMBL drug search endpoint is currently unavailable.',
            {
              reason: 'upstream_unavailable',
              recovery: {
                hint: 'Retry shortly. If it persists, ChEMBL may be down (ChemblService.searchDrugs).',
              },
            },
            { cause: error },
          );
        }
      },
      options,
      { maxPageSize: this.maxPageSize, targetCap: ID_LOOKUP_CAP },
      ctx,
    );
  }

  /** All pages and supporting lookups in a single search share one deadline. */
  private recordReader(operation: string, ctx: Context): ReadRecords {
    const deadline = new CallDeadline(CALL_DEADLINE_MS);
    return (resource, params) => {
      ctx.signal.throwIfAborted();
      return this.fetchList(this.buildUrl(resource, params), operation, ctx, deadline);
    };
  }

  /** A page of metabolism records in ascending met_id order. */
  searchMetabolism(options: MetabolismOptions, ctx: Context) {
    return searchMetabolism(
      this.recordReader('ChemblService.searchMetabolism', ctx),
      options,
      this.maxPageSize,
      ctx,
    );
  }

  /** Match exact molecule records before assigning the reported alerts. */
  getStructuralAlerts(options: StructuralAlertOptions, ctx: Context) {
    return getStructuralAlerts(
      this.recordReader('ChemblService.getStructuralAlerts', ctx),
      options,
      this.maxPageSize,
      ID_LOOKUP_CAP,
    );
  }

  // --- Molecules ---------------------------------------------------------

  /**
   * Name / ChEMBL ID / InChIKey search, routed by the shape of the query.
   *
   * A canonical ChEMBL ID or an InChIKey in any letter case goes
   * to {@link lookupMoleculeByIdentifier}, with or without `max_phase_min`.
   * Everything else goes to the ChEMBL Elasticsearch-backed `/molecule/search`
   * endpoint, which matches names, synonyms, and IDs in one query. Routing
   * identifiers away from it is what makes the count honest: an InChIKey there
   * ranks its one real hit first and then pads with unrelated compounds,
   * reporting the 10000 `max_result_window` as the total, and a ChEMBL ID returns
   * its salts beside it. The by-resource lookup is a fetch with no filter of its
   * own, so `max_phase_min` is checked here against the record's own phase
   * ({@link passesMaxPhaseMin}) and never sent upstream. A lowercase ChEMBL ID
   * stays a name query.
   *
   * `opts.offset` is the caller's window into the match set — the tool derives it
   * from a redeemed pagination cursor. Validate it before it gets here: ChEMBL
   * answers 200 with page one for an offset it rejects rather than erroring, so a
   * bad offset would return page one labelled as some later page.
   *
   * A fuzzy-path total equal to {@link NAME_SEARCH_CEILING} is flagged
   * `totalCountCapped`, and passed through unchanged. The fuzzy endpoint answers
   * no match with an empty page, so a 404 from it fails as `upstream_unavailable`
   * ({@link listRouteFailure}).
   */
  async searchMolecules(
    opts: SearchMoleculesOptions,
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
  ): Promise<MoleculePage> {
    if (CHEMBL_ID.test(opts.query) || INCHI_KEY.test(opts.query)) {
      return await this.lookupMoleculeByIdentifier(opts, ctx, deadline);
    }
    const params: Record<string, string | number | undefined> = {
      q: opts.query,
      limit: opts.limit,
      offset: opts.offset ?? 0,
    };
    if (opts.maxPhaseMin !== undefined) {
      params.max_phase__gte = opts.maxPhaseMin;
    }
    const url = this.buildUrl('molecule/search', params);
    const operation = 'ChemblService.searchMolecules';
    const raw = await this.fetchList<{ molecules?: RawMolecule[]; page_meta?: RawPageMeta }>(
      url,
      operation,
      ctx,
      deadline,
    );
    const items = (raw.molecules ?? []).map((m) => normalizeMolecule(m));
    const totalCount = raw.page_meta?.total_count ?? items.length;
    return { items, totalCount, totalCountCapped: totalCount === NAME_SEARCH_CEILING };
  }

  /**
   * Resolve a query that is itself an identifier through `/molecule/{id}.json` —
   * the by-resource lookup ChEMBL serves for a ChEMBL ID and an InChIKey alike,
   * both answering with the same single molecule object, so {@link getMolecule}
   * covers the fetch and the parse for either shape.
   *
   * A well-formed identifier ChEMBL does not hold 404s, which `fetchJson` raises
   * as a sanitized `notFound`. A search reports "nothing matched" as an empty
   * page rather than a failed call, so the miss is absorbed into that shape and
   * the tool's empty-result notice fires exactly as it does for a fuzzy search
   * with no hits. Any other failure is a real one and still propagates.
   *
   * `opts.maxPhaseMin` is checked on the record ({@link passesMaxPhaseMin}): one
   * it drops is an empty page over a total of 0, the same miss.
   *
   * The hit is the entire result set, so the caller's window is applied to a
   * one-row list: the record at offset 0, an empty page over a total of 1 past
   * it. That reads as an exhausted walk instead of serving the same record again
   * under a later offset — the answer a redeemed cursor cannot be misled by.
   */
  private async lookupMoleculeByIdentifier(
    opts: SearchMoleculesOptions,
    ctx: Context,
    deadline: CallDeadline,
  ): Promise<MoleculePage> {
    const offset = opts.offset ?? 0;
    try {
      const molecule = await this.getMolecule(opts.query.toUpperCase(), ctx, deadline);
      const kept = passesMaxPhaseMin(molecule, opts.maxPhaseMin);
      return {
        items: (kept ? [molecule] : []).slice(offset, offset + opts.limit),
        totalCount: kept ? 1 : 0,
        totalCountCapped: false,
      };
    } catch (err) {
      if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
        return { items: [], totalCount: 0, totalCountCapped: false };
      }
      throw err;
    }
  }

  /**
   * Structure search routed by mode to the matching ChEMBL endpoint:
   * `/molecule/{smiles}` (exact), `/similarity/{smiles}/{threshold}` (similarity),
   * `/substructure/{smiles}` (substructure). The SMILES is path-segment encoded.
   * `opts.offset` windows the similarity/substructure list the same way it does in
   * {@link searchMolecules}, and carries the same caller-validates constraint.
   *
   * The similarity/substructure endpoints return a `{ molecules, page_meta }`
   * list envelope, an empty one when nothing matches, so a 404 from either fails
   * as `upstream_unavailable` ({@link listRouteFailure}). The exact endpoint
   * (`/molecule/{smiles}`) is the by-resource fetch: on a hit it returns a single
   * molecule object at the top level (no `molecules` key). Detect the
   * single-object shape so an exact match is not silently dropped. That route
   * ignores `offset`, so the one hit is windowed here the way
   * {@link lookupMoleculeByIdentifier} windows its record. It answers one empty
   * `text/html` 404 for a structure ChEMBL does not hold, a SMILES it cannot read,
   * and a compound it holds written other than its canonical SMILES, so the 404
   * is a miss: an empty page whose `exactStructureMiss` tells it apart from a hit
   * `maxPhaseMin` dropped, and says which of those {@link explainExactMiss} found.
   *
   * `opts.maxPhaseMin` rides the similarity and substructure routes as
   * `max_phase__gte`. The exact route is a by-resource fetch, so — as in
   * {@link searchMolecules} — no filter is staked on it: its one hit is kept only
   * when its own `max_phase` is at or above the minimum, and a null phase fails.
   *
   * A substructure total equal to {@link SUBSTRUCTURE_SEARCH_CEILING} is flagged
   * `totalCountCapped`, and passed through unchanged. ChEMBL applies a filter to
   * only the first hits up to that ceiling, so a filtered substructure search is
   * flagged as well when its unfiltered total reaches it
   * ({@link fetchFilteredSubstructure}): the filtered total is then a lower bound.
   */
  async structureSearch(
    opts: StructureSearchOptions,
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
  ): Promise<MoleculePage> {
    const smiles = encodeURIComponent(opts.structure);
    let resource: string;
    if (opts.searchType === 'exact') {
      resource = `molecule/${smiles}`;
    } else if (opts.searchType === 'similarity') {
      resource = `similarity/${smiles}/${opts.similarityThreshold}`;
    } else {
      resource = `substructure/${smiles}`;
    }
    const url = this.buildUrl(resource, {
      limit: opts.limit,
      offset: opts.offset ?? 0,
      max_phase__gte: opts.searchType === 'exact' ? undefined : opts.maxPhaseMin,
    });
    const operation = `ChemblService.structureSearch.${opts.searchType}`;
    let raw: RawStructurePage;
    let unfilteredTotal: number | undefined;
    try {
      if (opts.searchType === 'substructure' && opts.maxPhaseMin !== undefined) {
        [raw, unfilteredTotal] = await this.fetchFilteredSubstructure(
          url,
          resource,
          operation,
          ctx,
          deadline,
        );
      } else {
        raw = await this.fetchJson<RawStructurePage>(url, operation, ctx, deadline, {
          // The exact lookup answers a SMILES it cannot read with 404, not 500.
          structureQuery: opts.searchType !== 'exact',
        });
      }
    } catch (err) {
      // The exact route's 404 is a miss; a list route's is the route gone.
      if (
        opts.searchType === 'exact' &&
        err instanceof McpError &&
        err.code === JsonRpcErrorCode.NotFound
      ) {
        return {
          items: [],
          totalCount: 0,
          totalCountCapped: false,
          exactStructureMiss: await this.explainExactMiss(opts.structure, ctx, deadline),
        };
      }
      throw listRouteFailure(err, operation);
    }

    // Exact match returns a single molecule object (top-level molecule_chembl_id),
    // not a list envelope. Wrap it so the row is surfaced.
    if (raw.molecules === undefined && raw.molecule_chembl_id !== undefined) {
      const hit = normalizeMolecule(raw);
      const kept = passesMaxPhaseMin(hit, opts.maxPhaseMin);
      const offset = opts.offset ?? 0;
      return {
        items: (kept ? [hit] : []).slice(offset, offset + opts.limit),
        totalCount: kept ? 1 : 0,
        totalCountCapped: false,
      };
    }

    const items = (raw.molecules ?? []).map((m) => normalizeMolecule(m));
    const totalCount = raw.page_meta?.total_count ?? items.length;
    return {
      items,
      totalCount,
      totalCountCapped:
        opts.searchType === 'substructure' &&
        (totalCount === SUBSTRUCTURE_SEARCH_CEILING ||
          unfilteredTotal === SUBSTRUCTURE_SEARCH_CEILING),
    };
  }

  /**
   * Why the exact route found no compound for `structure`, from one `flexmatch`
   * request on the molecule list. Best effort, since the miss is already answered:
   * one attempt cut at CHEMBL_REQUEST_TIMEOUT_MS or at what `deadline` has left,
   * and a failure reads as `unresolved`, logged by reason. A caller abort rethrows.
   * `not_held` needs ChEMBL to count zero matches: an answer without a count, or
   * one counting matches it does not list, is `unresolved` too.
   */
  private async explainExactMiss(
    structure: string,
    ctx: Context,
    deadline: CallDeadline,
  ): Promise<ExactStructureMiss> {
    const url = this.buildUrl('molecule', {
      molecule_structures__canonical_smiles__flexmatch: structure,
      limit: EXACT_MISS_MATCH_CAP,
      only: 'molecule_chembl_id',
    });
    const operation = 'ChemblService.explainExactMiss';
    try {
      const raw = await this.fetchList<RawStructurePage>(url, operation, ctx, deadline, {
        maxRetries: 0,
      });
      const moleculeIds = (raw.molecules ?? []).flatMap(
        (m) => toStringOrNull(m.molecule_chembl_id) ?? [],
      );
      const total = raw.page_meta?.total_count;
      if (moleculeIds.length > 0) {
        return { kind: 'same_connectivity', moleculeIds, total: total ?? moleculeIds.length };
      }
      if (total !== 0) return { kind: 'unresolved' };
      // `.` separates components in SMILES and appears nowhere else in it.
      return { kind: structure.includes('.') ? 'multi_component' : 'not_held' };
    } catch (error) {
      ctx.signal.throwIfAborted();
      // fetchJson keeps the raw failure, the only one that carries the body, as the cause.
      if (error instanceof McpError && isFailureNaming(error.cause, 400, [NO_INCHI_KEY_MARKER])) {
        return { kind: 'no_inchi_key' };
      }
      ctx.log.debug('Exact-structure miss lookup failed — the miss stays unexplained.', {
        reason: error instanceof McpError ? error.data?.reason : undefined,
      });
      return { kind: 'unresolved' };
    }
  }

  /**
   * A filtered substructure page and the route's unfiltered total, requested
   * concurrently on the call's deadline. ChEMBL applies a filter to only the first
   * {@link SUBSTRUCTURE_SEARCH_CEILING} hits of a substructure search, so the
   * filtered total cannot say whether that ceiling cut it; the unfiltered total
   * of one row can. Either request failing fails the call: the first failure is
   * thrown and the other request abandoned, and a caller abort rethrows as the
   * caller's reason. The total is `undefined` when ChEMBL sends no `page_meta`.
   */
  private async fetchFilteredSubstructure(
    url: string,
    resource: string,
    operation: string,
    ctx: Context,
    deadline: CallDeadline,
  ): Promise<[RawStructurePage, number | undefined]> {
    const abandon = new AbortController();
    const request = { structureQuery: true, signal: AbortSignal.any([ctx.signal, abandon.signal]) };
    const state: { failure?: unknown } = {};
    /** Settles with the response, or with `undefined` once it failed — never rejects. */
    const settle = <T>(pending: Promise<T>): Promise<T | undefined> =>
      pending.catch((error: unknown): undefined => {
        state.failure ??= error;
        abandon.abort();
      });
    const countUrl = this.buildUrl(resource, { limit: 1, offset: 0, only: 'molecule_chembl_id' });
    const [page, count] = await Promise.all([
      settle(this.fetchJson<RawStructurePage>(url, operation, ctx, deadline, request)),
      settle(
        this.fetchJson<{ page_meta?: RawPageMeta }>(
          countUrl,
          `${operation}.unfilteredTotal`,
          ctx,
          deadline,
          request,
        ),
      ),
    ]);
    if (page === undefined || count === undefined) {
      ctx.signal.throwIfAborted();
      throw state.failure;
    }
    return [page, count.page_meta?.total_count];
  }

  /** Fetch a single molecule by ChEMBL ID. */
  async getMolecule(
    id: string,
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
  ): Promise<Molecule> {
    const url = this.buildUrl(`molecule/${encodeURIComponent(id)}`, {});
    const raw = await this.fetchJson<RawMolecule>(url, 'ChemblService.getMolecule', ctx, deadline);
    return normalizeMolecule(raw);
  }

  /** The molecule record with its own approval year and flags — the anchor of {@link getDrugInfo}. */
  private async getMoleculeApproval(
    id: string,
    ctx: Context,
    deadline: CallDeadline,
  ): Promise<{ firstApproval: number | null; flags: FormFlags; molecule: Molecule }> {
    const url = this.buildUrl(`molecule/${encodeURIComponent(id)}`, {});
    const raw = await this.fetchJson<RawMolecule>(
      url,
      'ChemblService.getMoleculeApproval',
      ctx,
      deadline,
    );
    return {
      firstApproval: toNumberOrNull(raw.first_approval),
      flags: normalizeFormFlags(raw),
      molecule: normalizeMolecule(raw),
    };
  }

  /**
   * Look molecules up by ChEMBL molecule ID: one `/molecule.json` request,
   * {@link lookupByChemblIds}. Records come back unfiltered; the caller applies any
   * `max_phase_min` with {@link passesMaxPhaseMin}.
   */
  async getMolecules(
    ids: readonly string[],
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
  ): Promise<BatchLookup<Molecule>> {
    return await this.lookupByChemblIds(MOLECULE_LOOKUP, ids, ctx, deadline);
  }

  // --- Targets -----------------------------------------------------------

  /**
   * Resolve ChEMBL targets by exact identifiers or by name. New name walks merge
   * preferred names and component synonyms. Explicit exact synonym filters and
   * legacy cursors keep the original filtered list. Every request goes to the
   * `/target` list route, which answers no match with an empty page, so a 404
   * that fails the call fails as `upstream_unavailable` ({@link listRouteFailure}).
   */
  async searchTargets(
    opts: SearchTargetsOptions,
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
  ): Promise<TargetPage> {
    try {
      return await this.walkTargetList(opts, ctx, deadline);
    } catch (err) {
      throw listRouteFailure(err, 'ChemblService.searchTargets');
    }
  }

  /**
   * {@link searchTargets} with each request's failure as fetched, which a name
   * walk's fallback reads: a fresh walk answers from the preferred list when its
   * synonym or overlap lookup fails, a 404 included; a continuation fails the
   * page instead, a 404 or rejection of either lookup as `upstream_unavailable`.
   */
  private async walkTargetList(
    opts: SearchTargetsOptions,
    ctx: Context,
    deadline: CallDeadline,
  ): Promise<TargetPage> {
    const synonymKey = 'target_components__target_component_synonyms__component_synonym';
    const params: Record<string, string | number | undefined> = {
      limit: opts.limit,
      offset: opts.offset ?? 0,
    };
    if (opts.accession) params.target_components__accession = opts.accession;
    if (opts.geneSymbol) {
      params[`${synonymKey}__iexact`] = opts.geneSymbol;
    }
    if (opts.targetChemblId) params.target_chembl_id = opts.targetChemblId;
    if (opts.organism) params.organism__iexact = opts.organism;
    if (opts.targetType) params.target_type = opts.targetType;

    const fetchPage = async (
      filters: typeof params,
      {
        request,
        requestDeadline = deadline,
        allowMissingTotal = false,
      }: {
        request?: JsonFetchOptions | undefined;
        requestDeadline?: CallDeadline;
        allowMissingTotal?: boolean;
      } = {},
    ): Promise<Page<RawTarget> & { countUnavailable: boolean }> => {
      const raw = await this.fetchJson<{ targets?: RawTarget[]; page_meta?: RawPageMeta }>(
        this.buildUrl('target', filters),
        'ChemblService.searchTargets',
        ctx,
        requestDeadline,
        request,
      );
      const items = raw.targets ?? [];
      const totalCount = raw.page_meta?.total_count;
      const countUnavailable = totalCount == null;
      if (
        (filters.order_by || filters.only) &&
        (countUnavailable
          ? !allowMissingTotal
          : !Number.isSafeInteger(totalCount) || totalCount < 0)
      ) {
        throw serviceUnavailable('ChEMBL did not return a target match count.', {
          reason: 'upstream_unavailable',
          recovery: { hint: 'Retry the target search shortly.' },
        });
      }
      return { items, totalCount: totalCount ?? items.length, countUnavailable };
    };
    const normalizePage = ({ items, totalCount }: Page<RawTarget>): TargetPage => ({
      items: items.map((target) => this.normalizeTarget(target)),
      totalCount,
    });

    const preferredFilter = { pref_name__icontains: opts.query };
    if (!opts.query || opts.geneSymbol || opts.targetChemblId || opts.offset !== undefined) {
      return normalizePage(await fetchPage({ ...params, ...preferredFilter }));
    }

    const position = opts.namePosition;
    const preferredOffset = position?.preferredOffset ?? 0;
    const ordered = { ...params, order_by: 'target_chembl_id' };
    const preferredRequest = fetchPage(
      { ...ordered, ...preferredFilter, offset: preferredOffset },
      { allowMissingTotal: position === undefined },
    );
    const preferredOnly = (page: Awaited<ReturnType<typeof fetchPage>>): TargetPage => ({
      ...normalizePage(page),
      ...(page.countUnavailable && { preferredCountUnavailable: true }),
      namePosition: {
        mode: 'preferred_only',
        preferredOffset: preferredOffset + page.items.length,
      },
    });
    if (position?.mode === 'preferred_only') return preferredOnly(await preferredRequest);

    const synonymFilter = { [`${synonymKey}__icontains`]: opts.query };
    const synonymOffset = position?.synonymOffset ?? 0;
    /** A fresh walk can use the preferred list if either extra request fails. */
    const extraRequest = position ? undefined : { maxRetries: 0 };
    const extraDeadline = position
      ? deadline
      : new CallDeadline(Math.min(8_000, deadline.remainingMs));
    const extras = { request: extraRequest, requestDeadline: extraDeadline };
    const [preferred, synonyms, overlap] = await Promise.allSettled([
      preferredRequest,
      fetchPage({ ...ordered, ...synonymFilter, offset: synonymOffset }, extras),
      fetchPage(
        {
          ...params,
          ...preferredFilter,
          ...synonymFilter,
          limit: 1,
          offset: 0,
          only: 'target_chembl_id',
        },
        extras,
      ),
    ]);
    ctx.signal.throwIfAborted();
    if (preferred.status === 'rejected') throw preferred.reason;
    if (synonyms.status === 'rejected' || overlap.status === 'rejected') {
      for (const branch of [synonyms, overlap]) {
        if (branch.status !== 'rejected') continue;
        const failure: unknown = branch.reason;
        /** The preferred list accepted the input. A rejection here is for our derived lookup. */
        if (
          position &&
          failure instanceof McpError &&
          (failure.code === JsonRpcErrorCode.NotFound ||
            failure.code === JsonRpcErrorCode.ValidationError)
        ) {
          throw serviceUnavailable(
            'ChEMBL could not continue the target synonym search.',
            {
              reason: 'upstream_unavailable',
              recovery: {
                hint: 'Wait briefly and retry this page with the same cursor and filters.',
              },
            },
            { cause: failure },
          );
        }
        if (
          position ||
          !(failure instanceof McpError) ||
          (failure.code !== JsonRpcErrorCode.ServiceUnavailable &&
            failure.code !== JsonRpcErrorCode.Timeout &&
            failure.code !== JsonRpcErrorCode.RateLimited &&
            failure.code !== JsonRpcErrorCode.NotFound &&
            failure.code !== JsonRpcErrorCode.ValidationError)
        ) {
          throw failure;
        }
      }
      return preferredOnly(preferred.value);
    }
    if (preferred.value.countUnavailable) return preferredOnly(preferred.value);

    /** One window per branch suffices: emitting a row consumes at most one row per branch. */
    const items: RawTarget[] = [];
    let preferredRead = 0;
    let synonymRead = 0;
    while (items.length < opts.limit) {
      const a = preferred.value.items[preferredRead];
      const b = synonyms.value.items[synonymRead];
      if (a && b && a.target_chembl_id === b.target_chembl_id) {
        items.push(a);
        preferredRead++;
        synonymRead++;
      } else if (a && (!b || (a.target_chembl_id ?? '') < (b.target_chembl_id ?? ''))) {
        items.push(a);
        preferredRead++;
      } else if (b) {
        items.push(b);
        synonymRead++;
      } else {
        break;
      }
    }

    return {
      ...normalizePage({
        items,
        totalCount:
          preferred.value.totalCount + synonyms.value.totalCount - overlap.value.totalCount,
      }),
      namePosition: {
        mode: 'merged',
        preferredOffset: preferredOffset + preferredRead,
        synonymOffset: synonymOffset + synonymRead,
      },
    };
  }

  /** Fetch a single target by ChEMBL target ID. */
  async getTarget(
    id: string,
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
  ): Promise<Target> {
    const url = this.buildUrl(`target/${encodeURIComponent(id)}`, {});
    const raw = await this.fetchJson<RawTarget>(url, 'ChemblService.getTarget', ctx, deadline);
    return this.normalizeTarget(raw);
  }

  private normalizeTarget(raw: RawTarget): Target {
    const components: TargetComponent[] = (raw.target_components ?? []).map((component) => {
      const geneSymbols = (component.target_component_synonyms ?? [])
        .filter((syn) => typeof syn.syn_type === 'string' && syn.syn_type.startsWith('GENE_SYMBOL'))
        .map((syn) => toStringOrNull(syn.component_synonym))
        .filter((s): s is string => s !== null);
      return {
        accession: toStringOrNull(component.accession),
        gene_symbols: geneSymbols,
      };
    });
    return {
      target_chembl_id: raw.target_chembl_id ?? '',
      pref_name: toStringOrNull(raw.pref_name),
      target_type: toStringOrNull(raw.target_type),
      organism: toStringOrNull(raw.organism),
      components,
    };
  }

  // --- Activities (bioactivity, the flagship) ---------------------------

  /**
   * Build the shared Django-style filter params for an activity query from the
   * caller's options. The page walks ({@link activityPageUrl}) and
   * {@link countActivities} (honest total) start here; a page layers on the
   * ordering + pchembl_value presence filter, the count layers on `limit: 1` and
   * `only=activity_id`.
   */
  private activityFilterParams(
    opts: GetActivitiesOptions,
  ): Record<string, string | number | undefined> {
    const params: Record<string, string | number | undefined> = {};
    if (opts.molecule?.scope === 'form') params.molecule_chembl_id = opts.molecule.id;
    if (opts.molecule?.scope === 'family') params.parent_molecule_chembl_id = opts.molecule.id;
    if (opts.targetChemblId) params.target_chembl_id = opts.targetChemblId;
    if (opts.assayChemblId) params.assay_chembl_id = opts.assayChemblId;
    if (opts.documentChemblId) params.document_chembl_id = opts.documentChemblId;
    if (opts.standardType) params.standard_type = opts.standardType;
    if (opts.standardRelation) params.standard_relation = opts.standardRelation;
    if (opts.excludeDuplicates) params.potential_duplicate = 0;
    if (opts.dataValidity) {
      params.data_validity_comment__isnull =
        opts.dataValidity === 'without_comment' ? 'true' : 'false';
    }
    if (opts.documentYearMin !== undefined) params.document_year__gte = opts.documentYearMin;
    if (opts.documentYearMax !== undefined) params.document_year__lte = opts.documentYearMax;
    if (opts.pchemblValueMin !== undefined) params.pchembl_value__gte = opts.pchemblValueMin;
    if (opts.assayType) params.assay_type = opts.assayType;
    if (opts.organism) params.target_organism__iexact = opts.organism;
    /**
     * ChEMBL answers `contains`, `icontains`, `startswith`, and `regex` on the variant
     * field with HTTP 400, so a mutation matches the whole recorded string through `iexact`.
     */
    if (opts.variant?.kind === 'wild_type') params.assay_variant_mutation__isnull = 'true';
    if (opts.variant?.kind === 'mutation') {
      params.assay_variant_mutation__iexact = opts.variant.mutation;
    }
    return params;
  }

  /**
   * Count measurements matching the caller's filters via `page_meta.total_count`,
   * WITHOUT the pchembl_value presence filter {@link streamActivities} applies — so
   * the result is the honest full total (measurements with AND without a derivable
   * pchembl_value). One `limit: 1` request selecting `activity_id` alone, since
   * only the total and returned list length matter. The handler reports this as `totalCount`, so the
   * preview's potency filter never silently redefines what the total represents.
   * The `/activity` list answers no match with an empty page, so a 404 fails as
   * `upstream_unavailable` ({@link listRouteFailure}). The request sits outside the
   * spill-page limiter and runs beside the page walk, so `signal` (replacing
   * `ctx.signal`) lets the caller cancel it when the walk fails.
   */
  async countActivities(
    opts: GetActivitiesOptions,
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
    signal?: AbortSignal,
  ): Promise<number> {
    const url = this.buildUrl('activity', {
      ...this.activityFilterParams(opts),
      limit: 1,
      offset: 0,
      only: 'activity_id',
    });
    const operation = 'ChemblService.countActivities';
    const raw = await this.fetchList<{ page_meta?: RawPageMeta; activities?: unknown[] }>(
      url,
      operation,
      ctx,
      deadline,
      signal && { signal },
    );
    return activityTotal(raw);
  }

  /**
   * The spelling ChEMBL records for `opts.standardType` under the caller's other
   * filters, matched case-insensitively — for a type the exact filter found no
   * rows for. Best effort: one `standard_type__iexact` request for one row, with no
   * retry, on a budget of its own ({@link STANDARD_TYPE_SPELLING_BUDGET_MS}, capped
   * by what `deadline` has left), so a hung lookup cannot hold an already-answered
   * zero-row call for the rest of the call's budget. Null when no case variant
   * matches, or when the request fails or its budget is spent; a caller abort
   * rethrows. The failure is logged by reason, a 404 as the `/activity` list
   * route missing ({@link listRouteFailure}).
   */
  async findStandardTypeSpelling(
    opts: GetActivitiesOptions,
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
  ): Promise<string | null> {
    const url = this.buildUrl('activity', {
      ...this.activityFilterParams({ ...opts, standardType: undefined }),
      standard_type__iexact: opts.standardType,
      limit: 1,
      offset: 0,
    });
    const budget = new CallDeadline(
      Math.min(STANDARD_TYPE_SPELLING_BUDGET_MS, deadline.remainingMs),
    );
    const operation = 'ChemblService.findStandardTypeSpelling';
    try {
      const raw = await this.fetchList<{ activities?: RawActivity[] }>(
        url,
        operation,
        ctx,
        budget,
        { maxRetries: 0 },
      );
      return toStringOrNull(raw.activities?.[0]?.standard_type);
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log.debug(
        'standard_type case-variant lookup failed — keeping the plain zero-hit notice.',
        {
          reason: error instanceof McpError ? error.data?.reason : undefined,
        },
      );
      return null;
    }
  }

  /**
   * The URL of one page of an activity view: the caller's filters, the view's
   * `pchembl_value` presence filter and total order, the window
   * `[offset, offset + pageSize)`, and the {@link ACTIVITY_FIELDS} selection. A
   * function of its arguments alone, so every walk over a view requests exactly the
   * same pages whatever order it issues them in. The inline page, cursor pages,
   * and every spill page are built here; the count ({@link countActivities})
   * reads only `page_meta` and selects `activity_id` alone.
   */
  private activityPageUrl(opts: GetActivitiesOptions, offset: number, pageSize: number): string {
    const nullPotency = opts.potencyView === 'null_potency';
    return this.buildUrl('activity', {
      ...this.activityFilterParams(opts),
      limit: pageSize,
      offset,
      only: ACTIVITY_FIELDS.join(','),
      /**
       * Potency-ranked view: most potent first, ties broken on the unique
       * `activity_id`. ChEMBL's order inside a `-pchembl_value` tie is not stable
       * from one request to the next, so without the second key a tie group that
       * straddles a page edge repeats some rows and drops others. ChEMBL reads the
       * two keys only as a repeated param — the comma form is HTTP 400.
       * Null-potency view: every pchembl_value is null, so only the primary key
       * orders it.
       */
      order_by: nullPotency ? ['activity_id'] : ['-pchembl_value', 'activity_id'],
      /**
       * ChEMBL sorts NULLs first for a descending sort, so an unfiltered preview is
       * dominated by measurements with no derivable pchembl_value. The default view
       * excludes them so the potency ranking is meaningful; the null-potency view is
       * the explicit, opt-in way to reach exactly those excluded rows. The honest
       * full count (which spans both) is recovered separately by countActivities,
       * leaving totalCount intact either way.
       */
      pchembl_value__isnull: nullPotency ? 'true' : 'false',
    });
  }

  /**
   * One page of an activity view ({@link activityPageUrl}): its raw rows and the
   * view's required `page_meta.total_count`. A page past the
   * last match is an empty 200, so a 404 fails as `upstream_unavailable`
   * ({@link listRouteFailure}) under the caller's `operation`; every other failure
   * passes through, its budget-stop `cause` included.
   */
  private async fetchActivityPage(
    opts: GetActivitiesOptions,
    offset: number,
    pageSize: number,
    ctx: Context,
    deadline: CallDeadline,
    operation: string,
    request?: JsonFetchOptions,
  ): Promise<{ rows: RawActivity[]; total: number }> {
    const raw = await this.fetchList<{ activities?: RawActivity[]; page_meta?: RawPageMeta }>(
      this.activityPageUrl(opts, offset, pageSize),
      operation,
      ctx,
      deadline,
      request,
    );
    if (!Array.isArray(raw.activities)) throw incompletePage();
    return { rows: raw.activities, total: activityTotal(raw) };
  }

  /**
   * Stream bioactivity rows as an async iterable, walking the view by offset from
   * `opts.offset` (default 0) in pages of `opts.pageSize` rows (default and cap
   * `CHEMBL_MAX_PAGE_SIZE`), one page at a time, until a short page or the view's
   * `page_meta.total_count` ends it. Feeds the tool's inline page drain, which
   * pulls only the page it returns; the stream is lazy, so it advances only as far
   * as the consumer pulls. A cancellation or a spent `deadline` throws rather than
   * ending the stream early, so a partial page never passes for a whole one. The
   * DataCanvas spill walks the view with {@link spillActivities} instead.
   *
   * Each page is built by {@link activityPageUrl}, never taken from
   * `page_meta.next`: ChEMBL writes the two-key ranked order back into `next` as a
   * Python list (`order_by=['-pchembl_value', 'activity_id']`), which it then
   * answers with HTTP 400.
   *
   * `opts.potencyView` selects which side of the `pchembl_value` presence split
   * is streamed; the two views partition the match set exactly and are never
   * merged (see {@link PotencyView}). The first page's `page_meta.total_count` is
   * reported via the `onTotal` callback — this is the count of the *selected
   * view*, not the full match count; the handler sources the honest total from
   * {@link countActivities}, or from this view total when a `pchembl_value`
   * floor makes the two equal. `signal` replaces `ctx.signal` for a caller that
   * cancels the stream while a request is in flight.
   */
  async *streamActivities(
    opts: GetActivitiesOptions,
    ctx: Context,
    onTotal?: (total: number) => void,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
    signal?: AbortSignal,
  ): AsyncGenerator<Activity> {
    const pageSize = Math.min(opts.pageSize ?? this.maxPageSize, this.maxPageSize);
    let offset = opts.offset ?? 0;

    for (let first = true; ; first = false) {
      const { rows, total } = await this.fetchActivityPage(
        opts,
        offset,
        pageSize,
        ctx,
        deadline,
        'ChemblService.streamActivities',
        signal && { signal },
      );
      if (first) onTotal?.(total);
      for (const row of rows) {
        yield normalizeActivity(row);
      }
      offset += pageSize;
      if (rows.length < pageSize || offset >= total) return;
    }
  }

  /**
   * Walk a whole view for the DataCanvas spill, in CHEMBL_MAX_PAGE_SIZE pages:
   * the first page alone (it carries the view total, reported through
   * `walk.onTotal`), then every remaining offset below both the view total and
   * `walk.maxRows`, through an ordered window of at most
   * CHEMBL_MAX_CONCURRENT_PAGES pending pages. Rows yield in offset order whatever
   * order the pages land in, and every row of a fetched page is yielded, so the
   * consumer's own row cap stays the staging bound; no page is requested at or
   * past either bound. Each page request queues on the service-wide page limiter
   * inside its retry, so concurrent spills share one in-flight ceiling.
   *
   * Every request draws on `walk.deadline`, and no page starts unless more of it is
   * left than the latest page to land took on the request that answered it, queueing
   * included: a page the budget would not hold would only be abandoned at the
   * deadline, after ChEMBL had computed it. A landed page's failed or unanswered
   * requests and their backoff are left out, since a fresh page does not wait them
   * out. Once the budget would not hold another page, the walk ends after the pages
   * already in flight and calls `walk.onDeadline`. The first page that fails abandons the
   * walk's other pages, queued or in flight. When the deadline caused that
   * failure — it expired, or a page's retries stopped short of an exponential
   * backoff it would outlast — the walk ends after the contiguous prefix it has
   * yielded and calls `walk.onDeadline`, unless that is the first page, which
   * throws `upstream_timeout` because nothing was fetched. Any other failure
   * throws its sanitized error (a `Retry-After` wait the budget cannot hold
   * included, a 404 as `upstream_unavailable`), and a caller abort throws its
   * reason, however the walk was ending.
   * A consumer that stops pulling early must call `return()` so in-flight pages
   * are released; `walk.signal` cancels the pages in flight from outside, which
   * `return()` cannot do while the generator is awaiting one (the walk then throws
   * the cancellation).
   */
  async *spillActivities(
    opts: GetActivitiesOptions,
    ctx: Context,
    walk: {
      deadline: CallDeadline;
      maxRows: number;
      onTotal: (total: number) => void;
      onDeadline: () => void;
      signal?: AbortSignal;
    },
  ): AsyncGenerator<Activity> {
    const pageSize = this.maxPageSize;
    const abandon = new AbortController();
    const request = {
      paced: true,
      signal: AbortSignal.any([ctx.signal, abandon.signal, ...(walk.signal ? [walk.signal] : [])]),
    };
    /** How long the latest page to land took on the request that answered it, queueing included. */
    let latestPageMs = 0;
    const fetchPage = (offset: number) =>
      this.fetchActivityPage(
        opts,
        offset,
        pageSize,
        ctx,
        walk.deadline,
        'ChemblService.spillActivities',
        {
          ...request,
          /**
           * Only the first page fails the call when it times out, and it is in flight
           * alone. A later one ends the walk with the rows already fetched, so it
           * keeps to one request and frees its shared slot at the attempt timeout.
           */
          hedge: offset === 0,
          onAnswer: (tookMs) => {
            latestPageMs = tookMs;
          },
        },
      );
    const budgetHoldsAPage = () => walk.deadline.remainingMs > latestPageMs;
    const state: { failure?: WalkFailure } = {};
    /** Settles with the page's rows, or with `undefined` once it failed — never rejects. */
    const pending: Promise<RawActivity[] | undefined>[] = [];
    try {
      const first = await fetchPage(0);
      walk.onTotal(first.total);
      const end = Math.min(first.total, walk.maxRows);
      let next = pageSize;
      const refill = () => {
        while (
          !state.failure &&
          next < end &&
          pending.length < this.maxConcurrentPages &&
          budgetHoldsAPage()
        ) {
          pending.push(
            fetchPage(next).then(
              (page) => page.rows,
              (error: unknown): undefined => {
                state.failure ??= {
                  atDeadline: walk.deadline.expired || isRetryBudgetStop(error),
                  error,
                };
                abandon.abort();
              },
            ),
          );
          next += pageSize;
        }
      };

      let rows: RawActivity[] | undefined = first.rows;
      while (rows) {
        const short = rows.length < pageSize;
        if (!short) refill();
        for (const row of rows) {
          yield normalizeActivity(row);
        }
        if (short) return;
        rows = await pending.shift();
        // A failed page, or a budget that stopped dispatch with pages still to request.
        const endedShort = rows === undefined && (state.failure !== undefined || next < end);
        if (endedShort) {
          ctx.signal.throwIfAborted();
          if (state.failure && !state.failure.atDeadline) throw state.failure.error;
          walk.onDeadline();
        }
      }
    } finally {
      abandon.abort();
    }
  }

  // --- Drug pharmacology -------------------------------------------------

  /**
   * The URL of a drug-info list read: the list's resource, filtered to every form
   * filed under `parentChemblId` — and, for indications alone, the rows at or above
   * `phaseMin` — then `params`. A full read and a left-out list's count read
   * ({@link countFamilyRows}) build here alike, so a count is always of the rows
   * the full read would return.
   */
  private familyListUrl(
    section: DrugInfoSection,
    parentChemblId: string,
    params: Record<string, string | number>,
    phaseMin?: number,
  ): string {
    return this.buildUrl(DRUG_INFO_LISTS[section].resource, {
      parent_molecule_chembl_id: parentChemblId,
      ...(section === 'indications' && { max_phase_for_ind__gte: phaseMin }),
      ...params,
    });
  }

  /**
   * Fetch the mechanism-of-action rows recorded across a family: every form filed
   * under `parentChemblId`, each row naming the form it is recorded on. One request
   * at the configured page size — see {@link getIndications} for why that is
   * enough here.
   */
  async getMechanisms(
    parentChemblId: string,
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
    includeRefs = true,
  ): Promise<ListPage<Mechanism>> {
    const url = this.familyListUrl('mechanisms', parentChemblId, {
      only: mechanismFields(includeRefs),
      limit: this.maxPageSize,
    });
    const raw = await this.fetchJson<{
      mechanisms?: RawMechanism[];
      page_meta?: RawPageMeta;
    }>(url, 'ChemblService.getMechanisms', ctx, deadline);
    const { rows, totalCount } = familyPage(
      'mechanisms',
      raw.mechanisms,
      raw.page_meta,
      this.maxPageSize,
    );
    const items = rows.map((m) => ({
      molecule_chembl_id: toStringOrNull(m.molecule_chembl_id),
      target_chembl_id: toStringOrNull(m.target_chembl_id),
      mechanism_of_action: toStringOrNull(m.mechanism_of_action),
      action_type: toStringOrNull(m.action_type),
      direct_interaction: toFlagOrNull(m.direct_interaction),
      mechanism_comment: toStringOrNull(m.mechanism_comment),
      selectivity_comment: toStringOrNull(m.selectivity_comment),
      binding_site_comment: toStringOrNull(m.binding_site_comment),
      variant_mutation: toStringOrNull(m.variant_sequence?.mutation),
      variant_accession: toStringOrNull(m.variant_sequence?.accession),
      refs: includeRefs ? normalizeDrugReferences(m.mechanism_refs) : [],
    }));
    return { items, rowCount: items.length, totalCount };
  }

  /**
   * Fetch the clinical indications recorded across a family: every form filed
   * under `parentChemblId`. A family records an indication once per form, often at
   * different phases, so rows sharing a (`mesh_id`, `efo_id`) pair merge into one
   * at the highest phase, listing each form it is recorded on at that form's own
   * highest phase — the family maximum would hand a deuterated analog its
   * parent's approvals. A row carrying neither ID has nothing to match on and
   * stays its own.
   *
   * One request at the configured page size, not a page walk: a family's
   * indication rows run to the low hundreds at the extreme (211 for metformin's,
   * the largest observed), two to three orders of magnitude under the activity
   * sets {@link streamActivities} paginates. The page size covers that whole range
   * in a single round trip, and `page_meta.total_count` rides back so a list that
   * still overflows it is reported as truncated instead of passing itself off as
   * complete.
   */
  async getIndications(
    parentChemblId: string,
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
    phaseMin?: number,
    includeRefs = true,
  ): Promise<ListPage<Indication>> {
    const url = this.familyListUrl(
      'indications',
      parentChemblId,
      { only: indicationFields(includeRefs), limit: this.maxPageSize },
      phaseMin,
    );
    const raw = await this.fetchJson<{
      drug_indications?: RawIndication[];
      page_meta?: RawPageMeta;
    }>(url, 'ChemblService.getIndications', ctx, deadline);
    const { rows, totalCount } = familyPage(
      'indications',
      raw.drug_indications,
      raw.page_meta,
      this.maxPageSize,
    );
    /** The higher of two phases, an unknown phase yielding to a known one. */
    const higher = (a: number | null, b: number | null) =>
      a === null ? b : b === null ? a : Math.max(a, b);
    const byPair = new Map<string, { indication: Indication; refsSeen: Set<string> }>();
    const items: Indication[] = [];
    for (const row of rows) {
      const meshId = toStringOrNull(row.mesh_id);
      const efoId = toStringOrNull(row.efo_id);
      const form = toStringOrNull(row.molecule_chembl_id);
      const phase = toNumberOrNull(row.max_phase_for_ind);
      const key = meshId === null && efoId === null ? undefined : `${meshId} ${efoId}`;
      let group = key === undefined ? undefined : byPair.get(key);
      if (group) {
        group.indication.max_phase_for_ind = higher(group.indication.max_phase_for_ind, phase);
      } else {
        const indication: Indication = {
          mesh_id: meshId,
          mesh_heading: toStringOrNull(row.mesh_heading),
          efo_id: efoId,
          efo_term: toStringOrNull(row.efo_term),
          max_phase_for_ind: phase,
          forms: [],
          refs: [],
        };
        group = { indication, refsSeen: new Set() };
        if (key !== undefined) byPair.set(key, group);
        items.push(indication);
      }
      const { indication, refsSeen } = group;
      for (const ref of includeRefs ? normalizeDrugReferences(row.indication_refs) : []) {
        const refKey = JSON.stringify([ref.ref_type, ref.ref_id, ref.ref_url]);
        if (refsSeen.has(refKey)) continue;
        refsSeen.add(refKey);
        indication.refs.push(ref);
      }
      if (form === null) continue;
      const recorded = indication.forms.find((f) => f.molecule_chembl_id === form);
      if (recorded) {
        recorded.max_phase_for_ind = higher(recorded.max_phase_for_ind, phase);
      } else {
        indication.forms.push({ molecule_chembl_id: form, max_phase_for_ind: phase });
      }
    }
    return { items, rowCount: rows.length, totalCount };
  }

  /**
   * Fetch the withdrawal and boxed-warning rows filed across a family: every form
   * under `parentChemblId`, each row naming the form it is filed on — ChEMBL files
   * many on a salt, where a `molecule_chembl_id` filter on the parent misses them.
   * One request at the configured page size, as for {@link getIndications}: a
   * family's warning rows run to 22 at the largest measured.
   */
  async getWarnings(
    parentChemblId: string,
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
    includeRefs = true,
  ): Promise<ListPage<Warning>> {
    const url = this.familyListUrl('warnings', parentChemblId, {
      only: warningFields(includeRefs),
      limit: this.maxPageSize,
    });
    const raw = await this.fetchJson<{ drug_warnings?: RawWarning[]; page_meta?: RawPageMeta }>(
      url,
      'ChemblService.getWarnings',
      ctx,
      deadline,
    );
    const { rows, totalCount } = familyPage(
      'warnings',
      raw.drug_warnings,
      raw.page_meta,
      this.maxPageSize,
    );
    const items = rows.map((row) => ({
      warning_type: toStringOrNull(row.warning_type),
      warning_class: toStringOrNull(row.warning_class),
      warning_country: toStringOrNull(row.warning_country),
      warning_year: toNumberOrNull(row.warning_year),
      warning_description: toStringOrNull(row.warning_description),
      efo_id: toStringOrNull(row.efo_id),
      efo_term: toStringOrNull(row.efo_term),
      molecule_chembl_id: toStringOrNull(row.molecule_chembl_id),
      refs: includeRefs ? normalizeDrugReferences(row.warning_refs) : [],
    }));
    return { items, rowCount: items.length, totalCount };
  }

  /**
   * Count the rows a drug-info list would return without reading them, for a list
   * the caller left out: one `limit=1` request with the list's own filters
   * ({@link familyListUrl}), naming only the row ID. The page carries no items, so
   * {@link settleList} reports a family with rows as `truncated` at their total, no
   * row fetched, and one with none as `complete` at 0 — the facts a full read
   * would report. A response without a usable total fails the read rather than
   * reading as 0, so the count stays unknown, never guessed.
   */
  private async countFamilyRows<T>(
    section: DrugInfoSection,
    parentChemblId: string,
    ctx: Context,
    deadline: CallDeadline,
    phaseMin?: number,
  ): Promise<ListPage<T>> {
    const url = this.familyListUrl(
      section,
      parentChemblId,
      { only: DRUG_INFO_LISTS[section].idField, limit: 1 },
      phaseMin,
    );
    const raw = await this.fetchJson<{ page_meta?: RawPageMeta }>(
      url,
      'ChemblService.countFamilyRows',
      ctx,
      deadline,
    );
    const totalCount = raw.page_meta?.total_count;
    if (typeof totalCount !== 'number' || !Number.isSafeInteger(totalCount) || totalCount < 0) {
      throw serviceUnavailable(`ChEMBL did not return a count of the family's ${section}.`, {
        reason: 'upstream_unavailable',
        recovery: { hint: 'Re-call chembl_get_drug_info to retry.' },
      });
    }
    return { items: [], rowCount: 0, totalCount };
  }

  /**
   * The flags of every form filed under `parentChemblId`, the parent's own
   * included, in one request that names only the fields {@link foldFamilyFlags}
   * reads — plus the forms' identity fields ({@link FORM_IDENTITY_FIELDS}) when
   * `withIdentity`, which {@link getDrugInfo} sets only for a caller who asked to
   * see the forms. A molecule ChEMBL records no hierarchy for matches no form;
   * {@link getDrugInfo} folds the queried record in either way.
   */
  private async getFamilyFlags(
    parentChemblId: string,
    ctx: Context,
    deadline: CallDeadline,
    withIdentity: boolean,
  ): Promise<ListPage<FamilyFormRead>> {
    const url = this.buildUrl('molecule', {
      molecule_hierarchy__parent_chembl_id: parentChemblId,
      only: (withIdentity ? [...FORM_FLAG_FIELDS, ...FORM_IDENTITY_FIELDS] : FORM_FLAG_FIELDS).join(
        ',',
      ),
      limit: this.maxPageSize,
    });
    const raw = await this.fetchJson<{
      molecules?: Array<RawFormFlags & RawFormIdentity>;
      page_meta?: RawPageMeta;
    }>(url, 'ChemblService.getFamilyFlags', ctx, deadline);
    const items = (raw.molecules ?? []).map(normalizeFamilyFormRead);
    return {
      items,
      rowCount: items.length,
      totalCount: raw.page_meta?.total_count ?? items.length,
    };
  }

  /**
   * Resolve one settled secondary list into the three states a caller has to tell
   * apart. A rejection is a partial result, never an authoritative empty one: the
   * array stays empty, but the status says `failed` and the count stays `null` —
   * unknown, never 0, the same fidelity rule {@link toNumberOrNull} follows. The
   * sanitized reason is logged rather than discarded; it carries no upstream
   * internals ({@link sanitizeUpstreamError}) and no client-facing recovery beyond
   * "re-call to retry", which the tool's notice already states.
   *
   * A failure is classed by its sanitized code: a `Timeout` — the attempt's own
   * timeout, or the call's budget spent before, during, or between attempts — ran
   * out of time, and anything else is ChEMBL answering with an error or being
   * unreachable. The two are worded differently to the caller, since a list that
   * ran out of time was never turned away.
   *
   * The list is truncated exactly when the upstream total exceeds the rows fetched.
   * A complete list counts its own items — after deduplication, fewer than the
   * rows; a truncated one reports the upstream row total, an upper bound on them.
   *
   * Every list settled here is a list route, which answers no row with an empty
   * page, so a 404 is logged as the route missing ({@link listRouteFailure}),
   * never with a not-found hint pointing back at the molecule.
   */
  private settleList<T>(
    settled: PromiseSettledResult<ListPage<T>>,
    operation: string,
    ctx: Context,
  ): {
    failure: ListFailure | null;
    items: T[];
    rowCount: number | null;
    status: ListStatus;
    totalCount: number | null;
  } {
    if (settled.status === 'rejected') {
      const error = listRouteFailure(settled.reason, operation);
      ctx.log.warning(`${operation} failed — reporting the list as failed, not empty.`, {
        reason: error instanceof McpError ? error.data : undefined,
      });
      const failure =
        error instanceof McpError && error.code === JsonRpcErrorCode.Timeout
          ? 'timeout'
          : 'upstream_error';
      return { failure, items: [], rowCount: null, status: 'failed', totalCount: null };
    }
    const { items, rowCount, totalCount } = settled.value;
    return totalCount > rowCount
      ? { failure: null, items, rowCount, status: 'truncated', totalCount }
      : { failure: null, items, rowCount, status: 'complete', totalCount: items.length };
  }

  /**
   * Compose drug pharmacology for a molecule and its family. The molecule record
   * is the anchor: its failure (e.g. 404) fails the call, and it supplies the
   * canonical ID and the family parent ({@link Molecule.parent_chembl_id}) every
   * later request is keyed by, never the caller's string — ChEMBL often records a
   * drug's mechanisms, approved indications, and warnings on a salt rather than
   * the parent. The three lists and the family's flags follow concurrently
   * through `Promise.allSettled`, so a rejected one degrades to a disclosed
   * partial result rather than tanking the call — except a caller cancellation,
   * which `allSettled` would otherwise read as failed requests in a successful
   * result, so it is rethrown as the cancellation. Every request draws on the one
   * deadline, so the call settles inside it.
   *
   * Both flags are the family's ({@link foldFamilyFlags}), folded over the
   * anchor's own record and every form the family read returned; when that read
   * fails, the anchor's record answers alone and `family_read` says so. The phase
   * and approval year are always the anchor's own: ChEMBL files deuterated and
   * radiolabelled analogs under their protium or cold parent, so the family's
   * highest phase and earliest year would read an investigational analog as its
   * parent's approved drug — the reason {@link getIndications} keeps each form's
   * own phase.
   *
   * With `includeFamilyForms` the family read names the forms' identity fields
   * too, and the forms it returns come back as `family_forms` with the read's
   * status ({@link mergeFamilyForms}) — the same one request, no other.
   *
   * A list missing from `sections` is counted rather than read
   * ({@link countFamilyRows}), concurrently with the others and on the same
   * deadline, so it reports through the same statuses as a list read in full. The
   * flags come from the anchor and the family read, never the warnings list, so
   * they are the same whatever `sections` holds.
   */
  async getDrugInfo(
    moleculeChemblId: string,
    ctx: Context,
    {
      deadline = new CallDeadline(CALL_DEADLINE_MS),
      includeFamilyForms = false,
      includeRefs = true,
      indicationPhaseMin,
      sections = new Set(DRUG_INFO_SECTIONS),
    }: {
      deadline?: CallDeadline;
      includeFamilyForms?: boolean | undefined;
      includeRefs?: boolean | undefined;
      indicationPhaseMin?: number | undefined;
      sections?: ReadonlySet<DrugInfoSection>;
    } = {},
  ): Promise<DrugInfo> {
    const { firstApproval, flags, molecule } = await this.getMoleculeApproval(
      moleculeChemblId,
      ctx,
      deadline,
    );
    const parent = molecule.parent_chembl_id;
    /** A requested list is read in full; one left out is only counted. */
    const list = <T>(section: DrugInfoSection, read: () => Promise<ListPage<T>>) =>
      sections.has(section)
        ? read()
        : this.countFamilyRows<T>(section, parent, ctx, deadline, indicationPhaseMin);
    const [mechanisms, indications, warnings, familyForms] = await Promise.allSettled([
      list('mechanisms', () => this.getMechanisms(parent, ctx, deadline, includeRefs)),
      list('indications', () =>
        this.getIndications(parent, ctx, deadline, indicationPhaseMin, includeRefs),
      ),
      list('warnings', () => this.getWarnings(parent, ctx, deadline, includeRefs)),
      this.getFamilyFlags(parent, ctx, deadline, includeFamilyForms),
    ]);
    ctx.signal.throwIfAborted();

    /** The read a list's failure is logged under: its full read, or its count. */
    const readOf = (section: DrugInfoSection, fullRead: string) =>
      sections.has(section) ? fullRead : `ChemblService.countFamilyRows(${section})`;
    const mechanismList = this.settleList(
      mechanisms,
      readOf('mechanisms', 'ChemblService.getMechanisms'),
      ctx,
    );
    const indicationList = this.settleList(
      indications,
      readOf('indications', 'ChemblService.getIndications'),
      ctx,
    );
    const warningList = this.settleList(
      warnings,
      readOf('warnings', 'ChemblService.getWarnings'),
      ctx,
    );
    const familyList = this.settleList(familyForms, 'ChemblService.getFamilyFlags', ctx);
    const family = foldFamilyFlags([flags, ...familyList.items], familyList.status === 'complete');
    const forms = includeFamilyForms
      ? mergeFamilyForms(
          {
            molecule_chembl_id: molecule.molecule_chembl_id,
            pref_name: molecule.pref_name,
            max_phase: molecule.max_phase,
            first_approval: firstApproval,
            ...flags,
          },
          familyList.items,
          parent,
        )
      : undefined;

    return {
      molecule_chembl_id: molecule.molecule_chembl_id,
      parent_molecule_chembl_id: parent,
      pref_name: molecule.pref_name,
      max_phase: molecule.max_phase,
      first_approval: firstApproval,
      withdrawn: family.withdrawn,
      black_box_warning: family.black_box_warning,
      family_read: { status: familyList.status, failure: familyList.failure },
      ...(!includeRefs && { refs_omitted: true }),
      mechanisms: mechanismList.items,
      mechanisms_status: mechanismList.status,
      mechanisms_total_count: mechanismList.totalCount,
      mechanisms_failure: mechanismList.failure,
      ...(indicationPhaseMin !== undefined && { indication_phase_min: indicationPhaseMin }),
      indications: indicationList.items,
      indications_status: indicationList.status,
      indications_total_count: indicationList.totalCount,
      indications_rows_fetched: indicationList.rowCount,
      indications_failure: indicationList.failure,
      warnings: warningList.items,
      warnings_status: warningList.status,
      warnings_total_count: warningList.totalCount,
      warnings_failure: warningList.failure,
      ...(forms && {
        family_forms: forms,
        family_forms_status: familyList.status,
        // A complete read counts the merged forms, the queried one included; a failed one knows no total.
        family_forms_total_count:
          familyList.status === 'complete'
            ? forms.length
            : familyList.status === 'truncated'
              ? familyList.totalCount
              : null,
        family_forms_failure: familyList.failure,
      }),
    };
  }

  // --- Assay -------------------------------------------------------------

  /** Look assays up by ChEMBL assay ID: one `/assay.json` request, {@link lookupByChemblIds}. */
  async getAssays(
    ids: readonly string[],
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
  ): Promise<BatchLookup<Assay>> {
    return await this.lookupByChemblIds(ASSAY_LOOKUP, ids, ctx, deadline);
  }

  // --- Document ----------------------------------------------------------

  /** Look documents up by ChEMBL document ID: one `/document.json` request, {@link lookupByChemblIds}. */
  async getDocuments(
    ids: readonly string[],
    ctx: Context,
    deadline = new CallDeadline(CALL_DEADLINE_MS),
  ): Promise<BatchLookup<Document>> {
    return await this.lookupByChemblIds(DOCUMENT_LOOKUP, ids, ctx, deadline);
  }
}

// --- Init/accessor pattern ----------------------------------------------

let _service: ChemblService | undefined;

/** Construct the singleton ChemblService from config. Call in `createApp` setup(). */
export function initChemblService(config: ServerConfig): void {
  _service = new ChemblService(config);
}

/** Return the initialized ChemblService, throwing if setup() never ran. */
export function getChemblService(): ChemblService {
  if (!_service) {
    throw new Error('ChemblService not initialized — call initChemblService() in setup()');
  }
  return _service;
}
