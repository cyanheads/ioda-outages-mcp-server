/**
 * @fileoverview Canonical IODA inputs, served caps, lossless rendering, and the shared result path.
 * @module mcp-server/tools/ioda-common
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import { ATTR_MCP_TOOL_NAME, createCounter, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { activeServerConfig } from '@/config/server-config.js';
import { cancelledError, type IodaTool, iodaError } from '@/services/ioda/errors.js';
import {
  type Alert,
  ARCHIVE_STARTS,
  type Entity,
  type EntityReference,
  type EntityType,
  EntityTypeSchema,
  type Event,
  MAX_POINTS,
  type Pagination,
  type RelatedScope,
  type SignalSource,
  SignalSourceSchema,
  type Source,
  SourceSchema,
  type TimeWindow,
} from '@/services/ioda/index.js';
import type {
  AlertRequest,
  EntityFilter,
  EventRequest,
  SignalEntity,
  SummaryRequest,
} from '@/services/ioda/types.js';

/**
 * The largest value one call serves. A larger read is served at the cap and disclosed in the
 * notice, unless IODA_CLAMP_LIMITS=false makes the cap the schema maximum.
 */
export const SERVED_CAPS = {
  maxPoints: MAX_POINTS,
  lookbackHours: 24,
  extendWindowSeconds: 1209600,
} as const;
/** Page sizes measured independently for each list tool's rendered rows. */
const PAGE_LIMITS = {
  ioda_search_entities: 2800,
  ioda_find_outages: 1000,
  ioda_summarize_outages: 1700,
  ioda_get_alerts: 1600,
} as const;
type PagedTool = keyof typeof PAGE_LIMITS;
type CappedInput = keyof typeof SERVED_CAPS;
const clamping = () => activeServerConfig().clampLimits;
/**
 * A whole-number input served at its cap. Clamping, the default, accepts any larger value, so
 * the integer check is `multipleOf(1)` plus a refinement (`multipleOf` tolerates float noise
 * such as 20.000000000000004) rather than `.int()`, which advertises 9007199254740991. Under
 * IODA_CLAMP_LIMITS=false the cap is enforced with Zod's own `too_big` issue. The mode is read
 * at parse time, never when the schema is built: `tool()` emits every input schema when its
 * module is imported, before `setup()` parses the environment, so a schema that read the mode
 * when built (`z.lazy` included, which resolves on that first emission) would keep the default.
 */
function countInput(name: CappedInput | 'limit', minimum: number, cap: number) {
  const whole = `Use a whole number for ${name}.`;
  return z
    .number()
    .multipleOf(1, whole)
    .min(minimum)
    .refine(Number.isInteger, { message: whole, when: ({ issues }) => issues.length === 0 })
    .check((payload) => {
      if (payload.issues.length || clamping() || payload.value <= cap) return;
      payload.issues.push({
        code: 'too_big',
        origin: 'number',
        maximum: cap,
        inclusive: true,
        input: payload.value,
      });
    });
}
/** Whole-number non-page input with its shared served cap. */
export function cappedInput(name: CappedInput, minimum: number) {
  return countInput(name, minimum, SERVED_CAPS[name]);
}
/**
 * The JSON Schema metadata of a {@link cappedInput}, applied last: its description and
 * `maximum` are getters, read each time `tools/list` emits the schema.
 */
function countMeta(cap: number, describe: (clamped: boolean, cap: number) => string) {
  return {
    type: 'integer',
    get description() {
      return describe(clamping(), cap);
    },
    get maximum() {
      return clamping() ? undefined : cap;
    },
  };
}
/** Dynamic description and clamp-mode maximum for a non-page count. */
export function cappedMeta(name: CappedInput, describe: (clamped: boolean, cap: number) => string) {
  return countMeta(SERVED_CAPS[name], describe);
}

/** Flag-free grammars preserve case and padding in the advertised JSON Schema. */
const inputGrammars = {
  type: '[cC][oO][uU][nN][tT][rR][yY]|[rR][eE][gG][iI][oO][nN]|[aA][sS][nN]|[gG][eE][oO][aA][sS][nN]',
  code: '[a-zA-Z]{2}|(?:[aA][sS]\\s*)?[0-9]+(?:-(?:[0-9]+|[a-zA-Z]{2}))?',
  numericSource:
    '[bB][gG][pP]|[pP][iI][nN][gG]-[sS][lL][aA][sS][hH]24|[mM][eE][rR][iI][tT]-[nN][tT]',
};
/** Blank and nonblank branches never split the same whitespace run between quantifiers. */
function inputPattern(grammar: string, optionalBlank: boolean): RegExp {
  const nonblank = `\\s*(?:${grammar})\\s*`;
  return new RegExp(`^(?:${optionalBlank ? `\\s*|${nonblank}` : nonblank})$(?![\\s\\S])`);
}
const typeMessage =
  'Call ioda_search_entities with entityType country, region, asn, or geoasn; case and surrounding whitespace are accepted.';
const codeMessage =
  'Use two country letters, decimal region digits, an ASN, or an ASN joined by a hyphen to region digits or two country letters. ASN digits may follow AS with optional whitespace. Call ioda_search_entities to resolve a code.';
const entityDescriptions = {
  type: 'country, region, asn, or geoasn (one ASN within a region or country); whitespace and case are normalized.',
  code: 'Two-letter country code, IODA numeric region code, decimal ASN, or geoasn code joining an ASN and a region or country code (40934-576, 59962-IR). ASN digits may follow AS with optional whitespace. Resolve names with ioda_search_entities and pass a returned code here.',
};
/** Optional query grammar measures UTF-16 code units between the first and last non-whitespace. */
export const queryInput = z
  .string()
  .regex(
    /^(?:\s*|\s*\S(?:[\s\S]{0,198}\S)?\s*)$(?![\s\S])/,
    'Use a query of at most 200 UTF-16 code units after trimming, or omit query to list the entity type with ioda_search_entities.',
  )
  .optional()
  .describe(
    'Case-insensitive name substring (% and _ are not wildcards); trimmed to at most 200 UTF-16 code units, and blank is omitted. For country and region, matching folds accents, spaces, periods, dashes, apostrophes, and &/and locally and puts exact matches first; for asn and geoasn, matching is literal against IODA names. Mutually exclusive with entityCode.',
  );
