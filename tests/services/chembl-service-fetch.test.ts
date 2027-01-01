/**
 * @fileoverview Tests for ChemblService request building and error-path behavior
 * against a stubbed `fetch` (no live ChEMBL call): the Django-style URL each
 * method builds, leak-free upstream-error sanitization (the pre-public security
 * fix), the unparseable-SMILES rule (#43: only an HTTP 500 carrying ChEMBL's
 * marker on a similarity or substructure search fails once as
 * `invalid_structure`), getDrugInfo's Promise.allSettled composition (a rejected
 * mechanism or indication list degrades to a per-list `failed` state with an
 * unknown count rather than an authoritative empty array, while a failed
 * molecule fetch still tanks the call), its parent-family reads (#36: lists keyed by the parent the
 * anchor record resolves, indications deduplicated across forms), the
 * mechanism/indication page envelope and its truncation signal,
 * getAssays' one `__in` request per call (#55: distinct IDs to the cap, request
 * order, misses, deferred IDs) and getDocuments' wiring onto it with its PubMed ID
 * as a digit string (#54), getTarget normalization, empty-page handling, the
 * 404 rule on the molecule, target, and activity list routes (#64: an
 * exact-structure miss is an empty page marked as one, a list route's 404 an
 * outage, logged as one where a list read degrades instead of failing), the
 * lookup that explains an exact-structure miss (#67), and the one upstream time
 * budget every request of a call draws on.
 * @module tests/services/chembl-service-fetch
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASSAY_FIELDS,
  CALL_DEADLINE_MS,
  CallDeadline,
  ChemblService,
  DOCUMENT_FIELDS,
  ID_LOOKUP_CAP,
  MOLECULE_FIELDS,
  normalizeAssay,
  normalizeDocument,
  normalizeMolecule,
  sanitizeUpstreamError,
} from '@/services/chembl/chembl-service.js';
import {
  NO_INCHI_KEY_BODY,
  OVERLOAD_HTML_BODY,
  SIMILARITY_UNPARSEABLE_BODY,
  SUBSTRUCTURE_UNPARSEABLE_BODY,
} from '../_chembl-error-bodies.js';
import {
  ALMITRINE,
  DICYCLOMINE,
  type DrugFamilyCorpus,
  drugFamilyUpstream,
  GEFITINIB,
  IMATINIB,
  INOTERSEN,
  OSIMERTINIB,
  PRODRUG,
  RAPACURONIUM,
  ROFECOXIB,
  ROSIGLITAZONE,
  TETRABENAZINE,
  UNSORTED_FAMILY,
} from '../_fake-drug-family-upstream.js';

const config = {
  apiBaseUrl: 'https://www.ebi.ac.uk/chembl/api/data',
  requestTimeoutMs: 5000,
  maxPageSize: 1000,
  defaultLimit: 25,
  maxSpillRows: 50_000,
  maxConcurrentPages: 4,
  spillDeadlineMs: 45_000,
  dataframeDropEnabled: false,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const ctx = () => createMockContext({ tenantId: 'default' });

const NO_MECHANISM_DETAILS = {
  direct_interaction: null,
  mechanism_comment: null,
  selectivity_comment: null,
  binding_site_comment: null,
  variant_mutation: null,
  variant_accession: null,
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Pull the request URL fetchWithTimeout was called with on its Nth call. */
function calledUrl(call = 0): string {
  const arg = fetchMock.mock.calls[call]?.[0];
  return typeof arg === 'string' ? arg : (arg as Request).url;
}

// --- Leak-free error assertions (security) ------------------------------

/**
 * Keys the framework's `fetchWithTimeout` puts in a raw upstream `McpError.data`.
 * The framework ships `McpError.data` verbatim to the client, so NONE of these
 * may survive into a client-facing error after sanitization.
 */
const LEAK_KEYS = [
  'statusCode',
  'status',
  'statusText',
  'responseBody',
  'body',
  'requestId',
  'operation',
  'errorSource',
  'url',
] as const;

/** A sentinel "upstream internal" body planted in the 404/500 responses. */
const SECRET_BODY = 'INTERNAL_STACK at /srv/chembl/internal.js:42';

/** Assert a thrown client-facing error carries no upstream internals. */
function expectLeakFree(err: unknown): asserts err is McpError {
  expect(err).toBeInstanceOf(McpError);
  const mcp = err as McpError;
  const data = mcp.data ?? {};
  for (const key of LEAK_KEYS) {
    expect(data, `data must not carry "${key}"`).not.toHaveProperty(key);
  }
  // The clean contract: a machine reason + an agent recovery hint, nothing else.
  expect(data).toHaveProperty('reason');
  expect((data as { recovery?: { hint?: string } }).recovery?.hint).toBeTruthy();
  // Neither the message nor the serialized data may echo upstream internals.
  expect(mcp.message).not.toContain(SECRET_BODY);
  expect(mcp.message).not.toContain('/srv/chembl/');
  expect(JSON.stringify(data)).not.toContain(SECRET_BODY);
}

/**
 * A non-retryable upstream rejection. A 400 sanitizes to `validationError`, which
 * sits outside `withRetry`'s transient set, so a composed list reaches its
 * terminal `failed` state on the first attempt rather than after the full backoff
 * ladder. The retryable 5xx path has its own suite below.
 */
const REJECTED_STATUS = 400;

/** Run an async call expected to throw and return the thrown value. */
async function captureThrow(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to throw, but it resolved');
}

/** Pull an activity walk to its end, or to the failure that ends it. */
async function drain(rows: AsyncIterable<unknown>): Promise<void> {
  for await (const _row of rows) {
    // The rows are not under test; how the walk ends is.
  }
}

describe('ChemblService — request URL construction', () => {
  it('builds the molecule/search URL with q + max_phase__gte', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ molecules: [], page_meta: { total_count: 0 } }));
    await new ChemblService(config).searchMolecules(
      { query: 'aspirin', maxPhaseMin: 4, limit: 10 },
      ctx(),
    );
    const url = calledUrl();
    expect(url).toContain('/molecule/search.json');
    expect(url).toContain('q=aspirin');
    expect(url).toContain('max_phase__gte=4');
    expect(url).toContain('limit=10');
  });

  it('routes a similarity structure search to /similarity/{smiles}/{threshold}', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ molecules: [], page_meta: { total_count: 0 } }));
    await new ChemblService(config).structureSearch(
      { structure: 'CCO', searchType: 'similarity', similarityThreshold: 80, limit: 5 },
      ctx(),
    );
    expect(calledUrl()).toContain('/similarity/CCO/80.json');
  });

  it('routes a substructure search to /substructure/{smiles} and percent-encodes the SMILES', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ molecules: [], page_meta: { total_count: 0 } }));
    await new ChemblService(config).structureSearch(
      { structure: 'c1ccccc1O', searchType: 'substructure', similarityThreshold: 70, limit: 5 },
      ctx(),
    );
    expect(calledUrl()).toContain('/substructure/c1ccccc1O.json');
  });

  it.each([4, 0])(
    'sends maxPhaseMin %i on a similarity search as max_phase__gte',
    async (maxPhaseMin) => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ molecules: [], page_meta: { total_count: 0 } }),
      );
      await new ChemblService(config).structureSearch(
        {
          structure: 'CCO',
          searchType: 'similarity',
          similarityThreshold: 80,
          limit: 5,
          maxPhaseMin,
        },
        ctx(),
      );
      const url = new URL(calledUrl());
      expect(url.pathname).toBe('/chembl/api/data/similarity/CCO/80.json');
      expect(url.searchParams.get('max_phase__gte')).toBe(String(maxPhaseMin));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('sends a filtered substructure page and an unfiltered one-row count on the same route', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ molecules: [], page_meta: { total_count: 0 } })),
    );
    await new ChemblService(config).structureSearch(
      {
        structure: 'c1ccncc1',
        searchType: 'substructure',
        similarityThreshold: 70,
        limit: 5,
        offset: 10,
        maxPhaseMin: 4,
      },
      ctx(),
    );
    const urls = [calledUrl(0), calledUrl(1)].map((u) => new URL(u));
    const page = urls.find((u) => u.searchParams.has('max_phase__gte'));
    const count = urls.find((u) => !u.searchParams.has('max_phase__gte'));
    expect(page?.pathname).toBe('/chembl/api/data/substructure/c1ccncc1.json');
    expect(Object.fromEntries(page?.searchParams ?? [])).toEqual({
      limit: '5',
      offset: '10',
      max_phase__gte: '4',
    });
    expect(count?.pathname).toBe(page?.pathname);
    expect(Object.fromEntries(count?.searchParams ?? [])).toEqual({
      limit: '1',
      offset: '0',
      only: 'molecule_chembl_id',
    });
  });

  it('never sends maxPhaseMin to the exact by-resource route', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ molecule_chembl_id: 'CHEMBL25', max_phase: '4.0' }),
    );
    await new ChemblService(config).structureSearch(
      { structure: 'CCO', searchType: 'exact', similarityThreshold: 70, limit: 5, maxPhaseMin: 4 },
      ctx(),
    );
    expect(new URL(calledUrl()).searchParams.has('max_phase__gte')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces the row when an exact search returns a single molecule object (no list envelope)', async () => {
    // The exact endpoint (/molecule/{smiles}) returns a single molecule object on
    // a hit — top-level molecule_chembl_id, no `molecules` key. Without the
    // single-object branch this was parsed as an empty list and the match dropped.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        molecule_chembl_id: 'CHEMBL25',
        pref_name: 'ASPIRIN',
        max_phase: '4.0',
        molecule_structures: { canonical_smiles: 'CC(=O)Oc1ccccc1C(=O)O' },
        molecule_properties: { mw_freebase: '180.16' },
      }),
    );
    const page = await new ChemblService(config).structureSearch(
      {
        structure: 'CC(=O)Oc1ccccc1C(=O)O',
        searchType: 'exact',
        similarityThreshold: 70,
        limit: 5,
      },
      ctx(),
    );
    expect(calledUrl()).toContain('/molecule/');
    expect(page.totalCount).toBe(1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.molecule_chembl_id).toBe('CHEMBL25');
    expect(page.items[0]?.max_phase).toBe(4);
  });

  it('builds the target URL with accession + gene-symbol + organism filters', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ targets: [], page_meta: { total_count: 0 } }));
    await new ChemblService(config).searchTargets(
      { accession: 'P00533', geneSymbol: 'EGFR', organism: 'Homo sapiens', limit: 25 },
      ctx(),
    );
    const url = calledUrl();
    expect(url).toContain('/target.json');
    expect(url).toContain('target_components__accession=P00533');
    expect(url).toContain(
      'target_components__target_component_synonyms__component_synonym__iexact=EGFR',
    );
    // URLSearchParams encodes a space as "+".
    expect(url).toContain('organism__iexact=Homo+sapiens');
  });

  it('sends a target ID as target_chembl_id on the /target list route, beside the other filters (#48)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ targets: [], page_meta: { total_count: 0 } }));
    await new ChemblService(config).searchTargets(
      { targetChemblId: 'CHEMBL203', targetType: 'SINGLE PROTEIN', limit: 25 },
      ctx(),
    );
    const url = new URL(calledUrl());
    expect(url.pathname).toBe('/chembl/api/data/target.json');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: '25',
      offset: '0',
      target_chembl_id: 'CHEMBL203',
      target_type: 'SINGLE PROTEIN',
    });
  });

  it('ranks the activity stream by -pchembl_value and forwards the potency filter', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ activities: [], page_meta: { total_count: 0, next: null } }),
    );
    const rows = [];
    for await (const row of new ChemblService(config).streamActivities(
      { targetChemblId: 'CHEMBL203', standardType: 'IC50', pchemblValueMin: 7 },
      ctx(),
    )) {
      rows.push(row);
    }
    const url = decodeURIComponent(calledUrl());
    expect(url).toContain('/activity.json');
    expect(url).toContain('order_by=-pchembl_value');
    expect(url).toContain('target_chembl_id=CHEMBL203');
    expect(url).toContain('standard_type=IC50');
    expect(url).toContain('pchembl_value__gte=7');
    expect(rows).toHaveLength(0);
  });
});

