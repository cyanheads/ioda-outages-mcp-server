/**
 * @fileoverview Captured IODA boundaries, exclusions, scope uncertainty and aggregate semantics.
 * @module tests/tools/outage-semantics
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findOutages } from '../../src/mcp-server/tools/definitions/find-outages.tool.js';
import { getAlerts } from '../../src/mcp-server/tools/definitions/get-alerts.tool.js';
import { getSignals } from '../../src/mcp-server/tools/definitions/get-signals.tool.js';
import { getStatus } from '../../src/mcp-server/tools/definitions/get-status.tool.js';
import { summarizeOutages } from '../../src/mcp-server/tools/definitions/summarize-outages.tool.js';
import {
  clampExtendWindow,
  ignoredMethods,
  openEventsNotice,
} from '../../src/mcp-server/tools/ioda-common.js';
import { disposeIodaService, initIodaService } from '../../src/services/ioda/index.js';
import captures from '../fixtures/outage-contracts.json' with { type: 'json' };
import batchCaptures from '../fixtures/outages-status-batch.json' with { type: 'json' };

const window = { from: 1792713600, until: 1792800000 };
const calls: URL[] = [];
const tools = [
  [findOutages, 'events'],
  [getAlerts, 'alerts'],
  [summarizeOutages, 'summary'],
] as const;
type Result = Awaited<ReturnType<typeof runToolContract>>;
type Capture = keyof typeof captures;
function network(respond: (url: URL) => unknown) {
  disposeIodaService();
  initIodaService({
    fetch: (async (input) => {
      const url = new URL(String(input));
      calls.push(url);
      expect(url.origin).toBe('https://api.ioda.inetintel.cc.gatech.edu');
      return Response.json({ error: null, data: respond(url) });
    }) as typeof fetch,
  });
}
function rendered(result: Result) {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}
function parity(result: Result) {
  expect(result.isError).not.toBe(true);
  const blocks = [...rendered(result).matchAll(/(`{3,})json\n([\s\S]*?)\n\1/g)].map((match) =>
    JSON.parse(match[2] ?? ''),
  );
  expect(blocks.length).toBeGreaterThan(1);
  expect(Object.assign({}, ...blocks)).toEqual(result.structuredContent);
  return result.structuredContent as Record<string, unknown>;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1792886400000);
  calls.length = 0;
});
afterEach(() => {
  disposeIodaService();
  vi.useRealTimers();
});

describe('captured pass-through characterization', () => {
  it('preserves an upstream zero overall with a positive telescope total on both surfaces', async () => {
    const capture = captures['issue-36/probe-summary-amambay'];
    network(() => capture);
    const data = parity(
      await runToolContract(summarizeOutages, {
        entityType: 'region',
        entityCode: '3349',
        from: 1792800000,
        until: 1792886400,
      }),
    );
    expect(data.summaries).toEqual(capture);
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(calls[0]?.searchParams ?? [])).toEqual({
      entityType: 'region',
      entityCode: '3349',
      from: '1792800000',
      until: '1792886400',
      extendWindow: '1209600',
      limit: '20',
      page: '0',
    });
  });
  it.each([
    [1792723199, 1792723200, [234]],
    [1792723200, 1792723200, [234]],
    [1792723201, 1792723800, [234, 222]],
  ] as const)(
    'preserves requested and returned signal bounds at %i',
    async (until, returnedUntil, values) => {
      const fixture = captures[`issue-11/probe-raw-${until}` as Capture];
      network(() => fixture);
      const data = parity(
        await runToolContract(getSignals, {
          entityType: 'region',
          entityCode: '1837',
          source: 'ping-slash24',
          from: 1792722600,
          until,
          maxPoints: 2000,
        }),
      );
      expect(data.series).toEqual(fixture[0]);
      expect(data.series).toMatchObject([
        { from: 1792722600, until: returnedUntil, step: 600, nativeStep: 600, values: [...values] },
      ]);
      expect(data.applied).toMatchObject({ until });
      expect(calls).toHaveLength(1);
    },
  );
  it.each([1792723199, 1792723200, 1792723201])(
    'preserves boundary controls at until %i',
    async (until) => {
      for (const [tool, endpoint] of tools) {
        const fixture = captures[`issue-11/probe-${endpoint}-${until}` as Capture];
        network(() => fixture);
        const data = parity(
          await runToolContract(tool, {
            entityType: 'region',
            entityCode: '1837',
            from: 1792722600,
            until,
            extendWindowSeconds: 0,
            ...(endpoint !== 'summary' && { source: 'ping-slash24' }),
          }),
        );
        expect(data[endpoint === 'summary' ? 'summaries' : endpoint]).toEqual(fixture);
        expect(calls.at(-1)?.searchParams.get('until')).toBe(String(until));
        expect(fixture).toHaveLength(until < 1792723200 ? 0 : 1);
      }
      expect(calls).toHaveLength(3);
    },
  );
  it.each([2000, 20])(
    'preserves all captured numeric buckets at maxPoints %i',
    async (maxPoints) => {
      const fixture = captures[`issue-16/probe-raw-${maxPoints}` as Capture];
      network(() => fixture);
      const data = parity(
        await runToolContract(getSignals, {
          ...window,
          entityType: 'region',
          entityCode: '1828',
          source: 'merit-nt',
          maxPoints,
        }),
      );
      expect(data.series).toEqual(fixture[0]);
      expect(data.semantics).toMatchObject({ unit: 'Unique Source IPs' });
      expect(calls).toHaveLength(1);
    },
  );
});

describe('endpoint-specific boundary guidance', () => {
  it.each(['ioda_find_outages', 'ioda_summarize_outages'] as const)(
    '%s extension recovery retains events ending at from',
    (tool) => {
      const served = clampExtendWindow(1209601, tool, window, 1792886400000, createMockContext());
      expect(served.notice).toContain('whose until is at or after 1792713600');
    },
  );
  it('advertises inclusive detection bounds and aligned exclusive returned signal bounds', () => {
    for (const [tool] of tools) {
      expect(tool.input.shape.until.description).toContain('Inclusive');
      expect(tool.description).toContain('boundary');
    }
    expect(getSignals.input.shape.until.description).toContain('Requested');
    expect(getSignals.description).toContain('exclusive');
  });
});

describe('upstream exclusion contract', () => {
  it.each(tools)(
    '%s warns about unknown exclusions without dropping them or replacing page notices',
    async (tool, endpoint) => {
      const row = captures[`issue-15/probe-${endpoint}-None` as Capture][0];
      network((url) => (url.searchParams.get('page') === '0' ? [row] : []));
      for (const page of [0, 1]) {
        if (page) await vi.advanceTimersByTimeAsync(2000);
        const data = parity(
          await runToolContract(tool, {
            ...window,
            entityType: 'country',
            ignoreMethods: [' GTR.SARMA ', 'gtr.median', '*.sarma', 'gtr.sarma', '*.MEDIAN'],
            limit: 1,
            page,
          }),
        );
        const expected = ['gtr.sarma', 'gtr.median', '*.sarma', '*.median'];
        expect(calls.at(-1)?.searchParams.get('ignoreMethods')).toBe(expected.join(','));
        expect(data.applied).toMatchObject({ ignoreMethods: expected });
        expect(data[endpoint === 'summary' ? 'summaries' : endpoint]).toEqual(page ? [] : [row]);
        expect(data.notice).toContain('gtr.sarma, gtr.median, *.sarma');
        expect(data.notice).toContain(
          'bgp.median, ping-slash24.median, merit-nt.median, gtr.sarima',
        );
        expect(data.notice).toContain(page ? 'This page is empty' : 'nextPage');
      }
    },
  );
  it.each(tools)('%s leaves every known exact pair and wildcard unflagged', async (tool) => {
    network(() => []);
    const data = parity(
      await runToolContract(tool, {
        ...window,
        entityType: 'country',
        ignoreMethods: [
          'bgp.median',
          'ping-slash24.median',
          'merit-nt.median',
          'gtr.sarima',
          'bgp.*',
          'ping-slash24.*',
          'merit-nt.*',
          'gtr.*',
          '*.median',
          '*.sarima',
        ],
      }),
    );
    expect(data.notice).not.toContain('known IODA detection methods');
  });
  it.each([
    [undefined, 'None', 34, 'LT', 827416.0941834522],
    [['gtr.*'], 'gtr.STAR', 31, 'GU', 189542.77286135696],
    [['*.median'], 'STAR.median', 3, 'LT', 827416.0941834522],
  ] as const)(
    'preserves captured default-extension ranking with exclusions %j',
    async (ignoreMethods, suffix, count, code, overall) => {
      const fixture = captures[`issue-15/probe-default-${suffix}` as Capture];
      network(() => fixture);
      const data = parity(
        await runToolContract(summarizeOutages, {
          ...window,
          entityType: 'country',
          limit: 100,
          ...(ignoreMethods && { ignoreMethods: [...ignoreMethods] }),
        }),
      );
      expect(data.summaries).toEqual(fixture);
      expect(data.summaries).toHaveLength(count);
      expect(data.summaries).toHaveProperty('0.entity.code', code);
      expect(data.summaries).toHaveProperty('0.scores.overall', overall);
      expect(calls[0]?.searchParams.get('extendWindow')).toBe('1209600');
    },
  );
  it.each([
    [['gtr.sarima'], 'gtr.sarima', 17],
    [['*.sarima'], 'STAR.sarima', 17],
    [['gtr.*', 'bgp.median'], 'gtr.STAR,bgp.median', 1],
  ] as const)(
    'preserves upstream exact and combined exclusion result %j',
    async (ignoreMethods, suffix, count) => {
      const fixture = captures[`issue-15/probe-grammar-${suffix}` as Capture];
      network(() => fixture);
      const data = parity(
        await runToolContract(summarizeOutages, {
          ...window,
          entityType: 'country',
          extendWindowSeconds: 0,
          limit: 100,
          ignoreMethods: [...ignoreMethods],
        }),
      );
      expect(data.summaries).toEqual(fixture);
      expect(data.summaries).toHaveLength(count);
      expect(calls[0]?.searchParams.get('ignoreMethods')).toBe(ignoreMethods.join(','));
    },
  );
  it.each([findOutages, getAlerts])(
    '%s permits a method-level exclusion leaving no detections',
    async (tool) => {
      network(() => []);
      const data = parity(
        await runToolContract(tool, {
          ...window,
          entityType: 'country',
          source: 'bgp',
          ignoreMethods: ['bgp.median'],
        }),
      );
      expect(data.applied).toMatchObject({ source: 'bgp', ignoreMethods: ['bgp.median'] });
      expect(data.notice).not.toContain('Membership coverage');
      expect(calls).toHaveLength(1);
    },
  );
  it.each(tools)(
    '%s advertises executable item patterns with actionable rejection',
    async (tool) => {
      const properties = z.toJSONSchema(tool.input).properties as Record<
        string,
        { items?: { pattern?: string } }
      >;
      const pattern = properties.ignoreMethods?.items?.pattern;
      expect(pattern).toBeTypeOf('string');
      const regex = new RegExp(pattern ?? '');
      for (const valid of [' GTR.* ', '*.median', 'bgp.future-method_2', 'MERIT-NT.MEDIAN'])
        expect(regex.test(valid)).toBe(true);
      for (const invalid of [
        '*.*',
        '',
        'gtr',
        'gtr.',
        '.median',
        'unknown.*',
        'gtr.*,bgp.median',
        'gtr.*|bgp.median',
        'gtr.me\ndian',
        'gtr.a.b',
      ]) {
        expect(regex.test(invalid)).toBe(false);
        network(() => []);
        const result = await runToolContract(tool, {
          ...window,
          entityType: 'country',
          ignoreMethods: [invalid],
        });
        expect(calls).toHaveLength(0);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
        });
        expect(rendered(result)).toContain('\\<source>.\\<method>');
        expect(calls).toHaveLength(0);
      }
    },
  );
  it.each(tools)(
    '%s sends normalized exclusions before upstream scoring and preserves captures',
    async (tool, endpoint) => {
      for (const [ignoreMethods, suffix, count] of [
        [undefined, 'None', endpoint === 'events' ? 27 : endpoint === 'alerts' ? 50 : 19],
        [
          [' GTR.* ', 'gtr.*'],
          'gtr.STAR',
          endpoint === 'events' ? 25 : endpoint === 'alerts' ? 46 : 17,
        ],
        [[' *.MEDIAN '], 'STAR.median', endpoint === 'events' ? 2 : endpoint === 'alerts' ? 4 : 2],
      ] as const) {
        const fixture = captures[`issue-15/probe-${endpoint}-${suffix}` as Capture];
        network(() => fixture);
        const data = parity(
          await runToolContract(tool, {
            ...window,
            entityType: 'country',
            extendWindowSeconds: 0,
            limit: 100,
            ...(ignoreMethods && { ignoreMethods: [...ignoreMethods] }),
          }),
        );
        expect(calls.at(-1)?.searchParams.get('ignoreMethods')).toBe(
          suffix === 'None' ? null : suffix === 'gtr.STAR' ? 'gtr.*' : '*.median',
        );
        expect(data[endpoint === 'summary' ? 'summaries' : endpoint]).toEqual(fixture);
        expect(fixture).toHaveLength(count);
        if (ignoreMethods)
          expect(data.applied).toMatchObject({
            ignoreMethods: [suffix === 'gtr.STAR' ? 'gtr.*' : '*.median'],
          });
      }
      expect(calls).toHaveLength(3);
    },
  );
  it.each([findOutages, getAlerts])(
    '%s rejects an explicit whole-source conflict before HTTP',
    async (tool) => {
      network(() => []);
      const result = await runToolContract(tool, {
        ...window,
        source: ' BGP ',
        ignoreMethods: [' BGP.* '],
      });
      expect(calls).toHaveLength(0);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_ignore_methods' },
        },
      });
      const entry = tool.errors?.find((item) => item.reason === 'invalid_ignore_methods');
      expect(entry?.recovery).toContain('ignoreMethods');
      expect(result.structuredContent).toMatchObject({
        error: { data: { recovery: { hint: entry?.recovery } } },
      });
      expect(rendered(result)).toContain(entry?.recovery.replaceAll('*', '\\*'));
      expect(calls).toHaveLength(0);
    },
  );
  it.each(tools)(
    '%s keeps exclusions across full, short and past-end pages and omits an empty array upstream',
    async (tool, endpoint) => {
      const row = captures[`issue-15/probe-${endpoint}-None` as Capture][0];
      for (const page of [0, 1, 2, 3]) {
        network(() => (page === 0 ? [row, row] : page === 1 ? [row] : []));
        const data = parity(
          await runToolContract(tool, {
            ...window,
            entityType: 'country',
            extendWindowSeconds: 0,
            limit: 2,
            page,
            ignoreMethods: page === 3 ? [] : [' GTR.* ', 'bgp.MEDIAN', 'gtr.*'],
          }),
        );
        expect(calls.at(-1)?.searchParams.get('ignoreMethods')).toBe(
          page === 3 ? null : 'gtr.*,bgp.median',
        );
        expect(data.applied).toMatchObject({
          ignoreMethods: page === 3 ? [] : ['gtr.*', 'bgp.median'],
          page,
          limit: 2,
        });
        expect(data.pagination).toMatchObject({
          returned: page === 0 ? 2 : page === 1 ? 1 : 0,
          more: page === 0 ? 'possible' : 'no',
        });
      }
      expect(calls).toHaveLength(4);
    },
  );
});

describe('event order', () => {
  const entity = { type: 'asn', code: '7922', name: 'COMCAST-7922' };
  const nested = { entity, time: window.from, datasource: 'bgp', level: 'critical', value: 0 };
  const events = [
    { entity, from: window.from + 500, until: window.until, score: 5, alerts: [nested] },
    { entity, from: window.from + 800, until: window.until, score: 2, alerts: [nested] },
    { entity, from: window.from + 900, until: window.until, score: 5 },
    { entity, from: window.from + 1000, until: window.until, score: 1 },
  ] as const;
  it('advertises a three-value order enum with an optional oldest-first default', () => {
    const schema = z.toJSONSchema(findOutages.input, { io: 'input' });
    expect(schema.properties?.order).toMatchObject({
      enum: ['time_asc', 'time_desc', 'score_desc'],
      default: 'time_asc',
    });
    expect(schema.required).not.toContain('order');
  });
  it.each([
    [undefined, 'time_asc', 'time/asc', events],
    ['time_asc', 'time_asc', 'time/asc', events],
    ['time_desc', 'time_desc', 'time/desc', [events[3], events[2], events[1], events[0]]],
    ['score_desc', 'score_desc', 'score/desc', [events[2], events[0], events[1], events[3]]],
  ] as const)(
    'sends %s before pagination and preserves related recovery',
    async (order, applied, upstream, rows) => {
      network((url) => {
        const limit = Number(url.searchParams.get('limit'));
        const offset = Number(url.searchParams.get('page')) * limit;
        return rows.slice(offset, offset + limit);
      });
      for (const [page, returned] of [
        [0, [rows[0], rows[1]]],
        [1, [rows[2], rows[3]]],
        [2, []],
      ] as const) {
        if (page) await vi.advanceTimersByTimeAsync(2000);
        const data = parity(
          await runToolContract(findOutages, {
            ...window,
            entityType: 'asn',
            relatedToType: 'country',
            relatedToCode: 'US',
            source: 'bgp',
            includeAlerts: true,
            extendWindowSeconds: 0,
            limit: 2,
            page,
            ...(order && { order }),
          }),
        );
        expect(Object.fromEntries(calls.at(-1)?.searchParams ?? [])).toMatchObject({
          orderBy: upstream,
          datasource: 'bgp',
          relatedTo: 'country/US',
          includeAlerts: 'true',
          page: String(page),
          limit: '2',
        });
        expect(data.applied).toMatchObject({ order: applied, page, limit: 2 });
        expect(data.events).toEqual(returned);
        expect(data.pagination).toEqual({
          page,
          limit: 2,
          returned: returned.length,
          more: page < 2 ? 'possible' : 'no',
          ...(page < 2 && { nextPage: page + 1 }),
        });
        expect(data.notice).toContain('Membership coverage is unverified');
        expect(data.notice).toContain(`"order":"${applied}"`);
      }
    },
  );
  it('serves a capped first page of score order without requiring source', async () => {
    network(() => Array.from({ length: 1000 }, () => events[0]));
    const data = parity(
      await runToolContract(findOutages, {
        ...window,
        order: 'score_desc',
        limit: 1001,
      }),
    );
    expect(calls[0]?.searchParams.get('orderBy')).toBe('score/desc');
    expect(calls[0]?.searchParams.get('limit')).toBe('1000');
    expect(calls[0]?.searchParams.has('datasource')).toBe(false);
    expect(data.applied).toMatchObject({ order: 'score_desc', limit: 1000 });
    expect(data.truncated).toEqual({ shown: 1000, cap: 1000 });
    expect(data.notice).toContain('nextPage');
  });
  it('rejects unsupported upstream order syntax during input validation', async () => {
    network(() => []);
    const result = await runToolContract(findOutages, { ...window, order: 'time/desc' } as never);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(rendered(result)).toContain('time_desc');
    expect(calls).toHaveLength(0);
  });
  it('treats blank order "" as omitted time_asc while rejecting whitespace and invalid values (#42)', async () => {
    const ciSplit = batchCaptures['events-ci-2d-split'].slice(0, 20);
    const ciWindow = { from: 1795305600, until: 1795478400 };
    vi.setSystemTime(1795478400000);
    network(() => ciSplit);
    const omitted = parity(
      await runToolContract(findOutages, {
        ...ciWindow,
        entityType: 'country',
        entityCode: 'CI',
      }),
    );
    const omittedQuery = Object.fromEntries(calls[0]?.searchParams ?? []);

    calls.length = 0;
    network(() => ciSplit);
    const blank = parity(
      await runToolContract(findOutages, {
        ...ciWindow,
        entityType: 'country',
        entityCode: 'CI',
        order: '',
      } as never),
    );
    expect(Object.fromEntries(calls[0]?.searchParams ?? [])).toEqual(omittedQuery);
    expect(calls[0]?.searchParams.get('orderBy')).toBe('time/asc');
    expect(blank.events).toEqual(omitted.events);
    expect(blank.applied).toEqual(omitted.applied);
    expect(blank.pagination).toEqual(omitted.pagination);
    expect(blank.applied).toMatchObject({ order: 'time_asc' });

    for (const [raw, canonical, upstream] of [
      ['TIME_DESC', 'time_desc', 'time/desc'],
      [' score_desc ', 'score_desc', 'score/desc'],
    ] as const) {
      calls.length = 0;
      network(() => ciSplit);
      const repaired = parity(
        await runToolContract(findOutages, {
          ...ciWindow,
          entityType: 'country',
          entityCode: 'CI',
          order: raw,
        } as never),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]?.searchParams.get('orderBy')).toBe(upstream);
      expect(repaired.applied).toMatchObject({ order: canonical });
    }

    for (const bad of ['   ', 'bad']) {
      calls.length = 0;
      network(() => ciSplit);
      const rejected = await runToolContract(findOutages, {
        ...ciWindow,
        entityType: 'country',
        entityCode: 'CI',
        order: bad,
      } as never);
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(calls).toHaveLength(0);
    }
  });
});

describe('unverified related membership', () => {
  it.each([
    ['scope', 24, '30567', 23500],
    ['member', 1, '10680', 29020],
  ] as const)(
    'preserves captured %s ranking while qualifying only scoped membership',
    async (kind, count, code, overall) => {
      const fixture = captures[`issue-13/probe-${kind}-summary`];
      network(() => fixture);
      const data = parity(
        await runToolContract(summarizeOutages, {
          ...window,
          entityType: 'asn',
          extendWindowSeconds: 0,
          limit: 100,
          ...(kind === 'scope'
            ? { relatedToType: 'country', relatedToCode: 'US' }
            : { entityCode: '10680' }),
        }),
      );
      expect(data.summaries).toEqual(fixture);
      expect(data.summaries).toHaveLength(count);
      expect(data.summaries).toHaveProperty('0.entity.code', code);
      expect(data.summaries).toHaveProperty('0.scores.overall', overall);
      expect(data.pagination).toMatchObject({ more: 'no' });
      if (kind === 'scope') expect(data.notice).toContain('Membership coverage is unverified');
      else expect(data.notice).toBeUndefined();
      expect(calls).toHaveLength(1);
    },
  );
  describe.each(tools)('%s without exclusions', (tool, endpoint) => {
    it.each([0, 1, 2])('warns on a scoped page with %i rows', async (count) => {
      const row = captures[`issue-15/probe-${endpoint}-None` as Capture][0];
      network(() => Array.from({ length: count }, () => row));
      const data = parity(
        await runToolContract(tool, {
          ...window,
          entityType: 'country',
          relatedToType: 'asn',
          relatedToCode: '123',
          extendWindowSeconds: 0,
          limit: 2,
        }),
      );
      expect(data.notice).toContain('Membership coverage is unverified');
      expect(data.pagination).toMatchObject({ more: count === 2 ? 'possible' : 'no' });
      expect(calls).toHaveLength(1);
    });
  });
  it.each(tools)(
    '%s warns independently of row-page fullness and gives complete recovery',
    async (tool, endpoint) => {
      const row = captures[`issue-15/probe-${endpoint}-None` as Capture][0];
      for (const count of [0, 1, 2]) {
        network(() => Array.from({ length: count }, () => row));
        const data = parity(
          await runToolContract(tool, {
            ...window,
            entityType: 'country',
            relatedToType: 'asn',
            relatedToCode: ' AS123 ',
            extendWindowSeconds: 1234,
            limit: 2,
            ignoreMethods: [' GTR.* '],
            ...(endpoint !== 'summary' && { source: 'bgp' }),
            ...(endpoint === 'events' && { includeAlerts: true }),
          }),
        );
        expect(data.notice).toContain('Membership coverage is unverified');
        expect(data.notice).toContain('ioda_search_entities');
        expect(data.notice).toContain('"relatedToType":"asn","relatedToCode":"123"');
        expect(data.notice).toContain('"page":0,"limit":2');
        expect(data.notice).toContain('"from":1792713600,"until":1792800000');
        expect(data.notice).toContain('"ignoreMethods":["gtr.*"]');
        expect(data.notice).toContain('"extendWindowSeconds":1234');
        if (endpoint !== 'summary') expect(data.notice).toContain('"source":"bgp"');
        if (endpoint === 'events') expect(data.notice).toContain('"includeAlerts":true');
        expect(data.notice).toContain('remove relatedToType and relatedToCode');
        expect(data.notice).toContain('"entityCodes":["<returned code>","<another code>"]');
        expect(data.notice).toContain(
          '500 distinct codes per call, or 20 for windows longer than 28 days',
        );
        expect(data.pagination).toMatchObject({ more: count === 2 ? 'possible' : 'no' });
        expect(calls).toHaveLength(count + 1);
      }
    },
  );
});

describe('status recovery', () => {
  it.each([
    [
      'rate limit',
      JsonRpcErrorCode.RateLimited,
      'upstream_rate_limited',
      'Call ioda_get_status again later, waiting at least the reported retryAfter duration when present; avoid concurrent investigations.',
      { status: 429, retryAfter: '60' },
    ],
    [
      'timeout',
      JsonRpcErrorCode.Timeout,
      'upstream_timeout',
      'Call ioda_get_status with a smaller lookbackHours or retry later after upstream collection timed out.',
      {},
    ],
  ])('reroutes total %s errors', async (scenario, code, reason, hint, extra) => {
    initIodaService({
      fetch: (async (input, { signal } = {}) => {
        calls.push(new URL(String(input)));
        if (scenario === 'timeout') {
          await new Promise<never>((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
      }) as typeof fetch,
    });
    const pending = runToolContract(getStatus, {
      entityType: 'country',
      entityCode: 'CM',
      lookbackHours: 2,
    });
    await vi.advanceTimersByTimeAsync(45_000);
    const result = await pending;
    expect(calls.map((url) => [url.pathname, url.searchParams.get('datasource')])).toEqual([
      ['/v2/outages/events', null],
      ['/v2/outages/alerts', null],
      ['/v2/signals/raw/country/CM', 'bgp'],
      ['/v2/signals/raw/country/CM', 'ping-slash24'],
      ['/v2/signals/raw/country/CM', 'merit-nt'],
    ]);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code, data: { reason, recovery: { hint }, ...extra } },
    });
    expect(rendered(result)).toContain(hint);
    expect(rendered(result)).not.toContain('ioda_find_outages');
    expect(rendered(result)).not.toContain('extendWindowSeconds');
  });
});

describe('coarse aggregate interpretation', () => {
  it('keeps status coverage unknown and exposes compatible limitations on both surfaces', async () => {
    vi.setSystemTime(1792800000000);
    network((url) =>
      url.pathname.includes('/signals/raw/')
        ? url.searchParams.get('datasource') === 'merit-nt'
          ? captures['issue-16/probe-raw-20']
          : [[]]
        : [],
    );
    const pending = runToolContract(getStatus, {
      entityType: 'region',
      entityCode: '1828',
      lookbackHours: 24,
    });
    await vi.advanceTimersByTimeAsync(10000);
    const data = parity(await pending);
    expect(data.signals).toContainEqual(
      expect.objectContaining({
        source: 'merit-nt',
        coverage: 'unknown',
        unit: 'Unique Source IPs',
      }),
    );
    expect(data.limitations).toContain(
      'Coarser aggregate buckets cannot establish current coverage: upstream aggregates underlying samples, so values need not equal an unweighted mean of finer returned buckets and non-null aggregates cannot establish complete finer-resolution coverage. Inspect ioda_get_signals over a narrower window.',
    );
    expect(calls).toHaveLength(5);
  });
  it('preserves the captured weighting difference and finer missing observations', async () => {
    const fine = captures['issue-16/probe-raw-2000'][0]?.[0];
    const coarse = captures['issue-16/probe-raw-20'][0]?.[0];
    if (!fine || !coarse) throw new Error('Missing captured series');
    expect(fine.values.slice(0, 24)).not.toContain(null);
    expect(
      fine.values.slice(0, 24).reduce<number>((sum, value) => sum + Number(value), 0) / 24,
    ).toBe(0.46875);
    expect(coarse.values[0]).toBe(0.46153846153846156);
    expect(fine.values.filter((value) => value === null)).toHaveLength(7);
    expect(coarse.values.filter((value) => value === null)).toHaveLength(0);
    network(() => [[fine, coarse]]);
    const data = parity(
      await runToolContract(getSignals, {
        ...window,
        entityType: 'region',
        entityCode: '1828',
        source: 'merit-nt',
      }),
    );
    expect(data.series).toEqual([fine, coarse]);
    expect(data.notice).toContain('finer-resolution coverage');
    expect(calls).toHaveLength(1);
  });
  it.each([2000, 20])(
    'qualifies only coarse series at maxPoints %i without changing observations',
    async (maxPoints) => {
      const fixture = captures[`issue-16/probe-raw-${maxPoints}` as Capture];
      network(() => fixture);
      const data = parity(
        await runToolContract(getSignals, {
          ...window,
          entityType: 'region',
          entityCode: '1828',
          source: 'merit-nt',
          maxPoints,
        }),
      );
      expect(data.series).toEqual(fixture[0]);
      expect(data.semantics).toMatchObject({ unit: 'Unique Source IPs' });
      if (maxPoints === 20) {
        expect(data.notice).toContain('unweighted mean');
        expect(data.notice).toContain('finer-resolution coverage');
      } else expect(data.notice).toBeUndefined();
      expect(calls).toHaveLength(1);
    },
  );
});

describe('exclusion scan CPU growth', () => {
  function fastest(run: () => unknown) {
    run();
    let fastestUs = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3; attempt++) {
      const start = process.threadCpuUsage();
      for (let pass = 0; pass < 10; pass++) run();
      const used = process.threadCpuUsage(start);
      fastestUs = Math.min(fastestUs, used.user + used.system);
    }
    return fastestUs;
  }
  it.each([
    ['long method', 5000, (n: number) => `gtr.${'a'.repeat(n)}`],
    ['trailing separator', 1250, (n: number) => `gtr.${'a'.repeat(n)}.`],
    ['long line ending in a break', 1250, (n: number) => `gtr.${'a'.repeat(n)}\nx`],
    ['breaks throughout', 1250, (n: number) => `${' \r\n'.repeat(n)}gtr.*`],
  ])('%s stays bounded over 64× input', (_, start, shape) => {
    const properties = z.toJSONSchema(findOutages.input).properties as Record<
      string,
      { items?: { pattern?: string } }
    >;
    const pattern = properties.ignoreMethods?.items?.pattern;
    if (!pattern) throw new Error('Missing exclusion pattern');
    const regex = new RegExp(pattern);
    for (const operation of [
      (input: string) => regex.test(input),
      (input: string) => ignoredMethods([input]),
    ]) {
      const samples: number[] = [];
      for (let size = start; size <= start * 64; size *= 2) {
        const input = shape(size);
        const cpuUs = fastest(() => operation(input));
        expect(cpuUs, `${size}`).toBeLessThan(250000);
        samples.push(cpuUs);
      }
      expect(samples).toHaveLength(7);
      expect((samples[6] ?? 0) / Math.max(samples[0] ?? 0, 1)).toBeLessThan(256);
    }
  });
});

describe('status newest-first limits and open-event notices (#49, #50, #51)', () => {
  const ci24h = { from: 1795305600, until: 1795392000 };
  const ci2d = { from: 1795305600, until: 1795478400 };

  it('collects all 41 CI events newest-first and 81 alerts in 5 status calls (#49)', async () => {
    vi.setSystemTime(ci24h.until * 1000);
    const ciEvents = batchCaptures['events-ci-24h-desc'];
    const ciAlerts = batchCaptures['alerts-ci-24h'];
    network((url) =>
      url.pathname.includes('/signals/raw/')
        ? [[]]
        : url.pathname.endsWith('/events')
          ? ciEvents
          : ciAlerts,
    );
    const pending = runToolContract(getStatus, {
      entityType: 'country',
      entityCode: 'CI',
      lookbackHours: 24,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const data = parity(await pending);
    expect(calls).toHaveLength(5);
    expect(Object.fromEntries(calls[0]?.searchParams ?? [])).toEqual({
      from: String(ci24h.from),
      until: String(ci24h.until),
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
    expect(Object.fromEntries(calls[1]?.searchParams ?? [])).toEqual({
      from: String(ci24h.from),
      until: String(ci24h.until),
      entityType: 'country',
      entityCode: 'CI',
      extendWindow: '0',
      limit: '1600',
      page: '0',
    });
    expect(data.applied).toMatchObject({
      events: {
        limit: 1000,
        page: 0,
        order: 'time_desc',
        includeAlerts: false,
        extendWindowSeconds: 1209600,
        format: 'ioda',
        overall: false,
      },
      alerts: { limit: 1600, page: 0, extendWindowSeconds: 0 },
      signals: { maxPoints: 2000 },
    });
    expect((data.events as { items: unknown[] }).items).toEqual(ciEvents);
    expect((data.alerts as { items: unknown[] }).items).toEqual(ciAlerts);
    expect(data.limitations).not.toEqual(
      expect.arrayContaining([expect.stringContaining('may be incomplete')]),
    );
    expect(data.notice).toBeUndefined();
  });

  it('flags 1 of 43 open CI events with singular grammar and clamped searched-to (#50)', async () => {
    const ciSplit = batchCaptures['events-ci-2d-split'];
    vi.setSystemTime(ci2d.until * 1000);
    network(() => ciSplit);
    const live = parity(
      await runToolContract(findOutages, {
        ...ci2d,
        entityType: 'country',
        entityCode: 'CI',
        limit: 100,
      }),
    );
    expect(calls).toHaveLength(1);
    expect(live.events).toEqual(ciSplit);
    expect(live.notice).toBe(
      '1 of 43 events on this page ends at until (1795478400), the end IODA assigns when no recovery alert is found by 1795478400. Do not report it as recovered; its score counts only up to until.',
    );

    calls.length = 0;
    vi.setSystemTime(1798553867000);
    network(() => ciSplit);
    const historical = parity(
      await runToolContract(findOutages, {
        ...ci2d,
        entityType: 'country',
        entityCode: 'CI',
        limit: 100,
      }),
    );
    expect(historical.notice).toBe(
      '1 of 43 events on this page ends at until (1795478400), the end IODA assigns when no recovery alert is found by 1796688000. Do not report it as recovered; its score counts only up to until.',
    );
  });

  it('flags 5 of 8 merged country events and skips FI recovered past boundary (#50 + #51)', async () => {
    const countries = batchCaptures['events-countries-2d-overall'];
    vi.setSystemTime(1798553867000);
    network(() => countries);
    const data = parity(
      await runToolContract(findOutages, {
        ...ci2d,
        entityType: 'country',
        mergeSources: true,
        order: 'score_desc',
        limit: 8,
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.searchParams.get('overall')).toBe('true');
    expect(calls[0]?.searchParams.get('orderBy')).toBe('score/desc');
    expect(data.applied).toMatchObject({
      mergeSources: true,
      overall: true,
      order: 'score_desc',
      source: 'all',
    });
    expect(data.events).toEqual(countries);
    expect(data.notice).toContain(
      '5 of 8 events on this page end at until (1795478400), the end IODA assigns when no recovery alert is found by 1796688000. Do not report them as recovered; their scores count only up to until.',
    );
    expect(data.notice).toContain('nextPage');
  });

  it('discloses 300-second ceiling snap and singular 1 of 1 grammar on unaligned until and asOf (#50)', async () => {
    const unaligned = 1795478417;
    const snapped = 1795478700;
    const openSnapped = {
      ...batchCaptures['events-ci-2d-split'][42],
      until: snapped,
    };
    const midBucketRecovered = {
      ...batchCaptures['events-ci-2d-split'][42],
      until: unaligned + 83,
    };

    vi.setSystemTime(unaligned * 1000);
    network(() => [openSnapped]);
    const eventsSingle = parity(
      await runToolContract(findOutages, {
        from: ci2d.from,
        until: unaligned,
        entityType: 'country',
        entityCode: 'CI',
        extendWindowSeconds: 0,
      }),
    );
    expect(eventsSingle.notice).toBe(
      '1 of 1 event on this page ends at until (1795478417, snapped to 1795478700), the end IODA assigns when no recovery alert is found by 1795478417. Do not report it as recovered; its score counts only up to until.',
    );

    calls.length = 0;
    network(() => [midBucketRecovered]);
    const eventsRecovered = parity(
      await runToolContract(findOutages, {
        from: ci2d.from,
        until: unaligned,
        entityType: 'country',
        entityCode: 'CI',
        extendWindowSeconds: 0,
      }),
    );
    expect(eventsRecovered.notice).toBeUndefined();

    calls.length = 0;
    network((url) =>
      url.pathname.includes('/signals/raw/')
        ? [[]]
        : url.pathname.endsWith('/events')
          ? [openSnapped]
          : [],
    );
    const statusPending = runToolContract(getStatus, {
      entityType: 'country',
      entityCode: 'CI',
      lookbackHours: 6,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const statusData = parity(await statusPending);
    expect(statusData.notice).toBe(
      '1 of 1 returned event ends at asOf (1795478417, snapped to 1795478700), the end IODA assigns when no recovery alert is recorded by then. Recent observations can be unpublished, so this is not a current-state verdict.',
    );
  });

  it('excludes recovered events under includeAlerts only when every (datasource, method) stream ends normal (#50 + #51)', async () => {
    vi.setSystemTime(ci2d.until * 1000);
    const mergedCapture = batchCaptures['events-ci-2d-overall-alerts'];
    const mergedBothNormal = {
      ...mergedCapture[0],
      until: ci2d.until,
    };
    const mergedOneOpen = {
      ...mergedCapture[0],
      until: ci2d.until,
      alerts: [
        ...(mergedCapture[0]?.alerts?.slice(0, 3) ?? []),
        // ping-slash24 ends critical while merit-nt ended normal
      ],
    };
    const mergedSameSourceDiffMethodOpen = {
      ...mergedCapture[0],
      until: ci2d.until,
      alerts: [
        {
          ...(mergedCapture[0]?.alerts?.[0] ?? {}),
          time: 1795378320,
          level: 'critical',
          datasource: 'gtr',
          method: 'sarima',
        },
        {
          ...(mergedCapture[0]?.alerts?.[0] ?? {}),
          time: 1795478400,
          level: 'normal',
          datasource: 'gtr',
          method: 'sarima',
        },
        {
          ...(mergedCapture[0]?.alerts?.[0] ?? {}),
          time: 1795400000,
          level: 'warning',
          datasource: 'gtr',
          method: 'median',
        },
      ],
    };
    const outOfOrderNormalLatest = {
      ...mergedCapture[1],
      until: ci2d.until,
      alerts: [
        { ...(mergedCapture[1]?.alerts?.[0] ?? {}), time: 1795478400, level: 'normal' },
        { ...(mergedCapture[1]?.alerts?.[0] ?? {}), time: 1795465260, level: 'critical' },
      ],
    };
    const emptyAlertsArray = {
      ...mergedCapture[1],
      until: ci2d.until,
      alerts: [],
    };
    // Real capture row 1 has 1 critical alert and ends at 1795478400; rows 2..19 end earlier.
    network(() => mergedCapture);
    const realCapture = parity(
      await runToolContract(findOutages, {
        ...ci2d,
        entityType: 'country',
        entityCode: 'CI',
        mergeSources: true,
        includeAlerts: true,
        order: 'score_desc',
      }),
    );
    expect(realCapture.notice).toContain(
      '1 of 20 events on this page ends at until (1795478400), the end IODA assigns when no recovery alert is found by 1795478400. Do not report it as recovered; its score counts only up to until.',
    );

    // Recovered multi-stream + recovered out-of-order single-stream: 0 open -> no notice.
    calls.length = 0;
    network(() => [mergedBothNormal, outOfOrderNormalLatest]);
    const allRecovered = parity(
      await runToolContract(findOutages, {
        ...ci2d,
        entityType: 'country',
        entityCode: 'CI',
        mergeSources: true,
        includeAlerts: true,
      }),
    );
    expect(allRecovered.notice).toBeUndefined();

    // Mixed: mergedBothNormal (excluded), mergedOneOpen (counted), mergedSameSourceDiffMethodOpen (counted), emptyAlertsArray (counted) = 3 of 4.
    calls.length = 0;
    network(() => [
      mergedBothNormal,
      mergedOneOpen,
      mergedSameSourceDiffMethodOpen,
      emptyAlertsArray,
    ]);
    const mixed = parity(
      await runToolContract(findOutages, {
        ...ci2d,
        entityType: 'country',
        entityCode: 'CI',
        mergeSources: true,
        includeAlerts: true,
      }),
    );
    expect(mixed.notice).toBe(
      '3 of 4 events on this page end at until (1795478400), the end IODA assigns when no recovery alert is found by 1795478400. Do not report them as recovered; their scores count only up to until.',
    );

    // Edge cases on openEventsNotice: flapping, equal timestamps, null method, untrusted datasource key, empty list.
    const entity = { code: 'CI', name: 'Cote D Ivoire', type: 'country' };
    const mkAlert = (datasource: string, method: string | null, time: number, level: string) => ({
      entity,
      datasource,
      method,
      time,
      level,
    });
    expect(
      openEventsNotice([], {
        kind: 'events',
        until: ci2d.until,
        extendWindowSeconds: 0,
        now: ci2d.until * 1000,
      }),
    ).toBeUndefined();
    // Flapping stream (critical -> normal -> critical) stays counted.
    expect(
      openEventsNotice(
        [
          {
            entity,
            from: ci2d.from,
            until: ci2d.until,
            score: 10,
            alerts: [
              mkAlert('bgp', 'median', 1795400000, 'critical'),
              mkAlert('bgp', 'median', 1795410000, 'normal'),
              mkAlert('bgp', 'median', 1795420000, 'critical'),
            ],
          },
        ],
        { kind: 'events', until: ci2d.until, extendWindowSeconds: 0, now: ci2d.until * 1000 },
      ),
    ).toContain('1 of 1 event on this page ends');
    // Same-timestamp tie breaks to later alert; prototype-like datasource keys stay isolated in Map.
    expect(
      openEventsNotice(
        [
          {
            entity,
            from: ci2d.from,
            until: ci2d.until,
            score: 10,
            alerts: [
              mkAlert('__proto__', null, 1795478400, 'critical'),
              mkAlert('__proto__', null, 1795478400, 'normal'),
              mkAlert('constructor', null, 1795478400, 'normal'),
            ],
          },
        ],
        { kind: 'events', until: ci2d.until, extendWindowSeconds: 0, now: ci2d.until * 1000 },
      ),
    ).toBeUndefined();
    expect(
      openEventsNotice(
        [
          {
            entity,
            from: ci2d.from,
            until: ci2d.until,
            score: 10,
            alerts: [
              mkAlert('bgp', null, 1795478400, 'normal'),
              mkAlert('bgp', null, 1795478400, 'critical'),
            ],
          },
        ],
        { kind: 'events', until: ci2d.until, extendWindowSeconds: 0, now: ci2d.until * 1000 },
      ),
    ).toContain('1 of 1 event on this page ends');
    // Literal unaligned boundary match without snapped rows omits "snapped to".
    expect(
      openEventsNotice([{ entity, from: ci2d.from, until: 1795478417, score: 10 }], {
        kind: 'status',
        asOf: 1795478417,
      }),
    ).toBe(
      '1 of 1 returned event ends at asOf (1795478417), the end IODA assigns when no recovery alert is recorded by then. Recent observations can be unpublished, so this is not a current-state verdict.',
    );
  });

  it('composes status open-event notice with lookback clamp and partial failure, and omits it when events fail (#49 + #50)', async () => {
    vi.setSystemTime(ci2d.until * 1000);
    const openRow = batchCaptures['events-ci-2d-split'][42];
    const closedRow = batchCaptures['events-ci-2d-split'][40];
    disposeIodaService();
    initIodaService({
      fetch: (async (input) => {
        const url = new URL(String(input));
        calls.push(url);
        if (url.searchParams.get('datasource') === 'bgp') return new Response('', { status: 422 });
        return Response.json({
          error: null,
          data: url.pathname.includes('/signals/raw/')
            ? [[]]
            : url.pathname.endsWith('/events')
              ? [openRow, closedRow]
              : [],
        });
      }) as typeof fetch,
    });
    const pending = runToolContract(getStatus, {
      entityType: 'country',
      entityCode: 'CI',
      lookbackHours: 25,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const data = parity(await pending);
    expect(data.notice).toBe(
      `lookbackHours 25 exceeds the cap of 24; served 24. For the uncovered earlier window, call ioda_find_outages, ioda_get_alerts, or ioda_get_signals (once per source) with the same entityType and entityCode, from ${ci2d.until - 90000} and until ${ci2d.until - 86400}. Evidence is incomplete. Follow each failed component recovery with its standalone tool; missing evidence does not establish healthy connectivity. 1 of 2 returned events ends at asOf (${ci2d.until}), the end IODA assigns when no recovery alert is recorded by then. Recent observations can be unpublished, so this is not a current-state verdict.`,
    );

    calls.length = 0;
    disposeIodaService();
    initIodaService({
      fetch: (async (input) => {
        const url = new URL(String(input));
        calls.push(url);
        if (url.pathname.endsWith('/events')) return new Response('', { status: 422 });
        return Response.json({
          error: null,
          data: url.pathname.includes('/signals/raw/') ? [[]] : [],
        });
      }) as typeof fetch,
    });
    const failedEvents = runToolContract(getStatus, {
      entityType: 'country',
      entityCode: 'CI',
      lookbackHours: 6,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const failedData = parity(await failedEvents);
    expect(failedData.notice).toBe(
      'Evidence is incomplete. Follow each failed component recovery with its standalone tool; missing evidence does not establish healthy connectivity.',
    );
    expect(failedData.notice).not.toContain('returned event');
  });

  it('rejects mergeSources true with nonblank source before HTTP and accepts blank source (#51)', async () => {
    vi.setSystemTime(ci2d.until * 1000);
    for (const source of ['bgp', ' MERIT-NT ']) {
      calls.length = 0;
      network(() => []);
      const result = await runToolContract(findOutages, {
        ...ci2d,
        entityType: 'country',
        entityCode: 'CI',
        mergeSources: true,
        source,
      });
      expect(calls).toHaveLength(0);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'conflicting_merge_source',
            recovery: { hint: expect.stringContaining('ignoreMethods') },
          },
        },
      });
      expect(rendered(result)).toContain('conflicting_merge_source');
      expect(rendered(result)).toContain('mergeSources false');
    }

    for (const source of ['', '   ']) {
      calls.length = 0;
      network(() => batchCaptures['events-countries-2d-overall'].slice(0, 1));
      const data = parity(
        await runToolContract(findOutages, {
          ...ci2d,
          entityType: 'country',
          entityCode: 'CI',
          mergeSources: true,
          source,
        }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]?.searchParams.get('overall')).toBe('true');
      expect(calls[0]?.searchParams.has('datasource')).toBe(false);
      expect(data.applied).toMatchObject({
        source: 'all',
        mergeSources: true,
        overall: true,
      });
    }
  });

  it('propagates mergeSources (never overall) in relatedMembershipNotice and supports ignoreMethods + entityCodes (#51)', async () => {
    vi.setSystemTime(ci2d.until * 1000);
    const countries = batchCaptures['events-countries-2d-overall'].slice(0, 2);
    network(() => countries);
    const scoped = parity(
      await runToolContract(findOutages, {
        ...ci2d,
        entityType: 'region',
        relatedToType: 'country',
        relatedToCode: 'CI',
        mergeSources: true,
        order: 'score_desc',
        ignoreMethods: ['gtr.*'],
        limit: 10,
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.searchParams.get('overall')).toBe('true');
    expect(calls[0]?.searchParams.get('ignoreMethods')).toBe('gtr.*');
    expect(scoped.notice).toContain('Membership coverage is unverified');
    expect(scoped.notice).toContain('"mergeSources":true');
    expect(scoped.notice).not.toContain('"overall"');

    calls.length = 0;
    network(() => countries);
    const selected = parity(
      await runToolContract(findOutages, {
        ...ci2d,
        entityType: 'country',
        entityCodes: ['ci', 'fi'],
        mergeSources: true,
        order: 'score_desc',
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.searchParams.get('overall')).toBe('true');
    expect(calls[0]?.searchParams.get('entityCode')).toBe('CI,FI');
    expect(selected.applied).toMatchObject({
      entityCodes: ['CI', 'FI'],
      mergeSources: true,
      overall: true,
    });
  });

  it('documents mergeSources across find_outages and summarize_outages (#51)', () => {
    const schema = z.toJSONSchema(findOutages.input, { io: 'input' });
    expect(schema.properties?.mergeSources).toMatchObject({
      type: 'boolean',
      default: false,
    });
    expect(schema.required).not.toContain('mergeSources');
    expect(findOutages.description).toContain('mergeSources');
    expect(findOutages.description).toContain('overall');
    expect(findOutages.description).toContain('merit-nt');
    expect(findOutages.description).toContain('includeAlerts');
    expect(summarizeOutages.description).toContain('mergeSources');
  });
});
