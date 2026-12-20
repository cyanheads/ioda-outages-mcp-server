/**
 * @fileoverview Bounded fixed-origin HTTP exchanges and shared IODA pacing.
 * @module services/ioda/api-client
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createPacer, httpStatusToErrorCode, withRetry } from '@cyanheads/mcp-ts-core/utils';
import {
  cancelledError,
  type IodaReason,
  type IodaTool,
  iodaError,
  transportCause,
} from './errors.js';
import type { Provenance } from './schemas.js';
import type { IodaDependencies, RequestBudget } from './types.js';

const ORIGIN = 'https://api.ioda.inetintel.cc.gatech.edu/v2';
/**
 * A memory guard, not a page budget: the heaviest page the caps request (1,000 asn events with
 * nested alerts over 31 days) measured about 0.9 MB, so a larger body is malformed output.
 */
const BODY_BYTES = 4 * 1024 * 1024;
/** Classified HTTP failures; any other non-2xx status is upstream_unavailable. */
const HTTP_REASONS: Partial<Record<number, IodaReason>> = {
  400: 'upstream_bad_request',
  401: 'upstream_unauthorized',
  403: 'upstream_forbidden',
  404: 'entity_not_found',
  408: 'upstream_timeout',
  422: 'upstream_unprocessable',
  429: 'upstream_rate_limited',
  504: 'upstream_timeout',
};
const EnvelopeSchema = z.object({
  error: z.json().optional(),
  data: z.json(),
  metadata: z
    .object({ requestTime: z.json().optional(), responseTime: z.json().optional() })
    .optional(),
  copyright: z.json().optional(),
});
const BadRequestSchema = z.object({ error: z.string().trim().min(1) });

/** Owns one shared queue and the full exchange/parse retry boundary. */
export class IodaApiClient {
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly pacer = createPacer({
    name: 'ioda',
    maxConcurrent: 1,
    minStartGapMs: 2000,
    maxQueueDepth: 20,
  });

  constructor(dependencies: IodaDependencies = {}) {
    this.fetch = dependencies.fetch ?? globalThis.fetch;
    this.now = dependencies.now ?? Date.now;
  }

  /** Release queued work and the shared pacer's timer at shutdown. */
  dispose(): void {
    this.pacer.dispose();
  }