describe('ChemblService — upstream error sanitization (no leak)', () => {
  // 404 → NotFound is non-retryable, so these resolve without retry backoff.
  it('sanitizes a 404 from getMolecule to a clean NotFound carrying no internals', async () => {
    fetchMock.mockResolvedValue(
      new Response(SECRET_BODY, { status: 404, statusText: 'Not Found' }),
    );
    const thrown = await captureThrow(() =>
      new ChemblService(config).getMolecule('CHEMBL000', ctx()),
    );
    expectLeakFree(thrown);
    expect((thrown as McpError).code).toBe(JsonRpcErrorCode.NotFound);
  });

  /**
   * A list lookup answers an ID it holds no record of with HTTP 200 and the ID
   * dropped, so a 404 on the request itself is the endpoint missing, never a miss:
   * it surfaces as an outage naming the operation, not a not_found pointing the
   * caller at the IDs.
   */
  it.each([
    ['getAssays', 'ChemblService.getAssays'],
    ['getDocuments', 'ChemblService.getDocuments'],
  ] as const)(
    'sanitizes a 404 from %s to a clean upstream_unavailable carrying no internals',
    async (method, operation) => {
      fetchMock.mockResolvedValue(
        new Response(SECRET_BODY, { status: 404, statusText: 'Not Found' }),
      );
      const thrown = await captureThrow(() =>
        new ChemblService(config)[method](['CHEMBL000'], ctx()),
      );
      expectLeakFree(thrown);
      expect((thrown as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((thrown as McpError).data).toMatchObject({
        reason: 'upstream_unavailable',
        recovery: { hint: expect.stringContaining(operation) },
      });
    },
  );

  /**
   * The molecule, target, and activity list routes answer no match with an empty
   * 200 page as well, so a 404 there is the route missing (#64): an outage naming
   * the operation, never a not_found whose recovery sends the caller back to the
   * same search. A target name walk fails on its preferred-name request, fresh or
   * continued; its synonym and overlap lookups fail with it here. An activity walk
   * fails on its first page, the inline stream and the spill alike.
   */
  const listStructureSearch =
    (searchType: 'similarity' | 'substructure', maxPhaseMin?: number) => (svc: ChemblService) =>
      svc.structureSearch(
        { structure: 'CCO', searchType, similarityThreshold: 70, limit: 25, maxPhaseMin },
        ctx(),
      );
  it.each<[string, string, (svc: ChemblService) => Promise<unknown>]>([
    [
      'a name search',
      'ChemblService.searchMolecules',
      (svc) => svc.searchMolecules({ query: 'aspirin', limit: 25 }, ctx()),
    ],
    [
      'a filtered lowercase ChEMBL ID name search',
      'ChemblService.searchMolecules',
      (svc) => svc.searchMolecules({ query: 'chembl25', maxPhaseMin: 4, limit: 25 }, ctx()),
    ],
    [
      'a similarity search',
      'ChemblService.structureSearch.similarity',
      listStructureSearch('similarity'),
    ],
    [
      'a substructure search',
      'ChemblService.structureSearch.substructure',
      listStructureSearch('substructure'),
    ],
    [
      'a filtered substructure search and its unfiltered count',
      'ChemblService.structureSearch.substructure',
      listStructureSearch('substructure', 4),
    ],
    [
      'a target lookup by accession',
      'ChemblService.searchTargets',
      (svc) => svc.searchTargets({ accession: 'P00533', limit: 25 }, ctx()),
    ],
    [
      'a target lookup by target ID',
      'ChemblService.searchTargets',
      (svc) => svc.searchTargets({ targetChemblId: 'CHEMBL203', limit: 25 }, ctx()),
    ],
    [
      'a fresh target name search',
      'ChemblService.searchTargets',
      (svc) => svc.searchTargets({ query: 'kinase', limit: 25 }, ctx()),
    ],
    [
      'a merged target name continuation',
      'ChemblService.searchTargets',
      (svc) =>
        svc.searchTargets(
          {
            query: 'kinase',
            limit: 25,
            namePosition: { mode: 'merged', preferredOffset: 1, synonymOffset: 1 },
          },
          ctx(),
        ),
    ],
    [
      'a preferred-only target name continuation',
      'ChemblService.searchTargets',
      (svc) =>
        svc.searchTargets(
          {
            query: 'kinase',
            limit: 25,
            namePosition: { mode: 'preferred_only', preferredOffset: 2 },
          },
          ctx(),
        ),
    ],
    [
      'a drug search by target',
      'ChemblService.searchDrugs',
      (svc) => svc.searchDrugs({ targetChemblId: 'CHEMBL1862', limit: 25 }, ctx()),
    ],
    [
      'a drug search by indication',
      'ChemblService.searchDrugs',
      (svc) => svc.searchDrugs({ indication: 'asthma', limit: 25 }, ctx()),
    ],
    [
      'an activity count',
      'ChemblService.countActivities',
      (svc) => svc.countActivities({ targetChemblId: 'CHEMBL203' }, ctx()),
    ],
    [
      'an inline activity page',
      'ChemblService.streamActivities',
      (svc) => drain(svc.streamActivities({ targetChemblId: 'CHEMBL203' }, ctx())),
    ],
    [
      'the first spill page',
      'ChemblService.spillActivities',
      (svc) =>
        drain(
          svc.spillActivities({ targetChemblId: 'CHEMBL203' }, ctx(), {
            deadline: new CallDeadline(CALL_DEADLINE_MS),
            maxRows: config.maxSpillRows,
            onTotal: () => {},
            onDeadline: () => {},
          }),
        ),
    ],
  ])(
    'sanitizes a 404 on %s to a clean upstream_unavailable carrying no internals',
    async (_label, operation, run) => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(new Response(SECRET_BODY, { status: 404, statusText: 'Not Found' })),
      );
      const thrown = await captureThrow(() => run(new ChemblService(config)));
      expectLeakFree(thrown);
      expect((thrown as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((thrown as McpError).data).toEqual({
        reason: 'upstream_unavailable',
        recovery: { hint: `Retry shortly. If it persists, ChEMBL may be down (${operation}).` },
      });
      // A 404 is not transient: each request goes out once, never a retry ladder.
      const urls = fetchMock.mock.calls.map((_call, i) => calledUrl(i));
      expect(urls.length).toBeGreaterThan(0);
      expect(new Set(urls).size).toBe(urls.length);
    },
  );

  it('sanitizes a 400 from searchTargets to a clean ValidationError carrying no internals', async () => {
    fetchMock.mockResolvedValue(
      new Response(SECRET_BODY, { status: 400, statusText: 'Bad Request' }),
    );
    const thrown = await captureThrow(() =>
      new ChemblService(config).searchTargets({ accession: 'BAD', limit: 25 }, ctx()),
    );
    expectLeakFree(thrown);
    expect((thrown as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
  });

  it('sanitizes the anchor-molecule failure surfaced by getDrugInfo', async () => {
    // All three composed fetches 404; getDrugInfo re-throws the anchor failure —
    // it must already be sanitized, not the raw framework error.
    fetchMock.mockResolvedValue(
      new Response(SECRET_BODY, { status: 404, statusText: 'Not Found' }),
    );
    const thrown = await captureThrow(() =>
      new ChemblService(config).getDrugInfo('CHEMBL000', ctx()),
    );
    expectLeakFree(thrown);
    expect((thrown as McpError).code).toBe(JsonRpcErrorCode.NotFound);
  });
});

describe('sanitizeUpstreamError — code mapping (security unit)', () => {
  /** Build an McpError shaped like fetchWithTimeout's raw throw, with leaky data. */
  function rawHttpError(code: JsonRpcErrorCode, status: number): McpError {
    return new McpError(
      code,
      `Fetch failed for https://www.ebi.ac.uk/chembl/api/data/molecule/X.json?secret=k. Status: ${status}`,
      {
        requestId: 'req-internal-xyz',
        operation: 'ChemblService.getMolecule',
        statusCode: status,
        statusText: 'err',
        responseBody: SECRET_BODY,
        errorSource: 'FetchHttpError',
        url: 'https://www.ebi.ac.uk/chembl/api/data/molecule/X.json?secret=k',
      },
    );
  }

  it.each([
    [JsonRpcErrorCode.NotFound, 404, JsonRpcErrorCode.NotFound, 'not_found'],
    [JsonRpcErrorCode.InvalidParams, 400, JsonRpcErrorCode.ValidationError, 'invalid_query'],
    [JsonRpcErrorCode.Timeout, 504, JsonRpcErrorCode.Timeout, 'upstream_timeout'],
    [JsonRpcErrorCode.RateLimited, 429, JsonRpcErrorCode.RateLimited, 'rate_limited'],
    [
      JsonRpcErrorCode.ServiceUnavailable,
      503,
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
    ],
    [
      JsonRpcErrorCode.InternalError,
      500,
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
    ],
    [JsonRpcErrorCode.Forbidden, 403, JsonRpcErrorCode.ServiceUnavailable, 'upstream_unavailable'],
  ])('maps %s → clean code with no leak', (upstream, status, expectedCode, expectedReason) => {
    const raw = rawHttpError(upstream as JsonRpcErrorCode, status as number);
    const clean = sanitizeUpstreamError(raw, 'ChemblService.getMolecule');
    expect(clean.code).toBe(expectedCode);
    expect((clean.data as { reason?: string }).reason).toBe(expectedReason);
    expectLeakFree(clean);
    // The raw error is kept as `cause` (server logs only), never serialized out.
    expect(clean.cause).toBe(raw);
    expect(JSON.stringify(clean.data)).not.toContain('secret=k');
  });

  it.each([
    ['a structure query', 500, { structureQuery: true }, 'invalid_structure'],
    ['any other request', 500, {}, 'upstream_unavailable'],
    ['a structure query answered 503', 503, { structureQuery: true }, 'upstream_unavailable'],
  ])('maps a marker 500 body on %s by its scope (#43)', (_label, status, scope, expectedReason) => {
    const body = SIMILARITY_UNPARSEABLE_BODY.slice(0, 500);
    const raw = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Fetch failed. Status: 500', {
      status,
      statusText: 'Internal Server Error',
      body,
      statusCode: status,
      responseBody: body,
    });
    const clean = sanitizeUpstreamError(raw, 'ChemblService.structureSearch.similarity', scope);
    expect((clean.data as { reason?: string }).reason).toBe(expectedReason);
    expectLeakFree(clean);
    expect(clean.cause).toBe(raw);
  });

  it('collapses a non-McpError (e.g. JSON parse failure) into a clean ServiceUnavailable', () => {
    const clean = sanitizeUpstreamError(
      new SyntaxError('Unexpected token < in JSON at position 0'),
      'ChemblService.searchMolecules',
    );
    expect(clean.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expectLeakFree(clean);
    expect(clean.message).not.toContain('Unexpected token');
  });
});

describe('ChemblService — retry classification through fetchJson', () => {
  /**
   * A 5xx is transient, so `fetchJson`'s `withRetry` boundary re-attempts it: an
   * upstream blip resolves inside one call instead of surfacing as a failure. A
   * 4xx is deterministic and fails on the first attempt — retrying it would only
   * burn the caller's latency on an answer that cannot change. The split is what
   * decides whether a composed list in `getDrugInfo` degrades immediately or
   * after the backoff ladder, so it is pinned here rather than inferred.
   */
  it('retries a transient upstream 500 and succeeds on the next attempt', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error_message: 'boom' }, 500))
      .mockResolvedValueOnce(
        jsonResponse({
          mechanisms: [{ mechanism_of_action: 'COX inhibitor' }],
          page_meta: { total_count: 1 },
        }),
      );
    const page = await new ChemblService(config).getMechanisms('CHEMBL25', ctx());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(page.items).toHaveLength(1);
    expect(page.totalCount).toBe(1);
  });

  it('fails a deterministic 400 on the first attempt without retrying', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error_message: 'bad filter' }, 400));
    const thrown = await captureThrow(() =>
      new ChemblService(config).getMechanisms('CHEMBL25', ctx()),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectLeakFree(thrown);
    expect((thrown as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
  });
});

/** Answer with `respond()` after `delayMs`, or reject with the signal's reason if aborted first, as real `fetch` does. */
const answersAfter =
  (delayMs: number, respond: () => Response) =>
  (_input: string, init?: RequestInit): Promise<Response> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(respond()), delayMs);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(init.signal?.reason);
      });
    });

/**
 * An upstream that accepts the request and never answers. Like real `fetch`, the
 * request settles only when its signal aborts, rejecting with the signal's reason.
 */
function neverAnswers(_input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });
}

/** Drive fake timers until `promise` settles; its outcome and the virtual milliseconds it took. */
async function settleUnderFakeTimers<T>(
  promise: Promise<T>,
): Promise<{ value?: T; error?: unknown; elapsedMs: number }> {
  const startedAt = Date.now();
  let outcome: { value?: T; error?: unknown } | undefined;
  promise.then(
    (value) => {
      outcome = { value };
    },
    (error: unknown) => {
      outcome = { error };
    },
  );
  while (!outcome && Date.now() - startedAt < 300_000) {
    await vi.advanceTimersByTimeAsync(250);
  }
  return { ...outcome, elapsedMs: Date.now() - startedAt };
}

