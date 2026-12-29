/**
 * @fileoverview ioda_find_outages public IODA tool contract.
 * @module mcp-server/tools/definitions/find-outages.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  EventOrderSchema,
  EventSchema,
  getIodaService,
  PaginationSchema,
  ProvenanceSchema,
} from '@/services/ioda/index.js';
import {
  archiveNotice,
  archivePosition,
  cappedInput,
  cappedMeta,
  clampExtendWindow,
  clampLimit,
  composeEnrichment,
  emptyPageNotice,
  enrichment,
  enrichmentTrailer,
  filterInputs,
  finish,
  ignoreMethodsInput,
  invocationClock,
  missingCodesNotice,
  openEventsNotice,
  outageSelection,
  outageWindowRule,
  pageInputs,
  placeholderRegionNotice,
  relatedMembershipNotice,
  renderOutput,
  SERVED_CAPS,
  scopeInputs,
  unknownCodeNotice,
  unknownExclusionNotice,
  unknownScopeNotice,
  windowInputs,
} from '../ioda-common.js';

/**
 * Default extension per scope. IODA's own 14-day default holds once entityType bounds the
 * search; a global search at 14 days outlasts the per-attempt timeout, so it gets one day.
 */
const EXTEND_DEFAULTS = { typed: SERVED_CAPS.extendWindowSeconds, global: 86400 } as const;
/** Disclosed whenever the global default, not the caller, chose the extension. */
const globalDefaultNotice =
  'extendWindowSeconds defaulted to 86400 (one day) for global scope, so events that began more than a day before from can be missing. Add entityType for the 14-day default, or pass extendWindowSeconds explicitly; large global extensions can time out.';
