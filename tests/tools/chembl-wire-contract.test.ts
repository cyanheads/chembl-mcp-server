/**
 * @fileoverview Wire-contract characterization for the tool surface — the shape a
 * client actually receives, as opposed to the handler return value the other tool
 * tests assert. These properties are pinned here because they live in the framework
 * rather than in any definition file, so nothing else in this suite would notice
 * them changing:
 *
 *   1. Tool input roots are strict. An undeclared argument key is rejected BY NAME
 *      before the handler runs, rather than silently stripped — a caller's typo
 *      surfaces as a typo instead of as a wrong answer. No tool on this server
 *      proxies arbitrary upstream query parameters, so none opts back out with
 *      `.passthrough()` / `.catchall()`; this asserts that for every registered tool.
 *   2. `canvas_id` INPUT fields advertise the minted id shape, so an impossible
 *      value is rejected at argument validation; the optional one also admits a
 *      blank, read as omitted (#45). The OUTPUT field stays a plain string, since
 *      a minted id is reported rather than validated.
 *   3. Both consumption surfaces carry the same payload. `structuredContent` and
 *      `content[]` are read by different clients, on success (domain fields +
 *      enrichment trailer) and on failure (the declared `error` envelope).
 *   4. The advertised JSON Schema admits every raw form a handler normalizes (#41),
 *      checked as whole argument objects against `required`, `additionalProperties`,
 *      and each property's keywords.
 *   5. A `notice`, which quotes the caller's input, reads back from `content[]` as
 *      the text `structuredContent` carries (#69). The framework writes it as raw
 *      Markdown unless the definition renders it, so every tool declaring one must.
 *
 * `runToolContract` runs a definition through the production contract boundary —
 * input validation, handler, `format()`, enrichment merge, error envelope — so
 * these are the bytes the transport would serialize.
 * @module tests/tools/chembl-wire-contract
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { chemblDataframeDescribe } from '@/mcp-server/tools/definitions/chembl-dataframe-describe.tool.js';
import { chemblDataframeDrop } from '@/mcp-server/tools/definitions/chembl-dataframe-drop.tool.js';
import { chemblDataframeQuery } from '@/mcp-server/tools/definitions/chembl-dataframe-query.tool.js';
import { chemblGetAssay } from '@/mcp-server/tools/definitions/chembl-get-assay.tool.js';
import { chemblGetBioactivities } from '@/mcp-server/tools/definitions/chembl-get-bioactivities.tool.js';
import { chemblGetDocuments } from '@/mcp-server/tools/definitions/chembl-get-documents.tool.js';
import { chemblGetDrugInfo } from '@/mcp-server/tools/definitions/chembl-get-drug-info.tool.js';
import { chemblGetStructuralAlerts } from '@/mcp-server/tools/definitions/chembl-get-structural-alerts.tool.js';
import { chemblSearchDrugs } from '@/mcp-server/tools/definitions/chembl-search-drugs.tool.js';
import { chemblSearchMetabolism } from '@/mcp-server/tools/definitions/chembl-search-metabolism.tool.js';
import { chemblSearchMolecules } from '@/mcp-server/tools/definitions/chembl-search-molecules.tool.js';
import { chemblSearchTargets } from '@/mcp-server/tools/definitions/chembl-search-targets.tool.js';
import { initChemblService } from '@/services/chembl/chembl-service.js';
import { markupNodes, parseMarkdown } from '../_commonmark.js';
import { drugFamilyUpstream, IMATINIB, OSIMERTINIB } from '../_fake-drug-family-upstream.js';

/** A `canvas_id` of the shape `CanvasIdSchema` advertises (`^[A-Za-z0-9_-]{10}$`). */
const MINTED_CANVAS_ID = 'Ab3_xY-9Qz';