const probingMetricGrammar =
  '[pP][iI][nN][gG]-[sS][lL][aA][sS][hH]24-(?:[lL][oO][sS][sS]|[lL][aA][tT][eE][nN][cC][yY])';
/** Exactly one ioda_get_signals source: a core source, gtr, or active-probing loss/latency. */
export const signalSourceInput = z
  .string()
  .regex(
    inputPattern(`${inputGrammars.numericSource}|${probingMetricGrammar}|[gG][tT][rR]`, false),
    'Call ioda_get_signals with source bgp, ping-slash24, merit-nt, gtr, ping-slash24-loss, or ping-slash24-latency; case and surrounding whitespace are accepted.',
  )
  .describe(
    'Exactly bgp, ping-slash24, merit-nt, gtr, ping-slash24-loss, or ping-slash24-latency; case and whitespace normalized. ping-slash24-loss and ping-slash24-latency cover countries, regions, and ASNs (not geoasn); gtr (Google Transparency Report traffic) covers countries only; ucsd-nt is not supported.',
  );

/** Transport strings admit the canonicalization promised to callers. */
export const entityInputs = {
  entityType: z
    .string()
    .regex(inputPattern(inputGrammars.type, false), typeMessage)
    .describe(entityDescriptions.type),
  entityCode: z
    .string()
    .regex(inputPattern(inputGrammars.code, false), codeMessage)
    .describe(entityDescriptions.code),
};
/** Optional filters explicitly allow global scope. */
export const filterInputs = {
  entityCodes: z
    .array(z.string())
    .optional()
    .describe(
      'Select a nonempty list for one entityType instead of entityCode or a related scope. Codes normalize like entityCode. Duplicates collapse in applied.entityCodes. Use up to 500 distinct codes per call, or 20 for windows longer than 28 days. Keep the same selection across pages.',
    ),
  entityType: z
    .string()
    .regex(inputPattern(inputGrammars.type, true), typeMessage)
    .optional()
    .describe(entityDescriptions.type),
  entityCode: z
    .string()
    .regex(inputPattern(inputGrammars.code, true), codeMessage)
    .optional()
    .describe(entityDescriptions.code),
  source: z
    .string()
    .regex(
      inputPattern(`${inputGrammars.numericSource}|[gG][tT][rR]`, true),
      'Call ioda_find_outages or ioda_get_alerts with source bgp, ping-slash24, merit-nt, or gtr, or omit source to search all sources.',
    )
    .optional()
    .describe(
      'bgp, ping-slash24, merit-nt, or gtr; blank means all sources. Case and whitespace are normalized.',
    ),
};
/** Upstream exclusions accept one source or method wildcard, never both. */
export const ignoreMethodsInput = z
  .array(
    z
      .string()
      .regex(
        inputPattern(
          `(?:(?:${inputGrammars.numericSource}|[gG][tT][rR])\\.(?:\\*|[^\\s.,|*]+)|\\*\\.[^\\s.,|*]+)`,
          false,
        ),
        'Use <source>.<method>, <source>.*, or *.<method> with source bgp, ping-slash24, merit-nt, or gtr; supply separate ignoreMethods array entries, without commas, pipes, or *.*.',
      )
      .describe('One detection method exclusion; case and surrounding whitespace are normalized.'),
  )
  .optional()
  .describe(
    'Detection methods to exclude upstream before event construction and scoring; duplicates are removed, and an empty array excludes nothing. Exclusions that match no known detection method are forwarded with a notice. Keep fixed across ranking and drill-down calls.',
  );
/** An optional scope listing entityType entities related to one other entity. */
export const scopeInputs = {
  relatedToType: z
    .string()
    .regex(inputPattern(inputGrammars.type, true), typeMessage)
    .optional()
    .describe(
      'Scope type: country, region, asn, or geoasn. With relatedToCode, returns entityType entities related to that entity, such as the regions or networks of one country. Requires entityType and excludes direct codes. Blank is omitted. Row pagination cannot confirm outage membership. Page ioda_search_entities, then pass selected codes together in entityCodes to the outage tool. Use up to 500 distinct codes per call, or 20 for windows longer than 28 days.',
    ),
  relatedToCode: z
    .string()
    .regex(inputPattern(inputGrammars.code, true), codeMessage)
    .optional()
    .describe(
      'Scope entity code, normalized like entityCode for relatedToType (IR, 1829, AS42337, 60627-IR). Resolve names with ioda_search_entities. Provide with relatedToType. IODA ignores region 0 as a scope, so use it only as a direct code.',
    ),
};
/**
 * One upstream page with a fixed limit across continuation calls. `page` has no cap, so it keeps
 * `.int()`: its advertised safe-integer maximum is the bound `pagination.page` echoes.
 */