describe('ChemblService — one upstream time budget per call (#33)', () => {
  /**
   * The default per-attempt timeout. With it, four 30 s attempts and their
   * backoff held one call past two minutes, well after an MCP client gave up.
   */
  const service = () => new ChemblService({ ...config, requestTimeoutMs: 30_000 });

  /** Record when each request starts, in virtual milliseconds from now. */
  function recordStarts(impl: (input: string, init?: RequestInit) => Promise<Response>) {
    const startedAt = Date.now();
    const starts: number[] = [];
    fetchMock.mockImplementation((input: string, init?: RequestInit) => {
      starts.push(Date.now() - startedAt);
      return impl(input, init);
    });
    return starts;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fails a never-answering request as upstream_timeout inside the budget, short of the retry budget', async () => {
    const starts = recordStarts(neverAnswers);
    const { error, elapsedMs } = await settleUnderFakeTimers(
      service().getAssays(['CHEMBL674637'], ctx()),
    );
    expectLeakFree(error);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    expect(elapsedMs).toBeLessThan(60_000);
    // The retry budget allows four attempts; the deadline ends the ladder after two.
    expect(starts).toHaveLength(2);
    expect(Math.max(...starts)).toBeLessThan(CALL_DEADLINE_MS);
    expect(elapsedMs).toBeGreaterThanOrEqual(CALL_DEADLINE_MS);
  });

  it('fails getDrugInfo inside its one budget when the anchor stalls, requesting no list', async () => {
    /**
     * The budget is shorter than the 45 s default, so a fetch that started a budget
     * of its own would outlive this one. The lists wait on the anchor's parent, so
     * a stalled anchor leaves them unrequested.
     */
    const starts = recordStarts(neverAnswers);
    const { error, elapsedMs } = await settleUnderFakeTimers(
      service().getDrugInfo('CHEMBL25', ctx(), { deadline: new CallDeadline(10_000) }),
    );
    expectLeakFree(error);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    // One attempt: the budget ended the ladder at its first timeout.
    const paths = fetchMock.mock.calls.map((_call, i) => new URL(calledUrl(i)).pathname);
    expect(paths).toEqual(['/chembl/api/data/molecule/CHEMBL25.json']);
    expect(elapsedMs).toBeGreaterThanOrEqual(10_000);
    expect(elapsedMs).toBeLessThan(11_000);
    expect(Math.max(...starts)).toBeLessThan(10_000);
  });

  it("holds getDrugInfo's lists to the budget the anchor left, starting none past it", async () => {
    /**
     * The anchor answers after 4 s and the three lists and the family read then
     * stall: they share what is left of the one 10 s budget instead of starting a
     * budget of their own, and settle as failed lists, not a failed call.
     */
    const family = drugFamilyUpstream(IMATINIB);
    const starts = recordStarts((input, init) =>
      input.includes('/molecule/')
        ? new Promise((resolve) => setTimeout(() => resolve(family(input)), 4_000))
        : neverAnswers(input, init),
    );
    const { value, elapsedMs } = await settleUnderFakeTimers(
      service().getDrugInfo('CHEMBL941', ctx(), { deadline: new CallDeadline(10_000) }),
    );
    expect(value).toMatchObject({
      parent_molecule_chembl_id: 'CHEMBL941',
      mechanisms_status: 'failed',
      mechanisms_failure: 'timeout',
      indications_status: 'failed',
      indications_failure: 'timeout',
      warnings_status: 'failed',
      warnings_failure: 'timeout',
      family_read: { status: 'failed', failure: 'timeout' },
      // The anchor's own record answers for the family it could not read.
      max_phase: 4,
      first_approval: 2001,
      withdrawn: null,
      black_box_warning: null,
    });
    const paths = fetchMock.mock.calls.map((_call, i) => new URL(calledUrl(i)).pathname);
    expect(paths).toEqual([
      '/chembl/api/data/molecule/CHEMBL941.json',
      '/chembl/api/data/mechanism.json',
      '/chembl/api/data/drug_indication.json',
      '/chembl/api/data/drug_warning.json',
      '/chembl/api/data/molecule.json',
    ]);
    for (const start of starts.slice(1)) expect(start).toBeGreaterThanOrEqual(4_000);
    expect(Math.max(...starts)).toBeLessThan(10_000);
    expect(elapsedMs).toBeGreaterThanOrEqual(10_000);
    expect(elapsedMs).toBeLessThan(11_000);
  });

  it("surfaces a caller abort during getDrugInfo's lists as the abort, never as failed lists", async () => {
    /**
     * The anchor answers and the lists and the family read then stall until the
     * caller cancels. They settle through Promise.allSettled, which would otherwise
     * read the cancellation as failed lists in a successful result.
     */
    const family = drugFamilyUpstream(IMATINIB);
    fetchMock.mockImplementation((input: string, init?: RequestInit) =>
      input.includes('/molecule/') ? family(input) : neverAnswers(input, init),
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 2_000);
    const cancelled = createMockContext({ tenantId: 'default', signal: controller.signal });
    const { value, error, elapsedMs } = await settleUnderFakeTimers(
      service().getDrugInfo('CHEMBL941', cancelled),
    );
    expect(value).toBeUndefined();
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(error).not.toBeInstanceOf(McpError);
    const paths = fetchMock.mock.calls.map((_call, i) => new URL(calledUrl(i)).pathname);
    expect(paths).toEqual([
      '/chembl/api/data/molecule/CHEMBL941.json',
      '/chembl/api/data/mechanism.json',
      '/chembl/api/data/drug_indication.json',
      '/chembl/api/data/drug_warning.json',
      '/chembl/api/data/molecule.json',
    ]);
    expect(elapsedMs).toBeLessThan(3_000);
  });

  it('sends nothing on a budget a chained call already spent', async () => {
    const deadline = new CallDeadline(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    const thrown = await captureThrow(() => service().getAssays(['CHEMBL674637'], ctx(), deadline));
    expectLeakFree(thrown);
    expect(thrown).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('the standard_type case-variant lookup', () => {
    const opts = { targetChemblId: 'CHEMBL203', standardType: 'ic50' };

    it('gives a never-answering lookup its own 5 s budget, one attempt, and answers null', async () => {
      const starts = recordStarts(neverAnswers);
      const { value, error, elapsedMs } = await settleUnderFakeTimers(
        service().findStandardTypeSpelling(opts, ctx()),
      );
      expect(error).toBeUndefined();
      expect(value).toBeNull();
      expect(starts).toEqual([0]);
      expect(elapsedMs).toBeGreaterThanOrEqual(5_000);
      expect(elapsedMs).toBeLessThanOrEqual(5_250);
    });

    it('caps that budget at what the call deadline has left', async () => {
      const starts = recordStarts(neverAnswers);
      const { value, elapsedMs } = await settleUnderFakeTimers(
        service().findStandardTypeSpelling(opts, ctx(), new CallDeadline(2_000)),
      );
      expect(value).toBeNull();
      expect(starts).toEqual([0]);
      expect(elapsedMs).toBeGreaterThanOrEqual(2_000);
      expect(elapsedMs).toBeLessThanOrEqual(2_250);
    });

    it('answers a fast 5xx with null on its one attempt, never retrying it', async () => {
      // The budget would hold the retry ladder's first backoffs; the lookup still makes one attempt.
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse({ error_message: 'boom' }, 503)),
      );
      const { value, error } = await settleUnderFakeTimers(
        service().findStandardTypeSpelling(opts, ctx()),
      );
      expect(error).toBeUndefined();
      expect(value).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('answers a 404 with null, logging it as the activity route missing, not as a miss', async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(new Response(SECRET_BODY, { status: 404, statusText: 'Not Found' })),
      );
      const c = ctx();
      const { value, error } = await settleUnderFakeTimers(
        service().findStandardTypeSpelling(opts, c),
      );
      expect(error).toBeUndefined();
      expect(value).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        (c.log as MockContextLogger).calls
          .filter((call) => call.level === 'debug')
          .map((call) => call.data),
      ).toContainEqual({ reason: 'upstream_unavailable' });
    });

    it('rethrows a caller abort during the lookup rather than answering null', async () => {
      fetchMock.mockImplementation(neverAnswers);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 1_000);
      const cancelled = createMockContext({ tenantId: 'default', signal: controller.signal });
      const { value, error, elapsedMs } = await settleUnderFakeTimers(
        service().findStandardTypeSpelling(opts, cancelled),
      );
      expect(value).toBeUndefined();
      expect(error).toMatchObject({ name: 'AbortError' });
      expect(error).not.toBeInstanceOf(McpError);
      expect(elapsedMs).toBeLessThan(2_000);
    });
  });

  /**
   * At the defaults the 45 s budget holds one full 30 s attempt and part of a
   * second. A read ChEMBL answers in 31 s was cut at 30 s and sent again with under
   * 15 s left, so it could never land (#70). The attempt now keeps its request for
   * what the budget has left and sends a second beside it at 30 s.
   */
  describe('a read slower than one attempt timeout (#70)', () => {
    const ASSAY = { assay_chembl_id: 'CHEMBL674637', confidence_score: '9' };
    const answered = () => jsonResponse({ assays: [ASSAY], page_meta: { total_count: 1 } });
    const getAssay = (context = ctx()) => service().getAssays(['CHEMBL674637'], context);

    type Upstream = (input: string, init?: RequestInit) => Promise<Response>;

    /** Serve the nth request with the nth behavior, the last one repeating. */
    function serveInTurn(...behaviors: [Upstream, ...Upstream[]]) {
      let sent = 0;
      return recordStarts((input, init) => {
        const behavior = behaviors[Math.min(sent, behaviors.length - 1)] as Upstream;
        sent += 1;
        return behavior(input, init);
      });
    }

    /** Whether each request's signal has aborted, in the order sent. */
    const aborted = () =>
      fetchMock.mock.calls.map(([, init]) => (init as RequestInit).signal?.aborted);

    it.each([31_000, 44_000])('returns the answer of a read that takes %i ms', async (delayMs) => {
      const starts = serveInTurn(answersAfter(delayMs, answered));
      const { value, error, elapsedMs } = await settleUnderFakeTimers(getAssay());
      expect(error).toBeUndefined();
      expect(value?.items).toEqual([
        expect.objectContaining({ assay_chembl_id: 'CHEMBL674637', confidence_score: 9 }),
      ]);
      expect(elapsedMs).toBeGreaterThanOrEqual(delayMs);
      expect(elapsedMs).toBeLessThanOrEqual(delayMs + 250);
      expect(starts).toEqual([0, 30_000]);
      // The second request is cancelled once the first has answered.
      expect(aborted()[1]).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('sends no second request when the first answers inside the attempt timeout', async () => {
      const starts = serveInTurn(answersAfter(29_000, answered));
      const { value } = await settleUnderFakeTimers(getAssay());
      expect(value?.items).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(starts).toEqual([0]);
    });

    it('returns the second request when the first never answers, cancelling the first', async () => {
      const starts = serveInTurn(neverAnswers, answersAfter(1_000, answered));
      const { value, error, elapsedMs } = await settleUnderFakeTimers(getAssay());
      expect(error).toBeUndefined();
      expect(value?.items).toHaveLength(1);
      expect(starts).toHaveLength(2);
      expect(elapsedMs).toBeLessThan(34_000);
      expect(aborted()[0]).toBe(true);
    });

    it.each<[string, [Upstream, Upstream], number]>([
      [
        'the second fails while the first is still running',
        [answersAfter(36_000, answered), answersAfter(200, () => jsonResponse({}, 503))],
        36_000,
      ],
      [
        'the first fails while the second is still running',
        [answersAfter(33_000, () => jsonResponse({}, 504)), answersAfter(8_000, answered)],
        38_000,
      ],
    ])('waits for the other request when %s', async (_label, behaviors, answeredAtMs) => {
      const starts = serveInTurn(...behaviors);
      const { value, error, elapsedMs } = await settleUnderFakeTimers(getAssay());
      expect(error).toBeUndefined();
      expect(value?.items).toHaveLength(1);
      // A failed second is sent again meanwhile, so only the first two starts are fixed.
      expect(starts.slice(0, 2)).toEqual([0, 30_000]);
      expect(elapsedMs).toBeLessThanOrEqual(answeredAtMs + 250);
    });

    it.each<[string, Upstream, () => Response, number]>([
      ['never answers', neverAnswers, () => jsonResponse({}, 503), 1_500],
      [
        'never answers, the wait ChEMBL named honored',
        neverAnswers,
        () => new Response('', { status: 429, headers: { 'Retry-After': '4' } }),
        4_000,
      ],
      [
        'has failed by then too',
        answersAfter(30_500, () => jsonResponse({}, 503)),
        () => jsonResponse({}, 503),
        1_500,
      ],
    ])(
      'sends a failed second request again when the first %s',
      async (_label, first, refusal, backoffMs) => {
        const starts = serveInTurn(
          first,
          answersAfter(1_000, refusal),
          answersAfter(500, answered),
        );
        const { value, error } = await settleUnderFakeTimers(getAssay());
        expect(error).toBeUndefined();
        expect(value?.items).toHaveLength(1);
        expect(starts).toHaveLength(3);
        // The second fails at 31 s; an exponential backoff is give or take a quarter.
        expect(starts[2]).toBeGreaterThanOrEqual(31_000 + backoffMs * 0.75);
        expect(starts[2]).toBeLessThanOrEqual(31_000 + backoffMs * 1.25 + 50);
      },
    );

    it.each<[string, [Upstream, ...Upstream[]]]>([
      ['the first never answers', [neverAnswers, answersAfter(200, () => jsonResponse({}, 503))]],
      [
        'the first fails after the second went out',
        [
          answersAfter(32_000, () => jsonResponse({}, 503)),
          answersAfter(200, () => jsonResponse({}, 503)),
        ],
      ],
      [
        'a retry is the one that never answers',
        [
          answersAfter(200, () => jsonResponse({}, 503)),
          neverAnswers,
          answersAfter(200, () => jsonResponse({}, 503)),
        ],
      ],
      [
        'the last retry is the one that never answers',
        [
          answersAfter(10, () => jsonResponse({}, 503)),
          answersAfter(10, () => jsonResponse({}, 503)),
          answersAfter(10, () => jsonResponse({}, 503)),
          neverAnswers,
        ],
      ],
    ])('sends a failing read at most five times when %s', async (_label, behaviors) => {
      const starts = serveInTurn(...behaviors);
      const { error, elapsedMs } = await settleUnderFakeTimers(getAssay());
      expectLeakFree(error);
      expect(starts).toHaveLength(5);
      expect(elapsedMs).toBeLessThanOrEqual(45_250);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each<[string, Upstream[]]>([
      ['the first never answers', [neverAnswers]],
      ['a retry never answers', [answersAfter(200, () => jsonResponse({}, 503)), neverAnswers]],
    ])('outlasts a refusal that clears at 38 s when %s', async (_label, opening) => {
      const refused = answersAfter(200, () => jsonResponse({}, 503));
      const recovered = answersAfter(500, answered);
      const startedAt = Date.now();
      let sent = 0;
      recordStarts((input, init) => {
        const upstream = opening[sent] ?? (Date.now() - startedAt < 38_000 ? refused : recovered);
        sent += 1;
        return upstream(input, init);
      });
      const { value, error } = await settleUnderFakeTimers(getAssay());
      expect(error).toBeUndefined();
      expect(value?.items).toHaveLength(1);
    });

    it('settles at once on a definitive answer from either request', async () => {
      serveInTurn(
        neverAnswers,
        answersAfter(500, () => jsonResponse({}, 404)),
      );
      const { error, elapsedMs } = await settleUnderFakeTimers(
        service().getTarget('CHEMBL203', ctx()),
      );
      expectLeakFree(error);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found' },
      });
      expect(elapsedMs).toBeLessThan(33_000);
      expect(aborted()).toEqual([true, expect.any(Boolean)]);
    });

    describe('a rate limit hidden behind a request that never answers (#74)', () => {
      const rateLimitedFor = (retryAfterSeconds: number) => () =>
        new Response('', { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } });
      const refusedAt = (delayMs: number, retryAfterSeconds: number) =>
        answersAfter(delayMs, rateLimitedFor(retryAfterSeconds));

      const expectRateLimited = (error: unknown) => {
        expectLeakFree(error);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'rate_limited' },
        });
      };

      it('fails as rate_limited at the budget when the first never answers and the second is refused', async () => {
        const starts = serveInTurn(neverAnswers, refusedAt(0, 60));
        const { error, elapsedMs } = await settleUnderFakeTimers(getAssay());
        expectRateLimited(error);
        expect(starts).toEqual([0, 30_000]);
        expect(elapsedMs).toBeGreaterThanOrEqual(CALL_DEADLINE_MS);
        expect(elapsedMs).toBeLessThanOrEqual(CALL_DEADLINE_MS + 250);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('fails as rate_limited when the second is refused for 2 s and its retry never answers', async () => {
        const starts = serveInTurn(neverAnswers, refusedAt(0, 2), neverAnswers);
        const { error, elapsedMs } = await settleUnderFakeTimers(getAssay());
        expectRateLimited(error);
        // The refusal is honored: the retry goes out 2 s after it.
        expect(starts).toHaveLength(3);
        expect(starts[2]).toBeGreaterThanOrEqual(32_000);
        expect(starts[2]).toBeLessThan(32_500);
        expect(elapsedMs).toBeLessThanOrEqual(CALL_DEADLINE_MS + 250);
      });

      it('fails as rate_limited when an earlier attempt was refused and the later requests never answer', async () => {
        const starts = serveInTurn(refusedAt(0, 2), neverAnswers);
        const { error, elapsedMs } = await settleUnderFakeTimers(getAssay());
        expectRateLimited(error);
        expect(starts[0]).toBe(0);
        expect(starts[1]).toBeGreaterThanOrEqual(2_000);
        expect(elapsedMs).toBeLessThanOrEqual(CALL_DEADLINE_MS + 250);
      });

      it('still returns the first answer when it lands after the second was refused', async () => {
        const starts = serveInTurn(answersAfter(31_000, answered), refusedAt(0, 60));
        const { value, error, elapsedMs } = await settleUnderFakeTimers(getAssay());
        expect(error).toBeUndefined();
        expect(value?.items).toHaveLength(1);
        expect(starts).toEqual([0, 30_000]);
        expect(elapsedMs).toBeLessThanOrEqual(31_250);
      });

      it('settles as a 404 from the second request after it was refused once', async () => {
        const starts = serveInTurn(
          neverAnswers,
          refusedAt(0, 2),
          answersAfter(100, () => jsonResponse({}, 404)),
        );
        const { error, elapsedMs } = await settleUnderFakeTimers(
          service().getTarget('CHEMBL203', ctx()),
        );
        expectLeakFree(error);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'not_found' },
        });
        expect(starts).toHaveLength(3);
        expect(elapsedMs).toBeLessThan(33_000);
      });

      it('fails as rate_limited as soon as both requests have been refused', async () => {
        serveInTurn(refusedAt(31_000, 60), refusedAt(100, 60));
        const { error, elapsedMs } = await settleUnderFakeTimers(getAssay());
        expectRateLimited(error);
        expect(elapsedMs).toBeLessThanOrEqual(31_250);
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });

      it('reports a read cut by the budget after a later 503 as the timeout, since the 503 is the latest answer', async () => {
        serveInTurn(
          refusedAt(0, 2),
          answersAfter(0, () => jsonResponse({}, 503)),
          neverAnswers,
        );
        const { error, elapsedMs } = await settleUnderFakeTimers(getAssay());
        expectLeakFree(error);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'upstream_timeout' },
        });
        expect(elapsedMs).toBeLessThanOrEqual(CALL_DEADLINE_MS + 250);
      });
    });

    it('cancels both requests on a caller abort and surfaces the abort', async () => {
      const starts = serveInTurn(neverAnswers);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 35_000);
      const { value, error, elapsedMs } = await settleUnderFakeTimers(
        getAssay(createMockContext({ tenantId: 'default', signal: controller.signal })),
      );
      expect(value).toBeUndefined();
      expect(error).toMatchObject({ name: 'AbortError' });
      expect(error).not.toBeInstanceOf(McpError);
      expect(starts).toHaveLength(2);
      expect(aborted()).toEqual([true, true]);
      expect(elapsedMs).toBeLessThanOrEqual(35_250);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('cuts an attempt at its timeout while the budget holds another full one after it', async () => {
      const starts = serveInTurn(neverAnswers, answersAfter(100, answered));
      const { value } = await settleUnderFakeTimers(
        new ChemblService({ ...config, requestTimeoutMs: 10_000 }).getAssays(
          ['CHEMBL674637'],
          ctx(),
        ),
      );
      expect(value?.items).toHaveLength(1);
      // The first attempt ends at 10 s, and its retry waits out the 1.5 s backoff.
      expect(starts).toHaveLength(2);
      expect(starts[1]).toBeGreaterThanOrEqual(11_000);
      expect(starts[1]).toBeLessThan(12_000);
    });

    it('never doubles a single-attempt lookup', async () => {
      // The lookup's own 5 s budget would hold a second request past a 3 s timeout.
      const starts = serveInTurn(neverAnswers);
      const { value, elapsedMs } = await settleUnderFakeTimers(
        new ChemblService({ ...config, requestTimeoutMs: 3_000 }).findStandardTypeSpelling(
          { targetChemblId: 'CHEMBL203', standardType: 'ic50' },
          ctx(),
        ),
      );
      expect(value).toBeNull();
      expect(starts).toEqual([0]);
      expect(elapsedMs).toBeLessThanOrEqual(3_250);
    });

    it("completes getDrugInfo's indications when ChEMBL takes 36 s over them", async () => {
      const family = drugFamilyUpstream(IMATINIB);
      recordStarts((input, init) =>
        input.includes('/drug_indication.json')
          ? answersAfter(36_000, () => family(input) as unknown as Response)(input, init)
          : Promise.resolve(family(input)),
      );
      const { value } = await settleUnderFakeTimers(service().getDrugInfo('CHEMBL941', ctx()));
      expect(value).toMatchObject({
        mechanisms_status: 'complete',
        indications_status: 'complete',
        indications_failure: null,
      });
      expect(value?.indications.length).toBeGreaterThan(0);
    });
  });

  it('still retries a fast 5xx inside the budget and returns the answer unchanged', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error_message: 'boom' }, 500))
      .mockResolvedValueOnce(jsonResponse({ error_message: 'boom' }, 503))
      .mockResolvedValueOnce(
        jsonResponse({ assays: [{ assay_chembl_id: 'CHEMBL674637', confidence_score: '9' }] }),
      );
    const { value, elapsedMs } = await settleUnderFakeTimers(
      service().getAssays(['CHEMBL674637'], ctx()),
    );
    expect(value?.items[0]).toMatchObject({ assay_chembl_id: 'CHEMBL674637', confidence_score: 9 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(elapsedMs).toBeLessThan(60_000);
  });

  it.each([
    ['mid-request', neverAnswers, 5_000],
    ['mid-backoff', () => Promise.resolve(jsonResponse({ error_message: 'boom' }, 503)), 500],
  ])(
    'surfaces a caller abort %s as the abort, never as an upstream failure',
    async (_label, impl, abortAtMs) => {
      fetchMock.mockImplementation(impl);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), abortAtMs);
      const cancelled = createMockContext({ tenantId: 'default', signal: controller.signal });
      const { error, elapsedMs } = await settleUnderFakeTimers(
        service().getAssays(['CHEMBL674637'], cancelled),
      );
      expect(error).toMatchObject({ name: 'AbortError' });
      expect(error).not.toBeInstanceOf(McpError);
      expect(elapsedMs).toBeLessThan(abortAtMs + 1_000);
    },
  );
});

describe('ChemblService — a query SMILES ChEMBL cannot parse (#43)', () => {
  const INVALID_STRUCTURE_HINT =
    'Check the SMILES for an atom over its valence (a carbon with five bonds), an unclosed ring-closure digit or parenthesis, or an aromatic ring that cannot be kekulized, then retry.';

  /** An HTTP 500 carrying `body` as `contentType`, a fresh Response per request. */
  const answer500 = (body: string, contentType: string) => () =>
    Promise.resolve(new Response(body, { status: 500, headers: { 'Content-Type': contentType } }));

  const structureSearch = (searchType: 'exact' | 'similarity' | 'substructure') =>
    new ChemblService(config).structureSearch(
      { structure: 'c1cccc1', searchType, similarityThreshold: 70, limit: 2 },
      ctx(),
    );

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['similarity', SIMILARITY_UNPARSEABLE_BODY],
    ['substructure', SUBSTRUCTURE_UNPARSEABLE_BODY],
  ] as const)(
    'fails a %s search on the first attempt as invalid_structure, the body withheld',
    async (searchType, body) => {
      fetchMock.mockImplementation(answer500(body, 'application/json'));
      const { error } = await settleUnderFakeTimers(structureSearch(searchType));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: 'ChEMBL could not parse the query structure.',
      });
      expect((error as McpError).data).toEqual({
        reason: 'invalid_structure',
        recovery: { hint: INVALID_STRUCTURE_HINT },
      });
      expectLeakFree(error);
      expect(JSON.stringify((error as McpError).data)).not.toContain('Traceback');
    },
  );

  it.each([
    ['the HTML error page on a similarity search', 'similarity', OVERLOAD_HTML_BODY, 'text/html'],
    [
      'JSON naming no unparseable SMILES on a substructure search',
      'substructure',
      JSON.stringify({
        error_message: "'CharField' object has no attribute 'get_related_resource'",
      }),
      'application/json',
    ],
    [
      'a marker body on the exact-structure lookup',
      'exact',
      SUBSTRUCTURE_UNPARSEABLE_BODY,
      'application/json',
    ],
  ] as const)(
    'retries %s and fails it as upstream_unavailable',
    async (_label, searchType, body, contentType) => {
      fetchMock.mockImplementation(answer500(body, contentType));
      const { error } = await settleUnderFakeTimers(structureSearch(searchType));
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expectLeakFree(error);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unavailable' },
      });
    },
  );

  it.each<[string, () => Promise<unknown>]>([
    [
      'a target search',
      () => new ChemblService(config).searchTargets({ accession: 'P00533', limit: 2 }, ctx()),
    ],
    [
      'an activity page',
      async () => {
        for await (const _row of new ChemblService(config).streamActivities(
          { targetChemblId: 'CHEMBL203' },
          ctx(),
        )) {
          // drain
        }
      },
    ],
  ])('retries a marker body on %s as an outage, like any other 500', async (_label, run) => {
    fetchMock.mockImplementation(answer500(SIMILARITY_UNPARSEABLE_BODY, 'application/json'));
    const { error } = await settleUnderFakeTimers(run());
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_unavailable' },
    });
  });

  /**
   * The rule reads the status and the body together: the marker text under any
   * status but 500 is that status's own failure, retried or not as the status
   * decides. A 500 without the marker is covered above (the HTML page and the
   * marker-free JSON); here the same marker bodies arrive under the other statuses.
   */
  it.each([
    [
      '502',
      'similarity',
      502,
      SIMILARITY_UNPARSEABLE_BODY,
      4,
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
    ],
    [
      '503',
      'substructure',
      503,
      SUBSTRUCTURE_UNPARSEABLE_BODY,
      4,
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
    ],
    [
      '504',
      'similarity',
      504,
      SIMILARITY_UNPARSEABLE_BODY,
      4,
      JsonRpcErrorCode.Timeout,
      'upstream_timeout',
    ],
    [
      '400',
      'substructure',
      400,
      SUBSTRUCTURE_UNPARSEABLE_BODY,
      1,
      JsonRpcErrorCode.ValidationError,
      'invalid_query',
    ],
    // A list route answers no match with an empty 200, so its 404 is the route gone (#64).
    [
      '404',
      'similarity',
      404,
      SIMILARITY_UNPARSEABLE_BODY,
      1,
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
    ],
  ] as const)(
    'reads a marker body under HTTP %s on a %s search as that status, never invalid_structure',
    async (_label, searchType, status, body, attempts, code, reason) => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(
          new Response(body, { status, headers: { 'Content-Type': 'application/json' } }),
        ),
      );
      const { error } = await settleUnderFakeTimers(structureSearch(searchType));
      expect(fetchMock).toHaveBeenCalledTimes(attempts);
      expectLeakFree(error);
      expect(error).toMatchObject({ code, data: { reason } });
    },
  );

  it('keeps a 400 on a substructure search as invalid_query, one attempt', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error_message: 'bad query' }, 400));
    const { error } = await settleUnderFakeTimers(structureSearch('substructure'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_query' },
    });
  });

  it('keeps a 400 on an exact-structure lookup as invalid_query, one attempt', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error_message: 'bad query' }, 400));
    const { error } = await settleUnderFakeTimers(structureSearch('exact'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_query' },
    });
  });
});

