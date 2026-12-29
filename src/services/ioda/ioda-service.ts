/**
 * @fileoverview Fixed-origin, paced and bounded IODA evidence collection.
 * @module services/ioda/ioda-service
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache } from '@cyanheads/mcp-ts-core/utils';
import { IodaApiClient } from './api-client.js';
import { cancelledError, type IodaTool, iodaError, rerouteRecovery } from './errors.js';
import {
  AlertSchema,
  type Entity,
  EntitySchema,
  EventSchema,
  type NumericSeries,
  NumericSeriesSchema,
  type NumericSource,
  type Pagination,
  type ProbingMetricSeries,
  ProbingMetricSeriesSchema,
  type Provenance,
  type SignalSource,
  SOURCE_UNITS,
  type StatusEvidence,
  SummarySchema,
} from './schemas.js';
import {
  assessDetection,
  STATUS_PUBLICATION_ALLOWANCES,
  sourceCoverage,
  summarizeSeries,
} from './status.js';
import type {
  AlertRequest,
  AlertResult,
  EntityResult,
  EntitySearch,
  EventRequest,
  EventResult,
  IodaDependencies,
  RequestBudget,
  ScopeFilter,
  SignalRequest,
  SignalResult,
  StatusRequest,
  SummaryRequest,
  SummaryResult,
} from './types.js';

/**
 * The largest maxPoints one signal request serves. A 31-day window is 8,928 buckets at the
 * 300-second native step of bgp and merit-nt (4,464 at ping-slash24's 600), so the cap keeps
 * every allowed window native.
 */
export const MAX_POINTS = 10000;
/**
 * Fixed component requests behind ioda_get_status, echoed by the tool as applied inputs. A
 * 24-hour lookback is at most 288 native buckets, so 2000 points always returns native buckets.
 */
export const STATUS_REQUESTS = {
  events: {
    limit: 1000,
    page: 0,
    order: 'time_desc',
    includeAlerts: false,
    extendWindowSeconds: 1209600,
  },
  alerts: { limit: 1600, page: 0, extendWindowSeconds: 0 },
  signals: { maxPoints: 2000 },
} as const;

/** IODA applies this order to the event set before slicing the requested page. */
const eventOrderBy = {
  time_asc: 'time/asc',
  time_desc: 'time/desc',
  score_desc: 'score/desc',
} as const satisfies Record<NonNullable<EventRequest['order']>, string>;

/** Canonical unpacked subtype order for InfluxV2 append-mode active-probing metrics. */
const PROBING_METRIC_SUBTYPES = {
  'ping-slash24-loss': ['loss_pct', 'probe_count'],
  'ping-slash24-latency': [
    'min_latency',
    'p10_latency',
    'median_latency',
    'mean_latency',
    'p90_latency',
    'max_latency',
  ],
} as const;
type ProbingMetricSource = keyof typeof PROBING_METRIC_SUBTYPES;
const PROBING_METRIC_SUBTYPE_SETS: Record<ProbingMetricSource, ReadonlySet<string>> = {
  'ping-slash24-loss': new Set(PROBING_METRIC_SUBTYPES['ping-slash24-loss']),
  'ping-slash24-latency': new Set(PROBING_METRIC_SUBTYPES['ping-slash24-latency']),
};
const EntityListSchema = z.array(EntitySchema);
const ProbingSignalResponseSchema = z.array(z.array(ProbingMetricSeriesSchema)).min(1);
const NumericSignalResponseSchema = z.array(z.array(NumericSeriesSchema)).min(1);

function isProbingMetricSource(source: SignalSource): source is ProbingMetricSource {
  return Object.hasOwn(PROBING_METRIC_SUBTYPES, source);
}

/**
 * Unpack one InfluxV2 append-mode probing series into one NumericSeries per measure in canonical
 * order, appending any extra numeric/nullable `agg_values` keys lexicographically.
 */