export const pageInputs = (tool: PagedTool) => ({
  limit: countInput('limit', 1, PAGE_LIMITS[tool])
    .default(20)
    .meta(
      countMeta(PAGE_LIMITS[tool], (clamped, cap) =>
        clamped
          ? `Default 20; a larger value returns at most ${cap} and says so. Keep fixed when continuing.`
          : `Default 20, at most ${cap}. Keep fixed when continuing.`,
      ),
    ),
  page: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe('Zero-based upstream page; restart at 0 when changing limit.'),
});
/** The UTC day of an archive start, as YYYY-MM-DD. */
function archiveDay(series: keyof typeof ARCHIVE_STARTS): string {
  return new Date(ARCHIVE_STARTS[series] * 1000).toISOString().slice(0, 10);
}
/** Only specific selections qualify for IODA's longer outage window. */
export const outageWindowRule = '28 days, or 31 days with entityCode or 1–20 distinct entityCodes';
/** Multi-entity signal queries above 20 distinct codes have a shorter IODA window cap. */
export const signalWindowRule = '31 days, or 7 days with 21–50 distinct entityCodes';
/** Historical windows are always explicit. */
export const windowInputs = {
  from: z
    .number()
    .int()
    .positive()
    .describe(
      `Inclusive Unix seconds UTC; no milliseconds; window at most ${outageWindowRule}. IODA's API holds no outage detections before ${archiveDay('detections')} UTC.`,
    ),
  until: z
    .number()
    .int()
    .positive()
    .describe(
      `Inclusive Unix seconds UTC for transition/event-start selection, after from and no later than now. Window at most ${outageWindowRule}. Adjacent windows can duplicate boundary detections.`,
    ),
};
/** Requested signal bounds differ from the aligned returned bucket interval. */
export const signalWindowInputs = {
  from: windowInputs.from.describe(
    `Requested start Unix seconds UTC; window at most ${signalWindowRule}. Aligned returned buckets may begin earlier. IODA's API holds no merit-nt observations before ${archiveDay('merit-nt')} UTC, no bgp before ${archiveDay('bgp')}, no ping-slash24 before ${archiveDay('ping-slash24')}, and no ping-slash24-loss or ping-slash24-latency before ${archiveDay('ping-slash24-loss')}.`,
  ),
  until: windowInputs.until.describe(
    `Requested end Unix seconds UTC, after from and no later than now; window at most ${signalWindowRule}. Returned bucket bounds are exclusive and may extend beyond this requested bound due to alignment.`,
  ),
};
/** Required canonical request echo with optional result guidance. */
export const enrichment = {
  applied: z
    .record(z.string(), z.json())
    .describe('Every normalized input, effective window, filter and pagination value.'),
  notice: z.string().optional().describe('Result interpretation and concrete next call.'),
  truncated: z
    .object({
      shown: z.number().int().nonnegative().describe('Returned records'),
      cap: z.number().int().positive().describe('Requested page capacity'),
    })
    .optional()
    .describe('A full page may have further records; not an exact total.'),
};
const EnrichmentSchema = z.object(enrichment);
/** Locally validated enrichment values, disjoint from domain output. */
type Enrichment = z.infer<typeof EnrichmentSchema>;

/** One captured invocation clock and its absolute 45-second deadline. */
export function invocationClock(): { now: number; deadline: number } {
  const now = Date.now();
  return { now, deadline: now + 45_000 };
}
/** Empty optional text is absent before semantic validation. */
function optionalText(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}
/** Normalize the query after its transport schema checked the trimmed length. */
export function searchQuery(value: string | undefined): string | undefined {
  return optionalText(value);
}
/** Canonicalize an ioda_get_signals source admitted by its transport grammar. */
export function signalSource(value: string): SignalSource {
  return SignalSourceSchema.parse(value.trim().toLowerCase());
}
/**
 * Empty-result guidance for an ASN. IODA answers an ASN it holds no metadata for with a
 * synthesized entity instead of an error, and unknown ASNs return empty evidence, not
 * entity_not_found. Every placeholder row carries ip_count "0"; no real row did on 2026-11-01.
 */
export const asnPlaceholderNotice =
  'A returned ioda_search_entities row does not confirm IODA holds data for an ASN: IODA answers an ASN it has no record of with a placeholder row whose attrs.ip_count is "0".';