const Output = z.object({
  events: z
    .array(EventSchema)
    .describe(
      'Outage events with original source scores (or IODA merged cross-source scores when mergeSources is true), in the applied order.',
    ),
  pagination: PaginationSchema.describe('Upstream page and possible continuation.'),
  provenance: ProvenanceSchema.describe('Endpoint and original source attribution.'),
});
export const findOutages = tool('ioda_find_outages', {
  description: `Find IODA outage events overlapping an explicit Unix-second window of at most ${outageWindowRule}. Omit entity filters for global scope, which searches one day outside the window by default instead of 14; global searches over multi-day windows can time out, so narrow the window or add entityType. Pass entityType with one entityCode or a list in entityCodes. relatedToType and relatedToCode limit results to entityType entities within one country, region, ASN, or geoasn. Events default to oldest start first and unmerged per source. Set mergeSources true to merge overlapping events across sources upstream (IODA overall=true) for cross-source score_desc ranking: multi-source rows carry datasource "overall" (and method "multiple" when methods differ) with multiplied per-source max scores, single-source rows keep their own datasource, method, and raw score scale, merit-nt-only events starting more than three days before from are excluded, and a nonblank source is rejected (use ignoreMethods instead). Without mergeSources, use source with score_desc because unmerged scores use different scales. Starts at until are included; adjacent windows can duplicate boundary detections. Starts may precede from; ends at until can mean no recovery alert was found and do not establish recovery. ignoreMethods excludes source.method, source.*, or *.method upstream before scoring. includeAlerts adds nested transitions (across all contributing sources when mergeSources is true) and can increase size. Pages are zero-based; keep filters, order, mergeSources, and limit fixed.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    ...filterInputs,
    ...scopeInputs,
    ...windowInputs,
    ...pageInputs('ioda_find_outages'),
    ignoreMethods: ignoreMethodsInput,
    mergeSources: z
      .boolean()
      .default(false)
      .describe(
        'Merge overlapping events across sources upstream (IODA overall=true) so score_desc ranks cross-source outages; default false keeps per-source rows. Multi-source rows carry datasource "overall" (and method "multiple" when methods differ) with multiplied per-source max scores, while single-source rows keep their own datasource, method, and raw score scale; merit-nt-only events starting more than three days before from are excluded. Mutually exclusive with a nonblank source (use ignoreMethods to exclude specific sources instead); works with includeAlerts true to return nested transitions from every contributing source. Keep fixed across pages.',
      ),
    order: EventOrderSchema.default('time_asc').describe(
      'time_asc (oldest start first, default), time_desc (newest start first), or score_desc (highest event score first). Use source or mergeSources true with score_desc because unmerged scores from different sources use different scales. Keep fixed across pages.',
    ),
    includeAlerts: z
      .boolean()
      .default(false)
      .describe(
        'Include original nested alert transitions and baselines (across every contributing source when mergeSources is true); may substantially increase response size.',
      ),
    extendWindowSeconds: cappedInput('extendWindowSeconds', 0)
      .optional()
      .meta(
        cappedMeta(
          'extendWindowSeconds',
          (clamped, cap) =>
            `Seconds before from to search for the start of an event overlapping the window, and after until for its recovery; only overlapping events are returned. Defaults to 1209600 (14 days) with entityType and 86400 (one day) without it, because large global extensions can time out; the applied value is echoed. ${clamped ? `Values above ${cap} are served as ${cap} with a notice.` : `At most ${cap}.`} Zero may miss long-running detections.`,
        ),
      ),
  }),
  output: Output,
  enrichment,
  enrichmentTrailer,
  errors: [
    {
      reason: 'conflicting_merge_source',
      code: JsonRpcErrorCode.ValidationError,
      when: 'mergeSources is true while a nonblank source filter is also set.',
      recovery:
        'Call ioda_find_outages with mergeSources true and source omitted (use ignoreMethods to exclude specific sources), or set mergeSources false to filter one source.',
    },
    {
      reason: 'invalid_ignore_methods',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'An explicit source is also excluded by its own source.* entry.',
      recovery:
        'Call ioda_find_outages after removing the conflicting source.* entry from ignoreMethods or omitting source; keep the other filters unchanged.',
    },
    {
      reason: 'invalid_entity',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'A code is incompatible with entityType or out of range (region 0 is valid), a selection lacks entityType, both code filters are present, or entityCodes is empty or exceeds 500 distinct codes.',
      recovery:
        'Call ioda_search_entities with entityType and query to resolve a country, region, ASN, or geoasn, then call ioda_find_outages with the selected entityType and a returned code as entityCode.',
    },
    {
      reason: 'invalid_scope',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'relatedToType and relatedToCode are incomplete or incompatible, the code is zero or out of range, or a scope lacks entityType or comes with entityCode or entityCodes.',
      recovery:
        'Call ioda_find_outages with entityType, both relatedToType and relatedToCode (country, region, asn, or geoasn and its code), and neither entityCode nor entityCodes, or omit both scope fields; resolve the scope code with ioda_search_entities.',
    },
    {
      reason: 'invalid_window',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: `Reversed, future, millisecond, or longer than ${outageWindowRule}.`,
      recovery: `Call ioda_find_outages with integer Unix seconds from < until <= now and a window no longer than ${outageWindowRule}. Split longer investigations into adjacent windows. Shared boundaries can duplicate detections.`,
    },
    {
      reason: 'upstream_bad_request',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'IODA rejects the request with HTTP 400 or an error envelope.',
      recovery:
        'Call ioda_find_outages with a narrower window and supported filters; use ioda_search_entities to verify the entity code before retrying.',
    },
    {
      reason: 'upstream_unprocessable',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'IODA rejects the request with HTTP 422.',
      recovery:
        'Call ioda_find_outages with a narrower window and supported filters; use ioda_search_entities to verify the entity code before retrying.',
    },
    {
      reason: 'entity_not_found',
      code: JsonRpcErrorCode.NotFound,
      thrownBy: 'service',
      when: 'IODA returns an explicit entity 404.',
      recovery:
        'Call ioda_search_entities with entityType and the name as query, then retry ioda_find_outages with the selected entityType and a returned code as entityCode.',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      retryable: true,
      when: 'IODA returns HTTP 429.',
      recovery:
        'Call ioda_find_outages again later, waiting at least the reported retryAfter duration when present; avoid concurrent investigations.',
    },
    {
      reason: 'upstream_queue_full',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      retryable: true,
      when: 'The shared request queue is full.',
      recovery:
        'Call ioda_find_outages again later; avoid concurrent investigations while the shared upstream queue is full.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'IODA does not answer within the per-attempt timeout or the invocation deadline; global searches slow sharply as extendWindowSeconds and the window grow.',
      recovery:
        'Call ioda_find_outages with a narrower window, a smaller extendWindowSeconds, or an entityType filter, or retry later after upstream collection timed out.',
    },
    {
      reason: 'upstream_schema',
      code: JsonRpcErrorCode.SerializationError,
      thrownBy: 'service',
      when: 'IODA data or bucket metadata does not validate, or the response body is over 4 MiB.',
      recovery:
        'Retry ioda_find_outages once with a narrower window; if the response still cannot be parsed, stop this investigation and report the response schema failure.',
    },
  ],
  async handler(input, ctx) {
    const { now, deadline } = invocationClock();
    const selection = outageSelection(input, now);
    if (input.mergeSources && selection.source)
      throw ctx.fail(
        'conflicting_merge_source',
        `mergeSources cannot be combined with source ${selection.source}; IODA filters by datasource before merging, preventing cross-source merges and dropping merit-nt-only events older than three days.`,
      );
    const limit = clampLimit(input.limit, input.page, ctx, 'ioda_find_outages');
    const scope = selection.relatedToType;
    const globalDefault = input.extendWindowSeconds === undefined && !selection.entityType;
    const extend = clampExtendWindow(
      input.extendWindowSeconds ??
        (selection.entityType ? EXTEND_DEFAULTS.typed : EXTEND_DEFAULTS.global),
      'ioda_find_outages',
      selection,
      now,
      ctx,
    );
    const request = {
      ...selection,
      mergeSources: input.mergeSources,
      includeAlerts: input.includeAlerts,
      order: input.order,
      extendWindowSeconds: extend.value,
      limit: limit.value,
      page: input.page,
    };
    const result = await getIodaService().getEvents(request, ctx, { deadline });
    const empty = !result.events.length;
    // Events start at or before until, so the window alone places an empty first page against the start.
    const archive = empty && !input.page ? archivePosition(input, 'detections') : undefined;
    const ordinary = archive === 'straddles' || archive === 'after';
    return finish(
      Output,
      result,
      composeEnrichment(
        {
          ...request,
          scope: scope ? 'related' : request.entityType ? 'entity' : 'global',
          source: request.source ?? 'all',
          format: 'ioda',
          overall: request.mergeSources,
        },
        [
          limit.notice,
          extend.notice,
          unknownExclusionNotice(request.ignoreMethods),
          relatedMembershipNotice('ioda_find_outages', request),
          missingCodesNotice(request.entityCodes, result.pagination, result.events),
          globalDefault && globalDefaultNotice,
          placeholderRegionNotice(result.events.map((event) => event.entity)),
          openEventsNotice(result.events, {
            kind: 'events',
            until: request.until,
            extendWindowSeconds: request.extendWindowSeconds,
            now,
          }),
          empty && input.page > 0 && emptyPageNotice('ioda_find_outages'),
          archive === 'before' &&
            `${archiveNotice('detections', 'before')} This is not an all-clear.`,
          ordinary &&
            'No detected events were returned for this scope and window. Call ioda_get_signals for measurement coverage, or ioda_find_outages with a wider window or fewer filters. This is not an all-clear.',
          ordinary && request.entityCode && unknownCodeNotice,
          ordinary && scope && unknownScopeNotice,
          archive === 'straddles' && archiveNotice('detections', 'straddles'),
        ],
        result.pagination,
      ),
      ctx,
      'ioda_find_outages',
      deadline,
    );
  },
  format: renderOutput,
});