/** Every tool this server defines, with an otherwise-valid argument set. */
const TOOLS = [
  { def: chemblSearchMolecules, valid: { query: 'aspirin' } },
  { def: chemblGetBioactivities, valid: { molecule_chembl_id: 'CHEMBL25' } },
  { def: chemblSearchTargets, valid: { accession: 'P00533' } },
  { def: chemblGetDrugInfo, valid: { molecule_chembl_id: 'CHEMBL941', sections: ['mechanisms'] } },
  { def: chemblSearchDrugs, valid: { target_chembl_id: 'CHEMBL1862' } },
  { def: chemblSearchMetabolism, valid: { target_chembl_id: 'CHEMBL340' } },
  { def: chemblGetStructuralAlerts, valid: { molecule_chembl_ids: ['CHEMBL25'] } },
  { def: chemblGetAssay, valid: { assay_chembl_ids: ['CHEMBL674637'] } },
  { def: chemblGetDocuments, valid: { document_chembl_ids: ['CHEMBL3351701'] } },
  { def: chemblDataframeQuery, valid: { canvas_id: MINTED_CANVAS_ID, sql: 'SELECT 1' } },
  { def: chemblDataframeDescribe, valid: { canvas_id: MINTED_CANVAS_ID } },
  {
    def: chemblDataframeDrop,
    valid: { canvas_id: MINTED_CANVAS_ID, table_name: 'bioactivities' },
  },
] as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Every text block on the result — `format()`'s output plus any trailer — joined. */
function contentText(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeAll(() => {
  initChemblService(getServerConfig());
});

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('tool input roots are strict', () => {
  it.each(TOOLS.map((t) => [t.def.name, t] as const))(
    '%s rejects an undeclared key by name',
    (_name, { def, valid }) => {
      const parsed = def.input.safeParse({ ...valid, querry: 'typo' });
      expect(parsed.success).toBe(false);
      const unrecognized = parsed.error?.issues.find(
        (issue) => issue.code === 'unrecognized_keys',
      ) as { code: string; keys: string[] } | undefined;
      expect(unrecognized).toBeDefined();
      expect(unrecognized?.keys).toContain('querry');
    },
  );

  it('accepts the same arguments without the undeclared key', () => {
    for (const { def, valid } of TOOLS) {
      expect(def.input.safeParse(valid).success).toBe(true);
    }
  });
});

/**
 * Every tool carrying a `canvas_id` INPUT field, and whether it is required. The
 * output `canvas_id` on chembl_get_bioactivities is a plain string and is not
 * listed — a minted id is the server's to report, not the caller's to satisfy.
 */
const CANVAS_ID_INPUTS = [
  { def: chemblGetBioactivities, rest: { molecule_chembl_id: 'CHEMBL25' } },
  { def: chemblDataframeQuery, rest: { sql: 'SELECT 1' } },
  { def: chemblDataframeDescribe, rest: {} },
  { def: chemblDataframeDrop, rest: { table_name: 'bioactivities' } },
] as const;

describe('canvas_id input shape', () => {
  it.each(CANVAS_ID_INPUTS.map((t) => [t.def.name, t] as const))(
    '%s accepts a minted canvas id',
    (_name, { def, rest }) => {
      expect(def.input.safeParse({ ...rest, canvas_id: MINTED_CANVAS_ID }).success).toBe(true);
    },
  );

  /**
   * `CanvasIdSchema` puts the minted `^[A-Za-z0-9_-]{10}$` shape into the
   * advertised `inputSchema`, so an id that could never have been minted is
   * rejected at argument validation and the handler never runs. Without it the
   * call reached `canvas.acquire` and came back as a missing-or-expired canvas,
   * which reads as "your canvas went away" for a value that was never one.
   */
  it.each(CANVAS_ID_INPUTS.map((t) => [t.def.name, t] as const))(
    '%s rejects an id that could not have been minted',
    (_name, { def, rest }) => {
      for (const bad of [
        'x',
        'Ab3_xY-9Qz0',
        'Ab3_xY 9Qz',
        'not-a-canvas',
        ` ${MINTED_CANVAS_ID} `,
      ]) {
        expect(
          def.input.safeParse({ ...rest, canvas_id: bad }).success,
          `canvas_id ${JSON.stringify(bad)} must be rejected`,
        ).toBe(false);
      }
    },
  );

  it.each(CANVAS_ID_INPUTS.slice(1).map((t) => [t.def.name, t] as const))(
    '%s requires a canvas_id, so a blank is rejected',
    (_name, { def, rest }) => {
      for (const blank of ['', '   ', '\t']) {
        expect(def.input.safeParse({ ...rest, canvas_id: blank }).success).toBe(false);
      }
    },
  );

  /** The optional field reads a blank as omitted (#45): an explicit table name can still request staging. */
  it('reads a blank canvas_id on chembl_get_bioactivities as omitted', () => {
    const omitted = chemblGetBioactivities.input.parse({ molecule_chembl_id: 'CHEMBL25' });
    for (const blank of ['', '   ', '\t']) {
      const parsed = chemblGetBioactivities.input.parse({
        molecule_chembl_id: 'CHEMBL25',
        canvas_id: blank,
      });
      expect(parsed.canvas_id).toBeUndefined();
      expect(parsed).toEqual(omitted);
    }
  });

  it('leaves the OUTPUT canvas_id a plain string — a minted id is reported, not validated', () => {
    const shape = chemblGetBioactivities.output.shape;
    expect(shape.canvas_id.safeParse('anything-at-all').success).toBe(true);
    expect(shape.canvas_id.safeParse(null).success).toBe(true);
  });

  it('omits canvas_id entirely on the optional field', () => {
    expect(chemblGetBioactivities.input.safeParse({ molecule_chembl_id: 'CHEMBL25' }).success).toBe(
      true,
    );
  });
});

describe('failure reaches both wire surfaces', () => {
  it('declares the error envelope in structuredContent and mirrors it into content[]', async () => {
    const result = await runToolContract(chemblSearchTargets, {});

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message: 'None of query, accession, or gene_symbol was supplied.',
        data: {
          reason: 'missing_input',
          recovery: { hint: expect.stringContaining('Supply at least one: accession') },
        },
      },
    });
    // A content[]-only client has to be able to act on the failure too — both the
    // message and the recovery hint are mirrored, not just the message.
    const text = contentText(result);
    expect(text).toContain('Error: None of query, accession, or gene_symbol was supplied.');
    expect(text).toContain('Recovery: Supply at least one: accession');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('success reaches both wire surfaces', () => {
  it('carries the assay fields in structuredContent and renders them in content[]', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        assays: [
          {
            assay_chembl_id: 'CHEMBL674637',
            description: 'Inhibition of EGFR',
            assay_type: 'B',
            assay_type_description: 'Binding',
            target_chembl_id: 'CHEMBL203',
            assay_organism: 'Homo sapiens',
            confidence_score: '9',
            confidence_description: 'Direct single protein target assigned',
          },
        ],
        page_meta: { total_count: 1, next: null },
      }),
    );

    const result = await runToolContract(chemblGetAssay, {
      assay_chembl_ids: ['CHEMBL674637', 'CHEMBL25'],
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      assays: [
        { assay_chembl_id: 'CHEMBL674637', target_chembl_id: 'CHEMBL203', confidence_score: 9 },
      ],
      not_found_ids: ['CHEMBL25'],
      deferred_ids: [],
      notice: expect.stringContaining('(not_found_ids)'),
    });
    const text = contentText(result);
    expect(text).toContain('CHEMBL674637');
    expect(text).toContain('CHEMBL203');
    expect(text).toContain('Confidence: 9');
    expect(text).toContain('Not found: CHEMBL25');
    expect(text).toContain('> No assay record in ChEMBL for 1 of 2 IDs looked up');
  });

  it('merges enrichment into structuredContent and appends it as a content[] trailer', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        molecules: [
          {
            molecule_chembl_id: 'CHEMBL25',
            pref_name: 'ASPIRIN',
            molecule_structures: { canonical_smiles: 'CC(=O)Oc1ccccc1C(=O)O' },
            molecule_properties: { full_molformula: 'C9H8O4', mw_freebase: '180.16' },
            max_phase: '4',
          },
        ],
        page_meta: { total_count: 1, next: null },
      }),
    );

    const result = await runToolContract(chemblSearchMolecules, { query: 'aspirin' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      molecules: [{ molecule_chembl_id: 'CHEMBL25', pref_name: 'ASPIRIN' }],
      totalCount: 1,
      truncated: false,
      shown: 1,
      cap: 25,
    });
    // A call without molecule_chembl_ids returns the keys it did before the input existed (#84).
    expect(Object.keys(result.structuredContent as object).sort()).toEqual([
      'cap',
      'molecules',
      'shown',
      'totalCount',
      'totalCountCapped',
      'truncated',
    ]);
    // format() renders the domain payload; the enrichment rides as its own trailing
    // block — the only place a content[]-only client sees the total and the cap.
    const [domain, trailer] = result.content as { type: string; text: string }[];
    expect(domain?.text).toContain('**CHEMBL25** — ASPIRIN');
    expect(trailer?.text).toContain('**1 total**');
    expect(trailer?.text).toContain('**cap:** 25');
  });
});