/** Each tool's declared invalid_entity contract supplies the recovery hint. */
function invalidEntity(message: string) {
  return validationError(message, { reason: 'invalid_entity' });
}
/** A type from the shared vocabulary, or undefined. */
function canonicalType(value: string): EntityType | undefined {
  return EntityTypeSchema.safeParse(value.trim().toLowerCase()).data;
}
/** Canonical entity vocabulary without guessing names or subdivision codes. */
export function entityType(value: string): EntityType {
  const type = canonicalType(value);
  if (!type) throw invalidEntity('entityType must be country, region, asn, or geoasn.');
  return type;
}
/** An ASN, optionally AS-prefixed, a hyphen, then region digits or two country letters. */
const GEOASN_CODE = /^(?:as\s*)?(\d+)-(\d+|[a-z]{2})$/i;
/** ASNs and region parts of geoasns must be positive. */
function positive(digits: string, asn: boolean): string | undefined {
  const canonical = digits.replace(/^0+/, '');
  if (!canonical || (asn && (canonical.length > 10 || Number(canonical) > 4294967295))) return;
  return canonical;
}
/** The code IODA matches exactly for a type, or the rule the code breaks; callers choose the reason. */
function canonicalCode(type: EntityType, raw: string): { code: string } | { problem: string } {
  const outOfRange = { problem: 'ASN must be 1–4294967295; a geoasn region must be positive.' };
  if (type === 'country')
    return /^[a-z]{2}$/i.test(raw)
      ? { code: raw.toUpperCase() }
      : {
          problem:
            'Country codes require exactly two ASCII letters; resolve names with ioda_search_entities.',
        };
  if (type === 'geoasn') {
    const match = GEOASN_CODE.exec(raw);
    if (!match)
      return {
        problem:
          'geoasn codes are an ASN, a hyphen, and a numeric region code or two-letter country code, such as 40934-576 or 59962-IR; resolve names with ioda_search_entities.',
      };
    const [, asn = '', area = ''] = match;
    const asnCode = positive(asn, true);
    const areaCode = /^\d/.test(area) ? positive(area, false) : area.toUpperCase();
    return asnCode && areaCode ? { code: `${asnCode}-${areaCode}` } : outOfRange;
  }
  const digits = type === 'asn' ? raw.replace(/^as\s*/i, '') : raw;
  if (!/^\d+$/.test(digits)) return { problem: 'Region and ASN codes require decimal digits.' };
  if (type === 'region') return { code: digits.replace(/^0+/, '') || '0' };
  const code = positive(digits, true);
  return code ? { code } : outOfRange;
}
interface EntityInput {
  entityCode?: string | undefined;
  entityCodes?: string[] | undefined;
  entityType?: string | undefined;
}
interface ScopedInput extends EntityInput {
  relatedToCode?: string | undefined;
  relatedToType?: string | undefined;
}
/** Normalize and deduplicate an entityCodes list in first-seen order under a caller-supplied cap. */
function normalizeEntityCodes(
  type: EntityType,
  rawCodes: readonly string[],
  limits: { maxCodes: number; tooManyMessage: string; emptyMessage: string },
): string[] {
  const codes = new Set<string>();
  for (const [index, member] of rawCodes.entries()) {
    const canonical = canonicalCode(type, member.trim());
    if ('problem' in canonical) {
      const label = /^[a-z0-9-]+$/i.test(member) ? ` (${JSON.stringify(member)})` : '';
      throw invalidEntity(
        `Member ${index + 1} of entityCodes${label} does not fit ${type}. ${canonical.problem}`,
      );
    }
    codes.add(canonical.code);
    if (codes.size > limits.maxCodes) throw invalidEntity(limits.tooManyMessage);
  }
  if (!codes.size) throw invalidEntity(limits.emptyMessage);
  return [...codes];
}
/** Canonical selection. Never turn an empty or partially valid list into a broader query. */
export function entityFilter(input: EntityInput): EntityFilter {
  const rawType = optionalText(input.entityType);
  const rawCode = optionalText(input.entityCode);
  if (input.entityCodes) {
    if (!rawType || rawCode)
      throw invalidEntity(
        'entityCodes requires one entityType and cannot be combined with entityCode.',
      );
    const type = entityType(rawType);
    const codes = normalizeEntityCodes(type, input.entityCodes, {
      maxCodes: 500,
      tooManyMessage:
        'Select at most 500 distinct entityCodes. IODA cannot rank separate requests as one set.',
      emptyMessage:
        'Provide at least one code in entityCodes, or omit the list to query the whole type.',
    });
    return { entityType: type, entityCodes: codes };
  }
  if (!rawType) {
    if (rawCode) throw invalidEntity('entityCode requires entityType.');
    return {};
  }
  const type = entityType(rawType);
  if (!rawCode) return { entityType: type };
  const canonical = canonicalCode(type, rawCode);
  if ('problem' in canonical) throw invalidEntity(canonical.problem);
  return { entityType: type, entityCode: canonical.code };
}
/** Each tool's declared invalid_scope contract supplies the recovery hint. */
function invalidScope(message: string) {
  return validationError(message, { reason: 'invalid_scope' });
}
/**
 * The canonical relatedTo scope, or undefined when both halves are absent or blank. A scope
 * needs entityType, since IODA matches a bare code across entity types, and excludes
 * entityCode, which IODA refuses or silently intersects with the scope. Violations throw
 * invalid_scope before any request.
 */
