/**
 * @fileoverview Injected network and shared pacing boundaries.
 * @module tests/services/ioda-service
 */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { ErrorHandler, logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recoveryFor } from '../../src/services/ioda/errors.js';
import {
  foldEntityName,
  IodaService,
  STATUS_REQUESTS,
} from '../../src/services/ioda/ioda-service.js';
import type { StatusEvidence } from '../../src/services/ioda/schemas.js';
import foldingFixture from '../fixtures/entities-folding.json' with { type: 'json' };
import batchCaptures from '../fixtures/outages-status-batch.json' with { type: 'json' };
import signalCaptures from '../fixtures/signals-batch.json' with { type: 'json' };

const input = { entityType: 'country' as const, page: 0, limit: 1 };
const instances: IodaService[] = [];
const envelope = (data: unknown) => Response.json({ error: null, data });
const budget = () => ({ deadline: Date.now() + 45000 });
function service(fetcher: (request: URL | string) => Promise<Response>) {
  const instance = new IodaService({ fetch: fetcher as typeof fetch });
  instances.push(instance);
  return instance;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1792540800000);
});
afterEach(() => {
  for (const instance of instances.splice(0)) instance.dispose();
  vi.useRealTimers();
});
type StatusRoute = 'events' | 'alerts' | 'bgp' | 'ping-slash24' | 'merit-nt';
type Responder = () => Response | Promise<Response>;
const unexpected: string[] = [];
afterEach(() => {
  expect(unexpected.splice(0)).toEqual([]);
});
/**
 * A fetch fake answering IODA's events and alerts paths and one entity's raw signals path, routed
 * by hostname, pathname, and datasource. Any other request is recorded and rejected.
 */