/**
 * ChEMBL answers an exact lookup with the same empty `text/html` 404 for a
 * structure it does not hold, a SMILES it cannot read, and a held compound
 * written other than its canonical SMILES (#64). One `flexmatch` request on the
 * molecule list tells them apart (#67). The miss is already answered, so that
 * request never fails the call: what it could not establish reads `unresolved`.
 */
describe('ChemblService — an exact-structure miss (#67)', () => {
  const ASPIRIN_REWRITTEN = 'OC(=O)c1ccccc1OC(C)=O';
  const METFORMIN_HCL = 'CN(C)C(=N)NC(=N)N.Cl';
  const FLEXMATCH = 'molecule_structures__canonical_smiles__flexmatch';

  const html = (body: string, status: number) =>
    new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  const miss = () => html('', 404);
  const held = (ids: string[], total = ids.length) =>
    jsonResponse({
      molecules: ids.map((id) => ({ molecule_chembl_id: id })),
      page_meta: { total_count: total },
    });

  const exact = (structure = ASPIRIN_REWRITTEN, context = ctx(), deadline?: CallDeadline) =>
    new ChemblService({ ...config, requestTimeoutMs: 30_000 }).structureSearch(
      { structure, searchType: 'exact', similarityThreshold: 70, limit: 25 },
      context,
      deadline,
    );

  /** The exact route misses after `missAfterMs`; the flexmatch request gets `lookup`. */
  function upstream(
    lookup: (url: URL, init?: RequestInit) => Promise<Response>,
    missAfterMs = 0,
  ): URL[] {
    const requests: URL[] = [];
    fetchMock.mockImplementation((input: string, init?: RequestInit) => {
      const url = new URL(input);
      requests.push(url);
      return url.searchParams.has(FLEXMATCH)
        ? lookup(url, init)
        : answersAfter(missAfterMs, miss)(input, init);
    });
    return requests;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([ASPIRIN_REWRITTEN, 'C#CC[N+](C)(C)C', '[Na+].[Cl-]', 'C/C=C\\C&x=1'])(
    'asks the molecule list for %s by flexmatch, the SMILES intact, for IDs alone',
    async (structure) => {
      const requests = upstream(() => Promise.resolve(held(['CHEMBL25'])));
      await settleUnderFakeTimers(exact(structure));
      expect(requests).toHaveLength(2);
      const lookup = requests[1] as URL;
      expect(lookup.pathname).toBe('/chembl/api/data/molecule.json');
      expect(lookup.searchParams.getAll(FLEXMATCH)).toEqual([structure]);
      expect(lookup.searchParams.get('only')).toBe('molecule_chembl_id');
      expect(lookup.searchParams.has('max_phase__gte')).toBe(false);
    },
  );

  it('sends no lookup on an exact hit', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ molecule_chembl_id: 'CHEMBL25' }));
    const { value } = await settleUnderFakeTimers(exact('CC(=O)Oc1ccccc1C(=O)O'));
    expect(value?.items.map((m) => m.molecule_chembl_id)).toEqual(['CHEMBL25']);
    expect(value).not.toHaveProperty('exactStructureMiss');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'rows as the compounds sharing its connectivity',
      ASPIRIN_REWRITTEN,
      () => held(['CHEMBL25', 'CHEMBL1697753', 'CHEMBL2296002']),
      {
        kind: 'same_connectivity',
        moleculeIds: ['CHEMBL25', 'CHEMBL1697753', 'CHEMBL2296002'],
        total: 3,
      },
    ],
    [
      'a page of rows with the whole total',
      ASPIRIN_REWRITTEN,
      () => held(['CHEMBL25', 'CHEMBL1697753'], 40),
      { kind: 'same_connectivity', moleculeIds: ['CHEMBL25', 'CHEMBL1697753'], total: 40 },
    ],
    [
      'rows for a SMILES of several components',
      '[Na+].[Cl-]',
      () => held(['CHEMBL1200574', 'CHEMBL2103896']),
      {
        kind: 'same_connectivity',
        moleculeIds: ['CHEMBL1200574', 'CHEMBL2103896'],
        total: 2,
      },
    ],
    ['no rows as not held', 'CCCCCCCCCCCCCCO', () => held([]), { kind: 'not_held' }],
    [
      'no rows for a SMILES of several components as open',
      METFORMIN_HCL,
      () => held([]),
      { kind: 'multi_component' },
    ],
    [
      'the InChIKey failure, which an unreadable SMILES and a wildcard atom share',
      '*CC(=O)O',
      () => html(NO_INCHI_KEY_BODY('*CC(=O)O'), 400),
      { kind: 'no_inchi_key' },
    ],
    [
      'the InChIKey failure echoing a SMILES longer than the captured body',
      'C'.repeat(1_100),
      () => html(NO_INCHI_KEY_BODY('C'.repeat(1_100)), 400),
      { kind: 'no_inchi_key' },
    ],
  ])('reads %s', async (_label, structure, answer, exactStructureMiss) => {
    const requests = upstream(() => Promise.resolve(answer()));
    const { value, error } = await settleUnderFakeTimers(exact(structure));
    expect(error).toBeUndefined();
    expect(value).toEqual({
      items: [],
      totalCount: 0,
      totalCountCapped: false,
      exactStructureMiss,
    });
    expect(requests).toHaveLength(2);
  });

  it.each<[string, () => Promise<Response>]>([
    ['another HTTP 400', () => Promise.resolve(html('Invalid filtering expression.', 400))],
    [
      'the InChIKey text under HTTP 500',
      () => Promise.resolve(html(NO_INCHI_KEY_BODY('CCO'), 500)),
    ],
    ['HTTP 403', () => Promise.resolve(html('', 403))],
    ['HTTP 404', () => Promise.resolve(miss())],
    [
      'HTTP 429 with a Retry-After',
      () => Promise.resolve(new Response('', { status: 429, headers: { 'Retry-After': '2' } })),
    ],
    ["the front end's overload page", () => Promise.resolve(html(OVERLOAD_HTML_BODY, 500))],
    ['a dropped connection', () => Promise.reject(new TypeError('fetch failed'))],
    ['a 200 that is not JSON', () => Promise.resolve(html(OVERLOAD_HTML_BODY, 200))],
    ['a 200 with no molecule list', () => Promise.resolve(jsonResponse({}))],
    ['an empty page that counts matches', () => Promise.resolve(held([], 3))],
    [
      'an empty page with no count',
      () => Promise.resolve(jsonResponse({ molecules: [], page_meta: {} })),
    ],
  ])('leaves the miss unresolved on %s, one attempt', async (_label, answer) => {
    const requests = upstream(answer);
    const { value, error, elapsedMs } = await settleUnderFakeTimers(exact());
    expect(error).toBeUndefined();
    expect(value).toEqual({
      items: [],
      totalCount: 0,
      totalCountCapped: false,
      exactStructureMiss: { kind: 'unresolved' },
    });
    expect(requests).toHaveLength(2);
    expect(elapsedMs).toBeLessThanOrEqual(500);
  });

  it('logs why a lookup failed, without the upstream body', async () => {
    upstream(() => Promise.resolve(html(SECRET_BODY, 503)));
    const c = ctx();
    await settleUnderFakeTimers(exact(ASPIRIN_REWRITTEN, c));
    expect(
      (c.log as MockContextLogger).calls
        .filter((call) => call.level === 'debug')
        .map((call) => call.data),
    ).toContainEqual({ reason: 'upstream_unavailable' });
  });

  it('returns an answer ChEMBL takes 28 s over', async () => {
    upstream((url, init) => answersAfter(28_000, () => held(['CHEMBL25']))(url.href, init));
    const { value } = await settleUnderFakeTimers(exact());
    expect(value?.exactStructureMiss).toMatchObject({ moleculeIds: ['CHEMBL25'] });
  });

  it.each([
    ['one request timeout', 0, undefined, 30_000],
    ["what a slow miss left of the call's budget", 40_000, undefined, 45_000],
    ["what a chained call's deadline has left", 0, 4_000, 4_000],
  ])('gives a lookup that never answers %s', async (_label, missAfterMs, budgetMs, endsAtMs) => {
    const requests = upstream((_url, init) => neverAnswers('', init), missAfterMs);
    const { value, error, elapsedMs } = await settleUnderFakeTimers(
      exact(
        ASPIRIN_REWRITTEN,
        ctx(),
        budgetMs === undefined ? undefined : new CallDeadline(budgetMs),
      ),
    );
    expect(error).toBeUndefined();
    expect(value?.exactStructureMiss).toEqual({ kind: 'unresolved' });
    expect(requests.filter((url) => url.searchParams.has(FLEXMATCH))).toHaveLength(1);
    expect(elapsedMs).toBeGreaterThanOrEqual(endsAtMs);
    expect(elapsedMs).toBeLessThanOrEqual(endsAtMs + 250);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rethrows a caller abort during the lookup rather than answering the miss', async () => {
    upstream((_url, init) => neverAnswers('', init));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1_000);
    const cancelled = createMockContext({ tenantId: 'default', signal: controller.signal });
    const { value, error, elapsedMs } = await settleUnderFakeTimers(
      exact(ASPIRIN_REWRITTEN, cancelled),
    );
    expect(value).toBeUndefined();
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(error).not.toBeInstanceOf(McpError);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});

/** An `/assay.json` list page holding `assays`, in the order given. */
const assayList = (...assays: Record<string, unknown>[]) =>
  jsonResponse({ assays, page_meta: { total_count: assays.length, next: null } });

describe('ChemblService.getAssays — normalization', () => {
  it('decodes confidence_score and assay_type, coercing a string score to number', async () => {
    fetchMock.mockResolvedValueOnce(
      assayList({
        assay_chembl_id: 'CHEMBL674637',
        description: 'Inhibition of EGFR',
        assay_type: 'B',
        assay_type_description: 'Binding',
        target_chembl_id: 'CHEMBL203',
        assay_organism: 'Homo sapiens',
        confidence_score: '9',
        confidence_description: 'Direct single protein target assigned',
      }),
    );
    const { items } = await new ChemblService(config).getAssays(['CHEMBL674637'], ctx());
    expect(items[0]).toMatchObject({
      assay_chembl_id: 'CHEMBL674637',
      assay_type: 'B',
      assay_type_description: 'Binding',
      target_chembl_id: 'CHEMBL203',
      organism: 'Homo sapiens',
      confidence_score: 9,
    });
  });

  it('carries the format, cell type, tissue, strain, and source document ChEMBL records', async () => {
    fetchMock.mockResolvedValueOnce(
      assayList({
        assay_chembl_id: 'CHEMBL3877213',
        bao_label: 'cell-based format',
        assay_cell_type: 'A-431',
        assay_tissue: ' Skin ',
        assay_strain: 'BALB/c',
        document_chembl_id: 'CHEMBL3875233',
      }),
    );
    const { items } = await new ChemblService(config).getAssays(['CHEMBL3877213'], ctx());
    expect(items[0]).toMatchObject({
      bao_label: 'cell-based format',
      assay_cell_type: 'A-431',
      assay_tissue: 'Skin',
      assay_strain: 'BALB/c',
      document_chembl_id: 'CHEMBL3875233',
    });
  });

  it('preserves absence as null on a sparse assay (no confidence, no target)', async () => {
    fetchMock.mockResolvedValueOnce(assayList({ assay_chembl_id: 'CHEMBL1' }));
    const {
      items: [assay],
    } = await new ChemblService(config).getAssays(['CHEMBL1'], ctx());
    expect(assay?.confidence_score).toBeNull();
    expect(assay?.target_chembl_id).toBeNull();
    expect(assay?.assay_type).toBeNull();
    expect(assay?.description).toBeNull();
    expect(assay).toMatchObject({
      bao_label: null,
      assay_cell_type: null,
      assay_tissue: null,
      assay_strain: null,
      document_chembl_id: null,
    });
  });

  it.each([0, '0'])(
    'keeps a confidence_score of %j (no target assigned yet) as 0, never null',
    async (score) => {
      fetchMock.mockResolvedValueOnce(
        assayList({
          assay_chembl_id: 'CHEMBL615118',
          confidence_score: score,
          confidence_description: 'Default value - Target unknown or has yet to be assigned',
        }),
      );
      const { items } = await new ChemblService(config).getAssays(['CHEMBL615118'], ctx());
      expect(items[0]?.confidence_score).toBe(0);
    },
  );

  it('lists exactly the raw fields normalizeAssay reads, the ID among them', () => {
    const read = new Set<string>();
    /** A raw record that records every key read from it, answering each with `value`. */
    const recording = (value: unknown) =>
      new Proxy({} as Parameters<typeof normalizeAssay>[0], {
        get(_target, key) {
          if (typeof key === 'string') read.add(key);
          return value;
        },
      });
    normalizeAssay(recording(undefined));
    normalizeAssay(recording('9'));
    expect([...read].sort()).toEqual([...ASSAY_FIELDS].sort());
    expect([...ASSAY_FIELDS].sort()).toEqual([
      'assay_cell_type',
      'assay_chembl_id',
      'assay_organism',
      'assay_strain',
      'assay_tissue',
      'assay_type',
      'assay_type_description',
      'bao_label',
      'confidence_description',
      'confidence_score',
      'description',
      'document_chembl_id',
      'target_chembl_id',
    ]);
  });
});