export function relatedScope(input: ScopedInput): RelatedScope | undefined {
  const rawType = optionalText(input.relatedToType);
  const rawCode = optionalText(input.relatedToCode);
  if (!rawType && !rawCode) return;
  if (input.entityCodes)
    throw invalidScope(
      'Remove relatedToType and relatedToCode to use entityCodes, or omit entityCodes to use the scope.',
    );
  if (!rawType || !rawCode)
    throw invalidScope(
      'relatedToType and relatedToCode go together; provide both, or omit both for no scope.',
    );
  const type = canonicalType(rawType);
  if (!type) throw invalidScope('relatedToType must be country, region, asn, or geoasn.');
  const canonical = canonicalCode(type, rawCode);
  if ('problem' in canonical)
    throw invalidScope(`relatedToCode does not fit relatedToType ${type}: ${canonical.problem}`);
  if (type === 'region' && canonical.code === '0')
    throw invalidScope(
      'IODA ignores a region 0 scope. Use region 0 as a direct entityCode or choose another region for relatedToCode.',
    );
  if (!optionalText(input.entityType))
    throw invalidScope(
      'A relatedTo scope requires entityType, the type of entity to list within it; without it IODA matches codes across entity types.',
    );
  if (optionalText(input.entityCode))
    throw invalidScope(
      'A relatedTo scope lists every entityType entity within it, so it cannot be combined with entityCode; omit entityCode to use the scope.',
    );
  return { relatedToType: type, relatedToCode: canonical.code };
}
/** Require the complete pair for single-entity workflows. */
export function requiredEntity(input: { entityType: string; entityCode: string }): EntityReference {
  const parsed = entityFilter(input);
  if (!parsed.entityType || !parsed.entityCode)
    throw invalidEntity('Both entityType and entityCode are required.');
  return { entityType: parsed.entityType, entityCode: parsed.entityCode };
}
/** Normalize event/alert source names admitted by the transport grammar without substitution. */
function sourceFilter(value: string | undefined): Source | undefined {
  const text = optionalText(value)?.toLowerCase();
  if (!text) return undefined;
  return SourceSchema.parse(text);
}
/** Normalize exclusions without filtering or recomputing any provider records. */
export function ignoredMethods(
  values: string[] | undefined,
  source?: Source,
): string[] | undefined {
  const methods = values && [...new Set(values.map((value) => value.trim().toLowerCase()))];
  if (source && methods?.includes(`${source}.*`))
    throw validationError(`source ${source} conflicts with ignoreMethods ${source}.*.`, {
      reason: 'invalid_ignore_methods',
    });
  return methods;
}
/** Known upstream pairs used for advice only. IODA may recognize additional methods. */
const knownDetectionMethods = {
  bgp: 'median',
  'ping-slash24': 'median',
  'merit-nt': 'median',
  gtr: 'sarima',
} as const satisfies Record<Source, string>;
const knownDetectionPairs = Object.entries(knownDetectionMethods);
const knownMethodExclusions = new Set(
  knownDetectionPairs.flatMap(([source, method]) => [
    `${source}.${method}`,
    `${source}.*`,
    `*.${method}`,
  ]),
);
/** Flag normalized exclusions that have no known IODA match, independent of returned rows. */
export function unknownExclusionNotice(methods: string[] | undefined): string | undefined {
  const unknown = methods?.filter((method) => !knownMethodExclusions.has(method));
  if (!unknown?.length) return;
  return `ignoreMethods entries ${unknown.join(', ')} match no known IODA detection methods and are unlikely to exclude any detections. Known pairs are ${knownDetectionPairs.map(([source, method]) => `${source}.${method}`).join(', ')}. Use an exact pair, source.* for a whole source, or *.method across sources.`;
}
/** Millisecond timestamps have exceeded this since 1973; Unix seconds reach it in year 5138. */
const MILLISECOND_BOUND = 100_000_000_000;
const MAX_WINDOW_SECONDS = 31 * 86400;
const SIGNAL_MAX_CODES = 50;
const SIGNAL_MANY_ENTITIES_THRESHOLD = 20;
const SIGNAL_MANY_ENTITIES_WINDOW_SECONDS = 7 * 86400;
function outageLimitSeconds(filter: EntityFilter): number {
  return filter.entityCode || (filter.entityCodes && filter.entityCodes.length <= 20)
    ? MAX_WINDOW_SECONDS
    : 28 * 86400;
}
/** The first broken window rule, in a fixed order, with the offending values. */
function windowViolation(
  { from, until }: TimeWindow,
  nowSeconds: number,
  kind: 'signals' | 'outages',
): string | undefined {
  const milliseconds = Object.entries({ from, until }).filter(
    ([, value]) => value >= MILLISECOND_BOUND,
  );
  if (milliseconds.length)
    return `${milliseconds.map(([bound, value]) => `${bound} ${value}`).join(' and ')} ${milliseconds.length > 1 ? 'look' : 'looks'} like milliseconds; pass Unix seconds (divide by 1000).`;
  if (from >= until) return `from ${from} is not before until ${until}.`;
  if (until > nowSeconds) return `until ${until} is after now (${nowSeconds}).`;
  if (until - from > MAX_WINDOW_SECONDS) return windowSpanMessage(until - from, kind);
  return;
}
function windowSpanMessage(seconds: number, kind: 'signals' | 'outages'): string {
  return `The window spans ${seconds} seconds. IODA accepts at most ${kind === 'outages' ? outageWindowRule : signalWindowRule}.`;
}
/** Reject an invalid historical interval; the declared invalid_window contract supplies recovery. */
export function validateWindow(
  input: TimeWindow,
  now: number,
  kind: 'signals' | 'outages' = 'signals',
): void {
  const violation = windowViolation(input, Math.floor(now / 1000), kind);
  if (violation) throw validationError(violation, { reason: 'invalid_window' });
}
/**
 * Validate a signal window and entity selection in outageSelection's precedence order: basic
 * window checks, mutually exclusive entity selection and deduplication (max 50 distinct codes),
 * then the post-deduplication 7-day cap for 21–50 distinct codes.
 */
export function signalSelection(
  input: TimeWindow & {
    entityType: string;
    entityCode?: string | undefined;
    entityCodes?: string[] | undefined;
  },
  now: number,
): SignalEntity & TimeWindow {
  validateWindow(input, now, 'signals');
  const type = entityType(input.entityType);
  const rawCode = optionalText(input.entityCode);
  if (input.entityCodes) {
    if (rawCode) throw invalidEntity('Provide either entityCode or entityCodes, not both.');
    const codes = normalizeEntityCodes(type, input.entityCodes, {
      maxCodes: SIGNAL_MAX_CODES,
      tooManyMessage: `Select at most ${SIGNAL_MAX_CODES} distinct entityCodes per ioda_get_signals call.`,
      emptyMessage: 'Provide at least one code in entityCodes, or pass a single entityCode.',
    });
    const span = input.until - input.from;
    if (codes.length > SIGNAL_MANY_ENTITIES_THRESHOLD && span > SIGNAL_MANY_ENTITIES_WINDOW_SECONDS)
      throw validationError(windowSpanMessage(span, 'signals'), { reason: 'invalid_window' });
    return { entityType: type, entityCodes: codes, from: input.from, until: input.until };
  }
  if (!rawCode)
    throw invalidEntity('Provide either entityCode or entityCodes for ioda_get_signals.');
  const canonical = canonicalCode(type, rawCode);
  if ('problem' in canonical) throw invalidEntity(canonical.problem);
  return { entityType: type, entityCode: canonical.code, from: input.from, until: input.until };
}
/** Preserve window and method error precedence. The tighter outage limit depends on distinct codes. */
export function outageSelection(
  input: TimeWindow &
    ScopedInput & {
      source?: string | undefined;
      ignoreMethods?: string[] | undefined;
    },
  now: number,
) {
  validateWindow(input, now, 'outages');
  const source = sourceFilter(input.source);
  const ignoreMethods = ignoredMethods(input.ignoreMethods, source);
  const filter = entityFilter(input);
  const span = input.until - input.from;
  if (span > outageLimitSeconds(filter))
    throw validationError(windowSpanMessage(span, 'outages'), { reason: 'invalid_window' });
  return {
    ...filter,
    ...relatedScope(input),
    from: input.from,
    until: input.until,
    ...(ignoreMethods && { ignoreMethods }),
    ...(source && { source }),
  };
}
/** A served value and, when the request exceeded its cap, the notice disclosing it. */
interface Served {
  notice?: string;
  value: number;
}
const clampCounter = createCounter(
  'ioda.input.clamps',
  'Over-cap inputs served at their cap',
  '{clamps}',
);
/**
 * Serve an over-cap read at its cap, naming requested, served, and the route to the rest. Each
 * clamp writes one log line and one count labelled by tool and input; the requested value is
 * caller-chosen, so it goes on the log line only.
 */