function statusFetch(
  routes: Partial<Record<StatusRoute, Responder>>,
  signalsPath = '/v2/signals/raw/country/ZZ',
) {
  return vi.fn(async (request: URL | string) => {
    const url = new URL(String(request));
    const route =
      url.hostname !== 'api.ioda.inetintel.cc.gatech.edu'
        ? undefined
        : url.pathname === '/v2/outages/events'
          ? 'events'
          : url.pathname === '/v2/outages/alerts'
            ? 'alerts'
            : url.pathname === signalsPath
              ? url.searchParams.get('datasource')
              : undefined;
    const respond =
      route && Object.hasOwn(routes, route) ? routes[route as StatusRoute] : undefined;
    if (respond) return respond();
    unexpected.push(url.href);
    throw new Error(`Unmocked IODA request: ${url.href}`);
  });
}
const empty = () => envelope([]);
const noSeries = () => envelope([[]]);
/** Settles a call while fake time passes every paced exchange of one status collection. */
async function settle<T>(pending: Promise<T>) {
  const outcome = pending.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.advanceTimersByTimeAsync(10000);
  return outcome;
}
describe('network seam', () => {
  it.each([
    ['fetch', 'ECONNREFUSED', 'Connection refused', 'ECONNREFUSED'],
    ['body', 'UND_ERR_SOCKET', 'Socket closed', 'UND_ERR_SOCKET'],
    ['body', undefined, 'TLS certificate expired', 'TLS failure'],
    ['body', undefined, 'Proxy CONNECT rejected', 'Proxy failure'],
  ] as const)(
    'keeps safe diagnostics for a failed %s (%s) through retry exhaustion',
    async (phase, code, reason, diagnostic) => {
      const retryLog = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const failureLog = vi.spyOn(logger, 'error').mockImplementation(() => {});
      try {
        const fetcher = vi.fn(async () => {
          const socket = Object.assign(
            new Error(
              `${reason} for http://username-sentinel:password-sentinel@proxy.invalid/path-sentinel?token=query-sentinel`,
            ),
            { code },
          );
          const wrapper = Object.assign(new Error('OPAQUE_MESSAGE_SENTINEL'), {
            code: 'OPAQUE_CODE_SENTINEL',
          });
          const dns = Object.assign(new Error('getaddrinfo host-sentinel'), { code: 'ENOTFOUND' });
          const cause =
            phase === 'fetch'
              ? new AggregateError([socket, dns, socket], 'aggregate-sentinel', { cause: wrapper })
              : wrapper;
          const error = new TypeError('fetch failed, api_key=key-sentinel', { cause });
          wrapper.cause = phase === 'fetch' ? error : socket;
          if (phase === 'fetch') throw error;
          return new Response(
            new ReadableStream({ start: (controller) => controller.error(error) }),
          );
        });
        const outcome = await settle(
          service(fetcher).searchEntities(input, createMockContext(), budget()),
        );
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(outcome).toHaveProperty('error');
        if (!('error' in outcome)) throw new Error('Expected upstream failure');
        expect(outcome.error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            retryAttempts: 2,
            reason: 'upstream_unavailable',
            recovery: {
              hint: 'Retry ioda_search_entities later after the public upstream service recovers.',
            },
          },
        });
        ErrorHandler.handleError(outcome.error, {
          operation: 'ioda_search_entities',
          includeStack: false,
        });
        const retry = retryLog.mock.calls.find(([message]) => message.startsWith('Retry 1/1'));
        const node = expect.objectContaining({
          message: diagnostic,
          ...(code && { code }),
        });
        const retryContext = retry?.[1];
        const retryChain =
          retryContext instanceof Error ? undefined : retryContext?.extra?.causeChain;
        expect(retryChain).toEqual(expect.arrayContaining([node]));
        const failureContext = failureLog.mock.calls[0]?.[1];
        expect(
          failureContext instanceof Error ? undefined : failureContext?.extra?.errorData,
        ).toMatchObject({ causeChain: expect.arrayContaining([node]) });
        if (phase === 'fetch') {
          expect(retryChain).toContainEqual(expect.objectContaining({ code: 'ENOTFOUND' }));
          expect(JSON.stringify(retryChain).match(/"code":"ECONNREFUSED"/g)).toHaveLength(1);
        }
        expect(JSON.stringify([retry, failureLog.mock.calls])).not.toMatch(/sentinel/i);
      } finally {
        retryLog.mockRestore();
        failureLog.mockRestore();
      }
    },
  );

  it.each([
    [undefined, null],
    [[], null],
    [['gtr.*', 'bgp.median'], 'gtr.*,bgp.median'],
  ] as const)(
    'serializes exclusion array %j for every outage endpoint',
    async (ignoreMethods, expected) => {
      for (const method of ['getEvents', 'getAlerts', 'getSummary'] as const) {
        const fetcher = vi.fn(async (_request: URL | string) => envelope([]));
        const request = {
          ...input,
          from: 1000,
          until: 2000,
          extendWindowSeconds: 0,
          includeAlerts: true,
          ...(ignoreMethods && { ignoreMethods: [...ignoreMethods] }),
        };
        await service(fetcher)[method](request, createMockContext(), budget());
        expect(fetcher).toHaveBeenCalledTimes(1);
        const url = new URL(String(fetcher.mock.calls[0]?.[0]));
        expect(url.searchParams.get('ignoreMethods')).toBe(expected);
        expect(url.searchParams.get('from')).toBe('1000');
        expect(url.searchParams.get('until')).toBe('2000');
      }
    },
  );
  it('preserves extended events, clipped ends, nested transitions and null baselines', async () => {
    const entity = { code: 'US', name: 'US', type: null };
    const alert = {
      entity,
      datasource: 'bgp',
      time: 1200,
      level: 'critical',
      value: 0,
      historyValue: null,
      condition: 'a\nb',
      extra: { nested: [1, null] },
    };
    const event = {
      entity,
      from: 1,
      until: 2000,
      score: 3,
      alerts: [alert],
      details: { array: [{ deep: true }] },
    };
    const request = {
      from: 1000,
      until: 2000,
      page: 0,
      limit: 1,
      includeAlerts: true,
      extendWindowSeconds: 1209600,
    };
    const fetcher = vi.fn(async (_request: URL | string) => envelope([event]));
    const result = await service(fetcher).getEvents(request, createMockContext(), budget());
    expect(result.events).toEqual([event]);
    const eventsUrl = new URL(String(fetcher.mock.calls[0]?.[0]));
    expect(eventsUrl.searchParams.has('orderBy')).toBe(false);
    expect(eventsUrl.searchParams.get('overall')).toBe('false');
    const alerts = await service(async () => envelope([alert])).getAlerts(
      { from: 1000, until: 2000, page: 0, limit: 1, extendWindowSeconds: 0 },
      createMockContext(),
      budget(),
    );
    expect(alerts.alerts).toEqual([alert]);
  });
  it('paces shared calls and removes a cancelled queued invocation', async () => {
    const starts: number[] = [];
    const instance = service(async () => {
      starts.push(Date.now());
      return envelope([]);
    });
    await instance.searchEntities(input, createMockContext(), budget());
    const controller = new AbortController();
    const cancelled = expect(
      instance.searchEntities(input, createMockContext({ signal: controller.signal }), budget()),
    ).rejects.toMatchObject({ data: { reason: 'request_cancelled' } });
    controller.abort();
    await cancelled;
    const next = instance.searchEntities(input, createMockContext(), budget());
    await vi.advanceTimersByTimeAsync(1999);
    expect(starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(starts[1]! - starts[0]!).toBe(2000);
  });
  it('bounds pending upstream work to twenty and distinguishes queue rejection', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(async () => new Promise<Response>(() => {}));
    const instance = service(fetcher);
    const pending = Array.from({ length: 22 }, () =>
      instance
        .searchEntities(input, createMockContext({ signal: controller.signal }), budget())
        .catch((error) => error),
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    const results = await Promise.all(pending);
    expect(results.filter((result) => result.data?.reason === 'upstream_queue_full')).toHaveLength(
      1,
    );
    expect(results.filter((result) => result.data?.reason === 'request_cancelled')).toHaveLength(
      21,
    );
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('keeps aligned samples above maxPoints and rejects contradictory intervals', async () => {
    const record = {
      entityType: 'country',
      entityCode: 'US',
      datasource: 'bgp',
      from: 900,
      until: 6300,
      step: 1800,
      nativeStep: 300,
      values: [0, null, 7],
    };
    const request = {
      entityType: 'country' as const,
      entityCode: 'US',
      source: 'bgp' as const,
      from: 1000,
      until: 6000,
      maxPoints: 2,
    };
    const result = await service(async () => envelope([[record]])).getNumericSignals(
      request,
      createMockContext(),
      budget(),
    );
    expect(result.series).toEqual([record]);
    await expect(
      service(async () => envelope([[{ ...record, until: 8100 }]])).getNumericSignals(
        request,
        createMockContext(),
        budget(),
      ),
    ).rejects.toMatchObject({ data: { reason: 'upstream_schema' } });
    await expect(
      service(async () =>
        envelope([[{ ...record, values: [0, { nested: 1 }, 7] }]]),
      ).getNumericSignals(request, createMockContext(), budget()),
    ).rejects.toMatchObject({ data: { reason: 'upstream_schema' } });
  });
  it('requests gtr by datasource and rejects a series from another source', async () => {
    /** /signals/raw/country/IR?datasource=gtr, read live 2026-11-01 05:14:36 UTC. */
    const web = {
      entityType: 'country',
      entityCode: 'IR',
      entityName: 'Iran (Islamic Republic Of)',
      entityFqid: 'geo.provider.AS.IR',
      datasource: 'gtr',
      subtype: 'WEB_SEARCH',
      from: 1793498400,
      until: 1793511000,
      step: 1800,
      nativeStep: 1800,
      values: [238911239, 275725229, 358255906, 470225260, null, null, null],
    };
    const request = {
      entityType: 'country' as const,
      entityCode: 'IR',
      source: 'gtr' as const,
      from: 1793499266,
      until: 1793510066,
      maxPoints: 2000,
    };
    const seen: URL[] = [];
    const answer = (record: object) => async (input: URL | string) => {
      const url = new URL(String(input));
      if (
        url.hostname !== 'api.ioda.inetintel.cc.gatech.edu' ||
        url.pathname !== '/v2/signals/raw/country/IR'
      ) {
        unexpected.push(url.href);
        throw new Error(`Unmocked IODA request: ${url.href}`);
      }
      seen.push(url);
      return envelope([[record]]);
    };
    const result = await service(answer(web)).getNumericSignals(
      request,
      createMockContext(),
      budget(),
    );
    expect(result.series).toEqual([web]);
    expect(Object.fromEntries(seen[0]?.searchParams ?? [])).toEqual({
      from: '1793499266',
      until: '1793510066',
      datasource: 'gtr',
      maxPoints: '2000',
    });
    await expect(
      service(answer({ ...web, datasource: 'gtr-norm' })).getNumericSignals(
        request,
        createMockContext(),
        budget(),
      ),
    ).rejects.toMatchObject({ data: { reason: 'upstream_schema' } });
    expect(seen).toHaveLength(2);
  });
  it('returns partial status with independent failed and successful components', async () => {
    let calls = 0;
    const instance = service(async () => {
      calls++;
      if (calls === 1) return new Response('missing', { status: 404 });
      return envelope(calls === 2 ? [] : [[]]);
    });
    const pending = instance.getStatusEvidence(
      { entityType: 'country', entityCode: 'US', asOf: 1792540800, lookbackHours: 1 },
      createMockContext(),
      budget(),
    );
    await vi.advanceTimersByTimeAsync(10000);
    const result = await pending;
    expect(result.detection).toBe('unknown');
    expect(result).not.toHaveProperty('events');
    expect(result.alerts?.items).toEqual([]);
    expect(result.components.map((item) => [item.component, item.state])).toEqual([
      ['events', 'failed'],
      ['alerts', 'ok'],
      ['bgp', 'ok'],
      ['ping-slash24', 'ok'],
      ['merit-nt', 'ok'],
    ]);
    expect(result.signals.map((item) => item.coverage)).toEqual(['no_data', 'no_data', 'no_data']);
    expect(result.signals.map(({ source, unit }) => [source, unit])).toEqual([
      ['bgp', 'Visible /24s'],
      ['ping-slash24', 'Up /24s'],
      ['merit-nt', 'Unique Source IPs'],
    ]);
  });
  it('throws the first fixed-order error when all status components fail', async () => {
    const fetcher = statusFetch(
      {
        events: () => new Response('denied', { status: 403 }),
        alerts: () => new Response('denied', { status: 401 }),
        bgp: () => new Response('', { status: 422 }),
        'ping-slash24': () => new Response('', { status: 400 }),
        'merit-nt': () => new Response('', { status: 429 }),
      },
      '/v2/signals/raw/country/US',
    );
    const { error } = (await settle(
      service(fetcher).getStatusEvidence(
        { entityType: 'country', entityCode: 'US', asOf: 1792540800, lookbackHours: 1 },
        createMockContext(),
        budget(),
      ),
    )) as { error: McpError };
    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(error.message).toBe('IODA returned HTTP 403.');
    expect(error.data).toEqual({
      reason: 'upstream_forbidden',
      status: 403,
      recovery: {
        hint: 'The keyless public endpoint refused access. Retry ioda_get_status later; no API key is required.',
      },
    });
    expect(fetcher).toHaveBeenCalledTimes(5);
  });
  it('preserves the sanitized event failure cause after its retry', async () => {
    const deny = () => new Response(null, { status: 403 });
    const fetcher = statusFetch(
      {
        events: () => {
          throw Object.assign(new Error('private upstream details'), { code: 'ECONNREFUSED' });
        },
        alerts: deny,
        bgp: deny,
        'ping-slash24': deny,
        'merit-nt': deny,
      },
      '/v2/signals/raw/country/US',
    );
    const pending = service(fetcher).getStatusEvidence(
      { entityType: 'country', entityCode: 'US', asOf: 1792540800, lookbackHours: 1 },
      createMockContext(),
      budget(),
    );
    const rejected = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(12000);
    const error = await rejected;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'IODA network request failed. (failed after 2 attempts)',
      data: {
        reason: 'upstream_unavailable',
        retryAttempts: 2,
        recovery: {
          hint: 'Retry ioda_get_status later after the public upstream service recovers.',
        },
      },
    });
    if (!(error instanceof McpError) || !(error.cause instanceof McpError)) throw error;
    expect(error.cause.cause).toMatchObject({ code: 'ECONNREFUSED', message: 'ECONNREFUSED' });
    expect(fetcher).toHaveBeenCalledTimes(6);
  });
  it('shares the deadline across status components and cancels unstarted work', async () => {
    let calls = 0;
    const fetcher = vi.fn(async () => {
      calls++;
      return calls === 1 ? envelope([]) : new Promise<Response>(() => {});
    });
    const pending = service(fetcher).getStatusEvidence(
      { entityType: 'country', entityCode: 'US', asOf: 1792540800, lookbackHours: 1 },
      createMockContext(),
      { deadline: Date.now() + 7000 },
    );
    await vi.advanceTimersByTimeAsync(6000);
    const result = await pending;
    expect(result.components.filter((item) => item.state === 'failed')).toHaveLength(4);
    expect(
      result.components.slice(1).every((item) => item.failure?.reason === 'upstream_timeout'),
    ).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('preserves nested sparse metadata and full-page ambiguity', async () => {
    const entity = { code: 'US', name: 'US', attrs: { nested: [null, 0, { preserve: true }] } };
    const result = await service(async () => envelope([entity])).searchEntities(
      input,
      createMockContext(),
      budget(),
    );
    expect(result.entities).toEqual([entity]);
    expect(result.pagination).toEqual({
      page: 0,
      limit: 1,
      returned: 1,
      more: 'possible',
      nextPage: 1,
    });
  });
  it('returns an empty page past the end', async () => {
    const result = await service(async () => envelope([])).searchEntities(
      { ...input, page: 999 },
      createMockContext(),
      budget(),
    );
    expect(result.pagination).toEqual({ page: 999, limit: 1, returned: 0, more: 'no' });
  });
  /** IODA matches `search` as `name ILIKE '%' || search || '%'`, where backslash escapes. */
  it.each([
    ['asn', '%', '\\%'],
    ['asn', '_', '\\_'],
    ['asn', 'i_an', 'i\\_an'],
    ['asn', 'Telegram_Messenger', 'Telegram\\_Messenger'],
    ['asn', 'ir\\an', 'ir\\\\an'],
    ['geoasn', '\\%_\\', '\\\\\\%\\_\\\\'],
    ['geoasn', 'Iran (Islamic', 'Iran (Islamic'],
  ] as const)(
    'sends %s query %j as the literal ILIKE substring %j',
    async (entityType, query, search) => {
      const fetcher = vi.fn(async (request: URL | string) => {
        const url = new URL(String(request));
        if (
          url.hostname !== 'api.ioda.inetintel.cc.gatech.edu' ||
          url.pathname !== '/v2/entities/query'
        )
          throw new Error(`Unmocked IODA request: ${url.href}`);
        return envelope([]);
      });
      await service(fetcher).searchEntities(
        { ...input, entityType, query },
        createMockContext(),
        budget(),
      );
      expect(fetcher).toHaveBeenCalledOnce();
      const sent = new URL(String(fetcher.mock.calls[0]?.[0])).searchParams;
      expect(sent.get('search')).toBe(search);
      expect(sent.get('entityType')).toBe(entityType);
    },
  );
  it('sends no search parameter without a query', async () => {
    const fetcher = vi.fn(async (request: URL | string) => {
      const url = new URL(String(request));
      if (url.hostname !== 'api.ioda.inetintel.cc.gatech.edu')
        throw new Error(`Unmocked IODA request: ${url.href}`);
      return envelope([]);
    });
    await service(fetcher).searchEntities(input, createMockContext(), budget());
    expect(new URL(String(fetcher.mock.calls[0]?.[0])).searchParams.has('search')).toBe(false);
  });
  it.each([
    [400, 'upstream_bad_request'],
    [422, 'upstream_unprocessable'],
    [401, 'upstream_unauthorized'],
    [403, 'upstream_forbidden'],
    [404, 'entity_not_found'],
    [429, 'upstream_rate_limited'],
  ] as const)('classifies HTTP %s without retry', async (status, reason) => {
    const fetcher = vi.fn(
      async () => new Response('secret body', { status, headers: { 'retry-after': '17' } }),
    );
    await expect(
      service(fetcher).searchEntities(input, createMockContext(), budget()),
    ).rejects.toMatchObject({
      data: { reason, status, recovery: { hint: expect.stringContaining('ioda_search_entities') } },
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each([{ data: [], error: 'failure' }, { data: {} }, { wrong: [] }])(
    'rejects unsafe envelopes %#',
    async (body) => {
      await expect(
        service(async () => Response.json(body)).searchEntities(
          input,
          createMockContext(),
          budget(),
        ),
      ).rejects.toMatchObject({
        data: { reason: expect.stringMatching(/^upstream_(schema|bad_request)$/) },
      });
    },
  );
  it('fails a streaming body over 4 MiB as upstream_schema after one request, cancelling it', async () => {
    const cancel = vi.fn();
    const fetcher = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4 * 1024 * 1024));
              controller.enqueue(new Uint8Array(1));
            },
            cancel,
          }),
        ),
    );
    const { error } = (await settle(
      service(fetcher).searchEntities(input, createMockContext(), budget()),
    )) as { error: McpError };
    expect(error.code).toBe(JsonRpcErrorCode.SerializationError);
    expect(error.message).toBe('IODA returned a response body over 4 MiB.');
    expect(error.data).toEqual({
      reason: 'upstream_schema',
      recovery: {
        hint: 'Retry ioda_search_entities once with a smaller limit and page 0; if the response still cannot be parsed, stop this search and report the response schema failure.',
      },
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('reads a valid body of exactly 4 MiB', async () => {
    const rows = [{ code: 'US', name: '' }];
    const shell = JSON.stringify({ error: null, data: rows });
    rows[0] = { code: 'US', name: 'x'.repeat(4 * 1024 * 1024 - shell.length) };
    const body = JSON.stringify({ error: null, data: rows });
    expect(new TextEncoder().encode(body).byteLength).toBe(4 * 1024 * 1024);
    const fetcher = vi.fn(async () => new Response(body));
    const result = await service(fetcher).searchEntities(input, createMockContext(), budget());
    expect(result.entities).toEqual(rows);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('retries transient HTTP only after two seconds', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response('gateway', { status: 502 }))
      .mockImplementation(async () => envelope([]));
    const pending = service(fetcher).searchEntities(input, createMockContext(), budget());
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetcher).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('expires a hanging exchange under one absolute deadline', async () => {
    const fetcher = vi.fn(async () => new Promise<Response>(() => {}));
    const pending = service(fetcher).searchEntities(input, createMockContext(), {
      deadline: Date.now() + 4000,
    });
    const assertion = expect(pending).rejects.toMatchObject({
      data: { reason: 'upstream_timeout' },
    });
    await vi.advanceTimersByTimeAsync(3000);
    await assertion;
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

/** IODA's HTTP 400 for a country or region code with no metadata entity, trimmed from a live reply. */
const missingEntity = {
  type: 'signals',
  error: 'cannot find corresponding metadata entity 0',
  perf: null,
  data: null,
  copyright:
    'This data is Copyright (c) 2021-2025 Georgia Tech Research Corporation. All Rights Reserved.',
};
const missingEntityMessage = 'IODA has no metadata entity for this entityType and entityCode.';
const signalRequest = {
  entityType: 'country' as const,
  entityCode: 'ZZ',
  source: 'bgp' as const,
  from: 1792537200,
  until: 1792540800,
  maxPoints: 2000,
};
const statusRequest = {
  entityType: 'country' as const,
  entityCode: 'ZZ',
  asOf: 1792540800,
  lookbackHours: 1,
};
const statusNotFoundHint =
  'Call ioda_search_entities with entityType and the name as query, then retry ioda_get_status with the selected entityType and a returned code as entityCode.';
const notFound = () => Response.json(missingEntity, { status: 400 });
describe('missing metadata entity', () => {
  it('keeps the missing-entity classification without echoing a signed URL', async () => {
    const fetcher = statusFetch({
      bgp: () =>
        Response.json(
          { error: 'cannot find corresponding metadata entity https://example.org/?sig=demo' },
          { status: 400 },
        ),
    });
    const { error } = (await settle(
      service(fetcher).getNumericSignals(signalRequest, createMockContext(), budget()),
    )) as { error: McpError };
    expect(error.message).toBe(missingEntityMessage);
    expect(error.data).toMatchObject({ reason: 'entity_not_found', status: 400 });
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('classifies the metadata-entity 400 as entity_not_found once, without upstream text', async () => {
    const fetcher = statusFetch({ bgp: notFound });
    const { error } = (await settle(
      service(fetcher).getNumericSignals(signalRequest, createMockContext(), budget()),
    )) as { error: McpError };
    expect(error).toBeInstanceOf(McpError);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toBe(missingEntityMessage);
    expect(error.data).toEqual({
      reason: 'entity_not_found',
      status: 400,
      recovery: {
        hint: 'Call ioda_search_entities with entityType and the name as query, then retry ioda_get_signals with the selected entityType and a returned code as entityCode.',
      },
    });
    expect(JSON.stringify(error.data)).not.toContain('cannot find');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('classifies the metadata-entity 400 on the attempt after a transient failure', async () => {
    let attempts = 0;
    const fetcher = statusFetch({
      bgp: () => (attempts++ === 0 ? new Response('gateway', { status: 503 }) : notFound()),
    });
    const { error } = (await settle(
      service(fetcher).getNumericSignals(signalRequest, createMockContext(), budget()),
    )) as { error: McpError };
    expect(error.data?.reason).toBe('entity_not_found');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([
    [
      'invalid datasource',
      Response.json(
        {
          error:
            'invalid datasource foo (must be one of the following [gtr, gtr-sarima, gtr-norm, merit-nt, bgp, ping-slash24, ping-slash24-loss, ping-slash24-latency, upstream-delay-penult-asns, upstream-delay-penult-e2e-latency, mozilla])',
          data: null,
        },
        { status: 400 },
      ),
      'invalid datasource foo (must be one of the following [gtr, gtr-sarima, gtr-norm, merit-nt, bgp, ping-slash24, ping-slash24-loss, ping-slash24-latency, upstream-delay-penult-asns, upstream-delay-penult-e2e-latency, mozilla])',
    ],
    [
      'reversed window',
      Response.json(
        { error: 'from (1792560768) must be earlier than until (1792557168)', data: null },
        { status: 400 },
      ),
      'from (1792560768) must be earlier than until (1792557168)',
    ],
    ['blank', Response.json({ error: '  ' }, { status: 400 })],
    ['plain access key', Response.json({ error: 'access_key=demo' }, { status: 400 })],
    ['plain comparison', Response.json({ error: 'from = until' }, { status: 400 }), 'from = until'],
    [
      'userinfo',
      Response.json({ error: 'failed https://example:password@example.org/' }, { status: 400 }),
    ],
    ['query credentials', Response.json({ error: 'invalid key?api_key=secret' }, { status: 400 })],
    [
      'signed URL',
      Response.json({ error: 'invalid https://example.org/?X-Amz-Signature=abc' }, { status: 400 }),
    ],
    [
      'access key',
      Response.json({ error: 'invalid https://example.org/?access_key=abc' }, { status: 400 }),
    ],
    ['authorization', Response.json({ error: 'Authorization: Bearer something' }, { status: 400 })],
    ['non-JSON', new Response('cannot find corresponding metadata entity 0', { status: 400 })],
    ['empty', new Response('', { status: 400 })],
    ['bodiless', new Response(null, { status: 400 })],
    [
      'prefix elsewhere',
      Response.json(
        { error: 'lookup failed: cannot find corresponding metadata entity 0', data: null },
        { status: 400 },
      ),
      'lookup failed: cannot find corresponding metadata entity 0',
    ],
    [
      'non-string error',
      Response.json(
        { error: { message: 'cannot find corresponding metadata entity 0' }, data: null },
        { status: 400 },
      ),
    ],
    [
      'oversized',
      new Response(
        `{"error":"cannot find corresponding metadata entity 0","pad":"${'x'.repeat(4 * 1024 * 1024)}"}`,
        { status: 400 },
      ),
    ],
  ] as const)(
    'keeps a %s HTTP 400 as upstream_bad_request without retry',
    async (_, response, detail?: string) => {
      const fetcher = statusFetch({ bgp: () => response });
      const { error } = (await settle(
        service(fetcher).getNumericSignals(signalRequest, createMockContext(), budget()),
      )) as { error: McpError };
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toBe(
        detail ? `IODA returned HTTP 400. ${detail}` : 'IODA returned HTTP 400.',
      );
      expect(error.data).toMatchObject({ reason: 'upstream_bad_request', status: 400 });
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );
  it.each([
    [200, 'upstream_bad_request', 'IODA rejected the request in its response envelope.'],
    [422, 'upstream_unprocessable', 'IODA returned HTTP 422.'],
  ] as const)(
    'classifies the metadata-entity text under HTTP %i by its status',
    async (status, reason, message) => {
      const fetcher = statusFetch({ bgp: () => Response.json(missingEntity, { status }) });
      const { error } = (await settle(
        service(fetcher).getNumericSignals(signalRequest, createMockContext(), budget()),
      )) as { error: McpError };
      expect(error.message).toBe(message);
      expect(error.data?.reason).toBe(reason);
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );
  /** A 400 whose body starts the missing-entity envelope and never finishes. */
  const stalledBody = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":"cannot find corresponding'));
        },
      }),
      { status: 400 },
    );
  it('reports caller cancellation while a 400 body streams, never a classified failure', async () => {
    const controller = new AbortController();
    const fetcher = statusFetch({ bgp: stalledBody });
    const pending = service(fetcher).getNumericSignals(
      signalRequest,
      createMockContext({ signal: controller.signal }),
      budget(),
    );
    const assertion = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      data: { reason: 'request_cancelled' },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(fetcher).toHaveBeenCalledOnce();
    controller.abort();
    await assertion;
  });
  it('times out a 400 body that outlives the collection deadline', async () => {
    const fetcher = statusFetch({ bgp: stalledBody });
    const pending = service(fetcher).getNumericSignals(signalRequest, createMockContext(), {
      deadline: Date.now() + 4000,
    });
    const assertion = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    await vi.advanceTimersByTimeAsync(3000);
    await assertion;
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('throws entity_not_found from status when signals report it and nothing else returned', async () => {
    const fetcher = statusFetch({
      events: empty,
      alerts: empty,
      bgp: notFound,
      'ping-slash24': notFound,
      'merit-nt': notFound,
    });
    const { error } = (await settle(
      service(fetcher).getStatusEvidence(statusRequest, createMockContext(), budget()),
    )) as { error: McpError };
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toBe(missingEntityMessage);
    expect(error.data).toEqual({
      reason: 'entity_not_found',
      status: 400,
      recovery: { hint: statusNotFoundHint },
    });
    expect(fetcher).toHaveBeenCalledTimes(5);
  });
  it.each([
    [
      'one signal not found beside other signal failures',
      { bgp: notFound, 'ping-slash24': () => new Response('', { status: 422 }) },
      missingEntityMessage,
      400,
    ],
    [
      'every component failed, a signal not found',
      {
        events: () => new Response('', { status: 422 }),
        alerts: () => new Response('', { status: 403 }),
        'ping-slash24': () => new Response('', { status: 422 }),
        'merit-nt': () => new Response('', { status: 422 }),
      },
      missingEntityMessage,
      400,
    ],
    [
      'every component a 404',
      Object.fromEntries(
        (['events', 'alerts', 'bgp', 'ping-slash24', 'merit-nt'] as const).map((route) => [
          route,
          () => new Response('missing', { status: 404 }),
        ]),
      ),
      'IODA returned HTTP 404.',
      404,
    ],
  ] as const)(
    'prefers entity_not_found over partial or first-component errors: %s',
    async (_, routes, message, status) => {
      const fetcher = statusFetch({
        events: empty,
        alerts: empty,
        bgp: notFound,
        'ping-slash24': noSeries,
        'merit-nt': notFound,
        ...routes,
      });
      const { error } = (await settle(
        service(fetcher).getStatusEvidence(statusRequest, createMockContext(), budget()),
      )) as { error: McpError };
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toBe(message);
      expect(error.data).toEqual({
        reason: 'entity_not_found',
        status,
        recovery: { hint: statusNotFoundHint },
      });
    },
  );
  /** Record shapes follow live IODA events, alerts, and raw signals replies. */
  const entity = {
    code: 'ZZ',
    name: 'ZZ',
    subnames: [],
    type: 'country',
    attrs: { fqid: 'geo.netacuity.NA.ZZ' },
  };
  const event = {
    entity,
    from: 1792537200,
    until: 1792540800,
    score: 3,
    datasource: 'bgp',
    method: 'median',
  };
  /** A recovery transition: its normal level is not a detection. */
  const alert = {
    datasource: 'bgp',
    entity,
    time: 1792537200,
    level: 'normal',
    condition: 'normal',
    value: 570,
    historyValue: 570,
    method: 'median',
  };
  const series = {
    entityType: 'country',
    entityCode: 'ZZ',
    entityName: 'ZZ',
    entityFqid: 'geo.provider.NA.ZZ',
    datasource: 'ping-slash24',
    subtype: '',
    from: 1792537200,
    until: 1792540800,
    step: 600,
    nativeStep: 600,
    values: [1, 2, 3, 4, 5, 6],
  };
  it.each([
    ['an event', { events: () => envelope([event]) }, 'observed', 'no_data'],
    ['an alert', { alerts: () => envelope([alert]) }, 'unknown', 'no_data'],
    ['a series', { 'ping-slash24': () => envelope([[series]]) }, 'none_returned', 'recent'],
  ] as const)(
    'keeps partial evidence beside %s with the entity_not_found component reason',
    async (_, routes, detection, probingCoverage) => {
      const fetcher = statusFetch({
        events: empty,
        alerts: empty,
        bgp: notFound,
        'ping-slash24': noSeries,
        'merit-nt': notFound,
        ...routes,
      });
      const { value } = (await settle(
        service(fetcher).getStatusEvidence(statusRequest, createMockContext(), budget()),
      )) as { value: StatusEvidence };
      expect(value.detection).toBe(detection);
      const failed = value.components.filter((component) => component.state === 'failed');
      expect(failed.map((component) => component.component)).toEqual(['bgp', 'merit-nt']);
      for (const component of failed)
        expect(component.failure).toEqual({
          code: JsonRpcErrorCode.NotFound,
          reason: 'entity_not_found',
          message: missingEntityMessage,
          recovery: `Call ioda_search_entities with entityType and the name as query, then retry ioda_get_signals with the selected entityType and a returned code as entityCode. Use source ${component.component}.`,
        });
      expect(
        value.signals.map(({ source, unit, coverage }) => ({ source, unit, coverage })),
      ).toEqual([
        { source: 'bgp', unit: 'Visible /24s', coverage: 'unknown' },
        { source: 'ping-slash24', unit: 'Up /24s', coverage: probingCoverage },
        { source: 'merit-nt', unit: 'Unique Source IPs', coverage: 'unknown' },
      ]);
    },
  );
  it('keeps a real entity lacking every source as successful evidence', async () => {
    const fetcher = statusFetch({
      events: empty,
      alerts: empty,
      bgp: noSeries,
      'ping-slash24': noSeries,
      'merit-nt': noSeries,
    });
    const { value } = (await settle(
      service(fetcher).getStatusEvidence(statusRequest, createMockContext(), budget()),
    )) as { value: StatusEvidence };
    expect(value.detection).toBe('none_returned');
    expect(value.components.map((component) => component.state)).toEqual(Array(5).fill('ok'));
    expect(value.signals.map((item) => item.coverage)).toEqual(Array(3).fill('no_data'));
  });
});

describe('status publication allowance', () => {
  const alignment =
    'Nonempty series without completed in-window buckets have unknown coverage because of bucket alignment.';
  /** merit-nt for country/US, read live 2026-10-21 05:56:01 UTC: no bucket published for 56 minutes. */
  const stalled = {
    entityType: 'country',
    entityCode: 'US',
    entityName: 'United States',
    entityFqid: 'geo.provider.NA.US',
    datasource: 'merit-nt',
    subtype: '',
    from: 1792554900,
    until: 1792562400,
    step: 300,
    nativeStep: 300,
    values: [
      4390.4,
      4438.6,
      4520.4,
      4489,
      4425.2,
      4402.2,
      4359.4,
      4333.8,
      4437.8,
      4453.4,
      4492,
      4460.2,
      4399.8,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ],
  };
  const us = { entityType: 'country' as const, entityCode: 'US', lookbackHours: 2 };
  const bucketed = (datasource: string, from: number, values: (number | null)[]) => ({
    entityType: 'country',
    entityCode: 'US',
    entityName: 'United States',
    entityFqid: 'geo.provider.NA.US',
    datasource,
    subtype: '',
    from,
    until: from + values.length * 300,
    step: 300,
    nativeStep: 300,
    values,
  });
  it('names the allowance in the stale limitation and splits overdue from pending buckets', async () => {
    const asOf = 1792569901;
    const fetcher = statusFetch(
      {
        events: empty,
        alerts: empty,
        bgp: noSeries,
        'ping-slash24': noSeries,
        'merit-nt': () => envelope([[stalled]]),
      },
      '/v2/signals/raw/country/US',
    );
    const { value } = (await settle(
      service(fetcher).getStatusEvidence(
        { ...us, lookbackHours: 5, asOf },
        createMockContext(),
        budget(),
      ),
    )) as { value: StatusEvidence };
    const merit = value.signals[2];
    expect(merit?.coverage).toBe('stale');
    expect(merit?.series).toHaveLength(1);
    expect(merit?.series[0]).toMatchObject({ nonNullCount: 13, nullCount: 1, pendingCount: 11 });
    expect(value.limitations).toContain(
      "Stale means the time since the latest completed observation exceeds its source's publication allowance. See applied.signals.publicationAllowances for the server policy.",
    );
    expect(value.limitations).not.toContain(alignment);
  });
  it('reads a pending-only series as unknown without the alignment limitation', async () => {
    const asOf = 1792562100;
    const fetcher = statusFetch(
      {
        events: empty,
        alerts: empty,
        bgp: () => envelope([[bucketed('bgp', asOf - 600, [null, null])]]),
        'ping-slash24': noSeries,
        'merit-nt': noSeries,
      },
      '/v2/signals/raw/country/US',
    );
    const { value } = (await settle(
      service(fetcher).getStatusEvidence(
        { ...us, lookbackHours: 1, asOf },
        createMockContext(),
        budget(),
      ),
    )) as { value: StatusEvidence };
    expect(value.signals[0]).toMatchObject({
      coverage: 'unknown',
      series: [{ coverage: 'unknown', nonNullCount: 0, nullCount: 0, pendingCount: 2 }],
    });
    expect(value.limitations).not.toContain(alignment);
    expect(value.limitations.some((item) => item.startsWith('Stale means'))).toBe(false);
  });
  it('keeps the alignment limitation for a series with no completed in-window bucket', async () => {
    const asOf = 1792562161;
    const fetcher = statusFetch(
      {
        events: empty,
        alerts: empty,
        bgp: () => envelope([[bucketed('bgp', 1792562100, [7])]]),
        'ping-slash24': noSeries,
        'merit-nt': noSeries,
      },
      '/v2/signals/raw/country/US',
    );
    const { value } = (await settle(
      service(fetcher).getStatusEvidence({ ...us, asOf }, createMockContext(), budget()),
    )) as { value: StatusEvidence };
    expect(value.limitations).toContain(alignment);
    expect(value.signals[0]?.series[0]).toMatchObject({
      coverage: 'unknown',
      nonNullCount: 0,
      nullCount: 0,
      pendingCount: 0,
    });
  });
  it('routes coarse aggregate buckets to a narrower ioda_get_signals window', async () => {
    const asOf = 1792562100;
    const from = asOf - 3600;
    const coarse = { ...bucketed('bgp', from, [1, 2, 3, 4, 5, 6]), until: from + 3600, step: 600 };
    const fetcher = statusFetch(
      {
        events: empty,
        alerts: empty,
        bgp: () => envelope([[coarse]]),
        'ping-slash24': noSeries,
        'merit-nt': noSeries,
      },
      '/v2/signals/raw/country/US',
    );
    const { value } = (await settle(
      service(fetcher).getStatusEvidence(
        { ...us, lookbackHours: 1, asOf },
        createMockContext(),
        budget(),
      ),
    )) as { value: StatusEvidence };
    expect(value.signals[0]?.series[0]).toMatchObject({ step: 600, nativeStep: 300 });
    expect(value.limitations).toContain(
      'Coarser aggregate buckets cannot establish current coverage: upstream aggregates underlying samples, so values need not equal an unweighted mean of finer returned buckets and non-null aggregates cannot establish complete finer-resolution coverage. Inspect ioda_get_signals over a narrower window.',
    );
  });
});

describe('upstream timeout recovery', () => {
  it('clips a late typed retry to the collection deadline, leaving one second for assembly', async () => {
    const cancel = vi.fn();
    const first = Promise.withResolvers<Response>();
    const fetcher = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
    const pending = service(fetcher).searchEntities(input, createMockContext(), budget());
    const assertion = expect(pending).rejects.toMatchObject({
      data: { reason: 'upstream_timeout' },
    });
    await vi.advanceTimersByTimeAsync(18_000);
    first.resolve(new Response(null, { status: 504 }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(23_999);
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalledOnce();
    await assertion;
  });
  const routes: StatusRoute[] = ['events', 'alerts', 'bgp', 'ping-slash24', 'merit-nt'];
  it.each(routes)('limits the %s status body to ten seconds from dispatch', async (route) => {
    const cancel = vi.fn();
    const fetcher = statusFetch({
      events: empty,
      alerts: empty,
      bgp: noSeries,
      'ping-slash24': noSeries,
      'merit-nt': noSeries,
      [route]: () => new Response(new ReadableStream({ cancel })),
    });
    const pending = service(fetcher).getStatusEvidence(
      statusRequest,
      createMockContext(),
      budget(),
    );
    const index = routes.indexOf(route);
    await vi.advanceTimersByTimeAsync(index * 2000 + 9999);
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(8000);
    expect((await pending).components[index]?.failure?.reason).toBe('upstream_timeout');
    expect(fetcher).toHaveBeenCalledTimes(5);
  });
  const findOutagesTimeout =
    'Call ioda_find_outages with a narrower window, a smaller extendWindowSeconds, or an entityType filter, or retry later after upstream collection timed out.';
  it.each([
    ['ioda_find_outages', findOutagesTimeout],
    [
      'ioda_get_alerts',
      'Call ioda_get_alerts with a narrower window, a smaller extendWindowSeconds, or an entityType filter, or retry later after upstream collection timed out.',
    ],
    [
      'ioda_get_signals',
      'Call ioda_get_signals with a narrower window or retry later after upstream collection timed out.',
    ],
    [
      'ioda_get_status',
      'Call ioda_get_status with a smaller lookbackHours or retry later after upstream collection timed out.',
    ],
    [
      'ioda_search_entities',
      'Call ioda_search_entities with a smaller limit and page 0, or retry later after upstream collection timed out.',
    ],
    [
      'ioda_summarize_outages',
      'Call ioda_summarize_outages with an entityCode or a relatedToType and relatedToCode scope, a narrower window, or a smaller extendWindowSeconds, or retry later after upstream collection timed out.',
    ],
  ] as const)('routes a %s timeout to the levers that tool takes', (tool, hint) => {
    expect(recoveryFor('upstream_timeout', tool)).toBe(hint);
  });
  it('carries the event levers on a timed-out events exchange and on the status events component', async () => {
    const hanging = statusFetch({ events: () => new Promise<Response>(() => {}) });
    const events = service(hanging).getEvents(
      {
        from: 1000,
        until: 2000,
        page: 0,
        limit: 1,
        includeAlerts: false,
        extendWindowSeconds: 86400,
      },
      createMockContext(),
      budget(),
    );
    const assertion = expect(events).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: {
        reason: 'upstream_timeout',
        recovery: { hint: findOutagesTimeout },
      },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(hanging).toHaveBeenCalledOnce();

    const fetcher = statusFetch(
      {
        events: () => new Promise<Response>(() => {}),
        alerts: empty,
        bgp: noSeries,
        'ping-slash24': noSeries,
        'merit-nt': noSeries,
      },
      '/v2/signals/raw/country/US',
    );
    // One exchange at a time: the events attempt holds the queue for its 10 s timeout first.
    const status = service(fetcher).getStatusEvidence(
      { ...statusRequest, entityCode: 'US' },
      createMockContext(),
      budget(),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    const value = await status;
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(value.components.map((component) => component.state)).toEqual([
      'failed',
      ...Array(4).fill('ok'),
    ]);
    expect(value.components[0]).toEqual({
      component: 'events',
      state: 'failed',
      failure: {
        code: JsonRpcErrorCode.Timeout,
        reason: 'upstream_timeout',
        message: 'IODA collection timed out.',
        recovery: findOutagesTimeout,
      },
    });
  });
});
describe('status collection limits and ordering (#49)', () => {
  const asOf = 1795392000;
  const ciRequest = { entityType: 'country' as const, entityCode: 'CI', asOf, lookbackHours: 24 };

  it('requests newest-first events at limit 1000 and alerts at limit 1600 in 5 exchanges', async () => {
    expect(STATUS_REQUESTS).toEqual({
      events: {
        limit: 1000,
        page: 0,
        order: 'time_desc',
        includeAlerts: false,
        extendWindowSeconds: 1209600,
      },
      alerts: { limit: 1600, page: 0, extendWindowSeconds: 0 },
      signals: { maxPoints: 2000 },
    });
    const ciEvents = batchCaptures['events-ci-24h-desc'];
    const ciAlerts = batchCaptures['alerts-ci-24h'];
    const fetcher = statusFetch(
      {
        events: () => envelope(ciEvents),
        alerts: () => envelope(ciAlerts),
        bgp: noSeries,
        'ping-slash24': noSeries,
        'merit-nt': noSeries,
      },
      '/v2/signals/raw/country/CI',
    );
    const { value } = (await settle(
      service(fetcher).getStatusEvidence(ciRequest, createMockContext(), budget()),
    )) as { value: StatusEvidence };
    expect(fetcher).toHaveBeenCalledTimes(5);
    const urls = fetcher.mock.calls.map(([req]) => new URL(String(req)));
    expect(Object.fromEntries(urls[0]?.searchParams ?? [])).toEqual({
      from: String(asOf - 86400),
      until: String(asOf),
      entityType: 'country',
      entityCode: 'CI',
      includeAlerts: 'false',
      extendWindow: '1209600',
      format: 'ioda',
      overall: 'false',
      orderBy: 'time/desc',
      limit: '1000',
      page: '0',
    });
    expect(Object.fromEntries(urls[1]?.searchParams ?? [])).toEqual({
      from: String(asOf - 86400),
      until: String(asOf),
      entityType: 'country',
      entityCode: 'CI',
      extendWindow: '0',
      limit: '1600',
      page: '0',
    });
    expect(urls.slice(2).map((u) => u.searchParams.get('maxPoints'))).toEqual([
      '2000',
      '2000',
      '2000',
    ]);
    expect(value.events?.items).toEqual(ciEvents);
    expect(value.events?.items[0]).toMatchObject({
      from: 1795378320,
      score: 120666.66666666669,
    });
    expect(value.events?.pagination).toEqual({ page: 0, limit: 1000, returned: 41, more: 'no' });
    expect(value.alerts?.items).toEqual(ciAlerts);
    expect(value.alerts?.pagination).toEqual({ page: 0, limit: 1600, returned: 81, more: 'no' });
    expect(value.limitations.some((line) => line.includes('may be incomplete'))).toBe(false);
  });

  it('adds full-page continuation limitations with limit 1000 order time_desc and alert limit 1600', async () => {
    const sampleEvent = batchCaptures['events-ci-24h-desc'][0];
    const sampleAlert = batchCaptures['alerts-ci-24h'][0];
    const fetcher = statusFetch(
      {
        events: () => envelope(Array.from({ length: 1000 }, () => sampleEvent)),
        alerts: () => envelope(Array.from({ length: 1600 }, () => sampleAlert)),
        bgp: noSeries,
        'ping-slash24': noSeries,
        'merit-nt': noSeries,
      },
      '/v2/signals/raw/country/CI',
    );
    const { value } = (await settle(
      service(fetcher).getStatusEvidence(ciRequest, createMockContext(), budget()),
    )) as { value: StatusEvidence };
    expect(value.events?.pagination).toEqual({
      page: 0,
      limit: 1000,
      returned: 1000,
      more: 'possible',
      nextPage: 1,
    });
    expect(value.alerts?.pagination).toEqual({
      page: 0,
      limit: 1600,
      returned: 1600,
      more: 'possible',
      nextPage: 1,
    });
    expect(value.limitations).toContain(
      'The event page may be incomplete. Call ioda_find_outages with page 1, limit 1000, the same entity and window, order time_desc, includeAlerts false, and extendWindowSeconds 1209600.',
    );
    expect(value.limitations).toContain(
      'The alert page may be incomplete. Call ioda_get_alerts with page 1, limit 1600, the same entity and window, and extendWindowSeconds 0.',
    );
  });
});

describe('merged outage events (#51)', () => {
  it('maps mergeSources to upstream overall=true|false and validates merged and single-source rows', async () => {
    const mergedCapture = batchCaptures['events-ci-2d-overall-alerts'];
    const multiMethodRow = {
      ...mergedCapture[0],
      method: 'multiple',
    };
    const seen: URL[] = [];
    const fetcher = vi.fn(async (request: URL | string) => {
      const url = new URL(String(request));
      seen.push(url);
      return envelope(
        url.searchParams.get('overall') === 'true'
          ? [multiMethodRow, ...mergedCapture.slice(0, 2)]
          : batchCaptures['events-ci-2d-split'].slice(0, 1),
      );
    });
    const svc = service(fetcher);
    const unmerged = await svc.getEvents(
      {
        entityType: 'country',
        entityCode: 'CI',
        from: 1795305600,
        until: 1795478400,
        includeAlerts: false,
        mergeSources: false,
        extendWindowSeconds: 1209600,
        limit: 20,
        page: 0,
      },
      createMockContext(),
      budget(),
    );
    expect(seen[0]?.searchParams.get('overall')).toBe('false');
    expect(unmerged.events).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2000);
    const merged = await svc.getEvents(
      {
        entityType: 'country',
        entityCode: 'CI',
        from: 1795305600,
        until: 1795478400,
        includeAlerts: true,
        mergeSources: true,
        order: 'score_desc',
        extendWindowSeconds: 1209600,
        limit: 20,
        page: 0,
      },
      createMockContext(),
      budget(),
    );
    expect(seen[1]?.searchParams.get('overall')).toBe('true');
    expect(seen[1]?.searchParams.get('orderBy')).toBe('score/desc');
    expect(seen[1]?.searchParams.get('includeAlerts')).toBe('true');
    expect(merged.events).toEqual([multiMethodRow, ...mergedCapture.slice(0, 2)]);
    expect(merged.events[0]).toMatchObject({ datasource: 'overall', method: 'multiple' });
    expect(merged.events[1]).toMatchObject({ datasource: 'overall', method: 'median' });
    expect(merged.events[2]).toMatchObject({ datasource: 'merit-nt', method: 'median' });
  });
});

describe('multi-entity signals and active-probing loss/latency', () => {
  const routedFetch = (expectedPath: string, expectedSource: string, respond: () => Response) =>
    vi.fn(async (request: URL | string) => {
      const url = new URL(String(request));
      if (
        url.hostname !== 'api.ioda.inetintel.cc.gatech.edu' ||
        url.pathname !== expectedPath ||
        url.searchParams.get('datasource') !== expectedSource
      ) {
        unexpected.push(url.href);
        throw new Error(`Unmocked IODA request: ${url.href}`);
      }
      return respond();
    });

  it('characterizes single-entity signal fetching on a single upstream GET', async () => {
    const ciSeries = signalCaptures['issue-52/country-ci-zz-bgp'][0]?.[0];
    const fetcher = routedFetch('/v2/signals/raw/country/CI', 'bgp', () => envelope([[ciSeries]]));
    const result = await service(fetcher).getNumericSignals(
      {
        entityType: 'country',
        entityCode: 'CI',
        source: 'bgp',
        from: 1795305600,
        until: 1795478400,
        maxPoints: 24,
      },
      createMockContext(),
      budget(),
    );
    expect(fetcher).toHaveBeenCalledOnce();
    expect(result.series).toEqual([ciSeries]);
    expect(result.provenance.endpoint).toBe(
      'https://api.ioda.inetintel.cc.gatech.edu/v2/signals/raw/country/CI',
    );
  });

  it.each([
    [
      'asn',
      ['29571', '37190', '36924'],
      'bgp',
      '/v2/signals/raw/asn/29571,37190,36924',
      signalCaptures['issue-52/asn-multi-bgp'],
      ['29571', '37190', '36924'],
    ],
    [
      'region',
      ['581', '1829'],
      'bgp',
      '/v2/signals/raw/region/581,1829',
      signalCaptures['issue-52/region-multi-bgp'],
      ['581', '1829'],
    ],
    [
      'geoasn',
      ['29571-CI', '36924-CI'],
      'bgp',
      '/v2/signals/raw/geoasn/29571-CI,36924-CI',
      signalCaptures['issue-52/geoasn-multi-bgp'],
      ['29571-CI', '36924-CI'],
    ],
    [
      'country',
      ['CI', 'US'],
      'gtr',
      '/v2/signals/raw/country/CI,US',
      signalCaptures['issue-52/country-ci-us-gtr'],
      ['CI', 'US'],
    ],
  ] as const)(
    'flattens multi-group %s %s responses in one upstream request',
    async (entityType, entityCodes, source, expectedPath, capture, expectedCodes) => {
      const fetcher = routedFetch(expectedPath, source, () => envelope(capture));
      const result = await service(fetcher).getNumericSignals(
        {
          entityType,
          entityCodes: [...entityCodes],
          source,
          from: 1795305600,
          until: 1795478400,
          maxPoints: 24,
        },
        createMockContext(),
        budget(),
      );
      expect(fetcher).toHaveBeenCalledOnce();
      expect(result.series.map((item) => item.entityCode)).toEqual([...expectedCodes]);
      expect(result.series).toEqual(capture.flat());
      expect(result.provenance.endpoint).toBe(
        `https://api.ioda.inetintel.cc.gatech.edu${expectedPath}`,
      );
    },
  );

  it('flattens a multi-entity response containing an empty group and rejects unexpected codes or empty outer data', async () => {
    const ci = signalCaptures['issue-52/country-ci-zz-bgp'][0]?.[0];
    const fetcher = routedFetch('/v2/signals/raw/country/CI,US', 'bgp', () => envelope([[ci], []]));
    const partial = await service(fetcher).getNumericSignals(
      {
        entityType: 'country',
        entityCodes: ['CI', 'US'],
        source: 'bgp',
        from: 1795305600,
        until: 1795478400,
        maxPoints: 24,
      },
      createMockContext(),
      budget(),
    );
    expect(fetcher).toHaveBeenCalledOnce();
    expect(partial.series).toEqual([ci]);

    const rogue = routedFetch('/v2/signals/raw/country/CI,US', 'bgp', () =>
      envelope([[ci], [{ ...ci, entityCode: 'FR' }]]),
    );
    await expect(
      service(rogue).getNumericSignals(
        {
          entityType: 'country',
          entityCodes: ['CI', 'US'],
          source: 'bgp',
          from: 1795305600,
          until: 1795478400,
          maxPoints: 24,
        },
        createMockContext(),
        budget(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      data: { reason: 'upstream_schema' },
    });
    expect(rogue).toHaveBeenCalledOnce();

    const emptyOuter = routedFetch('/v2/signals/raw/country/CI', 'bgp', () => envelope([]));
    await expect(
      service(emptyOuter).getNumericSignals(
        {
          entityType: 'country',
          entityCode: 'CI',
          source: 'bgp',
          from: 1795305600,
          until: 1795478400,
          maxPoints: 24,
        },
        createMockContext(),
        budget(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      data: { reason: 'upstream_schema' },
    });
    expect(emptyOuter).toHaveBeenCalledOnce();
  });

  it('unpacks multi-entity ping-slash24-loss and ping-slash24-latency in entity and canonical subtype order', async () => {
    const lossFetch = routedFetch('/v2/signals/raw/country/CI,US', 'ping-slash24-loss', () =>
      envelope(signalCaptures['issue-53/country-ci-us-loss']),
    );
    const loss = await service(lossFetch).getNumericSignals(
      {
        entityType: 'country',
        entityCodes: ['CI', 'US'],
        source: 'ping-slash24-loss',
        from: 1795356000,
        until: 1795357800,
        maxPoints: 200,
      },
      createMockContext(),
      budget(),
    );
    expect(lossFetch).toHaveBeenCalledOnce();
    expect(loss.series.map((s) => [s.entityCode, s.subtype, s.values])).toEqual([
      ['CI', 'loss_pct', [90.88, 90.94, 91]],
      ['CI', 'probe_count', [5905, 5907, 5905]],
      ['US', 'loss_pct', [35.98, 35.99, 35.96]],
      ['US', 'probe_count', [1214728, 1214732, 1214815]],
    ]);

    const latFetch = routedFetch('/v2/signals/raw/country/CI,US', 'ping-slash24-latency', () =>
      envelope(signalCaptures['issue-53/country-ci-us-latency']),
    );
    const latency = await service(latFetch).getNumericSignals(
      {
        entityType: 'country',
        entityCodes: ['CI', 'US'],
        source: 'ping-slash24-latency',
        from: 1795356000,
        until: 1795357800,
        maxPoints: 200,
      },
      createMockContext(),
      budget(),
    );
    expect(latFetch).toHaveBeenCalledOnce();
    expect(latency.series.map((s) => [s.entityCode, s.subtype])).toEqual([
      ['CI', 'min_latency'],
      ['CI', 'p10_latency'],
      ['CI', 'median_latency'],
      ['CI', 'mean_latency'],
      ['CI', 'p90_latency'],
      ['CI', 'max_latency'],
      ['US', 'min_latency'],
      ['US', 'p10_latency'],
      ['US', 'median_latency'],
      ['US', 'mean_latency'],
      ['US', 'p90_latency'],
      ['US', 'max_latency'],
    ]);
    expect(latency.series[2]?.values).toEqual([190, 191, 191]);
    expect(latency.series[9]?.values).toEqual([45.982, 45.986, 45.915]);
  });

  it('unpacks coarse float probe_count, trailing agg_values nulls, top-level nulls, extra series fields, and sorted extra agg_values keys', async () => {
    const coarseFetch = routedFetch('/v2/signals/raw/country/CI', 'ping-slash24-loss', () =>
      envelope(signalCaptures['issue-53/country-ci-loss-coarse']),
    );
    const coarse = await service(coarseFetch).getNumericSignals(
      {
        entityType: 'country',
        entityCode: 'CI',
        source: 'ping-slash24-loss',
        from: 1795305600,
        until: 1795392000,
        maxPoints: 6,
      },
      createMockContext(),
      budget(),
    );
    expect(coarseFetch).toHaveBeenCalledOnce();
    expect(coarse.series).toEqual([
      {
        entityType: 'country',
        entityCode: 'CI',
        entityName: 'Cote D Ivoire',
        entityFqid: 'geo.provider.AF.CI',
        datasource: 'ping-slash24-loss',
        subtype: 'loss_pct',
        from: 1795305600,
        until: 1795392000,
        step: 21600,
        nativeStep: 600,
        values: [90.84138888888887, 90.85416666666666, 90.86444444444443, 90.91583333333332],
      },
      {
        entityType: 'country',
        entityCode: 'CI',
        entityName: 'Cote D Ivoire',
        entityFqid: 'geo.provider.AF.CI',
        datasource: 'ping-slash24-loss',
        subtype: 'probe_count',
        from: 1795305600,
        until: 1795392000,
        step: 21600,
        nativeStep: 600,
        values: [5904.944444444444, 5905.916666666667, 5905.083333333333, 5904.333333333333],
      },
    ]);

    const synthetic = {
      entityType: 'country',
      entityCode: 'CI',
      entityName: 'Cote D Ivoire',
      entityFqid: 'geo.provider.AF.CI',
      datasource: 'ping-slash24-loss',
      subtype: '',
      from: 1795356000,
      until: 1795357800,
      step: 600,
      nativeStep: 600,
      extraMeta: { note: 'kept' },
      values: [
        null,
        [{ team: 'team-2', agg_values: { loss_pct: 50, z_extra: 9, a_extra: null } }],
        [{ team: 'team-2', agg_values: { loss_pct: null, probe_count: 100, a_extra: 3 } }],
      ],
    };
    const extraFetch = routedFetch('/v2/signals/raw/country/CI', 'ping-slash24-loss', () =>
      envelope([[synthetic]]),
    );
    const extra = await service(extraFetch).getNumericSignals(
      {
        entityType: 'country',
        entityCode: 'CI',
        source: 'ping-slash24-loss',
        from: 1795356000,
        until: 1795357800,
        maxPoints: 200,
      },
      createMockContext(),
      budget(),
    );
    expect(extra.series.map((s) => [s.subtype, s.values])).toEqual([
      ['loss_pct', [null, 50, null]],
      ['probe_count', [null, null, 100]],
      ['a_extra', [null, null, 3]],
      ['z_extra', [null, 9, null]],
    ]);
    expect(extra.series.every((s) => JSON.stringify(s.extraMeta) === '{"note":"kept"}')).toBe(true);
  });

  it('returns empty series for geoasn loss capture without failing schema validation', async () => {
    const fetcher = routedFetch('/v2/signals/raw/geoasn/29571-CI', 'ping-slash24-loss', () =>
      envelope(signalCaptures['issue-53/geoasn-29571-ci-loss']),
    );
    const result = await service(fetcher).getNumericSignals(
      {
        entityType: 'geoasn',
        entityCode: '29571-CI',
        source: 'ping-slash24-loss',
        from: 1795356000,
        until: 1795377600,
        maxPoints: 200,
      },
      createMockContext(),
      budget(),
    );
    expect(fetcher).toHaveBeenCalledOnce();
    expect(result.series).toEqual([]);
  });

  it.each([
    ['empty bucket array', [[]]],
    [
      'multi-item bucket array (two prober groups)',
      [
        [
          { team: 'team-1', agg_values: { loss_pct: 10, probe_count: 100 } },
          { team: 'team-2', agg_values: { loss_pct: 20, probe_count: 200 } },
        ],
      ],
    ],
    ['raw scalar value from single-frame fallback', [90.88]],
    ['unwrapped object bucket', [{ team: 'team-2', agg_values: { loss_pct: 90.88 } }]],
    ['bucket missing agg_values', [[{ country_code: 'CI', team: 'team-2' }]]],
    ['non-object array agg_values', [[{ team: 'team-2', agg_values: [90.88] }]]],
    ['string value inside agg_values', [[{ team: 'team-2', agg_values: { loss_pct: '90.88' } }]]],
    ['boolean value inside agg_values', [[{ team: 'team-2', agg_values: { loss_pct: true } }]]],
  ] as const)(
    'rejects malformed probing-metric bucket (%s) as upstream_schema without retry',
    async (_, badValues) => {
      const badSeries = {
        entityType: 'country',
        entityCode: 'CI',
        datasource: 'ping-slash24-loss',
        subtype: '',
        from: 1795356000,
        until: 1795356600,
        step: 600,
        nativeStep: 600,
        values: badValues,
      };
      const fetcher = routedFetch('/v2/signals/raw/country/CI', 'ping-slash24-loss', () =>
        envelope([[badSeries]]),
      );
      await expect(
        service(fetcher).getNumericSignals(
          {
            entityType: 'country',
            entityCode: 'CI',
            source: 'ping-slash24-loss',
            from: 1795356000,
            until: 1795356600,
            maxPoints: 200,
          },
          createMockContext(),
          budget(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.SerializationError,
        data: { reason: 'upstream_schema' },
      });
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );
});

describe('entity search folding and cache (#48)', () => {
  /** Simulates IODA's `/entities/query`: literal PostgreSQL ILIKE when `search` is present, else raw page slice. */
  function ilike(name: string, search: string): boolean {
    let pattern = '';
    for (let index = 0; index < search.length; index++) {
      const char = search[index] ?? '';
      if (char === '%') pattern += '[\\s\\S]*';
      else if (char === '_') pattern += '[\\s\\S]';
      else
        pattern += (char === '\\' ? (search[++index] ?? '') : char).replace(
          /[$()*+.?[\\\]^{|}]/g,
          '\\$&',
        );
    }
    return new RegExp(pattern, 'i').test(name);
  }
  function entitiesFetch(
    overrides: {
      countries?: typeof foldingFixture.countries;
      regions?: typeof foldingFixture.regions;
      regionsIr?: typeof foldingFixture.regionsIr;
    } = {},
  ) {
    const datasets = {
      country: overrides.countries ?? foldingFixture.countries,
      region: overrides.regions ?? foldingFixture.regions,
      regionsIr: overrides.regionsIr ?? foldingFixture.regionsIr,
    };
    return vi.fn(async (request: URL | string) => {
      const url = new URL(String(request));
      if (
        url.hostname !== 'api.ioda.inetintel.cc.gatech.edu' ||
        url.pathname !== '/v2/entities/query'
      ) {
        unexpected.push(url.href);
        throw new Error(`Unmocked IODA request: ${url.href}`);
      }
      const type = url.searchParams.get('entityType') ?? '';
      const related = url.searchParams.get('relatedTo');
      const search = url.searchParams.get('search');
      const code = url.searchParams.get('entityCode');
      const limit = Number(url.searchParams.get('limit') ?? '2000');
      const page = Number(url.searchParams.get('page') ?? '0');
      let rows: readonly { code: string; name: string }[] =
        type === 'country'
          ? datasets.country
          : type === 'region'
            ? related === 'country/IR'
              ? datasets.regionsIr
              : related
                ? []
                : datasets.region
            : [];
      if (code) rows = rows.filter((row) => row.code === code);
      if (search !== null) rows = rows.filter((row) => ilike(row.name, search));
      const slice = rows.slice(page * limit, (page + 1) * limit);
      return Response.json({
        error: null,
        data: slice,
        metadata: foldingFixture.metadata,
        copyright: foldingFixture.copyright,
      });
    });
  }

  it.each(['country', 'region', 'asn', 'geoasn'] as const)(
    'keeps plain %s listing (no query) on the single-page upstream path without caching',
    async (entityType) => {
      const fetcher = entitiesFetch();
      const instance = service(fetcher);
      await instance.searchEntities(
        { entityType, limit: 5, page: 0 },
        createMockContext(),
        budget(),
      );
      await vi.advanceTimersByTimeAsync(2000);
      await instance.searchEntities(
        { entityType, limit: 5, page: 0 },
        createMockContext(),
        budget(),
      );
      expect(fetcher).toHaveBeenCalledTimes(2);
      const sent = new URL(String(fetcher.mock.calls[0]?.[0])).searchParams;
      expect(sent.get('limit')).toBe('5');
      expect(sent.has('search')).toBe(false);
    },
  );
  it.each([
    ['asn', 'Telegram_Messenger', 'Telegram\\_Messenger'],
    ['geoasn', 'ir\\an%_x', 'ir\\\\an\\%\\_x'],
  ] as const)(
    'keeps %s queries on single-page upstream search with backslash/wildcard escaping',
    async (entityType, query, escaped) => {
      const fetcher = entitiesFetch();
      const instance = service(fetcher);
      await instance.searchEntities(
        { entityType, query, limit: 10, page: 1 },
        createMockContext(),
        budget(),
      );
      expect(fetcher).toHaveBeenCalledOnce();
      const sent = new URL(String(fetcher.mock.calls[0]?.[0])).searchParams;
      expect(sent.get('search')).toBe(escaped);
      expect(sent.get('limit')).toBe('10');
      expect(sent.get('page')).toBe('1');
    },
  );

  it.each([
    ['country', "Côte d'Ivoire", ['CI']],
    ['country', 'Vietnam', ['VN']],
    ['country', 'Bosnia & Herzegovina', ['BA']],
    ['country', 'Trinidad & Tobago', ['TT']],
    ['country', 'Curaçao', ['CW']],
    ['country', 'St Pierre', ['PM']],
    ['region', 'Quebec', ['581']],
    ['region', 'Sao Paulo', ['478']],
    ['region', 'Bolivar', ['951', '4495', '743']],
    ['region', 'Mellieha', ['2684']],
    ['region', 'Lodz', ['3296']],
    ['region', 'Da Nang', ['4555']],
    ['region', 'Gence', ['191']],
    ['region', 'More og Romsdal', ['3001']],
    ['region', 'Baki', ['201']],
    ['region', 'Ismayilli', ['217']],
    ['region', 'Hofudborgarsvaedi', ['1878']],
    ['region', 'Kampong Spoe', ['2116']],
    ['region', 'Dun Laoghaire Rathdown', ['1797']],
    ['region', 'Asir', ['3510']],
    ['region', 'Al Ismailiyah', ['972']],
    ['region', 'St Pauls Bay', ['2685']],
  ] as const)(
    'matches %s query %j via local folding to %j',
    async (entityType, query, expectedCodes) => {
      const fetcher = entitiesFetch();
      const result = await service(fetcher).searchEntities(
        { entityType, query, limit: 20, page: 0 },
        createMockContext(),
        budget(),
      );
      expect(result.entities.map((row) => row.code)).toEqual(expectedCodes);
      expect(fetcher).toHaveBeenCalledOnce();
      const sent = new URL(String(fetcher.mock.calls[0]?.[0])).searchParams;
      expect(sent.has('search')).toBe(false);
      expect(sent.get('limit')).toBe('2800');
    },
  );
  it.each([
    ['country', 'Congo', ['CG', 'CD']],
    ['country', 'Samoa', ['WS', 'AS']],
    ['country', 'Georgia', ['GE', 'GS']],
    ['region', 'Georgia', ['4438', '3561', '4859']],
  ] as const)(
    'sorts exact folded %s matches ahead of partial matches for %j',
    async (entityType, query, expectedCodes) => {
      const fetcher = entitiesFetch();
      const result = await service(fetcher).searchEntities(
        { entityType, query, limit: 20, page: 0 },
        createMockContext(),
        budget(),
      );
      expect(result.entities.map((row) => row.code)).toEqual(expectedCodes);
    },
  );
  it('reuses the 24h BoundedCache across unscoped country queries and honors injected now + dispose()', async () => {
    let clock = 1792540800000;
    const fetcher = entitiesFetch();
    const instance = new IodaService({ fetch: fetcher as typeof fetch, now: () => clock });
    instances.push(instance);

    const first = await instance.searchEntities(
      { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
      createMockContext(),
      { deadline: clock + 45_000 },
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(first.entities.map((row) => row.code)).toEqual(['VN']);
    const initialFetchedAt = first.provenance.fetchedAt;

    clock += 24 * 60 * 60 * 1000 - 1;
    const warm = await instance.searchEntities(
      { entityType: 'country', query: "Côte d'Ivoire", limit: 20, page: 0 },
      createMockContext(),
      { deadline: clock + 45_000 },
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(warm.entities.map((row) => row.code)).toEqual(['CI']);
    expect(warm.provenance.fetchedAt).toBe(initialFetchedAt);
    expect(warm.provenance.copyright).toBe(foldingFixture.copyright);

    clock += 1;
    await vi.advanceTimersByTimeAsync(2000);
    const expired = await instance.searchEntities(
      { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
      createMockContext(),
      { deadline: clock + 45_000 },
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(expired.provenance.fetchedAt).not.toBe(initialFetchedAt);

    instance.dispose();
    const fresh = new IodaService({ fetch: fetcher as typeof fetch, now: () => clock });
    instances.push(fresh);
    await fresh.searchEntities(
      { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
      createMockContext(),
      { deadline: clock + 45_000 },
    );
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('folds scoped relatedTo region queries locally without touching the unscoped cache', async () => {
    const fetcher = entitiesFetch();
    const instance = service(fetcher);
    const scoped = await instance.searchEntities(
      {
        entityType: 'region',
        query: 'Kohgiluyeh & Buyer Ahmad',
        relatedToType: 'country',
        relatedToCode: 'IR',
        limit: 20,
        page: 0,
      },
      createMockContext(),
      budget(),
    );
    expect(scoped.entities.map((row) => row.code)).toEqual(['1822']);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetcher.mock.calls[0]?.[0])).searchParams.get('relatedTo')).toBe(
      'country/IR',
    );
    expect(new URL(String(fetcher.mock.calls[0]?.[0])).searchParams.has('search')).toBe(false);

    // Unscoped region query must still fetch cold (scoped load did not populate the unscoped cache)
    await vi.advanceTimersByTimeAsync(2000);
    const unscoped = await instance.searchEntities(
      { entityType: 'region', query: 'Quebec', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(unscoped.entities.map((row) => row.code)).toEqual(['581']);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Scoped query again must NOT read the unscoped cache
    await vi.advanceTimersByTimeAsync(2000);
    const scopedAgain = await instance.searchEntities(
      {
        entityType: 'region',
        query: 'Quebec',
        relatedToType: 'country',
        relatedToCode: 'IR',
        limit: 20,
        page: 0,
      },
      createMockContext(),
      budget(),
    );
    expect(scopedAgain.entities).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('folds non-decomposing letters, Greek Final_Sigma, NFKD expansions, dashes, and apostrophes', () => {
    expect(foldEntityName('øłđħıßẞæœðÐþÞə')).toBe('oldhissssaeoeddththe');
    expect(foldEntityName('İsmayıllı')).toBe('ismayilli');
    expect(foldEntityName('ΟΔΥΣΣΕΥΣ')).toBe(foldEntityName('οδυσσευς'));
    expect(foldEntityName('Ⅳ™')).toBe('ivtm');
    expect(foldEntityName('Bosnia & Herzegovina')).toBe('bosniaandherzegovina');
    expect(foldEntityName('& Tobago')).toBe('andtobago');
    expect(foldEntityName("St. A's ‘B’ ‛Cʼ ʻDʹ ′E` ´F–G—H-I")).toBe('stasbcdefghi');
    expect(foldEntityName('---')).toBe('');
    expect(foldEntityName('...')).toBe('');
    expect(foldEntityName("'''`´")).toBe('');
    expect(foldEntityName('\u0301\u0301')).toBe('');
    expect(foldEntityName('&')).toBe('');
    expect(foldEntityName(' & ')).toBe('');
    expect(foldEntityName('&&')).toBe('');
    expect(foldEntityName('& - .\u0301')).toBe('');
  });
  it.each(['%', '_', 'i_an', 'ir\\an', '...', '---', "'''", '\u0301\u0301', '&', '&&', '& - .'])(
    'returns no country rows for wildcard or empty-folded query %j',
    async (query) => {
      const fetcher = entitiesFetch();
      const result = await service(fetcher).searchEntities(
        { entityType: 'country', query, limit: 20, page: 0 },
        createMockContext(),
        budget(),
      );
      expect(result.entities).toEqual([]);
      expect(result.pagination).toEqual({ page: 0, limit: 20, returned: 0, more: 'no' });
    },
  );
  it('falls back to raw case-insensitive substring matching when the folded needle is empty', async () => {
    const fetcher = entitiesFetch();
    const instance = service(fetcher);
    const apo = await instance.searchEntities(
      { entityType: 'region', query: "'", limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(apo.entities.map((row) => row.code)).toEqual(['159', '2685']);
    const backtick = await instance.searchEntities(
      { entityType: 'region', query: '`', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(backtick.entities.map((row) => row.code)).toEqual(['972', '3510']);
    const dashes = await instance.searchEntities(
      { entityType: 'region', query: '---', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(dashes.entities).toEqual([]);
    // Single cached region load served all three queries.
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('pages multi-page full region loads, deduplicates codes, and reuses cache across local pages', async () => {
    const page0 = Array.from({ length: 2800 }, (_, index) => ({
      code: String(10_000 + index),
      name: index < 3 ? `Target ${index}` : `Filler ${index}`,
      type: 'region',
      subnames: [],
    }));
    const page1 = [
      // Duplicate code from page 0 must keep page 0's row.
      { code: '10000', name: 'Duplicate Should Not Replace', type: 'region', subnames: [] },
      { code: '581', name: 'Québec', type: 'region', subnames: [] },
    ];
    const fetcher = vi.fn(async (request: URL | string) => {
      const url = new URL(String(request));
      if (
        url.hostname !== 'api.ioda.inetintel.cc.gatech.edu' ||
        url.pathname !== '/v2/entities/query'
      ) {
        unexpected.push(url.href);
        throw new Error(`Unmocked IODA request: ${url.href}`);
      }
      expect(url.searchParams.get('limit')).toBe('2800');
      expect(url.searchParams.has('search')).toBe(false);
      const page = Number(url.searchParams.get('page'));
      return Response.json({
        error: null,
        data: page === 0 ? page0 : page === 1 ? page1 : [],
        copyright: foldingFixture.copyright,
      });
    });
    const instance = service(fetcher);
    const pending = instance.searchEntities(
      { entityType: 'region', query: 'Target', limit: 2, page: 0 },
      createMockContext(),
      budget(),
    );
    await vi.advanceTimersByTimeAsync(2000);
    const firstPage = await pending;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(firstPage.entities.map((row) => row.code)).toEqual(['10000', '10001']);
    expect(firstPage.pagination).toEqual({
      page: 0,
      limit: 2,
      returned: 2,
      more: 'possible',
      nextPage: 1,
    });

    // Second local page hits the cache (0 upstream requests) and ends cleanly.
    const secondPage = await instance.searchEntities(
      { entityType: 'region', query: 'Target', limit: 2, page: 1 },
      createMockContext(),
      budget(),
    );
    expect(secondPage.entities.map((row) => row.code)).toEqual(['10002']);
    expect(secondPage.pagination).toEqual({ page: 1, limit: 2, returned: 1, more: 'no' });

    // Exact match count equal to limit sets more: 'no' without nextPage.
    const exactFit = await instance.searchEntities(
      { entityType: 'region', query: 'Target', limit: 3, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(exactFit.entities.map((row) => row.code)).toEqual(['10000', '10001', '10002']);
    expect(exactFit.pagination).toEqual({ page: 0, limit: 3, returned: 3, more: 'no' });

    // Page past the end returns empty with more: 'no'.
    const pastEnd = await instance.searchEntities(
      { entityType: 'region', query: 'Target', limit: 2, page: 5 },
      createMockContext(),
      budget(),
    );
    expect(pastEnd.entities).toEqual([]);
    expect(pastEnd.pagination).toEqual({ page: 5, limit: 2, returned: 0, more: 'no' });

    // Page 1 row is searchable, and duplicate code from page 1 was dropped.
    const quebec = await instance.searchEntities(
      { entityType: 'region', query: 'Quebec', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(quebec.entities.map((row) => row.code)).toEqual(['581']);
    const dup = await instance.searchEntities(
      { entityType: 'region', query: 'Duplicate', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(dup.entities).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('caps full-list pagination against an infinite-page upstream', async () => {
    const fetcher = vi.fn(async (request: URL | string) => {
      const url = new URL(String(request));
      if (url.hostname !== 'api.ioda.inetintel.cc.gatech.edu')
        throw new Error(`Unmocked IODA request: ${url.href}`);
      const page = Number(url.searchParams.get('page'));
      return envelope(
        Array.from({ length: 2800 }, (_, index) => ({
          code: String(page * 2800 + index),
          name: index === 0 ? `Page${page}` : 'Filler',
        })),
      );
    });
    const pending = service(fetcher).searchEntities(
      { entityType: 'region', query: 'Page9', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;
    expect(fetcher).toHaveBeenCalledTimes(10);
    expect(result.entities.map((row) => row.code)).toEqual(['25200']);
  });
  it('coalesces concurrent misses so one caller cancelling does not abort another, and last waiter aborts load', async () => {
    let gate = Promise.withResolvers<Response>();
    const signals: (AbortSignal | undefined)[] = [];
    const fetcher = vi.fn(async (_request: URL | string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return await gate.promise;
    });
    const instance = new IodaService({ fetch: fetcher as typeof fetch });
    instances.push(instance);

    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const callerA = instance.searchEntities(
      { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
      createMockContext({ signal: controllerA.signal }),
      budget(),
    );
    const callerB = instance.searchEntities(
      { entityType: 'country', query: "Côte d'Ivoire", limit: 20, page: 0 },
      createMockContext({ signal: controllerB.signal }),
      budget(),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    const rejectA = expect(callerA).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      data: { reason: 'request_cancelled' },
    });
    controllerA.abort();
    await rejectA;
    // Shared load is still alive for callerB.
    expect(signals[0]?.aborted).toBe(false);

    gate.resolve(
      Response.json({
        error: null,
        data: foldingFixture.countries,
        copyright: foldingFixture.copyright,
      }),
    );
    const resultB = await callerB;
    expect(resultB.entities.map((row) => row.code)).toEqual(['CI']);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Now test all waiters leaving on a fresh region miss: load signal aborts and next caller reloads.
    gate = Promise.withResolvers<Response>();
    await vi.advanceTimersByTimeAsync(2000);
    const c1 = new AbortController();
    const c2 = new AbortController();
    const r1 = instance.searchEntities(
      { entityType: 'region', query: 'Quebec', limit: 20, page: 0 },
      createMockContext({ signal: c1.signal }),
      budget(),
    );
    const r2 = instance.searchEntities(
      { entityType: 'region', query: 'Bolivar', limit: 20, page: 0 },
      createMockContext({ signal: c2.signal }),
      budget(),
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    const reject1 = expect(r1).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      data: { reason: 'request_cancelled' },
    });
    const reject2 = expect(r2).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      data: { reason: 'request_cancelled' },
    });
    c1.abort();
    await reject1;
    expect(signals[1]?.aborted).toBe(false);
    c2.abort();
    await reject2;
    expect(signals[1]?.aborted).toBe(true);

    // Subsequent caller starts a fresh load after the aborted one was forgotten.
    gate = Promise.withResolvers<Response>();
    await vi.advanceTimersByTimeAsync(2000);
    const r3 = instance.searchEntities(
      { entityType: 'region', query: 'Quebec', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(fetcher).toHaveBeenCalledTimes(3);
    gate.resolve(Response.json({ error: null, data: foldingFixture.regions }));
    expect((await r3).entities.map((row) => row.code)).toEqual(['581']);
  });
  it('isolates a tight caller deadline from concurrent waiters and never caches failed loads', async () => {
    const gate = Promise.withResolvers<Response>();
    const fetcher = vi.fn(async () => await gate.promise);
    const instance = service(fetcher);
    const now = Date.now();

    const shortCaller = instance.searchEntities(
      { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
      createMockContext(),
      { deadline: now + 3000 },
    );
    const normalCaller = instance.searchEntities(
      { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
      createMockContext(),
      { deadline: now + 45_000 },
    );
    const shortRejection = expect(shortCaller).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    await vi.advanceTimersByTimeAsync(2000);
    await shortRejection;
    gate.resolve(Response.json({ error: null, data: foldingFixture.countries }));
    expect((await normalCaller).entities.map((row) => row.code)).toEqual(['VN']);
    expect(fetcher).toHaveBeenCalledOnce();

    // Failed upstream load is not cached.
    const failing = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(Response.json({ error: null, data: foldingFixture.countries }));
    const retryInstance = service(failing);
    await expect(
      retryInstance.searchEntities(
        { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
        createMockContext(),
        budget(),
      ),
    ).rejects.toMatchObject({ data: { reason: 'upstream_rate_limited' } });
    await vi.advanceTimersByTimeAsync(2000);
    const recovered = await retryInstance.searchEntities(
      { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(recovered.entities.map((row) => row.code)).toEqual(['VN']);
    expect(failing).toHaveBeenCalledTimes(2);
  });
  it('keeps exact entityCode lookups off the folded cache', async () => {
    const fetcher = entitiesFetch();
    const instance = service(fetcher);
    const exact = await instance.searchEntities(
      { entityType: 'country', entityCode: 'VN', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(exact.entities.map((row) => row.code)).toEqual(['VN']);
    expect(new URL(String(fetcher.mock.calls[0]?.[0])).searchParams.get('entityCode')).toBe('VN');
    await vi.advanceTimersByTimeAsync(2000);
    const folded = await instance.searchEntities(
      { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(folded.entities.map((row) => row.code)).toEqual(['VN']);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('rejects a warm cached hit when the invocation deadline has already expired', async () => {
    const fetcher = entitiesFetch();
    const instance = service(fetcher);
    const primed = await instance.searchEntities(
      { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
      createMockContext(),
      budget(),
    );
    expect(primed.entities.map((row) => row.code)).toEqual(['VN']);
    expect(fetcher).toHaveBeenCalledOnce();
    await expect(
      instance.searchEntities(
        { entityType: 'country', query: 'Vietnam', limit: 20, page: 0 },
        createMockContext(),
        { deadline: Date.now() },
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

describe('entity folding timing linearity', () => {
  /** Minimum thread CPU time in ms across three runs, with baseline re-timed beside each size. */
  function foldCpuMs(text: string): number {
    let fastestMs = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3; attempt++) {
      const start = process.threadCpuUsage();
      foldEntityName(text);
      const used = process.threadCpuUsage(start);
      fastestMs = Math.min(fastestMs, (used.user + used.system) / 1000);
    }
    return fastestMs;
  }
  it.each([
    ['alternating combining-mark classes', (n: number) => `a${'\u0300\u0316'.repeat(n / 2)}`],
    ['Greek Sigma with combining marks', (n: number) => `a${'\u0300\u0316'.repeat(n / 2)}\u03A3`],
    [
      'long combining-mark line ending in a break',
      (n: number) => `a${'\u0300\u0316'.repeat(n / 2)}\ny`,
    ],
    ['breaks throughout combining marks', (n: number) => 'a\u0300\u0316\r\n'.repeat(n / 5)],
    [
      'mixed punctuation, dashes, apostrophes, and marks',
      (n: number) => "é-\u2013'`&\u0300\u0316".repeat(n / 8),
    ],
  ])(
    'foldEntityName CPU growth stays linear for %s across 5k to 320k characters',
    (_, shape) => {
      vi.useRealTimers();
      for (let warm = 0; warm < 25; warm++) foldEntityName(shape(256));
      const baseInput = shape(5120);
      let maxRatio = 0;
      for (let size = 5120; size <= 327_680; size *= 2) {
        const baselineMs = foldCpuMs(baseInput);
        const ms = foldCpuMs(shape(size));
        expect(ms, `size ${size}`).toBeLessThan(250);
        maxRatio = Math.max(maxRatio, ms / Math.max(baselineMs, 0.05));
      }
      expect(maxRatio).toBeLessThan(256);
    },
    0,
  );
});
