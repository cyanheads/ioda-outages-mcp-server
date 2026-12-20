/**
 * @fileoverview Injected network and shared pacing boundaries.
 * @module tests/services/ioda-service
 */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { ErrorHandler, logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recoveryFor } from '../../src/services/ioda/errors.js';
import { IodaService } from '../../src/services/ioda/ioda-service.js';
import type { StatusEvidence } from '../../src/services/ioda/schemas.js';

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
    expect(new URL(String(fetcher.mock.calls[0]?.[0])).searchParams.has('orderBy')).toBe(false);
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
    ['%', '\\%'],
    ['_', '\\_'],
    ['i_an', 'i\\_an'],
    ['Telegram_Messenger', 'Telegram\\_Messenger'],
    ['ir\\an', 'ir\\\\an'],
    ['\\%_\\', '\\\\\\%\\_\\\\'],
    ['Iran (Islamic', 'Iran (Islamic'],
  ])('sends query %j as the literal ILIKE substring %j', async (query, search) => {
    const fetcher = vi.fn(async (request: URL | string) => {
      const url = new URL(String(request));
      if (
        url.hostname !== 'api.ioda.inetintel.cc.gatech.edu' ||
        url.pathname !== '/v2/entities/query'
      )
        throw new Error(`Unmocked IODA request: ${url.href}`);
      return envelope([]);
    });
    await service(fetcher).searchEntities({ ...input, query }, createMockContext(), budget());
    expect(fetcher).toHaveBeenCalledOnce();
    const sent = new URL(String(fetcher.mock.calls[0]?.[0])).searchParams;
    expect(sent.get('search')).toBe(search);
    expect(sent.get('entityType')).toBe('country');
  });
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