describe('ChemblService.getAssays — one __in request per call (#55)', () => {
  /** `n` distinct assay IDs, CHEMBL1000 upward. */
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `CHEMBL${1000 + i}`);

  it('asks /assay.json for the IDs through one __in filter, limit set to their count, selecting only the fields it reads', async () => {
    fetchMock.mockResolvedValueOnce(assayList());
    await new ChemblService(config).getAssays(['CHEMBL2', 'CHEMBL1'], ctx());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(calledUrl());
    expect(url.pathname).toBe('/chembl/api/data/assay.json');
    expect([...url.searchParams.keys()].sort()).toEqual(['assay_chembl_id__in', 'limit', 'only']);
    expect(url.searchParams.get('assay_chembl_id__in')).toBe('CHEMBL2,CHEMBL1');
    // ChEMBL's default page is 20 rows, so without a limit the rest would read as misses.
    expect(url.searchParams.get('limit')).toBe('2');
    expect(url.searchParams.get('only')).toBe(ASSAY_FIELDS.join(','));
  });

  it('returns records in request order and the IDs ChEMBL answered nothing for, in request order', async () => {
    // ChEMBL answers in its own order and drops an ID it holds no assay for.
    fetchMock.mockResolvedValueOnce(
      assayList({ assay_chembl_id: 'CHEMBL1' }, { assay_chembl_id: 'CHEMBL4' }),
    );
    const lookup = await new ChemblService(config).getAssays(
      ['CHEMBL4', 'CHEMBL25', 'CHEMBL1', 'CHEMBL3'],
      ctx(),
    );
    expect(lookup.items.map((assay) => assay.assay_chembl_id)).toEqual(['CHEMBL4', 'CHEMBL1']);
    expect(lookup.notFoundIds).toEqual(['CHEMBL25', 'CHEMBL3']);
    expect(lookup.deferredIds).toEqual([]);
  });

  it('answers every ID missing as a lookup with no records, never an error', async () => {
    fetchMock.mockResolvedValueOnce(assayList());
    const lookup = await new ChemblService(config).getAssays(['CHEMBL25'], ctx());
    expect(lookup).toEqual({ items: [], notFoundIds: ['CHEMBL25'], deferredIds: [] });
  });

  it('sends each ID once, keeping its first position', async () => {
    fetchMock.mockResolvedValueOnce(
      assayList({ assay_chembl_id: 'CHEMBL1' }, { assay_chembl_id: 'CHEMBL2' }),
    );
    const lookup = await new ChemblService(config).getAssays(
      ['CHEMBL2', 'CHEMBL1', 'CHEMBL2', 'CHEMBL1'],
      ctx(),
    );
    const url = new URL(calledUrl());
    expect(url.searchParams.get('assay_chembl_id__in')).toBe('CHEMBL2,CHEMBL1');
    expect(url.searchParams.get('limit')).toBe('2');
    expect(lookup.items.map((assay) => assay.assay_chembl_id)).toEqual(['CHEMBL2', 'CHEMBL1']);
  });

  it(`looks up the first ${ID_LOOKUP_CAP} distinct IDs and defers the rest in request order, each once`, async () => {
    expect(ID_LOOKUP_CAP).toBe(100);
    const sent = [...ids(103), 'CHEMBL1000', 'CHEMBL1101'];
    fetchMock.mockResolvedValueOnce(assayList(...ids(100).map((id) => ({ assay_chembl_id: id }))));
    const lookup = await new ChemblService(config).getAssays(sent, ctx());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(calledUrl());
    expect(url.searchParams.get('assay_chembl_id__in')?.split(',')).toEqual(ids(100));
    expect(url.searchParams.get('limit')).toBe('100');
    expect(lookup.items).toHaveLength(100);
    expect(lookup.notFoundIds).toEqual([]);
    expect(lookup.deferredIds).toEqual(['CHEMBL1100', 'CHEMBL1101', 'CHEMBL1102']);
  });

  it('keeps the request line of 100 real-length IDs well under the 4,094 bytes EBI accepts', async () => {
    fetchMock.mockResolvedValueOnce(assayList());
    const longest = Array.from({ length: 100 }, (_, i) => `CHEMBL${10_000_000 + i}`);
    await new ChemblService(config).getAssays(longest, ctx());
    const { pathname, search } = new URL(calledUrl());
    // `GET <path+query> HTTP/1.1` is the request line EBI measures.
    expect(`GET ${pathname}${search} HTTP/1.1`.length).toBeLessThan(2_500);
  });
});

/** A `/document.json` list page holding `documents`, in the order given. */
const documentList = (...documents: Record<string, unknown>[]) =>
  jsonResponse({ documents, page_meta: { total_count: documents.length, next: null } });

/** Every document field null but the ID. */
const bareDocument = (id: string) => ({
  document_chembl_id: id,
  doc_type: null,
  title: null,
  authors: null,
  journal: null,
  year: null,
  volume: null,
  issue: null,
  first_page: null,
  last_page: null,
  pubmed_id: null,
  doi: null,
  patent_id: null,
});

describe('ChemblService.getDocuments — normalization (#54)', () => {
  it('carries a publication as ChEMBL records it, its integer PubMed ID as a digit string', async () => {
    // CHEMBL1240298 as ChEMBL records it (live, 2026-11-11): pubmed_id and year are integers.
    fetchMock.mockResolvedValueOnce(
      documentList({
        document_chembl_id: 'CHEMBL1240298',
        doc_type: 'PUBLICATION',
        title: 'Features of selective kinase inhibitors.',
        authors: 'Knight ZA, Shokat KM.',
        journal: 'Chem Biol',
        year: 2005,
        volume: '12',
        issue: '6',
        first_page: '621',
        last_page: '637',
        pubmed_id: 15975507,
        doi: '10.1016/j.chembiol.2005.04.011',
        patent_id: null,
      }),
    );
    const { items } = await new ChemblService(config).getDocuments(['CHEMBL1240298'], ctx());
    expect(items).toEqual([
      {
        document_chembl_id: 'CHEMBL1240298',
        doc_type: 'PUBLICATION',
        title: 'Features of selective kinase inhibitors.',
        authors: 'Knight ZA, Shokat KM.',
        journal: 'Chem Biol',
        year: 2005,
        volume: '12',
        issue: '6',
        first_page: '621',
        last_page: '637',
        pubmed_id: '15975507',
        doi: '10.1016/j.chembiol.2005.04.011',
        patent_id: null,
      },
    ]);
  });

  it('keeps what a patent and a bare record lack null, a blank string included', async () => {
    fetchMock.mockResolvedValueOnce(
      documentList(
        {
          document_chembl_id: 'CHEMBL3638439',
          doc_type: 'PATENT',
          title: 'Compounds Useful as Inhibitors of ATR Kinase',
          authors: null,
          journal: null,
          year: 2013,
          volume: null,
          issue: null,
          first_page: null,
          last_page: null,
          pubmed_id: null,
          doi: null,
          patent_id: 'US-20130089624-A1',
        },
        { document_chembl_id: 'CHEMBL1', authors: '', title: '  ', doi: '' },
      ),
    );
    const { items } = await new ChemblService(config).getDocuments(
      ['CHEMBL3638439', 'CHEMBL1'],
      ctx(),
    );
    expect(items).toEqual([
      {
        ...bareDocument('CHEMBL3638439'),
        doc_type: 'PATENT',
        title: 'Compounds Useful as Inhibitors of ATR Kinase',
        year: 2013,
        patent_id: 'US-20130089624-A1',
      },
      bareDocument('CHEMBL1'),
    ]);
  });

  it.each<[unknown, string | null]>([
    [25383627, '25383627'],
    ['25383627', '25383627'],
    [' 25383627 ', '25383627'],
    [0, null],
    [-25383627, null],
    [25383627.5, null],
    ['PMID25383627', null],
    ['', null],
    [null, null],
    [undefined, null],
  ])('reads a pubmed_id of %j as %j', (raw, expected) => {
    expect(
      normalizeDocument({ document_chembl_id: 'CHEMBL1', pubmed_id: raw as never }).pubmed_id,
    ).toBe(expected);
  });

  it('lists exactly the raw fields normalizeDocument reads, the ID among them', () => {
    const read = new Set<string>();
    /** A raw record that records every key read from it, answering each with `value`. */
    const recording = (value: unknown) =>
      new Proxy({} as Parameters<typeof normalizeDocument>[0], {
        get(_target, key) {
          if (typeof key === 'string') read.add(key);
          return value;
        },
      });
    normalizeDocument(recording(undefined));
    normalizeDocument(recording('1'));
    expect([...read].sort()).toEqual([...DOCUMENT_FIELDS].sort());
    expect([...DOCUMENT_FIELDS].sort()).toEqual([
      'authors',
      'doc_type',
      'document_chembl_id',
      'doi',
      'first_page',
      'issue',
      'journal',
      'last_page',
      'patent_id',
      'pubmed_id',
      'title',
      'volume',
      'year',
    ]);
  });
});

describe('ChemblService.getDocuments — the shared __in lookup (#54)', () => {
  it('asks /document.json through one __in filter, limit set to the count, selecting only the fields it reads, and answers in request order', async () => {
    // ChEMBL answers in its own order and drops an ID it holds no document for, an assay ID included.
    fetchMock.mockResolvedValueOnce(
      documentList(
        { document_chembl_id: 'CHEMBL1201862' },
        { document_chembl_id: 'CHEMBL3351701' },
      ),
    );
    const lookup = await new ChemblService(config).getDocuments(
      ['CHEMBL3351701', 'CHEMBL1908684', 'CHEMBL1201862'],
      ctx(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(calledUrl());
    expect(url.pathname).toBe('/chembl/api/data/document.json');
    expect([...url.searchParams.keys()].sort()).toEqual([
      'document_chembl_id__in',
      'limit',
      'only',
    ]);
    expect(url.searchParams.get('document_chembl_id__in')).toBe(
      'CHEMBL3351701,CHEMBL1908684,CHEMBL1201862',
    );
    expect(url.searchParams.get('limit')).toBe('3');
    expect(url.searchParams.get('only')).toBe(DOCUMENT_FIELDS.join(','));
    expect(lookup.items.map((doc) => doc.document_chembl_id)).toEqual([
      'CHEMBL3351701',
      'CHEMBL1201862',
    ]);
    expect(lookup.notFoundIds).toEqual(['CHEMBL1908684']);
    expect(lookup.deferredIds).toEqual([]);
  });

  it('keeps the request line of 100 real-length IDs well under the 4,094 bytes EBI accepts', async () => {
    fetchMock.mockResolvedValueOnce(documentList());
    const longest = Array.from({ length: 100 }, (_, i) => `CHEMBL${10_000_000 + i}`);
    await new ChemblService(config).getDocuments(longest, ctx());
    const { pathname, search } = new URL(calledUrl());
    // `GET <path+query> HTTP/1.1` is the request line EBI measures.
    expect(`GET ${pathname}${search} HTTP/1.1`.length).toBeLessThan(2_500);
  });

  describe('on the call deadline', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('names getDocuments in the outage hint once the retries are spent', async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse({ error_message: 'boom' }, 503)),
      );
      const { error } = await settleUnderFakeTimers(
        new ChemblService(config).getDocuments(['CHEMBL3351701'], ctx()),
      );
      expectLeakFree(error);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'upstream_unavailable',
          recovery: { hint: expect.stringContaining('(ChemblService.getDocuments)') },
        },
      });
    });

    it('sends nothing on a budget a chained call already spent', async () => {
      const deadline = new CallDeadline(10_000);
      await vi.advanceTimersByTimeAsync(10_000);
      const thrown = await captureThrow(() =>
        new ChemblService(config).getDocuments(['CHEMBL3351701'], ctx(), deadline),
      );
      expectLeakFree(thrown);
      expect(thrown).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout' },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

/** A `/molecule.json` list page holding `molecules`, in the order given. */
const moleculeList = (...molecules: Record<string, unknown>[]) =>
  jsonResponse({ molecules, page_meta: { total_count: molecules.length, next: null } });

describe('ChemblService.getMolecules — one __in request per call (#84)', () => {
  /** `n` distinct molecule IDs, CHEMBL1000 upward. */
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `CHEMBL${1000 + i}`);

  it('asks /molecule.json for the IDs through one __in filter, limit set to their count, selecting only the fields it reads', async () => {
    fetchMock.mockResolvedValueOnce(moleculeList());
    await new ChemblService(config).getMolecules(['CHEMBL2', 'CHEMBL1'], ctx());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(calledUrl());
    expect(url.pathname).toBe('/chembl/api/data/molecule.json');
    expect([...url.searchParams.keys()].sort()).toEqual([
      'limit',
      'molecule_chembl_id__in',
      'only',
    ]);
    expect(url.searchParams.get('molecule_chembl_id__in')).toBe('CHEMBL2,CHEMBL1');
    expect(url.searchParams.get('limit')).toBe('2');
    expect(url.searchParams.get('only')).toBe(MOLECULE_FIELDS.join(','));
  });

  it('returns records in request order and the IDs ChEMBL answered nothing for, in request order', async () => {
    // ChEMBL answers in its own order and drops an ID it holds no molecule for.
    fetchMock.mockResolvedValueOnce(
      moleculeList({ molecule_chembl_id: 'CHEMBL1' }, { molecule_chembl_id: 'CHEMBL4' }),
    );
    const lookup = await new ChemblService(config).getMolecules(
      ['CHEMBL4', 'CHEMBL99999999901', 'CHEMBL1', 'CHEMBL3'],
      ctx(),
    );
    expect(lookup.items.map((m) => m.molecule_chembl_id)).toEqual(['CHEMBL4', 'CHEMBL1']);
    expect(lookup.notFoundIds).toEqual(['CHEMBL99999999901', 'CHEMBL3']);
    expect(lookup.deferredIds).toEqual([]);
  });

  it('normalizes a record as every other molecule surface does, the parent from its hierarchy', async () => {
    fetchMock.mockResolvedValueOnce(
      moleculeList({
        molecule_chembl_id: 'CHEMBL1079742',
        pref_name: 'ERLOTINIB HYDROCHLORIDE',
        max_phase: '4.0',
        molecule_type: 'Small molecule',
        molecule_hierarchy: { parent_chembl_id: 'CHEMBL553', molecule_chembl_id: 'CHEMBL1079742' },
        molecule_structures: {
          canonical_smiles: 'C#C',
          standard_inchi_key: 'AAAAAAAAAAAAAA-BBBBBBBBBB-N',
        },
        molecule_properties: {
          full_molformula: 'C22H23N3O4.ClH',
          mw_freebase: '393.44',
          alogp: '3.2',
          num_ro5_violations: 0,
          qed_weighted: '0.42',
        },
      }),
    );
    const { items } = await new ChemblService(config).getMolecules(['CHEMBL1079742'], ctx());
    expect(items).toEqual([
      {
        molecule_chembl_id: 'CHEMBL1079742',
        parent_chembl_id: 'CHEMBL553',
        pref_name: 'ERLOTINIB HYDROCHLORIDE',
        canonical_smiles: 'C#C',
        standard_inchi_key: 'AAAAAAAAAAAAAA-BBBBBBBBBB-N',
        full_molformula: 'C22H23N3O4.ClH',
        mw_freebase: 393.44,
        alogp: 3.2,
        num_ro5_violations: 0,
        qed_weighted: 0.42,
        max_phase: 4,
        molecule_type: 'Small molecule',
      },
    ]);
  });

  it('sends each ID once, keeping its first position', async () => {
    fetchMock.mockResolvedValueOnce(
      moleculeList({ molecule_chembl_id: 'CHEMBL1' }, { molecule_chembl_id: 'CHEMBL2' }),
    );
    const lookup = await new ChemblService(config).getMolecules(
      ['CHEMBL2', 'CHEMBL1', 'CHEMBL2'],
      ctx(),
    );
    const url = new URL(calledUrl());
    expect(url.searchParams.get('molecule_chembl_id__in')).toBe('CHEMBL2,CHEMBL1');
    expect(url.searchParams.get('limit')).toBe('2');
    expect(lookup.items.map((m) => m.molecule_chembl_id)).toEqual(['CHEMBL2', 'CHEMBL1']);
  });

  it(`looks up the first ${ID_LOOKUP_CAP} distinct IDs and defers the rest in request order`, async () => {
    fetchMock.mockResolvedValueOnce(
      moleculeList(...ids(100).map((id) => ({ molecule_chembl_id: id }))),
    );
    const lookup = await new ChemblService(config).getMolecules(ids(103), ctx());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(calledUrl());
    expect(url.searchParams.get('molecule_chembl_id__in')?.split(',')).toEqual(ids(100));
    expect(url.searchParams.get('limit')).toBe('100');
    expect(lookup.items).toHaveLength(100);
    expect(lookup.deferredIds).toEqual(['CHEMBL1100', 'CHEMBL1101', 'CHEMBL1102']);
  });

  it('keeps the request line of 100 real-length IDs under the 4,094 bytes EBI accepts', async () => {
    fetchMock.mockResolvedValueOnce(moleculeList());
    const longest = Array.from({ length: 100 }, (_, i) => `CHEMBL${10_000_000 + i}`);
    await new ChemblService(config).getMolecules(longest, ctx());
    const { pathname, search } = new URL(calledUrl());
    // `GET <path+query> HTTP/1.1` is the request line EBI measures.
    expect(`GET ${pathname}${search} HTTP/1.1`.length).toBeLessThan(4_094);
  });

  it('fails the lookup whole on an upstream 404 as upstream_unavailable naming getMolecules', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 404, statusText: 'Not Found' }));
    const thrown = await captureThrow(() =>
      new ChemblService(config).getMolecules(['CHEMBL25'], ctx()),
    );
    expect(thrown).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'upstream_unavailable',
        recovery: { hint: expect.stringContaining('(ChemblService.getMolecules)') },
      },
    });
  });

  it('lists exactly the raw fields normalizeMolecule reads from a list record, less the similarity only a similarity search sends', () => {
    const read = new Set<string>();
    /** A raw record that records every key read from it, answering each with `value`. */
    const recording = (value: unknown) =>
      new Proxy({} as Parameters<typeof normalizeMolecule>[0], {
        get(_target, key) {
          if (typeof key === 'string') read.add(key);
          return value;
        },
      });
    normalizeMolecule(recording(undefined));
    normalizeMolecule(recording('9'));
    expect([...read].sort()).toEqual([...MOLECULE_FIELDS, 'similarity'].sort());
    expect([...MOLECULE_FIELDS].sort()).toEqual([
      'max_phase',
      'molecule_chembl_id',
      'molecule_hierarchy',
      'molecule_properties',
      'molecule_structures',
      'molecule_type',
      'pref_name',
    ]);
  });
});

describe('ChemblService.getTarget — single fetch + flattening', () => {
  it('flattens components and gene symbols on a single-target fetch', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        target_chembl_id: 'CHEMBL203',
        pref_name: 'Epidermal growth factor receptor',
        target_type: 'SINGLE PROTEIN',
        organism: 'Homo sapiens',
        target_components: [
          {
            accession: 'P00533',
            target_component_synonyms: [{ component_synonym: 'EGFR', syn_type: 'GENE_SYMBOL' }],
          },
        ],
      }),
    );
    const target = await new ChemblService(config).getTarget('CHEMBL203', ctx());
    expect(target.target_chembl_id).toBe('CHEMBL203');
    expect(target.components[0]?.gene_symbols).toEqual(['EGFR']);
  });
});