  async request<T>(
    path: string,
    query: Record<string, string | number | boolean | undefined>,
    schema: z.ZodType<T>,
    tool: IodaTool,
    ctx: Context,
    budget: RequestBudget,
  ): Promise<{ data: T; provenance: Provenance }> {
    const { signal } = ctx;
    const collectionDeadline = budget.deadline - 1000;
    const remaining = collectionDeadline - this.now();
    if (signal.aborted) throw cancelledError(tool);
    if (remaining <= 0)
      throw iodaError(
        JsonRpcErrorCode.Timeout,
        'upstream_timeout',
        'IODA collection deadline expired.',
        tool,
      );
    const url = new URL(`${ORIGIN}${path}`);
    // Signals carry their entity type in the path instead of the query.
    const typed = query.entityType !== undefined || tool === 'ioda_get_signals';
    const exchangeMs = typed && !budget.statusComponent ? 30_000 : 10_000;
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) url.searchParams.set(key, String(value));
    try {
      return await withRetry(
        ({ signal: retrySignal }) =>
          this.pacer.run(
            () =>
              this.attempt(url, path, schema, tool, retrySignal, collectionDeadline, exchangeMs),
            { signal: retrySignal },
          ),
        {
          signal,
          deadlineMs: remaining,
          maxRetries: 1,
          baseDelayMs: 2000,
          jitter: 0,
          operation: 'IodaRequest',
          context: ctx,
          isTransient: (error) =>
            error instanceof McpError &&
            (error.code === JsonRpcErrorCode.ServiceUnavailable || error.data?.status === 504),
        },
      );
    } catch (error) {
      if (signal.aborted) throw cancelledError(tool);
      if (error instanceof McpError) {
        if (error.data?.reason === 'pacer_shed')
          throw iodaError(
            JsonRpcErrorCode.RateLimited,
            'upstream_queue_full',
            'IODA upstream request queue is full.',
            tool,
          );
        if (error.code === JsonRpcErrorCode.Timeout)
          throw iodaError(
            JsonRpcErrorCode.Timeout,
            'upstream_timeout',
            'IODA collection timed out.',
            tool,
          );
        throw error;
      }
      throw iodaError(
        JsonRpcErrorCode.ServiceUnavailable,
        'upstream_unavailable',
        'IODA network request failed.',
        tool,
      );
    }
  }

  private async attempt<T>(
    url: URL,
    path: string,
    schema: z.ZodType<T>,
    tool: IodaTool,
    signal: AbortSignal,
    deadline: number,
    exchangeMs: number,
  ): Promise<{ data: T; provenance: Provenance }> {
    if (signal.aborted || this.now() >= deadline) {
      throw iodaError(
        JsonRpcErrorCode.Timeout,
        'upstream_timeout',
        'IODA collection deadline expired before dispatch.',
        tool,
      );
    }
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      Math.max(0, Math.min(exchangeMs, deadline - this.now())),
    );
    const combined = AbortSignal.any([signal, controller.signal]);
    let onAbort: (() => void) | undefined;
    try {
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () =>
          reject(
            iodaError(
              JsonRpcErrorCode.Timeout,
              'upstream_timeout',
              'IODA exchange timed out or was cancelled.',
              tool,
            ),
          );
        if (combined.aborted) onAbort();
        else combined.addEventListener('abort', onAbort, { once: true });
      });
      return await Promise.race([this.exchange(url, path, schema, tool, combined), aborted]);
    } finally {
      clearTimeout(timeout);
      if (onAbort) combined.removeEventListener('abort', onAbort);
    }
  }

  private async exchange<T>(
    url: URL,
    path: string,
    schema: z.ZodType<T>,
    tool: IodaTool,
    signal: AbortSignal,
  ): Promise<{ data: T; provenance: Provenance }> {
    let response: Response;
    try {
      response = await this.fetch(url, {
        signal,
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          'User-Agent':
            'ioda-outages-mcp-server (+https://github.com/cyanheads/ioda-outages-mcp-server)',
        },
      });
    } catch (error) {
      throw iodaError(
        JsonRpcErrorCode.ServiceUnavailable,
        'upstream_unavailable',
        'IODA network request failed.',
        tool,
        { cause: transportCause(error) },
      );
    }
    if (!response.ok) {
      const status = response.status;
      const detail = status === 400 ? await badRequestDetail(response, signal, tool) : undefined;
      if (status !== 400) void response.body?.cancel().catch(() => {});
      const retryAfter = response.headers.get('retry-after');
      throw iodaError(
        httpStatusToErrorCode(status) ?? JsonRpcErrorCode.ServiceUnavailable,
        HTTP_REASONS[status] ?? 'upstream_unavailable',
        detail ? `IODA returned HTTP 400. ${detail}` : `IODA returned HTTP ${status}.`,
        tool,
        { status, ...(retryAfter !== null && { retryAfter }) },
      );
    }
    let text: string;
    try {
      text = await readBoundedBody(response, signal, tool);
    } catch (error) {
      if (error instanceof McpError) throw error;
      throw iodaError(
        JsonRpcErrorCode.ServiceUnavailable,
        'upstream_unavailable',
        'IODA response stream failed.',
        tool,
        { cause: transportCause(error) },
      );
    }
    if (/^\s*<(?:!doctype\s+html|html[\s>])/i.test(text))
      throw iodaError(
        JsonRpcErrorCode.ServiceUnavailable,
        'upstream_unavailable',
        'IODA returned an HTML service error.',
        tool,
      );
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw iodaError(
        JsonRpcErrorCode.SerializationError,
        'upstream_schema',
        'IODA returned invalid JSON.',
        tool,
      );
    }
    const envelope = EnvelopeSchema.safeParse(raw);
    if (!envelope.success)
      throw iodaError(
        JsonRpcErrorCode.SerializationError,
        'upstream_schema',
        'IODA returned an invalid response envelope.',
        tool,
      );
    if (envelope.data.error != null && envelope.data.error !== '')
      throw iodaError(
        JsonRpcErrorCode.InvalidParams,
        'upstream_bad_request',
        'IODA rejected the request in its response envelope.',
        tool,
      );
    const parsed = schema.safeParse(envelope.data.data);
    if (!parsed.success)
      throw iodaError(
        JsonRpcErrorCode.SerializationError,
        'upstream_schema',
        'IODA response records did not match the expected schema.',
        tool,
      );
    const metadata = envelope.data.metadata;
    return {
      data: parsed.data,
      provenance: {
        endpoint: `${ORIGIN}${path}`,
        fetchedAt: new Date(this.now()).toISOString(),
        ...(metadata?.requestTime !== undefined && { requestTime: metadata.requestTime }),
        ...(metadata?.responseTime !== undefined && { responseTime: metadata.responseTime }),
        ...(envelope.data.copyright !== undefined && { copyright: envelope.data.copyright }),
      },
    };
  }
}

/** Only the provider's reason is public. Keep the status alone on unreadable or sensitive replies. */
async function badRequestDetail(
  response: Response,
  signal: AbortSignal,
  tool: IodaTool,
): Promise<string | undefined> {
  let body: unknown;
  try {
    const text = await readBoundedBody(response, signal, tool);
    body = JSON.parse(text);
  } catch (error) {
    if (signal.aborted) throw error;
    return;
  }
  const detail = BadRequestSchema.safeParse(body).data?.error;
  if (detail?.startsWith('cannot find corresponding metadata entity'))
    throw iodaError(
      JsonRpcErrorCode.NotFound,
      'entity_not_found',
      'IODA has no metadata entity for this entityType and entityCode.',
      tool,
      { status: response.status },
    );
  if (
    !detail ||
    /@|authorization|bearer\s|basic\s|password|cookie|secret|token|(?:api|access)[-_ ]?key|\bkey\s*=|[?&][^?&=\s]+=/i.test(
      detail,
    )
  )
    return;
  return detail;
}
async function readBoundedBody(
  response: Response,
  signal: AbortSignal,
  tool: IodaTool,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  let size = 0;
  let text = '';
  const decoder = new TextDecoder();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      if (signal.aborted)
        throw iodaError(
          JsonRpcErrorCode.Timeout,
          'upstream_timeout',
          'IODA body collection timed out or was cancelled.',
          tool,
        );
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_BYTES) {
        cancel();
        // Not transient to withRetry, so the oversized fetch is never repeated.
        throw iodaError(
          JsonRpcErrorCode.SerializationError,
          'upstream_schema',
          'IODA returned a response body over 4 MiB.',
          tool,
        );
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