/** Text that raw interpolation would turn into a link, emphasis, a decoded entity, and a code span. */
const HOSTILE_INPUT = '[x](https://x.org) *a* &amp; `b`';

describe('a notice reads the same on both wire surfaces (#69)', () => {
  const noticeTools = TOOLS.map((t) => t.def).filter((def) => 'notice' in (def.enrichment ?? {}));

  it('covers the nine tools that declare a notice', () => {
    expect(noticeTools).toHaveLength(9);
  });

  it.each(noticeTools.map((def) => [def.name, def] as const))(
    '%s renders its notice escaped',
    (_name, def) => {
      const trailer = def.enrichmentTrailer as
        | { notice?: { render?: (notice: string) => string } }
        | undefined;
      const { text, nodes } = parseMarkdown(trailer?.notice?.render?.(HOSTILE_INPUT) ?? '');
      expect(text).toBe(HOSTILE_INPUT);
      expect(markupNodes(nodes)).toEqual(['block_quote']);
    },
  );

  it.each([
    [
      'a name query',
      () => runToolContract(chemblSearchMolecules, { query: HOSTILE_INPUT }),
      HOSTILE_INPUT,
    ],
    [
      'a structure, its chiral center shaped like a link',
      () =>
        runToolContract(chemblSearchMolecules, {
          search_type: 'similarity',
          structure: 'C[C@H](N)C(=O)O',
        }),
      'C[C@H](N)C(=O)O',
    ],
    [
      'a target query',
      () => runToolContract(chemblSearchTargets, { query: HOSTILE_INPUT }),
      HOSTILE_INPUT,
    ],
    [
      'an organism filter',
      () =>
        runToolContract(chemblGetBioactivities, {
          target_chembl_id: 'CHEMBL203',
          organism: HOSTILE_INPUT,
        }),
      HOSTILE_INPUT,
    ],
  ])('echoes %s in a zero-hit notice as sent', async (_label, call, echoed) => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          molecules: [],
          targets: [],
          activities: [],
          page_meta: { total_count: 0, next: null },
        }),
      ),
    );
    const result = await call();
    expect(result.isError).toBeFalsy();
    const { notice } = result.structuredContent as { notice?: string };
    expect(notice).toContain(echoed);
    const { text, nodes } = parseMarkdown(contentText(result));
    expect(text.split('\n')).toContain(notice);
    for (const built of ['link', 'emph'] as const) expect(nodes.has(built)).toBe(false);
  });
});

describe('mock context stays aligned with the definition contract', () => {
  it('types ctx.fail against the declared reasons', () => {
    const ctx = createMockContext({ tenantId: 'default', errors: chemblSearchTargets.errors });
    expect(ctx.recoveryFor('missing_input')).toMatchObject({
      recovery: { hint: expect.any(String) },
    });
  });
});