describe('ChemblService.getDrugInfo — Promise.allSettled composition', () => {
  /** Gefitinib's record: ChEMBL files no other form under it. */
  const GEFITINIB = {
    molecule_chembl_id: 'CHEMBL939',
    pref_name: 'GEFITINIB',
    max_phase: '4',
    first_approval: 2003,
    molecule_hierarchy: { parent_chembl_id: 'CHEMBL939' },
  };

  it('degrades both secondary lists to an explicit failed state when they fail', async () => {
    // The molecule record answers; every list request is rejected. A fresh
    // Response per call: a shared one has its body consumed by the first read.
    fetchMock.mockImplementation((input: string) =>
      Promise.resolve(
        input.includes('/molecule/')
          ? jsonResponse(GEFITINIB)
          : jsonResponse({ error_message: 'boom' }, REJECTED_STATUS),
      ),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL939', ctx());
    expect(info).toMatchObject({
      molecule_chembl_id: 'CHEMBL939',
      pref_name: 'GEFITINIB',
      max_phase: 4,
      first_approval: 2003,
    });
    // A failed list degrades rather than tanking the call — but it is reported as
    // failed with an unknown count, never as an authoritative empty result.
    expect(info.mechanisms).toEqual([]);
    expect(info.indications).toEqual([]);
    expect(info.mechanisms_status).toBe('failed');
    expect(info.indications_status).toBe('failed');
    expect(info.mechanisms_total_count).toBeNull();
    expect(info.indications_total_count).toBeNull();
    // ChEMBL answered with an error, so neither failure is a timeout.
    expect(info.mechanisms_failure).toBe('upstream_error');
    expect(info.indications_failure).toBe('upstream_error');
    expect(info.indications_rows_fetched).toBeNull();
  });

  it("returns a one-form family's mechanism and indication, each naming the form it is recorded on", async () => {
    fetchMock.mockImplementation(
      drugFamilyUpstream({
        molecules: { CHEMBL939: GEFITINIB },
        mechanisms: [
          {
            molecule_chembl_id: 'CHEMBL939',
            parent_molecule_chembl_id: 'CHEMBL939',
            target_chembl_id: 'CHEMBL203',
            mechanism_of_action: 'EGFR inhibitor',
            action_type: 'INHIBITOR',
          },
        ],
        indications: [
          {
            molecule_chembl_id: 'CHEMBL939',
            parent_molecule_chembl_id: 'CHEMBL939',
            mesh_id: 'D002289',
            mesh_heading: 'Carcinoma, Non-Small-Cell Lung',
            efo_id: 'EFO:0003060',
            efo_term: 'non-small cell lung carcinoma',
            max_phase_for_ind: '4',
          },
        ],
      }),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL939', ctx());
    expect(info).toMatchObject({
      molecule_chembl_id: 'CHEMBL939',
      parent_molecule_chembl_id: 'CHEMBL939',
      mechanisms_status: 'complete',
      mechanisms_total_count: 1,
      indications_status: 'complete',
      indications_total_count: 1,
      indications_rows_fetched: 1,
    });
    expect(info.mechanisms).toEqual([
      {
        ...NO_MECHANISM_DETAILS,
        molecule_chembl_id: 'CHEMBL939',
        target_chembl_id: 'CHEMBL203',
        mechanism_of_action: 'EGFR inhibitor',
        action_type: 'INHIBITOR',
        refs: [],
      },
    ]);
    expect(info.indications).toEqual([
      {
        mesh_id: 'D002289',
        mesh_heading: 'Carcinoma, Non-Small-Cell Lung',
        efo_id: 'EFO:0003060',
        efo_term: 'non-small cell lung carcinoma',
        max_phase_for_ind: 4,
        forms: [{ molecule_chembl_id: 'CHEMBL939', max_phase_for_ind: 4 }],
        refs: [],
      },
    ]);
  });
});

describe('ChemblService.getMechanisms / getIndications — page envelope (#6)', () => {
  it('requests the full page size and carries page_meta.total_count forward', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        drug_indications: Array.from({ length: 100 }, (_, i) => ({ mesh_heading: `C${i}` })),
        page_meta: { total_count: 167 },
      }),
    );
    const page = await new ChemblService(config).getIndications('CHEMBL25', ctx());
    // The upstream row count is bounded by what `limit` asks for: at limit=100 ChEMBL
    // returns 100 of 167 rows and a page_meta.next; at the configured page size it
    // returns all 167 and next: null. Read the param rather than substring-matching
    // the URL — "limit=1000" contains "limit=100".
    expect(new URL(calledUrl()).searchParams.get('limit')).toBe(String(config.maxPageSize));
    expect(new URL(calledUrl()).searchParams.get('parent_molecule_chembl_id')).toBe('CHEMBL25');
    expect(page.items).toHaveLength(100);
    expect(page.rowCount).toBe(100);
    expect(page.totalCount).toBe(167);
  });

  it('returns a mechanism page carrying the upstream total', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        mechanisms: [{ target_chembl_id: 'CHEMBL221', mechanism_of_action: 'COX inhibitor' }],
        page_meta: { total_count: 1 },
      }),
    );
    const page = await new ChemblService(config).getMechanisms('CHEMBL25', ctx());
    expect(new URL(calledUrl()).searchParams.get('limit')).toBe(String(config.maxPageSize));
    expect(page.items).toHaveLength(1);
    expect(page.totalCount).toBe(1);
  });

  it('falls back totalCount to the row count when page_meta is absent', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ mechanisms: [{ action_type: 'INHIBITOR' }] }));
    const page = await new ChemblService(config).getMechanisms('CHEMBL25', ctx());
    expect(page.totalCount).toBe(1);
  });

  it.each([
    { mechanisms: [{}], page_meta: { total_count: 0 } },
    { mechanisms: [], page_meta: { total_count: 0.5 } },
    { mechanisms: [{}], page_meta: { next: '/mechanism.json?offset=1' } },
    { mechanisms: [{}] },
  ])('rejects a missing or inconsistent count on a bounded page (%j)', async (body) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(body));
    const service = new ChemblService({ ...config, maxPageSize: 1 });
    await expect(service.getMechanisms('CHEMBL25', ctx())).rejects.toMatchObject({
      data: { reason: 'upstream_unavailable' },
    });
  });
});

describe('ChemblService.getDrugInfo — per-list state (#6, #11)', () => {
  /** Route by URL so a retry cannot scramble a call-order queue. */
  function route(mechanisms: () => Response, indications: () => Response): void {
    fetchMock.mockImplementation((input: unknown) => {
      const url = typeof input === 'string' ? input : String((input as Request).url);
      if (url.includes('/mechanism.json')) return Promise.resolve(mechanisms());
      if (url.includes('/drug_indication.json')) return Promise.resolve(indications());
      return Promise.resolve(
        jsonResponse({ molecule_chembl_id: 'CHEMBL25', pref_name: 'ASPIRIN', max_phase: '4' }),
      );
    });
  }

  it('reports a rejected list as failed with an unknown count, not as empty', async () => {
    route(
      () => jsonResponse({ error_message: 'boom' }, REJECTED_STATUS),
      () =>
        jsonResponse({
          drug_indications: [{ mesh_heading: 'Pain' }],
          page_meta: { total_count: 1 },
        }),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL25', ctx());
    expect(info.mechanisms).toEqual([]);
    expect(info.mechanisms_status).toBe('failed');
    // Unknown, never 0 — the same fidelity rule the numeric coercion follows.
    expect(info.mechanisms_total_count).toBeNull();
    expect(info.mechanisms_failure).toBe('upstream_error');
    expect(info.indications_status).toBe('complete');
    expect(info.indications_total_count).toBe(1);
    expect(info.indications_failure).toBeNull();
  });

  it('marks a list truncated when the upstream total exceeds the rows returned', async () => {
    route(
      () => jsonResponse({ mechanisms: [], page_meta: { total_count: 0 } }),
      () =>
        jsonResponse({
          drug_indications: Array.from({ length: 100 }, (_, i) => ({ mesh_heading: `C${i}` })),
          page_meta: { total_count: 167 },
        }),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL25', ctx());
    expect(info.indications_status).toBe('truncated');
    expect(info.indications_total_count).toBe(167);
    expect(info.indications_rows_fetched).toBe(100);
    expect(info.mechanisms_status).toBe('complete');
    expect(info.mechanisms_total_count).toBe(0);
    expect(info.mechanisms_failure).toBeNull();
  });

  /**
   * Every drug-info list is a list route, which answers no row with an empty 200
   * page, so a 404 on one is the route missing (#64). The list degrades to failed
   * as any rejected list does, and its warning log (client-visible) names the
   * outage, never a not_found whose hint sends the caller back to the molecule ID.
   * Read in full, then counted for left-out sections; the family read runs either way.
   */
  it.each([
    [
      'read in full',
      new Set(['mechanisms', 'indications', 'warnings'] as const),
      [
        'ChemblService.getMechanisms',
        'ChemblService.getIndications',
        'ChemblService.getWarnings',
        'ChemblService.getFamilyFlags',
      ],
    ],
    [
      'counted',
      new Set<never>(),
      [
        'ChemblService.countFamilyRows(mechanisms)',
        'ChemblService.countFamilyRows(indications)',
        'ChemblService.countFamilyRows(warnings)',
        'ChemblService.getFamilyFlags',
      ],
    ],
  ])('logs a 404 on every list %s as an outage', async (_label, sections, reads) => {
    fetchMock.mockImplementation((input: string) =>
      Promise.resolve(
        input.includes('/molecule/')
          ? jsonResponse({ molecule_chembl_id: 'CHEMBL25', pref_name: 'ASPIRIN', max_phase: '4' })
          : new Response(SECRET_BODY, { status: 404, statusText: 'Not Found' }),
      ),
    );
    const c = ctx();
    const info = await new ChemblService(config).getDrugInfo('CHEMBL25', c, { sections });
    expect(info).toMatchObject({
      mechanisms_status: 'failed',
      mechanisms_failure: 'upstream_error',
      indications_status: 'failed',
      indications_failure: 'upstream_error',
      warnings_status: 'failed',
      warnings_failure: 'upstream_error',
      family_read: { status: 'failed', failure: 'upstream_error' },
    });
    const warnings = (c.log as MockContextLogger).calls.filter((call) => call.level === 'warning');
    expect(warnings.map((call) => call.data)).toEqual(
      reads.map((read) => ({
        reason: {
          reason: 'upstream_unavailable',
          recovery: { hint: `Retry shortly. If it persists, ChEMBL may be down (${read}).` },
        },
      })),
    );
  });

  it('marks a list complete when the upstream total equals the rows returned', async () => {
    route(
      () =>
        jsonResponse({
          mechanisms: [{ mechanism_of_action: 'COX inhibitor' }],
          page_meta: { total_count: 1 },
        }),
      () =>
        jsonResponse({
          drug_indications: [{ mesh_heading: 'Pain' }],
          page_meta: { total_count: 1 },
        }),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL25', ctx());
    expect(info.mechanisms_status).toBe('complete');
    expect(info.indications_status).toBe('complete');
  });
});

/** The query params of every request to `resource` (e.g. "mechanism.json"), in call order. */
function paramsOf(resource: string): URLSearchParams[] {
  return fetchMock.mock.calls
    .map((_call, i) => new URL(calledUrl(i)))
    .filter((url) => url.pathname.endsWith(`/${resource}`))
    .map((url) => url.searchParams);
}

describe('ChemblService.getDrugInfo — the parent family (#36)', () => {
  /**
   * The CML indication imatinib's fixture records on both forms, at phases 2 and 4:
   * the family's highest phase on the row, and each form's own phase in `forms`.
   */
  const CML = {
    mesh_id: 'D015464',
    mesh_heading: 'Leukemia, Myelogenous, Chronic, BCR-ABL Positive',
    efo_id: 'EFO:0000339',
    efo_term: 'chronic myelogenous leukemia',
    max_phase_for_ind: 4,
    refs: [],
    forms: [
      { molecule_chembl_id: 'CHEMBL941', max_phase_for_ind: 2 },
      { molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: 4 },
    ],
  };

  it('queries both lists by the parent a salt resolves to, never by the salt', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL1642', ctx());

    expect(info.molecule_chembl_id).toBe('CHEMBL1642');
    expect(info.parent_molecule_chembl_id).toBe('CHEMBL941');
    expect(info.pref_name).toBe('IMATINIB MESYLATE');
    for (const params of [...paramsOf('mechanism.json'), ...paramsOf('drug_indication.json')]) {
      expect(params.get('parent_molecule_chembl_id')).toBe('CHEMBL941');
      expect(params.has('molecule_chembl_id')).toBe(false);
    }
    expect(paramsOf('mechanism.json')).toHaveLength(1);
    expect(paramsOf('drug_indication.json')).toHaveLength(1);
  });

  it('answers a parent and its salt with the same family pharmacology', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const service = new ChemblService(config);
    const parent = await service.getDrugInfo('CHEMBL941', ctx());
    const salt = await service.getDrugInfo('CHEMBL1642', ctx());

    expect(parent.parent_molecule_chembl_id).toBe('CHEMBL941');
    expect(salt.mechanisms).toEqual(parent.mechanisms);
    expect(salt.indications).toEqual(parent.indications);
    // The parent ID alone records no mechanism; the family records two, on the salt.
    expect(parent.mechanisms).toEqual([
      {
        ...NO_MECHANISM_DETAILS,
        molecule_chembl_id: 'CHEMBL1642',
        target_chembl_id: 'CHEMBL1862',
        mechanism_of_action: 'Tyrosine-protein kinase ABL inhibitor',
        action_type: 'INHIBITOR',
        refs: [],
      },
      {
        ...NO_MECHANISM_DETAILS,
        molecule_chembl_id: 'CHEMBL1642',
        target_chembl_id: 'CHEMBL1936',
        mechanism_of_action: 'Stem cell growth factor receptor inhibitor',
        action_type: 'INHIBITOR',
        refs: [],
      },
    ]);
    expect(parent.mechanisms_status).toBe('complete');
    expect(parent.mechanisms_total_count).toBe(2);
  });

  it('returns an indication recorded on two forms once, at the higher phase, naming both forms', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL941', ctx());

    expect(info.indications).toEqual([
      CML,
      {
        mesh_id: 'D046152',
        mesh_heading: 'Gastrointestinal Stromal Tumors',
        efo_id: 'EFO:0000703',
        efo_term: 'gastrointestinal stromal tumor',
        max_phase_for_ind: 4,
        refs: [],
        forms: [{ molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: 4 }],
      },
      {
        mesh_id: 'D001249',
        mesh_heading: 'Asthma',
        efo_id: 'EFO:0000270',
        efo_term: 'asthma',
        max_phase_for_ind: 2,
        refs: [],
        forms: [{ molecule_chembl_id: 'CHEMBL941', max_phase_for_ind: 2 }],
      },
      {
        mesh_id: null,
        mesh_heading: 'Unmapped condition',
        efo_id: null,
        efo_term: null,
        max_phase_for_ind: 1,
        refs: [],
        forms: [{ molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: 1 }],
      },
    ]);
    // Five upstream rows, four distinct: complete reports the deduplicated length.
    expect(info.indications_status).toBe('complete');
    expect(info.indications_total_count).toBe(4);
    expect(info.indications_rows_fetched).toBe(5);
  });

  it('keeps the higher phase whichever form lists it first', async () => {
    const [lower, higher, ...rest] = IMATINIB.indications;
    fetchMock.mockImplementation(
      drugFamilyUpstream({ ...IMATINIB, indications: [higher!, lower!, ...rest] }),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL941', ctx());
    expect(info.indications[0]).toEqual({
      ...CML,
      forms: [
        { molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: 4 },
        { molecule_chembl_id: 'CHEMBL941', max_phase_for_ind: 2 },
      ],
    });
  });

  it("keeps each form's own highest phase, never handing a form the family's", async () => {
    /**
     * A sorafenib-shaped family: hepatocellular carcinoma at phase 4 on one form and
     * at phase 2 on donafenib, a deuterated analog filed under the same parent. The
     * analog is listed twice for it, at phases 1 and 2, and keeps the higher of its own.
     */
    const HCC = {
      parent_molecule_chembl_id: 'CHEMBL1336',
      mesh_id: 'D006528',
      mesh_heading: 'Carcinoma, Hepatocellular',
      efo_id: 'EFO:0000182',
      efo_term: 'hepatocellular carcinoma',
    };
    fetchMock.mockImplementation(
      drugFamilyUpstream({
        molecules: {
          CHEMBL1336: {
            molecule_chembl_id: 'CHEMBL1336',
            pref_name: 'SORAFENIB',
            max_phase: '4.0',
            molecule_hierarchy: { parent_chembl_id: 'CHEMBL1336' },
          },
        },
        mechanisms: [],
        indications: [
          { ...HCC, molecule_chembl_id: 'CHEMBL4297490', max_phase_for_ind: '1.0' },
          { ...HCC, molecule_chembl_id: 'CHEMBL1336', max_phase_for_ind: '4.0' },
          { ...HCC, molecule_chembl_id: 'CHEMBL4297490', max_phase_for_ind: '2.0' },
        ],
      }),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL1336', ctx());
    expect(info.indications).toHaveLength(1);
    expect(info.indications[0]).toMatchObject({
      max_phase_for_ind: 4,
      forms: [
        { molecule_chembl_id: 'CHEMBL4297490', max_phase_for_ind: 2 },
        { molecule_chembl_id: 'CHEMBL1336', max_phase_for_ind: 4 },
      ],
    });
    expect(info.indications_rows_fetched).toBe(3);
  });

  it('never merges two rows that carry neither a MeSH nor an EFO ID', async () => {
    fetchMock.mockImplementation(
      drugFamilyUpstream({
        ...IMATINIB,
        indications: [
          {
            parent_molecule_chembl_id: 'CHEMBL941',
            molecule_chembl_id: 'CHEMBL941',
            mesh_heading: 'A',
          },
          {
            parent_molecule_chembl_id: 'CHEMBL941',
            molecule_chembl_id: 'CHEMBL941',
            mesh_heading: 'B',
          },
        ],
      }),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL941', ctx());
    expect(info.indications.map((i) => i.mesh_heading)).toEqual(['A', 'B']);
    expect(info.indications_total_count).toBe(2);
  });

  it('merges rows that share one ID and lack the other', async () => {
    fetchMock.mockImplementation(
      drugFamilyUpstream({
        ...IMATINIB,
        indications: [
          {
            parent_molecule_chembl_id: 'CHEMBL941',
            molecule_chembl_id: 'CHEMBL941',
            mesh_id: 'D1',
            max_phase_for_ind: '3.0',
          },
          {
            parent_molecule_chembl_id: 'CHEMBL941',
            molecule_chembl_id: 'CHEMBL1642',
            mesh_id: 'D1',
            max_phase_for_ind: null,
          },
        ],
      }),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL941', ctx());
    expect(info.indications).toHaveLength(1);
    expect(info.indications[0]).toMatchObject({
      mesh_id: 'D1',
      efo_id: null,
      max_phase_for_ind: 3,
      forms: [
        { molecule_chembl_id: 'CHEMBL941', max_phase_for_ind: 3 },
        { molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: null },
      ],
    });
  });

  it('reports a truncated family list by its upstream row total, an upper bound (#6)', async () => {
    // A three-row page over the family's five rows: the first three dedupe to two.
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const info = await new ChemblService({ ...config, maxPageSize: 3 }).getDrugInfo(
      'CHEMBL941',
      ctx(),
    );
    expect(info.indications).toHaveLength(2);
    expect(info.indications_status).toBe('truncated');
    expect(info.indications_total_count).toBe(5);
    // Two of the five rows were never fetched, so at most two indications are missing.
    expect(info.indications_rows_fetched).toBe(3);
  });

  it('uses the filtered row count as the bound when indications are truncated', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const info = await new ChemblService({ ...config, maxPageSize: 1 }).getDrugInfo(
      'CHEMBL1642',
      ctx(),
      { indicationPhaseMin: 4 },
    );
    expect(info).toMatchObject({
      indication_phase_min: 4,
      indications_status: 'truncated',
      indications_rows_fetched: 1,
      indications_total_count: 2,
      indications: [
        {
          mesh_id: 'D015464',
          forms: [{ molecule_chembl_id: 'CHEMBL1642', max_phase_for_ind: 4 }],
        },
      ],
    });
  });

  it('marks a page that held every row complete even when dedup shrinks it below the total', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const info = await new ChemblService({ ...config, maxPageSize: 5 }).getDrugInfo(
      'CHEMBL941',
      ctx(),
    );
    expect(info.indications_status).toBe('complete');
    expect(info.indications_total_count).toBe(4);
  });

  it('takes a molecule with no recorded hierarchy as its own parent', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(RAPACURONIUM));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL1201352', ctx());
    expect(info.parent_molecule_chembl_id).toBe('CHEMBL1201352');
    expect(info.mechanisms).toEqual([
      {
        ...NO_MECHANISM_DETAILS,
        molecule_chembl_id: 'CHEMBL1200549',
        target_chembl_id: 'CHEMBL2362997',
        mechanism_of_action: 'Muscle-type nicotinic acetylcholine receptor antagonist',
        action_type: 'ANTAGONIST',
        refs: [],
      },
    ]);
    expect(info.mechanisms_status).toBe('complete');
  });

  it('follows the parent, never the active metabolite', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(PRODRUG));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL900001', ctx());
    expect(info.parent_molecule_chembl_id).toBe('CHEMBL900002');
    expect(info.mechanisms.map((m) => m.mechanism_of_action)).toEqual(['Prodrug family mechanism']);
    const sent = fetchMock.mock.calls.map((_call, i) => calledUrl(i));
    expect(sent.some((url) => url.includes('CHEMBL900003'))).toBe(false);
  });

  it('keys the lists and the echoed ID off the record, not the caller string', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const info = await new ChemblService(config).getDrugInfo('chembl1642', ctx());
    expect(info.molecule_chembl_id).toBe('CHEMBL1642');
    expect(info.parent_molecule_chembl_id).toBe('CHEMBL941');
    expect(paramsOf('mechanism.json')[0]?.get('parent_molecule_chembl_id')).toBe('CHEMBL941');
  });

  it('requests no list until the anchor record has resolved the parent', async () => {
    const family = drugFamilyUpstream(IMATINIB);
    const order: string[] = [];
    fetchMock.mockImplementation(async (input: string) => {
      const path = new URL(input).pathname.split('/').pop() ?? '';
      order.push(`start ${path}`);
      const response = await family(input);
      order.push(`end ${path}`);
      return response;
    });
    await new ChemblService(config).getDrugInfo('CHEMBL941', ctx());
    expect(order.slice(0, 2)).toEqual(['start CHEMBL941.json', 'end CHEMBL941.json']);
    // The anchor, then the three lists and the family read.
    expect(order).toHaveLength(10);
  });

  it('throws the anchor failure and requests neither list', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const thrown = await captureThrow(() =>
      new ChemblService(config).getDrugInfo('CHEMBL000', ctx()),
    );
    expectLeakFree(thrown);
    expect(thrown).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(calledUrl()).pathname).toBe('/chembl/api/data/molecule/CHEMBL000.json');
  });
});