function serve(
  name: CappedInput | 'limit',
  cap: number,
  requested: number,
  ctx: Context,
  tool: IodaTool,
  rest: (cap: number) => string,
): Served {
  if (requested <= cap) return { value: requested };
  ctx.log.info(`Served ${name} at its cap`, { tool, input: name, requested, served: cap });
  clampCounter.add(1, { [ATTR_MCP_TOOL_NAME]: tool, 'ioda.input.name': name });
  return {
    value: cap,
    notice: `${name} ${requested} exceeds the cap of ${cap}; served ${cap}. ${rest(cap)}`,
  };
}
/** Pages count served records, so a later page starts after page × cap records. */
export function clampLimit(requested: number, page: number, ctx: Context, tool: PagedTool): Served {
  return serve(
    'limit',
    PAGE_LIMITS[tool],
    requested,
    ctx,
    tool,
    (cap) =>
      `${page > 0 ? `Page ${page} starts after the first ${page * cap} records. ` : ''}Every limit of ${cap} or more serves the same pages.`,
  );
}
/** IODA aggregates to the served target, so any larger request returns the same buckets. */
export function clampMaxPoints(requested: number, ctx: Context): Served {
  return serve(
    'maxPoints',
    SERVED_CAPS.maxPoints,
    requested,
    ctx,
    'ioda_get_signals',
    (cap) => `Every maxPoints of ${cap} or more requests the same aggregation.`,
  );
}
/**
 * The uncovered earlier hours stay reachable through the standalone window tools, whose windows
 * span at most 31 days: a longer uncovered span is named by its latest 31 days.
 */
export function clampLookbackHours(requested: number, asOf: number, ctx: Context): Served {
  return serve(
    'lookbackHours',
    SERVED_CAPS.lookbackHours,
    requested,
    ctx,
    'ioda_get_status',
    (cap) => {
      const until = asOf - cap * 3600;
      const call = (from: number) =>
        `call ioda_find_outages, ioda_get_alerts, or ioda_get_signals (once per source) with the same entityType and entityCode, from ${from} and until ${until}`;
      const uncoveredSeconds = (requested - cap) * 3600;
      if (uncoveredSeconds <= MAX_WINDOW_SECONDS)
        return `For the uncovered earlier window, ${call(until - uncoveredSeconds)}.`;
      return `The uncovered earlier window spans ${requested - cap} hours, over the 31-day window limit. For its latest 31 days, ${call(until - MAX_WINDOW_SECONDS)}; for earlier hours back to from ${until - uncoveredSeconds}, repeat with adjacent windows of at most 31 days, each ending at the previous from.`;
    },
  );
}
/**
 * IODA selects alert transitions from `from − extension` to `until + extension`. Alerts return
 * them as found; events and summaries keep only events overlapping the window, so there the
 * extension bounds how early an overlapping event's start is found. Each over-cap tail states
 * that loss for its tool with concrete windows that validate: `from` moves back by the uncovered
 * extension (at most the applicable span less a second) and `until` moves back only as far as the
 * limit needs, so the window still covers `from`. Applied whether supplied or defaulted.
 */
export function clampExtendWindow(
  requested: number,
  tool: 'ioda_find_outages' | 'ioda_get_alerts' | 'ioda_summarize_outages',
  window: TimeWindow & EntityFilter,
  now: number,
  ctx: Context,
): Served {
  return serve(
    'extendWindowSeconds',
    SERVED_CAPS.extendWindowSeconds,
    requested,
    ctx,
    tool,
    (cap) => {
      // A ranking retry drills down to one entity even for an unfiltered ranking.
      const span =
        tool === 'ioda_summarize_outages' ? MAX_WINDOW_SECONDS : outageLimitSeconds(window);
      const shift = Math.min(requested - cap, span - 1);
      const from = Math.max(1, window.from - shift);
      const earlier = `from ${from}, until ${Math.min(window.until, from + span)}`;
      const keep = `then keep only the events whose until is at or after ${window.from}.`;
      if (tool === 'ioda_find_outages')
        return `An event overlapping the window that began more than ${cap} seconds before from can be missing or reported with a later start. To search earlier starts, call ioda_find_outages at page 0 with ${earlier}, extendWindowSeconds ${cap}, and the other filters unchanged, ${keep}`;
      if (tool === 'ioda_summarize_outages')
        return `Events overlapping the window that began more than ${cap} seconds before from are not counted, or are counted from a later start. To check one entity for such an event, call ioda_find_outages with this entityType, that entity's code as entityCode, ${earlier}, and extendWindowSeconds ${cap}, ${keep}`;
      const nowSeconds = Math.floor(now / 1000);
      const alerts = `call ioda_get_alerts at page 0 with ${earlier}, extendWindowSeconds ${cap}, and the other filters unchanged`;
      // Transitions past until + cap exist only once that moment has passed.
      if (window.until + cap >= nowSeconds)
        return `Transitions more than ${cap} seconds before from are not returned. To reach them, ${alerts}.`;
      const until = Math.min(nowSeconds, window.until + shift);
      return `Transitions more than ${cap} seconds before from or after until are not returned. To reach the earlier ones, ${alerts}; for the later ones, use from ${Math.max(window.from, until - span)} and until ${until} instead.`;
    },
  );
}
/**
 * Two-space JSON layout, except arrays holding only numbers and nulls stay on one line and
 * non-empty arrays of plain objects render one compact-JSON item per indented line. Pieces
 * accumulate in `out` and join once, so cost stays linear in the rendered size.
 */