function unpackProbingMetricSeries(
  raw: ProbingMetricSeries,
  source: ProbingMetricSource,
): NumericSeries[] {
  const canonical = PROBING_METRIC_SUBTYPES[source];
  const canonicalSet = PROBING_METRIC_SUBTYPE_SETS[source];
  const extraKeys = new Set<string>();
  for (const bucket of raw.values) {
    if (bucket === null) continue;
    for (const key of Object.keys(bucket[0].agg_values)) {
      if (!canonicalSet.has(key)) extraKeys.add(key);
    }
  }
  const subtypes = [...canonical, ...[...extraKeys].sort()];
  return subtypes.map((subtype) =>
    NumericSeriesSchema.parse({
      ...raw,
      subtype,
      values: raw.values.map((bucket) => {
        if (bucket === null) return null;
        const aggValues = bucket[0].agg_values;
        return Object.hasOwn(aggValues, subtype) ? (aggValues[subtype] ?? null) : null;
      }),
    }),
  );
}

/** Verify a returned signal series matches the requested entity set, source, and bucket geometry. */
function validateSignalSeries(
  item: Pick<
    NumericSeries,
    'datasource' | 'entityType' | 'entityCode' | 'from' | 'until' | 'step' | 'nativeStep'
  > & { values: readonly unknown[] },
  input: SignalRequest,
  requestedCodes: ReadonlySet<string>,
): void {
  const valueCount = item.values.length;
  if (
    item.datasource !== input.source ||
    item.entityType !== input.entityType ||
    !requestedCodes.has(item.entityCode)
  ) {
    throw iodaError(
      JsonRpcErrorCode.SerializationError,
      'upstream_schema',
      'IODA returned a series outside the requested entity or source.',
      'ioda_get_signals',
    );
  }
  if (
    valueCount > 0 &&
    (item.from <= 0 || item.until <= item.from || item.until - item.from !== valueCount * item.step)
  ) {
    // A larger maxPoints changes the request only while it aggregates the window below the cap.
    const aggregated =
      input.maxPoints < MAX_POINTS && input.maxPoints * item.nativeStep < input.until - input.from;
    throw iodaError(
      JsonRpcErrorCode.SerializationError,
      'upstream_schema',
      'IODA returned inconsistent signal bucket bounds and step.',
      'ioda_get_signals',
      {
        recovery: `Call ioda_get_signals with ${aggregated ? `a larger maxPoints (up to ${MAX_POINTS}) or ` : ''}a narrower window; the source bucket intervals were inconsistent.`,
      },
    );
  }
}

/** Page size used when loading the full country or region list for local folded matching. */
const ENTITY_LIST_PAGE_LIMIT = 2800;
/** Safety page ceiling for full-list loads (28,000 entities) so malformed paging cannot loop. */
const MAX_ENTITY_LIST_PAGES = 10;
/** Unscoped country/region cache budget (~2.36 MiB measured across both lists). */
const ENTITY_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** Cache lifetime for unscoped country and region lists. */
const ENTITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Shared load budget matching one invocation deadline so a short caller cannot abort others. */
const ENTITY_LIST_LOAD_BUDGET_MS = 45_000;
/** Non-decomposing Latin letters folded to plain ASCII equivalents. */
const FOLD_LETTERS = new Map<string, string>([
  ['ø', 'o'],
  ['ł', 'l'],
  ['đ', 'd'],
  ['ħ', 'h'],
  ['ı', 'i'],
  ['ß', 'ss'],
  ['æ', 'ae'],
  ['œ', 'oe'],
  ['ð', 'd'],
  ['þ', 'th'],
  ['ə', 'e'],
]);

interface FoldedEntity {
  entity: Entity;
  folded: string;
}
interface CachedEntityList {
  entries: readonly FoldedEntity[];
  provenance: Provenance;
}