describe('tool argument representation repairs', () => {
  it.each([-1.01, 4.01])(
    'rejects an out-of-range indication phase %s before I/O',
    async (phase) => {
      const result = await runToolContract(chemblGetDrugInfo, {
        molecule_chembl_id: 'CHEMBL941',
        indication_phase_min: phase,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_arguments' },
        },
      });
      expect(contentText(result)).toContain('indication_phase_min');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('repairs a numeric limit string before querying and reports the parsed cap on both surfaces', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ targets: [], page_meta: { total_count: 0, next: null } }),
    );
    // @ts-expect-error Model-written wire arguments precede representation repair.
    const result = await runToolContract(chemblSearchTargets, { query: 'kinase', limit: '15' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ targets: [], cap: 15, shown: 0 });
    expect(contentText(result)).toContain('**cap:** 15');
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.searchParams.get('limit')).toBe('15');
  });

  it('treats null at an optional query as absent and fills the missing-input recovery', async () => {
    // @ts-expect-error Model-written wire arguments precede representation repair.
    const result = await runToolContract(chemblSearchTargets, { query: null });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'missing_input',
          recovery: { hint: expect.stringContaining('Supply at least one: accession') },
        },
      },
    });
    expect(contentText(result)).toContain('Recovery: Supply at least one: accession');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('clamps a limit above the cap instead of rejecting it, and reports the applied cap on both surfaces', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ targets: [], page_meta: { total_count: 0, next: null } })),
    );
    const result = await runToolContract(chemblSearchTargets, { query: 'kinase', limit: 101 });

    expect(result.isError).toBeFalsy();
    const notice =
      'limit 101 is above the maximum of 100, so 100 was applied. No target matched query="kinase". Check the spelling or broaden the name query.';
    expect(result.structuredContent).toMatchObject({ targets: [], cap: 100, shown: 0, notice });
    const lines = contentText(result).split('\n');
    expect(lines).toContain('**cap:** 100');
    expect(lines).toContain(`> ${notice}`);
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.searchParams.get('limit')).toBe('100');
  });

  it('keeps a non-numeric limit string rejected before the upstream call', async () => {
    // @ts-expect-error Deliberately invalid wire input must fail argument validation.
    const result = await runToolContract(chemblSearchTargets, { query: 'kinase', limit: 'many' });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      },
    });
    expect(contentText(result)).toContain('limit');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/**
 * The JSON Schema one input property advertises in `tools/list` — the keywords
 * {@link admitsValue} models. `description` and `default` constrain nothing, and
 * any other keyword fails the check rather than being skipped.
 */
interface AdvertisedProperty {
  default?: unknown;
  description?: string;
  enum?: readonly unknown[];
  items?: AdvertisedProperty;
  maxItems?: number;
  maximum?: number;
  minItems?: number;
  minimum?: number;
  minLength?: number;
  pattern?: string;
  type?: string;
}

/** A value a client sends for one property: a string, a number, or a list of them. */
type ArgumentValue = string | number | readonly (string | number)[];

/** The input object schema `tools/list` advertises for a tool, as the SDK projects it. */
interface AdvertisedInput {
  additionalProperties?: boolean;
  properties: Record<string, AdvertisedProperty>;
  required?: string[];
}

function advertisedInput(def: { input: { '~standard': unknown } }): AdvertisedInput {
  const standard = def.input['~standard'] as {
    jsonSchema: { input: (options: { target: string }) => unknown };
  };
  return standard.jsonSchema.input({ target: 'draft-2020-12' }) as AdvertisedInput;
}

const MODELED_KEYWORDS = new Set([
  'default',
  'description',
  'enum',
  'items',
  'maximum',
  'maxItems',
  'minimum',
  'minItems',
  'minLength',
  'pattern',
  'type',
]);

/**
 * Whether a JSON-Schema-validating client accepts `value` for one property: the
 * type, `enum` members, `minLength` in code points, `minimum` / `maximum`, `pattern` as an
 * unanchored ECMA-262 regex under the `u` flag, the way JSON Schema validators
 * compile it, and for a list `minItems` / `maxItems` with every element checked
 * against `items`. A keyword outside that set throws, so a constraint added to
 * the schema later cannot pass here unchecked.
 */
function admitsValue(property: AdvertisedProperty, value: ArgumentValue): boolean {
  const unmodeled = Object.keys(property).filter((keyword) => !MODELED_KEYWORDS.has(keyword));
  if (unmodeled.length > 0) throw new Error(`admitsValue does not model ${unmodeled.join(', ')}`);
  if (typeof value === 'object') {
    const { items } = property;
    return (
      property.type === 'array' &&
      items !== undefined &&
      (property.minItems === undefined || value.length >= property.minItems) &&
      (property.maxItems === undefined || value.length <= property.maxItems) &&
      value.every((element) => admitsValue(items, element))
    );
  }
  if (typeof value === 'number') {
    const typed =
      property.type === 'integer' ? Number.isInteger(value) : property.type === 'number';
    return (
      typed &&
      (property.minimum === undefined || value >= property.minimum) &&
      (property.maximum === undefined || value <= property.maximum)
    );
  }
  return (
    property.type === 'string' &&
    (property.enum === undefined || property.enum.includes(value)) &&
    (property.minLength === undefined || [...value].length >= property.minLength) &&
    (property.pattern === undefined || new RegExp(property.pattern, 'u').test(value))
  );
}