describe("ChemblService.getDrugInfo — the family's withdrawal, boxed warning, and warnings (#51)", () => {
  /** `corpus` as the fake serves it, except that ChEMBL rejects every request to `resource`. */
  function rejecting(corpus: DrugFamilyCorpus, resource: string) {
    const upstream = drugFamilyUpstream(corpus);
    return (input: string) =>
      new URL(input).pathname.endsWith(`/${resource}`)
        ? Promise.resolve(jsonResponse({ error_message: 'boom' }, REJECTED_STATUS))
        : upstream(input);
  }

  /** The two warnings rofecoxib's fixture files on its parent, as the service returns them. */
  const ROFECOXIB_WARNINGS = [
    {
      warning_type: 'Black Box Warning',
      warning_class: null,
      warning_country: 'United States',
      warning_year: null,
      warning_description: null,
      efo_id: null,
      efo_term: null,
      molecule_chembl_id: 'CHEMBL122',
      refs: [],
    },
    {
      warning_type: 'Withdrawn',
      warning_class: 'cardiotoxicity',
      warning_country: 'Worldwide',
      warning_year: 2004,
      warning_description: 'Risk for heart attack and stroke',
      efo_id: 'EFO:0000712',
      efo_term: 'stroke',
      molecule_chembl_id: 'CHEMBL122',
      refs: [
        {
          ref_type: 'USGPO',
          ref_id: 'FR-2014-07-02/pdf/2014-15371.pdf',
          ref_url: 'https://www.govinfo.gov/content/pkg/FR-2014-07-02/pdf/2014-15371.pdf',
        },
        {
          ref_type: 'WHO',
          ref_id: 'WHO/PSM/QSM/2005.2',
          ref_url: 'https://apps.who.int/iris/handle/10665/66869',
        },
        {
          ref_type: 'PubMed',
          ref_id: '21574210',
          ref_url: 'http://europepmc.org/abstract/MED/21574210',
        },
      ],
    },
  ];

  it('reads both flags and every warning of a withdrawn drug, keeping max_phase 4', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(ROFECOXIB));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL122', ctx());
    expect(info).toMatchObject({
      max_phase: 4,
      first_approval: 1999,
      withdrawn: true,
      black_box_warning: true,
      warnings_status: 'complete',
      warnings_total_count: 2,
      warnings_failure: null,
      family_read: { status: 'complete', failure: null },
    });
    // Nulls stay null: the boxed warning records no class, year, description, or EFO term.
    expect(info.warnings).toEqual(ROFECOXIB_WARNINGS);
  });

  it('reads a withdrawal filed on the parent when the salt queried carries no flag of its own', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(DICYCLOMINE));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL1200479', ctx());
    expect(info).toMatchObject({
      molecule_chembl_id: 'CHEMBL1200479',
      parent_molecule_chembl_id: 'CHEMBL1123',
      withdrawn: true,
      black_box_warning: false,
      warnings_status: 'complete',
      warnings_total_count: 1,
    });
    expect(info.warnings).toEqual([
      {
        warning_type: 'Withdrawn',
        warning_class: null,
        warning_country: 'Norway',
        warning_year: null,
        warning_description: 'Serious adverse reactions in infants under six months',
        efo_id: 'EFO:0009658',
        efo_term: 'adverse effect',
        molecule_chembl_id: 'CHEMBL1123',
        refs: [],
      },
    ]);
  });

  it("reads a boxed warning filed on a salt when the parent is queried, keeping the parent's own approval year", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(INOTERSEN));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL4297770', ctx());
    expect(info).toMatchObject({
      parent_molecule_chembl_id: 'CHEMBL4297770',
      withdrawn: false,
      black_box_warning: true,
      // The year is filed on the sodium salt alone; the parent's own record holds none.
      first_approval: null,
      max_phase: 4,
    });
    expect(info.warnings.map((w) => w.molecule_chembl_id)).toEqual(['CHEMBL4297537']);
  });

  it('answers a salt and its parent with the same flags and warnings, each row naming its form', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(ROSIGLITAZONE));
    const service = new ChemblService(config);
    const salt = await service.getDrugInfo('CHEMBL843', ctx());
    const parent = await service.getDrugInfo('CHEMBL121', ctx());
    for (const info of [salt, parent]) {
      expect(info).toMatchObject({ withdrawn: true, black_box_warning: true, max_phase: 4 });
    }
    expect(salt.warnings).toEqual(parent.warnings);
    expect(parent.warnings.map((w) => [w.warning_type, w.molecule_chembl_id])).toEqual([
      ['Black Box Warning', 'CHEMBL843'],
      ['Withdrawn', 'CHEMBL121'],
      ['Withdrawn', 'CHEMBL843'],
    ]);
  });

  it('reports both flags false and an empty, complete warnings list for a drug with neither', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(GEFITINIB));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL939', ctx());
    expect(info).toMatchObject({
      withdrawn: false,
      black_box_warning: false,
      warnings: [],
      warnings_status: 'complete',
      warnings_total_count: 0,
      warnings_failure: null,
    });
  });

  /**
   * ChEMBL files a deuterated analog under its protium parent, so a family fold of
   * the phase or year would read an investigational analog as the parent's
   * approved drug. The flags stay the family's.
   */
  it("keeps a deuterated analog's own phase and null approval year under an approved parent, folding the family's flags", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(TETRABENAZINE));
    const analog = await new ChemblService(config).getDrugInfo('CHEMBL900020', ctx());
    expect(analog).toMatchObject({
      molecule_chembl_id: 'CHEMBL900020',
      parent_molecule_chembl_id: 'CHEMBL117785',
      max_phase: 2,
      first_approval: null,
      // The analog carries no flag of its own; its parent and sibling carry the boxed warning.
      black_box_warning: true,
      withdrawn: false,
      family_read: { status: 'complete', failure: null },
    });
    expect(analog.warnings.map((w) => w.molecule_chembl_id)).toEqual([
      'CHEMBL3137326',
      'CHEMBL117785',
    ]);
  });

  it('keeps an approved analog its own approval year, never the earlier year of its parent', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(TETRABENAZINE));
    expect(await new ChemblService(config).getDrugInfo('CHEMBL3137326', ctx())).toMatchObject({
      max_phase: 4,
      first_approval: 2017,
      black_box_warning: true,
    });
  });

  it("reads a salt's own max_phase beside its family's withdrawal, never its parent's phase", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(ALMITRINE));
    const mesylate = await new ChemblService(config).getDrugInfo('CHEMBL3181957', ctx());
    // The mesylate's own record says −1; its parent reached phase 4 and was withdrawn.
    expect(mesylate).toMatchObject({ max_phase: -1, first_approval: null, withdrawn: true });
    expect(mesylate.indications[0]?.max_phase_for_ind).toBe(4);
  });

  it("answers each form with its own phase and approval year, whatever the family's others record", async () => {
    const forms = (id: string, max_phase: string | null, first_approval: number | null) => ({
      molecule_chembl_id: id,
      max_phase,
      first_approval,
      withdrawn_flag: false,
      black_box_warning: 0,
      molecule_hierarchy: { parent_chembl_id: 'CHEMBL900010' },
    });
    fetchMock.mockImplementation(
      drugFamilyUpstream({
        molecules: {
          CHEMBL900010: forms('CHEMBL900010', '2.0', 2001),
          CHEMBL900011: forms('CHEMBL900011', '0.5', 1998),
          CHEMBL900012: forms('CHEMBL900012', '-1.0', null),
          CHEMBL900013: forms('CHEMBL900013', null, 2005),
        },
        mechanisms: [],
        indications: [],
      }),
    );
    const service = new ChemblService(config);
    const own: Array<[string, number | null, number | null]> = [
      ['CHEMBL900010', 2, 2001],
      ['CHEMBL900011', 0.5, 1998],
      ['CHEMBL900012', -1, null],
      ['CHEMBL900013', null, 2005],
    ];
    for (const [id, max_phase, first_approval] of own) {
      expect(await service.getDrugInfo(id, ctx())).toMatchObject({ max_phase, first_approval });
    }
  });

  it('requests the family and its warnings once each, by the parent, naming only the fields read', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(ROSIGLITAZONE));
    await new ChemblService(config).getDrugInfo('CHEMBL843', ctx());
    const [family, ...moreFamily] = paramsOf('molecule.json');
    const [warnings, ...moreWarnings] = paramsOf('drug_warning.json');
    expect(moreFamily).toEqual([]);
    expect(moreWarnings).toEqual([]);
    expect(family?.get('molecule_hierarchy__parent_chembl_id')).toBe('CHEMBL121');
    expect(family?.get('limit')).toBe(String(config.maxPageSize));
    expect(family?.get('only')?.split(',').sort()).toEqual(['black_box_warning', 'withdrawn_flag']);
    expect(warnings?.get('parent_molecule_chembl_id')).toBe('CHEMBL121');
    expect(warnings?.has('molecule_chembl_id')).toBe(false);
    expect(warnings?.get('limit')).toBe(String(config.maxPageSize));
    expect(warnings?.get('only')?.split(',').sort()).toEqual([
      'efo_id',
      'efo_term',
      'molecule_chembl_id',
      'warning_class',
      'warning_country',
      'warning_description',
      'warning_refs',
      'warning_type',
      'warning_year',
    ]);
  });

  it("falls back to the queried form's own record when the family read fails, leaving an unflagged result null", async () => {
    const service = new ChemblService(config);

    fetchMock.mockImplementation(rejecting(DICYCLOMINE, 'molecule.json'));
    const salt = await service.getDrugInfo('CHEMBL1200479', ctx());
    // The salt carries neither flag, but its family was never read: unknown, not false.
    expect(salt).toMatchObject({
      withdrawn: null,
      black_box_warning: null,
      max_phase: 4,
      first_approval: 1950,
      family_read: { status: 'failed', failure: 'upstream_error' },
      // The warnings list is its own request, unaffected.
      warnings_status: 'complete',
      warnings_total_count: 1,
    });

    fetchMock.mockImplementation(rejecting(ALMITRINE, 'molecule.json'));
    expect(await service.getDrugInfo('CHEMBL3181957', ctx())).toMatchObject({
      max_phase: -1,
      first_approval: null,
      withdrawn: null,
    });

    // A flag the queried record carries holds whether or not the family was read.
    fetchMock.mockImplementation(rejecting(ROFECOXIB, 'molecule.json'));
    expect(await service.getDrugInfo('CHEMBL122', ctx())).toMatchObject({
      withdrawn: true,
      black_box_warning: true,
      max_phase: 4,
      first_approval: 1999,
      family_read: { status: 'failed' },
    });
  });

  it('reports a rejected warnings request as failed with an unknown count, failing neither the call nor the flags', async () => {
    fetchMock.mockImplementation(rejecting(ROFECOXIB, 'drug_warning.json'));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL122', ctx());
    expect(info).toMatchObject({
      warnings: [],
      warnings_status: 'failed',
      warnings_total_count: null,
      warnings_failure: 'upstream_error',
      withdrawn: true,
      black_box_warning: true,
      family_read: { status: 'complete', failure: null },
    });
  });

  it('reports a warnings list and a family read the page cap cut short, a flag no fetched form carries unknown', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(ROFECOXIB));
    const info = await new ChemblService({ ...config, maxPageSize: 1 }).getDrugInfo(
      'CHEMBL122',
      ctx(),
    );
    expect(info).toMatchObject({
      warnings: [ROFECOXIB_WARNINGS[0]],
      warnings_status: 'truncated',
      warnings_total_count: 2,
      family_read: { status: 'truncated', failure: null },
      // The one form fetched (the parent) carries both flags.
      withdrawn: true,
      black_box_warning: true,
    });

    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    // One of imatinib's two forms fetched, neither flagged: the other could be.
    expect(
      await new ChemblService({ ...config, maxPageSize: 1 }).getDrugInfo('CHEMBL941', ctx()),
    ).toMatchObject({
      withdrawn: null,
      black_box_warning: null,
      family_read: { status: 'truncated' },
    });
  });

  /**
   * The page the family read returns need not hold the queried form: inotersen's
   * page of one is its unflagged parent, while the sodium salt queried carries the
   * boxed warning. The salt's own record still folds in.
   */
  it("keeps the queried form's own flag when the page-capped family read leaves it out", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(INOTERSEN));
    const info = await new ChemblService({ ...config, maxPageSize: 1 }).getDrugInfo(
      'CHEMBL4297537',
      ctx(),
    );
    const familyParams = paramsOf('molecule.json')[0];
    expect(familyParams?.get('molecule_hierarchy__parent_chembl_id')).toBe('CHEMBL4297770');
    expect(familyParams?.get('limit')).toBe('1');
    expect(info).toMatchObject({
      black_box_warning: true,
      withdrawn: null,
      family_read: { status: 'truncated', failure: null },
    });
  });

  it('reads a molecule with no recorded hierarchy as its whole family, a flag it records nothing for null', async () => {
    fetchMock.mockImplementation(
      drugFamilyUpstream({
        ...RAPACURONIUM,
        molecules: {
          CHEMBL1201352: {
            ...RAPACURONIUM.molecules.CHEMBL1201352,
            withdrawn_flag: true,
            black_box_warning: 0,
          },
        },
      }),
    );
    const flagged = await new ChemblService(config).getDrugInfo('CHEMBL1201352', ctx());
    expect(paramsOf('molecule.json')[0]?.get('molecule_hierarchy__parent_chembl_id')).toBe(
      'CHEMBL1201352',
    );
    expect(flagged).toMatchObject({
      withdrawn: true,
      black_box_warning: false,
      max_phase: 4,
      first_approval: 1999,
      family_read: { status: 'complete' },
    });

    // RAPACURONIUM's record carries neither flag field.
    fetchMock.mockImplementation(drugFamilyUpstream(RAPACURONIUM));
    expect(await new ChemblService(config).getDrugInfo('CHEMBL1201352', ctx())).toMatchObject({
      withdrawn: null,
      black_box_warning: null,
    });
  });
});