function layout(value: unknown, indent: string, out: string[]): void {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.every((item) => item === null || typeof item === 'number')) {
      out.push(JSON.stringify(value));
      return;
    }
    if (
      value.length > 0 &&
      value.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
    ) {
      out.push('[');
      for (let index = 0; index < value.length; index++) {
        out.push(index ? ',\n' : '\n', inner, JSON.stringify(value[index]));
      }
      out.push(`\n${indent}]`);
      return;
    }
    out.push('[');
    for (let index = 0; index < value.length; index++) {
      out.push(index ? ',\n' : '\n', inner);
      layout(value[index], inner, out);
    }
    out.push(`\n${indent}]`);
    return;
  }
  if (value === null || typeof value !== 'object') {
    out.push(JSON.stringify(value));
    return;
  }
  const keys = Object.keys(value);
  if (!keys.length) {
    out.push('{}');
    return;
  }
  out.push('{');
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index] as string;
    out.push(index ? ',\n' : '\n', inner, JSON.stringify(key), ': ');
    layout((value as Record<string, unknown>)[key], inner, out);
  }
  out.push(`\n${indent}}`);
}
/** Dynamically fenced JSON cannot promote source text to Markdown structure. */
export function renderJson(value: unknown): string {
  const out: string[] = [];
  // The JSON round trip applies JSON.stringify's own value rules (toJSON, undefined, NaN) first.
  layout(JSON.parse(JSON.stringify(value)), '', out);
  const text = out.join('');
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}json\n${text}\n${fence}`;
}
/** A typed endpoint is also a real Markdown link; plain source strings stay data. */
export function renderOutput(value: unknown): { type: 'text'; text: string }[] {
  const endpoints: string[] = [];
  const output = value as {
    provenance?: { endpoint: string };
    components?: { provenance?: { endpoint: string } }[];
  };
  if (output.provenance) endpoints.push(output.provenance.endpoint);
  for (const component of output.components ?? [])
    if (component.provenance) endpoints.push(component.provenance.endpoint);
  const links = endpoints.map((url) => markdownLink('IODA endpoint', url));
  return [
    {
      type: 'text',
      text: `## IODA evidence\n\n${renderJson(value)}${links.length ? `\n\n${links.join('\n')}` : ''}`,
    },
  ];
}
/** The exact render callbacks used by the framework enrichment trailer. */
export const enrichmentTrailer = {
  applied: { render: (value: unknown) => renderJson({ applied: value }) },
  notice: { render: (value: unknown) => renderJson({ notice: value }) },
  truncated: { render: (value: unknown) => renderJson({ truncated: value }) },
};
/** One notice fragment; `false` and `undefined` fragments are skipped. */
type NoticePart = string | false | undefined;
/** Guidance for an empty page past the first, worded alike by every paged tool. */
export function emptyPageNotice(tool: IodaTool): string {
  return `This page is empty. Call ${tool} with page 0 and unchanged filters, or return to the previous page.`;
}
/** Empty first-page guidance for an entityCode filter: IODA lists nothing for an unknown code. */
export const unknownCodeNotice =
  'IODA returns an empty page rather than an error for an unknown entityCode; call ioda_search_entities with the same entityType and entityCode to verify it.';
/** Empty first-page guidance for a relatedTo scope: IODA lists nothing within an unknown scope code. */
export const unknownScopeNotice =
  'IODA returns an empty page rather than an error for an unknown relatedToCode; call ioda_search_entities with relatedToType as entityType and relatedToCode as entityCode to verify it.';
/**
 * A region row IODA keeps as a geolocation catch-all rather than a province or state. IODA names
 * them `[Invalid Region (N)]` or `Unknown Region in <country>`; of IODA's 4,884 regions on
 * 2026-11-01, the 292 placeholders matched one of the two shapes and no other region matched either.
 */
export function isPlaceholderRegion(entity: Entity): boolean {
  return (
    entity.type === 'region' &&
    (/^\[Invalid Region \(\d+\)\]$/.test(entity.name) ||
      entity.name.startsWith('Unknown Region in '))
  );
}
/** Names a page's placeholder region codes once each, in page order; rows stay as IODA returns them. */
export function placeholderRegionNotice(entities: readonly Entity[]): string | undefined {
  const codes = [...new Set(entities.filter(isPlaceholderRegion).map((entity) => entity.code))];
  if (!codes.length) return;
  return codes.length === 1
    ? `Region ${codes[0]} is an IODA geolocation catch-all rather than a province or state; do not report it as one.`
    : `Regions ${codes.join(', ')} are IODA geolocation catch-alls rather than provinces or states; do not report them as such.`;
}
/** A series with a known archive start: one core numeric source, or outage detections. */
export type ArchiveSeries = keyof typeof ARCHIVE_STARTS;
/**
 * Where a window sits against an archive start. `before` ends at or before the start, so it can
 * hold no records; `straddles` begins before it. Pass alert windows widened by their extension.
 */
export function archivePosition(
  window: { from: number; until: number },
  series: ArchiveSeries,
): 'before' | 'straddles' | 'after' {
  const start = ARCHIVE_STARTS[series];
  if (window.until <= start) return 'before';
  return window.from < start ? 'straddles' : 'after';
}
/**
 * The archive sentence for an empty result. `before` replaces advice to verify the code or try
 * an earlier or wider window, which reaches further into the gap; `straddles` joins the tool's
 * usual guidance.
 */