/**
 * Whether a JSON-Schema-validating client accepts a whole arguments object: every
 * `required` key present, no key outside `properties` while `additionalProperties`
 * is false, and each value admitted by its property.
 */
function admits(schema: AdvertisedInput, args: Record<string, ArgumentValue>): boolean {
  return (
    (schema.required ?? []).every((key) => Object.hasOwn(args, key)) &&
    Object.entries(args).every(([key, value]) => {
      const property = schema.properties[key];
      return property ? admitsValue(property, value) : schema.additionalProperties !== false;
    })
  );
}

/**
 * Every raw form a handler normalizes is one a schema-validating client must be
 * able to send (#41): JSON Schema `pattern` takes no flags, so a pattern stating
 * only the canonical form would have such a client refuse the variants the
 * server maps. The refused column is what the advertised schema rules out.
 */
const ADVERTISED_FORMS = [
  {
    def: chemblGetBioactivities,
    field: 'molecule_chembl_id',
    admitted: [
      'chembl941',
      '  CHEMBL941  ',
      'CHEMBL941',
      '',
      '   ',
      'KTUFNOKKBVMGRW-UHFFFAOYSA-N',
      'CC(=O)Oc1ccccc1C(=O)O',
    ],
    refused: [],
  },
  {
    def: chemblGetBioactivities,
    field: 'target_chembl_id',
    admitted: ['chembl203', '  CHEMBL203  ', 'CHEMBL203', '', '   '],
    refused: ['imatinib', 'CHEMBL', 'P00533'],
  },
  {
    def: chemblGetBioactivities,
    field: 'assay_chembl_id',
    admitted: ['chembl683040', ' CHEMBL683040 ', '', '   '],
    refused: ['683040', 'CHEMBL', 'imatinib'],
  },
  {
    def: chemblGetBioactivities,
    field: 'document_chembl_id',
    admitted: ['chembl1129035', ' CHEMBL1129035 ', '', '   '],
    refused: ['1129035', 'CHEMBL', '10.1000/182'],
  },
  {
    def: chemblGetBioactivities,
    field: 'assay_type',
    admitted: ['B', ' B ', 'b', 'binding', 'Binding', 'ADMET', 'adme', 'Unclassified', '', '  '],
    refused: ['X', 'bind', 'B F'],
  },
  {
    def: chemblGetBioactivities,
    field: 'standard_type',
    admitted: ['IC50', 'ic50', 'Kd'],
    refused: [],
  },
  {
    def: chemblGetBioactivities,
    field: 'limit',
    admitted: [1, 1000, 1001, 10_000],
    refused: [0, 10_001],
  },
  {
    def: chemblGetBioactivities,
    field: 'canvas_id',
    admitted: [MINTED_CANVAS_ID, 'ABCDEFGHIJ', '0123456789', '__________', '', '   ', '\t'],
    refused: ['x', 'Ab3_xY-9Qz0', 'Ab3_xY 9Qz', 'not-a-canvas', ` ${MINTED_CANVAS_ID} `],
  },
  {
    def: chemblGetBioactivities,
    field: 'potency_view',
    admitted: ['potency_ranked', 'null_potency', ''],
    refused: ['x', 'POTENCY_RANKED', 'ranked'],
  },
  {
    def: chemblDataframeDescribe,
    field: 'canvas_id',
    admitted: [MINTED_CANVAS_ID],
    refused: ['', '   ', 'x', ` ${MINTED_CANVAS_ID} `],
  },
  {
    def: chemblGetDrugInfo,
    field: 'molecule_chembl_id',
    admitted: [
      'chembl25',
      '  CHEMBL25  ',
      'CHEMBL25',
      'KTUFNOKKBVMGRW-UHFFFAOYSA-N',
      'ktufnokkbvmgrw-uhfffaoysa-n',
      'CC(=O)Oc1ccccc1C(=O)O',
    ],
    refused: [''],
  },
  {
    def: chemblSearchMetabolism,
    field: 'metabolite_chembl_id',
    admitted: [' chembl3040018 ', 'CHEMBL25'],
    refused: ['25', 'aspirin'],
  },
  {
    def: chemblGetStructuralAlerts,
    field: 'molecule_chembl_ids',
    admitted: [[' chembl25 ', 'CHEMBL25'], Array(1000).fill('CHEMBL1')],
    refused: [[], ['aspirin'], [''], 'CHEMBL25', Array(1001).fill('CHEMBL1')],
  },
  {
    def: chemblGetAssay,
    field: 'assay_chembl_ids',
    admitted: [
      ['chembl674637'],
      ['  CHEMBL674637  ', 'CHEMBL674637', 'chembl674637'],
      Array(1000).fill('CHEMBL1'),
    ],
    // A lone string is the framework's repair to make, not a form the schema advertises.
    refused: [[], ['imatinib'], [''], ['   '], 'CHEMBL674637', Array(1001).fill('CHEMBL1')],
  },
  {
    def: chemblGetDocuments,
    field: 'document_chembl_ids',
    admitted: [
      ['chembl3351701'],
      ['  CHEMBL3351701  ', 'CHEMBL1240298', 'chembl1201862'],
      Array(1000).fill('CHEMBL1'),
    ],
    refused: [
      [],
      ['10.1021/jm501578n'],
      ['25383627'],
      [''],
      ['   '],
      'CHEMBL3351701',
      Array(1001).fill('CHEMBL1'),
    ],
  },
  {
    def: chemblSearchDrugs,
    field: 'target_chembl_ids',
    // An empty list reads as omitted, so the schema admits it.
    admitted: [
      [],
      ['chembl1962'],
      ['  CHEMBL1962  ', 'CHEMBL2093872', 'chembl2093872'],
      Array(1000).fill('CHEMBL1'),
    ],
    // A lone string is the framework's repair to make, not a form the schema advertises.
    refused: [['imatinib'], ['P14867'], [''], ['   '], 'CHEMBL1962', Array(1001).fill('CHEMBL1')],
  },
  {
    def: chemblSearchTargets,
    field: 'accession',
    admitted: ['p00533', ' P00533 ', ''],
    refused: [],
  },
  {
    def: chemblSearchTargets,
    field: 'target_type',
    admitted: ['single protein', 'SINGLE PROTEIN', ''],
    refused: [],
  },
  { def: chemblSearchTargets, field: 'limit', admitted: [100, 101, 10_000], refused: [0, 10_001] },
  { def: chemblSearchMolecules, field: 'query', admitted: ['chembl25', 'CHEMBL25'], refused: [] },
  {
    def: chemblSearchMolecules,
    field: 'molecule_chembl_ids',
    // An empty list reads as omitted, so the schema admits it.
    admitted: [
      [],
      ['chembl941'],
      ['  CHEMBL941  ', 'CHEMBL553', 'chembl553'],
      Array(1000).fill('CHEMBL1'),
    ],
    // A lone string is the framework's repair to make, not a form the schema advertises.
    refused: [['imatinib'], ['P14867'], [''], ['   '], 'CHEMBL941', Array(1001).fill('CHEMBL1')],
  },
  {
    def: chemblSearchMolecules,
    field: 'limit',
    admitted: [100, 101, 10_000],
    refused: [0, 10_001],
  },
] as const;