/** Fold a country or region name or query for accent-, punctuation-, and spacing-insensitive matching. */
export function foldEntityName(text: string): string {
  // Pre-strip combining marks so NFKD runs in linear time; lowercase both sides for Final_Sigma and NFKD expansions.
  const folded = text
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[øłđħıßæœðþə]/g, (char) => FOLD_LETTERS.get(char) ?? char);
  const expanded = /[\p{L}\p{N}]/u.test(folded)
    ? folded.replaceAll('&', 'and')
    : folded.replaceAll('&', '');
  return expanded.replace(/[\s.\p{Pd}'\u2018\u2019\u201B\u02BC\u02BB\u02B9\u2032`\u00B4]+/gu, '');
}

/** Match pre-sorted entities locally, putting exact matches ahead of partial matches. */
function matchEntities(entries: readonly FoldedEntity[], query: string): Entity[] {
  const needle = foldEntityName(query);
  const exact: Entity[] = [];
  const partial: Entity[] = [];
  if (needle) {
    for (const entry of entries) {
      if (entry.folded === needle) exact.push(entry.entity);
      else if (entry.folded.includes(needle)) partial.push(entry.entity);
    }
  } else {
    const rawLower = query.toLowerCase();
    for (const entry of entries) {
      const lower = entry.entity.name.toLowerCase();
      if (lower === rawLower) exact.push(entry.entity);
      else if (lower.includes(rawLower)) partial.push(entry.entity);
    }
  }
  return exact.length ? [...exact, ...partial] : partial;
}

type StatusComponent = StatusEvidence['components'][number];

/** A full page may have more records; only a continuable request advertises nextPage. */
function pagination(page: number, limit: number, returned: number, continuable = true): Pagination {
  const full = returned >= limit;
  return {
    page,
    limit,
    returned,
    more: full ? 'possible' : 'no',
    ...(full && continuable && { nextPage: page + 1 }),
  };
}
/** IODA's relatedTo parameter; requests carry both scope halves or neither. */
function relatedTo({ relatedToType, relatedToCode }: ScopeFilter): string | undefined {
  return relatedToType && `${relatedToType}/${relatedToCode}`;
}

/** One status component outcome; a failure keeps its classified reason and standalone route. */
function componentOutcome(
  component: StatusComponent['component'],
  tool: IodaTool,
  outcome: PromiseSettledResult<{ provenance: Provenance }>,
): StatusComponent {
  if (outcome.status === 'fulfilled')
    return { component, state: 'ok', provenance: outcome.value.provenance };
  const failure = outcome.reason as McpError;
  const hint = failure.data?.recovery;
  const recovery =
    typeof hint === 'object' && hint !== null && 'hint' in hint && typeof hint.hint === 'string'
      ? hint.hint
      : `Call ${tool} separately with a narrower window.`;
  return {
    component,
    state: 'failed',
    failure: {
      code: failure.code,
      reason: String(failure.data?.reason ?? 'upstream_unavailable'),
      message: failure.message,
      recovery: `${recovery}${tool === 'ioda_get_signals' ? ` Use source ${component}.` : ''}`,
    },
  };
}

/**
 * The signal failure naming an unknown entity: IODA has no metadata for it on a numeric source,
 * and no component returned an event, alert, or series. Detections for such a code come back
 * empty rather than failing, so they never contradict it.
 */
function unknownEntity(
  events: PromiseSettledResult<EventResult>,
  alerts: PromiseSettledResult<AlertResult>,
  signals: readonly PromiseSettledResult<SignalResult>[],
): McpError | undefined {
  const returned =
    (events.status === 'fulfilled' && events.value.events.length > 0) ||
    (alerts.status === 'fulfilled' && alerts.value.alerts.length > 0) ||
    signals.some((outcome) => outcome.status === 'fulfilled' && outcome.value.series.length > 0);
  if (returned) return undefined;
  const missing = signals.find(
    (outcome): outcome is PromiseRejectedResult =>
      outcome.status === 'rejected' &&
      (outcome.reason as McpError).data?.reason === 'entity_not_found',
  );
  return missing?.reason as McpError | undefined;
}

/** Independently authored client for the supported IODA GET endpoints. */
export class IodaService {
  private readonly client: IodaApiClient;
  private readonly now: () => number;
  private readonly entityCache: BoundedCache<CachedEntityList>;

  constructor(dependencies: IodaDependencies = {}) {
    this.client = new IodaApiClient(dependencies);
    this.now = dependencies.now ?? (() => Date.now());
    this.entityCache = new BoundedCache<CachedEntityList>({
      name: 'ioda-entities',
      maxBytes: ENTITY_CACHE_MAX_BYTES,
      maxEntries: 2,
      ttlMs: ENTITY_CACHE_TTL_MS,
      now: this.now,
    });
  }

  /** Release the shared upstream queue and entity cache during application shutdown. */
  dispose(): void {
    this.entityCache.clear();
    this.client.dispose();
  }

  private async loadEntityList(
    entityType: 'country' | 'region',
    scope: string | undefined,
    ctx: Context,
    budget: RequestBudget,
  ): Promise<CachedEntityList> {
    const seen = new Set<string>();
    const entries: FoldedEntity[] = [];
    let provenance: Provenance | undefined;
    for (let page = 0; page < MAX_ENTITY_LIST_PAGES; page++) {
      if (ctx.signal.aborted) throw cancelledError('ioda_search_entities');
      const result = await this.client.request(
        '/entities/query',
        {
          entityType,
          relatedTo: scope,
          limit: ENTITY_LIST_PAGE_LIMIT,
          page,
        },
        EntityListSchema,
        'ioda_search_entities',
        ctx,
        budget,
      );
      provenance = result.provenance;
      let added = 0;
      for (const entity of result.data) {
        if (seen.has(entity.code)) continue;
        seen.add(entity.code);
        entries.push({ entity, folded: foldEntityName(entity.name) });
        added++;
      }
      if (result.data.length < ENTITY_LIST_PAGE_LIMIT || added === 0) break;
    }
    entries.sort((left, right) => {
      if (left.entity.name !== right.entity.name)
        return left.entity.name < right.entity.name ? -1 : 1;
      return left.entity.code < right.entity.code
        ? -1
        : left.entity.code > right.entity.code
          ? 1
          : 0;
    });
    if (!provenance) {
      throw iodaError(
        JsonRpcErrorCode.ServiceUnavailable,
        'upstream_unavailable',
        'IODA entity list load returned no response.',
        'ioda_search_entities',
      );
    }
    return { entries, provenance };
  }

  private async cachedEntityList(
    entityType: 'country' | 'region',
    ctx: Context,
    budget: RequestBudget,
  ): Promise<CachedEntityList> {
    if (ctx.signal.aborted) throw cancelledError('ioda_search_entities');
    const cached = this.entityCache.get(entityType);
    if (cached) {
      if (this.now() >= budget.deadline)
        throw iodaError(
          JsonRpcErrorCode.Timeout,
          'upstream_timeout',
          'IODA invocation deadline expired.',
          'ioda_search_entities',
        );
      return cached;
    }
    const remaining = budget.deadline - 1000 - this.now();
    if (remaining <= 0)
      throw iodaError(
        JsonRpcErrorCode.Timeout,
        'upstream_timeout',
        'IODA collection deadline expired.',
        'ioda_search_entities',
      );
    const deadlineController = new AbortController();
    const deadlineSentinel = new Error('IODA collection deadline expired.');
    const timeout = setTimeout(() => deadlineController.abort(deadlineSentinel), remaining);
    const waitSignal = AbortSignal.any([ctx.signal, deadlineController.signal]);
    try {
      return await this.entityCache.getOrLoad(
        entityType,
        (loadSignal) =>
          this.loadEntityList(
            entityType,
            undefined,
            { ...ctx, signal: loadSignal },
            { deadline: this.now() + ENTITY_LIST_LOAD_BUDGET_MS },
          ),
        { signal: waitSignal },
      );
    } catch (error) {
      if (ctx.signal.aborted) throw cancelledError('ioda_search_entities');
      if (deadlineController.signal.aborted || error === deadlineSentinel)
        throw iodaError(
          JsonRpcErrorCode.Timeout,
          'upstream_timeout',
          'IODA collection timed out.',
          'ioda_search_entities',
        );
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Fetch one entity page; names are not coverage claims. Country and region queries fold and
   * paginate locally over the type's full list (cached 24 hours when unscoped); plain listings,
   * exact codes, and asn/geoasn queries stay on the direct single-page upstream path, where `\`,
   * `%`, and `_` are backslash-escaped for literal `ILIKE` matching.
   */
  async searchEntities(
    input: EntitySearch,
    ctx: Context,
    budget: RequestBudget,
  ): Promise<EntityResult> {
    if (
      input.query &&
      !input.entityCode &&
      (input.entityType === 'country' || input.entityType === 'region')
    ) {
      const scope = relatedTo(input);
      const list = scope
        ? await this.loadEntityList(input.entityType, scope, ctx, budget)
        : await this.cachedEntityList(input.entityType, ctx, budget);
      const matches = matchEntities(list.entries, input.query);
      const offset = input.page * input.limit;
      const entities = matches.slice(offset, offset + input.limit);
      const more = offset + input.limit < matches.length;
      return {
        entities,
        pagination: {
          page: input.page,
          limit: input.limit,
          returned: entities.length,
          more: more ? 'possible' : 'no',
          ...(more && { nextPage: input.page + 1 }),
        },
        provenance: list.provenance,
      };
    }
    const result = await this.client.request(
      '/entities/query',
      {
        entityType: input.entityType,
        entityCode: input.entityCode,
        search: input.query?.replace(/[\\%_]/g, '\\$&'),
        relatedTo: relatedTo(input),
        limit: input.limit,
        page: input.page,
      },
      EntityListSchema,
      'ioda_search_entities',
      ctx,
      budget,
    );
    // IODA synthesizes an ASN row on an empty exact page, including past the first page.
    const entities = input.entityCode && input.page > 0 ? [] : result.data;
    return {
      entities,
      pagination: input.entityCode
        ? { page: input.page, limit: input.limit, returned: entities.length, more: 'no' }
        : pagination(input.page, input.limit, entities.length),
      provenance: result.provenance,
    };
  }

  /** Fetch one page of events in the requested upstream order, merged across sources when requested. */
  async getEvents(input: EventRequest, ctx: Context, budget: RequestBudget): Promise<EventResult> {
    const result = await this.client.request(
      '/outages/events',
      {
        from: input.from,
        until: input.until,
        entityType: input.entityType,
        entityCode: input.entityCodes?.join(',') ?? input.entityCode,
        relatedTo: relatedTo(input),
        datasource: input.source,
        includeAlerts: input.includeAlerts,
        ignoreMethods: input.ignoreMethods?.length ? input.ignoreMethods.join(',') : undefined,
        extendWindow: input.extendWindowSeconds,
        format: 'ioda',
        overall: input.mergeSources ?? false,
        orderBy: input.order && eventOrderBy[input.order],
        limit: input.limit,
        page: input.page,
      },
      z.array(EventSchema),
      'ioda_find_outages',
      ctx,
      budget,
    );
    return {
      events: result.data,
      pagination: pagination(input.page, input.limit, result.data.length),
      provenance: result.provenance,
    };
  }

  /**
   * Fetch one page of IODA's per-entity summary in its own order (descending overall score).
   * No datasource or orderBy is sent: the endpoint has no source filter, and its default order
   * is the ranking. Scoped summary pages continue, unlike scoped alerts.
   */
  async getSummary(
    input: SummaryRequest,
    ctx: Context,
    budget: RequestBudget,
  ): Promise<SummaryResult> {
    const result = await this.client.request(
      '/outages/summary',
      {
        from: input.from,
        until: input.until,
        entityType: input.entityType,
        entityCode: input.entityCodes?.join(',') ?? input.entityCode,
        relatedTo: relatedTo(input),
        ignoreMethods: input.ignoreMethods?.length ? input.ignoreMethods.join(',') : undefined,
        extendWindow: input.extendWindowSeconds,
        limit: input.limit,
        page: input.page,
      },
      z.array(SummarySchema),
      'ioda_summarize_outages',
      ctx,
      budget,
    );
    return {
      summaries: result.data,
      pagination: pagination(input.page, input.limit, result.data.length),
      provenance: result.provenance,
    };
  }

  /**
   * Fetch one original alert-transition page with literal levels and baselines. IODA offsets a
   * scoped request's related-entity list by page, so a scoped page has no continuation.
   */
  async getAlerts(input: AlertRequest, ctx: Context, budget: RequestBudget): Promise<AlertResult> {
    const scope = relatedTo(input);
    const result = await this.client.request(
      '/outages/alerts',
      {
        from: input.from,
        until: input.until,
        entityType: input.entityType,
        entityCode: input.entityCodes?.join(',') ?? input.entityCode,
        relatedTo: scope,
        ignoreMethods: input.ignoreMethods?.length ? input.ignoreMethods.join(',') : undefined,
        datasource: input.source,
        extendWindow: input.extendWindowSeconds,
        limit: input.limit,
        page: input.page,
      },
      z.array(AlertSchema),
      'ioda_get_alerts',
      ctx,
      budget,
    );
    return {
      alerts: result.data,
      pagination: pagination(input.page, input.limit, result.data.length, !scope),
      provenance: result.provenance,
    };
  }

  /** Fetch all series/subtypes for one supported signal source across one or up to 50 entities. */
  async getNumericSignals(
    input: SignalRequest,
    ctx: Context,
    budget: RequestBudget,
  ): Promise<SignalResult> {
    const codes = input.entityCodes ?? [input.entityCode];
    const requestedCodes = new Set(codes);
    const path = `/signals/raw/${encodeURIComponent(input.entityType)}/${codes.map(encodeURIComponent).join(',')}`;
    const query = {
      from: input.from,
      until: input.until,
      datasource: input.source,
      maxPoints: input.maxPoints,
    };
    const { source } = input;
    if (isProbingMetricSource(source)) {
      const result = await this.client.request(
        path,
        query,
        ProbingSignalResponseSchema,
        'ioda_get_signals',
        ctx,
        budget,
      );
      const series = result.data.flat().flatMap((raw) => {
        validateSignalSeries(raw, input, requestedCodes);
        return unpackProbingMetricSeries(raw, source);
      });
      return { series, provenance: result.provenance };
    }
    const result = await this.client.request(
      path,
      query,
      NumericSignalResponseSchema,
      'ioda_get_signals',
      ctx,
      budget,
    );
    const series = result.data.flat();
    for (const item of series) {
      validateSignalSeries(item, input, requestedCodes);
    }
    return { series, provenance: result.provenance };
  }

  /** Collect the five evidence components in fixed queue order with partial failures. */
  async getStatusEvidence(
    input: StatusRequest,
    ctx: Context,
    { deadline }: RequestBudget,
  ): Promise<StatusEvidence> {
    const budget: RequestBudget = { deadline, statusComponent: true };
    const entity = { entityType: input.entityType, entityCode: input.entityCode };
    const window = { from: input.asOf - input.lookbackHours * 3600, until: input.asOf };
    const numericSignals = (source: NumericSource) =>
      this.getNumericSignals(
        { ...entity, ...window, source, ...STATUS_REQUESTS.signals },
        ctx,
        budget,
      );
    const outcomes = await Promise.allSettled([
      this.getEvents({ ...entity, ...window, ...STATUS_REQUESTS.events }, ctx, budget),
      this.getAlerts({ ...entity, ...window, ...STATUS_REQUESTS.alerts }, ctx, budget),
      numericSignals('bgp'),
      numericSignals('ping-slash24'),
      numericSignals('merit-nt'),
    ]);
    if (ctx.signal.aborted) throw cancelledError('ioda_get_status');
    const [eventOutcome, alertOutcome, bgp, probing, telescope] = outcomes;
    const signalOutcomes = [
      ['bgp', bgp],
      ['ping-slash24', probing],
      ['merit-nt', telescope],
    ] as const;
    const missing = unknownEntity(eventOutcome, alertOutcome, [bgp, probing, telescope]);
    if (missing) {
      const status = missing.data?.status;
      throw iodaError(
        JsonRpcErrorCode.NotFound,
        'entity_not_found',
        missing.message,
        'ioda_get_status',
        typeof status === 'number' ? { status } : {},
      );
    }
    if (
      eventOutcome.status === 'rejected' &&
      outcomes.every((outcome) => outcome.status === 'rejected')
    )
      throw rerouteRecovery(eventOutcome.reason, 'ioda_get_status');
    const components = [
      componentOutcome('events', 'ioda_find_outages', eventOutcome),
      componentOutcome('alerts', 'ioda_get_alerts', alertOutcome),
      ...signalOutcomes.map(([source, outcome]) =>
        componentOutcome(source, 'ioda_get_signals', outcome),
      ),
    ];
    const events = eventOutcome.status === 'fulfilled' ? eventOutcome.value : undefined;
    const alerts = alertOutcome.status === 'fulfilled' ? alertOutcome.value : undefined;
    const signals = signalOutcomes.map(([source, outcome]) => {
      const unit = SOURCE_UNITS[source];
      if (outcome.status === 'rejected')
        return { source, unit, coverage: 'unknown' as const, series: [] };
      const allowanceSeconds = STATUS_PUBLICATION_ALLOWANCES[source];
      const series = outcome.value.series.map((item) =>
        summarizeSeries(item, window, input.asOf, allowanceSeconds),
      );
      return { source, unit, coverage: sourceCoverage(series), series };
    });
    const limitations = [
      'IODA observations describe macroscopic Internet connectivity, not the connectivity of a particular office or user.',
      'IODA observations do not establish a cause or intent.',
      'An absence of detection does not prove healthy connectivity.',
    ];
    if (components.some((component) => component.state === 'failed'))
      limitations.push(
        'Evidence is incomplete because one or more components failed; use the component recovery routes.',
      );
    if (events?.pagination.more === 'possible')
      limitations.push(
        `The event page may be incomplete. Call ioda_find_outages with page 1, limit ${STATUS_REQUESTS.events.limit}, the same entity and window, order ${STATUS_REQUESTS.events.order}, includeAlerts ${STATUS_REQUESTS.events.includeAlerts}, and extendWindowSeconds ${STATUS_REQUESTS.events.extendWindowSeconds}.`,
      );
    if (alerts?.pagination.more === 'possible')
      limitations.push(
        `The alert page may be incomplete. Call ioda_get_alerts with page 1, limit ${STATUS_REQUESTS.alerts.limit}, the same entity and window, and extendWindowSeconds ${STATUS_REQUESTS.alerts.extendWindowSeconds}.`,
      );
    if (signals.some((item) => item.series.some((series) => series.step !== series.nativeStep)))
      limitations.push(
        'Coarser aggregate buckets cannot establish current coverage: upstream aggregates underlying samples, so values need not equal an unweighted mean of finer returned buckets and non-null aggregates cannot establish complete finer-resolution coverage. Inspect ioda_get_signals over a narrower window.',
      );
    if (
      signals.some((item) =>
        item.series.some(
          (series) =>
            series.coverage === 'unknown' &&
            series.nonNullCount + series.nullCount + series.pendingCount === 0,
        ),
      )
    )
      limitations.push(
        'Nonempty series without completed in-window buckets have unknown coverage because of bucket alignment.',
      );
    if (signals.some((item) => item.coverage === 'stale'))
      limitations.push(
        "Stale means the time since the latest completed observation exceeds its source's publication allowance. See applied.signals.publicationAllowances for the server policy.",
      );
    return {
      entity,
      asOf: input.asOf,
      window,
      detection: assessDetection(events?.events, alerts?.alerts),
      ...(events && { events: { items: events.events, pagination: events.pagination } }),
      ...(alerts && { alerts: { items: alerts.alerts, pagination: alerts.pagination } }),
      signals,
      components,
      limitations,
    };
  }
}

let service: IodaService | undefined;
/** Initialize the single shared upstream service during application setup. */
export function initIodaService(dependencies: IodaDependencies = {}): void {
  service?.dispose();
  service = new IodaService(dependencies);
}
/** Access the initialized shared service. */
export function getIodaService(): IodaService {
  if (!service)
    throw new Error('IodaService not initialized — call initIodaService() during setup.');
  return service;
}
/** Dispose application-owned pacing state at shutdown. */
export function disposeIodaService(): void {
  service?.dispose();
  service = undefined;
}