describe('ChemblService.getDrugInfo — the family forms (#85)', () => {
  const OSIMERTINIB_FORMS = [
    ['CHEMBL3353410', 'OSIMERTINIB', 4, 2015],
    ['CHEMBL3545063', 'OSIMERTINIB MESYLATE', 4, 2015],
    ['CHEMBL4472934', null, null, null],
    ['CHEMBL4741340', null, null, null],
    ['CHEMBL4754013', null, null, null],
    ['CHEMBL4784911', null, null, null],
    ['CHEMBL6068008', 'ASANDEUTERTINIB', 2, null],
  ].map(([molecule_chembl_id, pref_name, max_phase, first_approval]) => ({
    molecule_chembl_id,
    pref_name,
    max_phase,
    first_approval,
    withdrawn: false,
    black_box_warning: false,
  }));

  it("names the forms' identity fields in the one family request's only= and keeps its filter and limit", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(OSIMERTINIB));
    await new ChemblService(config).getDrugInfo('CHEMBL3353410', ctx(), {
      includeFamilyForms: true,
    });
    expect(paramsOf('molecule.json')).toHaveLength(1);
    expect([...(paramsOf('molecule.json')[0]?.entries() ?? [])]).toEqual([
      ['molecule_hierarchy__parent_chembl_id', 'CHEMBL3353410'],
      [
        'only',
        'black_box_warning,withdrawn_flag,first_approval,max_phase,molecule_chembl_id,pref_name',
      ],
      ['limit', '1000'],
    ]);
  });

  it('sends the default family request unchanged when the forms are not asked for', async () => {
    for (const options of [undefined, { includeFamilyForms: false }]) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(drugFamilyUpstream(OSIMERTINIB));
      const info = await new ChemblService(config).getDrugInfo('CHEMBL3353410', ctx(), options);
      expect([...(paramsOf('molecule.json')[0]?.entries() ?? [])]).toEqual([
        ['molecule_hierarchy__parent_chembl_id', 'CHEMBL3353410'],
        ['only', 'black_box_warning,withdrawn_flag'],
        ['limit', '1000'],
      ]);
      expect(Object.keys(info).filter((key) => key.startsWith('family_forms'))).toEqual([]);
    }
  });

  it('lists all seven osimertinib forms, parent first, from the one family request', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(OSIMERTINIB));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL3353410', ctx(), {
      includeFamilyForms: true,
    });
    expect(info.family_forms).toEqual(OSIMERTINIB_FORMS);
    expect(info).toMatchObject({
      family_forms_status: 'complete',
      family_forms_total_count: 7,
      family_forms_failure: null,
    });
    // The queried form is the parent; nothing was requested past the usual five.
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("answers a salt's ID with the same list, the salt once", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(OSIMERTINIB));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL3545063', ctx(), {
      includeFamilyForms: true,
    });
    expect(info.molecule_chembl_id).toBe('CHEMBL3545063');
    expect(info.family_forms).toEqual(OSIMERTINIB_FORMS);
    expect(info.family_forms_total_count).toBe(7);
  });

  it('puts the parent first, then ascending numeric ChEMBL ID', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(UNSORTED_FAMILY));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL999', ctx(), {
      includeFamilyForms: true,
    });
    // CHEMBL10000 sorts before CHEMBL999 as a string; CHEMBL42 sorts below the parent.
    expect(info.family_forms?.map((form) => form.molecule_chembl_id)).toEqual([
      'CHEMBL500',
      'CHEMBL42',
      'CHEMBL999',
      'CHEMBL10000',
    ]);
  });

  it("takes the queried form's own record where the read returned it too", async () => {
    const upstream = drugFamilyUpstream(OSIMERTINIB);
    // The listing is stale for the mesylate; the anchor record is the one the call read.
    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input);
      if (!url.pathname.endsWith('/molecule.json')) return await upstream(input);
      const body = (await (await upstream(input)).json()) as {
        molecules: Array<{ molecule_chembl_id: string; pref_name: string | null }>;
      };
      for (const row of body.molecules) {
        if (row.molecule_chembl_id === 'CHEMBL3545063') row.pref_name = 'STALE';
      }
      return jsonResponse(body);
    });
    const info = await new ChemblService(config).getDrugInfo('CHEMBL3545063', ctx(), {
      includeFamilyForms: true,
    });
    expect(info.family_forms?.filter((f) => f.molecule_chembl_id === 'CHEMBL3545063')).toEqual([
      OSIMERTINIB_FORMS[1],
    ]);
  });

  it('lists a molecule with no recorded hierarchy as its own one form, complete', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(RAPACURONIUM));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL1201352', ctx(), {
      includeFamilyForms: true,
    });
    expect(info.family_forms).toEqual([
      {
        molecule_chembl_id: 'CHEMBL1201352',
        pref_name: 'RAPACURONIUM',
        max_phase: 4,
        first_approval: 1999,
        withdrawn: null,
        black_box_warning: null,
      },
    ]);
    expect(info).toMatchObject({
      family_forms_status: 'complete',
      family_forms_total_count: 1,
      family_forms_failure: null,
    });
  });

  it('lists the queried form alone, failed with no total, when the read fails', async () => {
    const upstream = drugFamilyUpstream(OSIMERTINIB);
    fetchMock.mockImplementation((input: string) =>
      new URL(input).pathname.endsWith('/molecule.json')
        ? Promise.resolve(jsonResponse({ error_message: 'boom' }, REJECTED_STATUS))
        : upstream(input),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL3545063', ctx(), {
      includeFamilyForms: true,
    });
    expect(info.family_forms).toEqual([OSIMERTINIB_FORMS[1]]);
    expect(info).toMatchObject({
      family_forms_status: 'failed',
      family_forms_total_count: null,
      family_forms_failure: 'upstream_error',
      family_read: { status: 'failed', failure: 'upstream_error' },
    });
  });

  it('reports the upstream total, with the forms read and the queried form, when the page cap cuts the read', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(OSIMERTINIB));
    const info = await new ChemblService({ ...config, maxPageSize: 1 }).getDrugInfo(
      'CHEMBL6068008',
      ctx(),
      { includeFamilyForms: true },
    );
    expect(info.family_forms?.map((form) => form.molecule_chembl_id)).toEqual([
      'CHEMBL3353410',
      'CHEMBL6068008',
    ]);
    expect(info).toMatchObject({
      family_forms_status: 'truncated',
      family_forms_total_count: 7,
      family_forms_failure: null,
    });
  });
});

describe('ChemblService.getDrugInfo — sections (#65)', () => {
  /** The query params of each request to `resource`, as `key=value` pairs in sent order. */
  const sent = (resource: string) => paramsOf(resource).map((params) => [...params.entries()]);

  it("counts a left-out list in one limit=1 request with its full read's filters, naming only the row ID", async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const info = await new ChemblService(config).getDrugInfo('CHEMBL1642', ctx(), {
      indicationPhaseMin: 2,
      sections: new Set(['mechanisms']),
    });
    expect(sent('mechanism.json')).toEqual([
      [
        ['parent_molecule_chembl_id', 'CHEMBL941'],
        [
          'only',
          'action_type,binding_site_comment,direct_interaction,mechanism_comment,mechanism_of_action,mechanism_refs,molecule_chembl_id,selectivity_comment,target_chembl_id,variant_sequence',
        ],
        ['limit', '1000'],
      ],
    ]);
    expect(sent('drug_indication.json')).toEqual([
      [
        ['parent_molecule_chembl_id', 'CHEMBL941'],
        ['max_phase_for_ind__gte', '2'],
        ['only', 'drugind_id'],
        ['limit', '1'],
      ],
    ]);
    // The phase floor is the indications' alone.
    expect(sent('drug_warning.json')).toEqual([
      [
        ['parent_molecule_chembl_id', 'CHEMBL941'],
        ['only', 'warning_id'],
        ['limit', '1'],
      ],
    ]);
    // Four of the family's five indication rows reach phase 2; it files no warning.
    expect(info).toMatchObject({
      mechanisms_status: 'complete',
      mechanisms_total_count: 2,
      indications: [],
      indications_status: 'truncated',
      indications_total_count: 4,
      indications_rows_fetched: 0,
      indications_failure: null,
      warnings: [],
      warnings_status: 'complete',
      warnings_total_count: 0,
      warnings_failure: null,
    });
    expect(info.mechanisms).toHaveLength(2);

    fetchMock.mockReset();
    fetchMock.mockImplementation(drugFamilyUpstream(ROFECOXIB));
    const mechanisms = await new ChemblService(config).getDrugInfo('CHEMBL122', ctx(), {
      sections: new Set(['warnings']),
    });
    expect(sent('mechanism.json')).toEqual([
      [
        ['parent_molecule_chembl_id', 'CHEMBL122'],
        ['only', 'mec_id'],
        ['limit', '1'],
      ],
    ]);
    expect(mechanisms).toMatchObject({
      mechanisms: [],
      mechanisms_status: 'truncated',
      mechanisms_total_count: 1,
      warnings_status: 'complete',
      warnings_total_count: 2,
    });
    expect(mechanisms.warnings).toHaveLength(2);
  });

  it('reports the same flags, phase, and approval year whatever sections holds', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(ROSIGLITAZONE));
    const service = new ChemblService(config);
    for (const options of [
      {},
      { sections: new Set(['mechanisms'] as const) },
      { sections: new Set(['indications'] as const) },
      { sections: new Set(['warnings'] as const) },
    ]) {
      // The boxed warning is filed on the salt alone, the withdrawal on both forms.
      expect(await service.getDrugInfo('CHEMBL121', ctx(), options)).toMatchObject({
        max_phase: 4,
        first_approval: 1999,
        withdrawn: true,
        black_box_warning: true,
        family_read: { status: 'complete', failure: null },
      });
    }
  });

  it.each([
    ['no page_meta', { drug_warnings: [] }],
    ['no total', { drug_warnings: [], page_meta: {} }],
    ['a negative total', { drug_warnings: [], page_meta: { total_count: -1 } }],
    ['a string total', { drug_warnings: [], page_meta: { total_count: '4' } }],
  ])('fails a count ChEMBL answers with %s, never reading it as 0', async (_label, body) => {
    const family = drugFamilyUpstream(ROFECOXIB);
    fetchMock.mockImplementation((input: string) =>
      new URL(input).pathname.endsWith('/drug_warning.json')
        ? Promise.resolve(jsonResponse(body))
        : family(input),
    );
    const info = await new ChemblService(config).getDrugInfo('CHEMBL122', ctx(), {
      sections: new Set(['mechanisms', 'indications']),
    });
    expect(info).toMatchObject({
      warnings: [],
      warnings_status: 'failed',
      warnings_total_count: null,
      warnings_failure: 'upstream_error',
      mechanisms_status: 'complete',
      indications_status: 'complete',
    });
  });

  it('reports a rejected count as a failed list, failing neither the call nor the other lists', async () => {
    const family = drugFamilyUpstream(ROFECOXIB);
    fetchMock.mockImplementation((input: string) =>
      new URL(input).pathname.endsWith('/drug_indication.json')
        ? Promise.resolve(jsonResponse({ error_message: 'boom' }, REJECTED_STATUS))
        : family(input),
    );
    const c = ctx();
    const info = await new ChemblService(config).getDrugInfo('CHEMBL122', c, {
      sections: new Set(['mechanisms']),
    });
    expect(info).toMatchObject({
      mechanisms_status: 'complete',
      indications_status: 'failed',
      indications_total_count: null,
      indications_rows_fetched: null,
      indications_failure: 'upstream_error',
      warnings_status: 'truncated',
      warnings_total_count: 2,
    });
    // Logged under the read that failed: the count, not the full read it stood in for.
    expect(
      (c.log as MockContextLogger).calls
        .filter((call) => call.level === 'warning')
        .map((call) => call.msg),
    ).toEqual([
      'ChemblService.countFamilyRows(indications) failed — reporting the list as failed, not empty.',
    ]);
  });

  describe('on the call deadline', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /**
     * The anchor answers after 4 s, the mechanism list at once, and the two counts
     * never: they start beside the full reads, share the 10 s budget left, and
     * settle as failed lists that ran out of time, not as a failed call.
     */
    it('counts left-out lists beside the full reads, timing them out inside the one budget', async () => {
      const family = drugFamilyUpstream(IMATINIB);
      const startedAt = Date.now();
      const starts: Array<[string, number]> = [];
      fetchMock.mockImplementation((input: string, init?: RequestInit) => {
        const url = new URL(input);
        starts.push([url.pathname.replace('/chembl/api/data/', ''), Date.now() - startedAt]);
        if (url.pathname.includes('/molecule/')) {
          return new Promise((resolve) => setTimeout(() => resolve(family(input)), 4_000));
        }
        return url.searchParams.get('limit') === '1' ? neverAnswers(input, init) : family(input);
      });
      const { value, elapsedMs } = await settleUnderFakeTimers(
        new ChemblService({ ...config, requestTimeoutMs: 30_000 }).getDrugInfo('CHEMBL941', ctx(), {
          deadline: new CallDeadline(10_000),
          sections: new Set(['mechanisms']),
        }),
      );
      expect(value).toMatchObject({
        mechanisms_status: 'complete',
        mechanisms_total_count: 2,
        indications_status: 'failed',
        indications_failure: 'timeout',
        indications_total_count: null,
        warnings_status: 'failed',
        warnings_failure: 'timeout',
        family_read: { status: 'complete' },
      });
      // Every list request starts once the anchor lands, before any has settled.
      expect(
        starts
          .slice(1)
          .map(([path]) => path)
          .sort(),
      ).toEqual(['drug_indication.json', 'drug_warning.json', 'mechanism.json', 'molecule.json']);
      for (const [, start] of starts.slice(1)) expect(start).toBe(4_000);
      expect(elapsedMs).toBeGreaterThanOrEqual(10_000);
      expect(elapsedMs).toBeLessThan(11_000);
    });

    it('surfaces a caller abort during the counts as the abort, never as failed lists', async () => {
      const family = drugFamilyUpstream(IMATINIB);
      fetchMock.mockImplementation((input: string, init?: RequestInit) =>
        new URL(input).searchParams.get('limit') === '1'
          ? neverAnswers(input, init)
          : family(input),
      );
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 2_000);
      const { value, error, elapsedMs } = await settleUnderFakeTimers(
        new ChemblService(config).getDrugInfo(
          'CHEMBL941',
          createMockContext({ tenantId: 'default', signal: controller.signal }),
          { sections: new Set(['mechanisms']) },
        ),
      );
      expect(value).toBeUndefined();
      expect(error).toMatchObject({ name: 'AbortError' });
      expect(error).not.toBeInstanceOf(McpError);
      expect(elapsedMs).toBeLessThan(3_000);
    });
  });
});

describe('ChemblService — empty upstream pages', () => {
  it('falls back totalCount to item length when page_meta is absent', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ targets: [] }));
    const page = await new ChemblService(config).searchTargets(
      { accession: 'P99999', limit: 25 },
      ctx(),
    );
    expect(page.items).toEqual([]);
    expect(page.totalCount).toBe(0);
  });
});