export function archiveNotice(series: ArchiveSeries, position: 'before' | 'straddles'): string {
  const date = archiveDay(series);
  const records =
    series === 'detections'
      ? 'outage detections (alerts, events, or summary rows)'
      : `${series} observations`;
  return position === 'before'
    ? `IODA's API holds no ${records} before ${date} UTC, and this window ends by then, so an earlier window or another entity code returns none either.`
    : `IODA's API holds no ${records} before ${date} UTC, so only the part of this window from then on can return any.`;
}
/** Membership completeness is independent of returned outage-row page exhaustion. */
export function relatedMembershipNotice(
  tool: 'ioda_find_outages' | 'ioda_get_alerts' | 'ioda_summarize_outages',
  request: AlertRequest | EventRequest | SummaryRequest,
): string | undefined {
  const { entityType, relatedToType, relatedToCode, page: _page, limit, ...filters } = request;
  if (!relatedToType) return;
  const search = { entityType, relatedToType, relatedToCode, page: 0, limit };
  const selection = {
    entityType,
    entityCodes: ['<returned code>', '<another code>'],
    ...filters,
    page: 0,
    limit,
  };
  return `Membership coverage is unverified: IODA evaluates a bounded related set, so members can be omitted even when pagination.more is no. Row pagination does not establish complete scope coverage. Page ioda_search_entities with ${JSON.stringify(search)}, keeping the same scope and limit while increasing page. Use up to 500 distinct codes per call, or 20 for windows longer than 28 days. Then remove relatedToType and relatedToCode and call ${tool} with ${JSON.stringify(selection)}, keeping all filters and limit fixed across its pages.`;
}
/** Only a complete, single-page result establishes which requested codes have no rows. */
export function missingCodesNotice(
  codes: string[] | undefined,
  pagination: Pagination,
  rows: readonly { entity: Entity }[],
): string | undefined {
  if (!codes || pagination.page !== 0 || pagination.more !== 'no') return;
  const returned = new Set(rows.map((row) => row.entity.code));
  const missing = codes.filter((code) => !returned.has(code));
  if (missing.length)
    return `No rows for ${missing.join(', ')}. IODA can omit unknown codes. Absence establishes neither coverage nor an all-clear.`;
  return;
}
/** Context needed to classify returned events ending at the query boundary. */
type OpenEventsContext =
  | { kind: 'events'; until: number; extendWindowSeconds: number; now: number }
  | { kind: 'status'; asOf: number };
/** True when nested alerts show every represented (datasource, method) stream ending normal. */
function recoveredInAlerts(event: Event): boolean {
  const alerts = event.alerts;
  if (!alerts?.length) return false;
  const latestByStream = new Map<string, Alert>();
  for (const alert of alerts) {
    const key = JSON.stringify([alert.datasource, alert.method ?? null]);
    const previous = latestByStream.get(key);
    if (!previous || alert.time >= previous.time) latestByStream.set(key, alert);
  }
  for (const alert of latestByStream.values()) {
    if (alert.level !== 'normal') return false;
  }
  return true;
}
/**
 * Flag returned events whose end equals the window boundary or IODA's 300-second ceiling snap
 * without a recovery alert; event rows, scores, and schemas remain unchanged.
 */
export function openEventsNotice(
  events: readonly Event[],
  context: OpenEventsContext,
): string | undefined {
  if (!events.length) return;
  const boundary = context.kind === 'events' ? context.until : context.asOf;
  const snapped = Math.ceil(boundary / 300) * 300;
  let count = 0;
  let matchedSnapped = false;
  for (const event of events) {
    if (event.until !== boundary && event.until !== snapped) continue;
    if (recoveredInAlerts(event)) continue;
    count++;
    if (snapped !== boundary && event.until === snapped) matchedSnapped = true;
  }
  if (!count) return;
  const total = events.length;
  const totalWord = total === 1 ? 'event' : 'events';
  const verb = count === 1 ? 'ends' : 'end';
  const boundText = matchedSnapped ? `${boundary}, snapped to ${snapped}` : String(boundary);
  if (context.kind === 'status') {
    return `${count} of ${total} returned ${totalWord} ${verb} at asOf (${boundText}), the end IODA assigns when no recovery alert is recorded by then. Recent observations can be unpublished, so this is not a current-state verdict.`;
  }
  const searchedTo = Math.min(
    Math.floor(context.now / 1000),
    snapped + context.extendWindowSeconds,
  );
  const pronoun = count === 1 ? 'it' : 'them';
  const scorePhrase = count === 1 ? 'its score counts' : 'their scores count';
  return `${count} of ${total} ${totalWord} on this page ${verb} at until (${boundText}), the end IODA assigns when no recovery alert is found by ${searchedTo}. Do not report ${pronoun} as recovered; ${scorePhrase} only up to until.`;
}
/**
 * The single notice path for every tool. Parts join in the order given — served-cap and
 * served-default disclosures first, then result guidance. A full page reports `truncated`
 * against the served limit, never an invented total; when it carries `nextPage`, the
 * continuation closes the notice, and when it does not, the tool's parts name the route.
 */
export function composeEnrichment(
  applied: Enrichment['applied'],
  notices: NoticePart[],
  pagination?: Pagination,
): Enrichment {
  const full = pagination?.more === 'possible' ? pagination : undefined;
  const notice = [
    ...notices,
    full?.nextPage !== undefined &&
      'Another page may exist. Keep filters and limit fixed and use nextPage; restart at page 0 if changing limit.',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    applied,
    ...(notice && { notice }),
    ...(full && { truncated: { shown: full.returned, cap: full.limit } }),
  };
}
/**
 * Validate the domain result and its enrichment, then publish the enrichment unless the call was
 * cancelled or ran past its deadline. The page is the caller's page: nothing here shortens it.
 */
export function finish<S extends z.ZodObject>(
  schema: S,
  output: z.input<S>,
  values: Enrichment,
  ctx: Context,
  tool: IodaTool,
  deadline: number,
): z.output<S> {
  const domain = schema.parse(output);
  const parsedEnrichment = EnrichmentSchema.parse(values);
  if (ctx.signal.aborted) throw cancelledError(tool);
  if (Date.now() >= deadline)
    throw iodaError(
      JsonRpcErrorCode.Timeout,
      'upstream_timeout',
      'IODA invocation deadline expired during assembly.',
      tool,
    );
  ctx.enrich(parsedEnrichment);
  return domain;
}