describe('advertised input schemas admit every raw form the handlers normalize (#41)', () => {
  /**
   * Each form is checked as the whole arguments object a client would send, `{ [field]: value }`,
   * so `required` and `additionalProperties` are applied along with the property. That object
   * is a complete call for every tool listed: none requires an argument besides the field.
   */
  it.each(ADVERTISED_FORMS.map((c) => [`${c.def.name}.${c.field}`, c] as const))(
    '%s',
    (_label, { def, field, admitted, refused }) => {
      const schema = advertisedInput(def);
      expect(schema.properties[field], `${def.name} advertises ${field}`).toBeDefined();
      expect((schema.required ?? []).filter((key) => key !== field)).toEqual([]);
      for (const value of admitted) {
        expect(admits(schema, { [field]: value }), `${JSON.stringify(value)} admitted`).toBe(true);
      }
      for (const value of refused) {
        expect(admits(schema, { [field]: value }), `${JSON.stringify(value)} refused`).toBe(false);
      }
    },
  );

  it('applies the object keywords every tool advertises: required keys and no undeclared ones', () => {
    const advertised = TOOLS.map(({ def }) => {
      const { required, additionalProperties } = advertisedInput(def);
      return [def.name, { required, additionalProperties }];
    });
    expect(Object.fromEntries(advertised)).toEqual({
      chembl_search_drugs: { required: undefined, additionalProperties: false },
      chembl_search_metabolism: { required: undefined, additionalProperties: false },
      chembl_get_structural_alerts: {
        required: ['molecule_chembl_ids'],
        additionalProperties: false,
      },
      chembl_search_molecules: { required: undefined, additionalProperties: false },
      chembl_get_bioactivities: { required: undefined, additionalProperties: false },
      chembl_search_targets: { required: undefined, additionalProperties: false },
      chembl_get_drug_info: { required: ['molecule_chembl_id'], additionalProperties: false },
      chembl_get_assay: { required: ['assay_chembl_ids'], additionalProperties: false },
      chembl_get_documents: { required: ['document_chembl_ids'], additionalProperties: false },
      chembl_dataframe_query: { required: ['canvas_id', 'sql'], additionalProperties: false },
      chembl_dataframe_describe: { required: ['canvas_id'], additionalProperties: false },
      chembl_dataframe_drop: {
        required: ['canvas_id', 'table_name'],
        additionalProperties: false,
      },
    });
    const assay = advertisedInput(chemblGetAssay);
    expect(admits(assay, { assay_chembl_ids: ['CHEMBL674637'] })).toBe(true);
    expect(admits(assay, {})).toBe(false);
    expect(admits(assay, { assay_chembl_ids: ['CHEMBL674637'], querry: 'typo' })).toBe(false);
    // The 0.5.0 key reaches the handler through inputAliases, which advertise nothing.
    expect(admits(assay, { assay_chembl_id: 'CHEMBL674637' })).toBe(false);
  });

  it('rejects a target ID that is no ChEMBL ID with -32602 before any request, routing to the search tool', async () => {
    const result = await runToolContract(chemblGetBioactivities, { target_chembl_id: 'imatinib' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(contentText(result).split('\n')).toContain(
      'Error: Input validation error: Invalid arguments for tool chembl_get_bioactivities: target_chembl_id: Must be a ChEMBL target ID like CHEMBL203 — find one with chembl_search_targets.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/** The JSON Schema keywords {@link schemaShape} reads; any other fails the check rather than being skipped. */
interface SchemaNode {
  $schema?: string;
  additionalProperties?: boolean;
  anyOf?: SchemaNode[];
  const?: unknown;
  description?: string;
  enum?: readonly unknown[];
  items?: SchemaNode;
  properties?: Record<string, SchemaNode>;
  required?: string[];
  type?: string | string[];
}

const SHAPE_KEYWORDS = new Set([
  '$schema',
  'additionalProperties',
  'anyOf',
  'const',
  'description',
  'enum',
  'items',
  'properties',
  'required',
  'type',
]);

/** One node's types, enum members, and closed-object flag, e.g. `string(timeout,upstream_error) | null`. */
function shapeLabel(node: SchemaNode): string {
  const unmodeled = Object.keys(node).filter((keyword) => !SHAPE_KEYWORDS.has(keyword));
  if (unmodeled.length > 0) throw new Error(`schemaShape does not model ${unmodeled.join(', ')}`);
  if (node.anyOf) return node.anyOf.map(shapeLabel).join(' | ');
  if ('const' in node) return `${node.type}(${JSON.stringify(node.const)})`;
  const members = node.enum ? `(${node.enum.join(',')})` : '';
  return `${[node.type].flat().join('|')}${members}${node.additionalProperties === false ? ' closed' : ''}`;
}

/**
 * A JSON Schema as one line per node — its path (`?` where its object does not
 * require it), types, and enum members — with every description left out, so a
 * change to anything a client validates against shows here and wording does not.
 */
function schemaShape(node: SchemaNode, path = '$'): string[] {
  const lines = [`${path}: ${shapeLabel(node)}`];
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    lines.push(...schemaShape(child, `${path}.${key}${node.required?.includes(key) ? '' : '?'}`));
  }
  if (node.items) lines.push(...schemaShape(node.items, `${path}[]`));
  return lines;
}

describe('chembl_get_drug_info sections (#65)', () => {
  it('rejects an unknown section with -32602 before any request, naming the input', async () => {
    const result = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL941',
      // @ts-expect-error Deliberately invalid wire input must fail argument validation.
      sections: ['mechanisms', 'targets'],
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    // The unknown name is refused, not the input: `sections` is a declared key.
    expect(contentText(result).split('\n')).toContain(
      'Error: Input validation error: Invalid arguments for tool chembl_get_drug_info: sections.1: Invalid option: expected one of "mechanisms"\\|"indications"\\|"warnings"',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads a lone section name as a list of it', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(IMATINIB));
    const result = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL941',
      // @ts-expect-error Model-written wire arguments precede representation repair.
      sections: 'mechanisms',
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      mechanisms_status: 'complete',
      indications_status: 'truncated',
      indications_rows_fetched: 0,
    });
  });

  it('advertises family forms and source citations as optional booleans', () => {
    const schema = advertisedInput(chemblGetDrugInfo);
    expect(Object.keys(schema.properties).sort()).toEqual([
      'include_family_forms',
      'include_refs',
      'indication_phase_min',
      'molecule_chembl_id',
      'sections',
    ]);
    expect(schema.required).toEqual(['molecule_chembl_id']);
    expect(schema.properties.include_family_forms).toMatchObject({ type: 'boolean' });
    expect(schema.properties.include_refs).toMatchObject({ type: 'boolean' });
    expect(schema.properties.include_family_forms).not.toHaveProperty('default');
  });

  it('rejects a non-boolean include_family_forms before any request', async () => {
    const result = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL3353410',
      // @ts-expect-error Deliberately invalid wire input must fail argument validation.
      include_family_forms: 'maybe',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('adds no family_forms key to a default call and four to an opted-in one', async () => {
    fetchMock.mockImplementation(drugFamilyUpstream(OSIMERTINIB));
    const plain = await runToolContract(chemblGetDrugInfo, { molecule_chembl_id: 'CHEMBL3353410' });
    expect(
      Object.keys(plain.structuredContent ?? {}).filter((k) => k.startsWith('family_')),
    ).toEqual([]);
    expect(contentText(plain)).not.toContain('family_forms');
    const forms = await runToolContract(chemblGetDrugInfo, {
      molecule_chembl_id: 'CHEMBL3353410',
      include_family_forms: true,
    });
    expect(
      Object.keys(forms.structuredContent ?? {}).filter((k) => k.startsWith('family_')),
    ).toEqual([
      'family_forms',
      'family_forms_status',
      'family_forms_total_count',
      'family_forms_failure',
    ]);
    expect(contentText(forms)).toContain('family_forms_status: complete');
  });

  it('advertises sections as a list of the three names, empty and repeated names admitted', () => {
    const schema = advertisedInput(chemblGetDrugInfo);
    const call = (sections: ArgumentValue) => ({ molecule_chembl_id: 'CHEMBL941', sections });
    for (const sections of [[], ['mechanisms'], ['warnings', 'indications', 'warnings']]) {
      expect(admits(schema, call(sections)), JSON.stringify(sections)).toBe(true);
    }
    // A lone string is the framework's repair to make, not a form the schema advertises.
    for (const sections of [['targets'], ['Mechanisms'], [''], 'mechanisms']) {
      expect(admits(schema, call(sections)), JSON.stringify(sections)).toBe(false);
    }
    expect(admits(schema, { molecule_chembl_id: 'CHEMBL941' })).toBe(true);
  });
});

describe('chembl_get_drug_info output schema (#65)', () => {
  /**
   * The success shape `tools/list` widens and advertises: the declared output with
   * its enrichment. Omitted sections still report through the same required
   * lists and counts. Citation omission has its own optional flag.
   */
  it('advertises the mechanism fields, citation flag and list states', () => {
    const success = chemblGetDrugInfo.output.extend(chemblGetDrugInfo.enrichment ?? {});
    expect(schemaShape(z.toJSONSchema(success) as SchemaNode)).toEqual([
      '$: object closed',
      '$.molecule_chembl_id: string',
      '$.parent_molecule_chembl_id: string',
      '$.pref_name: string|null',
      '$.max_phase: number|null',
      '$.first_approval: number|null',
      '$.withdrawn: boolean|null',
      '$.black_box_warning: boolean|null',
      '$.refs_omitted?: boolean(true)',
      '$.mechanisms: array',
      '$.mechanisms[]: object closed',
      '$.mechanisms[].target_chembl_id: string|null',
      '$.mechanisms[].mechanism_of_action: string|null',
      '$.mechanisms[].action_type: string|null',
      '$.mechanisms[].molecule_chembl_id: string|null',
      '$.mechanisms[].direct_interaction: boolean|null',
      '$.mechanisms[].mechanism_comment: string|null',
      '$.mechanisms[].selectivity_comment: string|null',
      '$.mechanisms[].binding_site_comment: string|null',
      '$.mechanisms[].variant_mutation: string|null',
      '$.mechanisms[].variant_accession: string|null',
      '$.mechanisms[].refs: array',
      '$.mechanisms[].refs[]: object closed',
      '$.mechanisms[].refs[].ref_type: string|null',
      '$.mechanisms[].refs[].ref_id: string|null',
      '$.mechanisms[].refs[].ref_url: string|null',
      '$.mechanisms_total_count: number|null',
      '$.mechanisms_status: string(complete,truncated,failed)',
      '$.mechanisms_failure: string(timeout,upstream_error) | null',
      '$.indications: array',
      '$.indications[]: object closed',
      '$.indications[].mesh_id: string|null',
      '$.indications[].mesh_heading: string|null',
      '$.indications[].efo_id: string|null',
      '$.indications[].efo_term: string|null',
      '$.indications[].max_phase_for_ind: number|null',
      '$.indications[].forms: array',
      '$.indications[].forms[]: object closed',
      '$.indications[].forms[].molecule_chembl_id: string',
      '$.indications[].forms[].max_phase_for_ind: number|null',
      '$.indications[].refs: array',
      '$.indications[].refs[]: object closed',
      '$.indications[].refs[].ref_type: string|null',
      '$.indications[].refs[].ref_id: string|null',
      '$.indications[].refs[].ref_url: string|null',
      '$.indication_phase_min?: number',
      '$.indications_total_count: number|null',
      '$.indications_rows_fetched: number|null',
      '$.indications_status: string(complete,truncated,failed)',
      '$.indications_failure: string(timeout,upstream_error) | null',
      '$.warnings: array',
      '$.warnings[]: object closed',
      '$.warnings[].warning_type: string|null',
      '$.warnings[].warning_class: string|null',
      '$.warnings[].warning_country: string|null',
      '$.warnings[].warning_year: number|null',
      '$.warnings[].warning_description: string|null',
      '$.warnings[].efo_id: string|null',
      '$.warnings[].efo_term: string|null',
      '$.warnings[].molecule_chembl_id: string|null',
      '$.warnings[].refs: array',
      '$.warnings[].refs[]: object closed',
      '$.warnings[].refs[].ref_type: string|null',
      '$.warnings[].refs[].ref_id: string|null',
      '$.warnings[].refs[].ref_url: string|null',
      '$.warnings_total_count: number|null',
      '$.warnings_status: string(complete,truncated,failed)',
      '$.warnings_failure: string(timeout,upstream_error) | null',
      '$.family_forms?: array',
      '$.family_forms?[]: object closed',
      '$.family_forms?[].molecule_chembl_id: string',
      '$.family_forms?[].pref_name: string|null',
      '$.family_forms?[].max_phase: number|null',
      '$.family_forms?[].first_approval: number|null',
      '$.family_forms?[].withdrawn: boolean|null',
      '$.family_forms?[].black_box_warning: boolean|null',
      '$.family_forms_status?: string(complete,truncated,failed)',
      '$.family_forms_total_count?: number|null',
      '$.family_forms_failure?: string(timeout,upstream_error) | null',
      '$.notice?: string',
    ]);
  });
});
