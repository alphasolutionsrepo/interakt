// src/features/telemetry/postgres-span-exporter.ts

/**
 * Custom OpenTelemetry SpanExporter that writes to PostgreSQL.
 *
 * Called by BatchSpanProcessor with batches of completed spans.
 * Uses dynamic import for DB to handle Next.js module isolation.
 * Filters out Next.js internal spans — only exports application spans.
 * Failures are logged but never crash the application.
 */

import { ROOT_CONTEXT, context } from '@opentelemetry/api';
import type { SpanExporter, ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { ExportResult } from '@opentelemetry/core';
import { ExportResultCode, suppressTracing } from '@opentelemetry/core';
import { createLogger } from '@/shared/logger/logger';
import { ATTR, CONTENT_ATTRIBUTES, CONTENT_EVENTS } from './attribute-keys';
import { storableFailureText, storableSpanData } from './content-policy';
import { scrubCredentials } from '@/shared/errors/error-detail';

const logger = createLogger('postgres-span-exporter');

const SPAN_KINDS = ['INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER'] as const;
const STATUS_CODES = ['UNSET', 'OK', 'ERROR'] as const;

/**
 * Next.js internal span detection.
 * When we register a global TracerProvider, Next.js's own OTel instrumentation
 * sends its internal spans through our exporter. We filter these out.
 */
const NEXTJS_SPAN_PREFIXES = [
  'next.',
  'BaseServer.',
  'NextServer.',
  'NextNodeServer.',
  'AppRender.',
  'ResolveMetadata.',
  'StartServer.',
  'Render.',
];

// Our application spans always use one of these name prefixes
const APP_SPAN_PREFIXES = ['chat.', 'ai.', 'search.', 'tool.', 'pipeline.'];

function isApplicationSpan(span: ReadableSpan): boolean {
  for (const prefix of APP_SPAN_PREFIXES) {
    if (span.name.startsWith(prefix)) return true;
  }
  // Also accept any span that carries alpha.* attributes. The content-policy mark is
  // on every span, so it doesn't count (library spans like Elasticsearch's stay out).
  const attrs = span.attributes as Record<string, unknown>;
  return Object.keys(attrs).some((k) => k.startsWith('alpha.') && k !== ATTR.CONTENT_RECORDED);
}

function isNextJsInternalSpan(span: ReadableSpan): boolean {
  const attrs = span.attributes as Record<string, unknown>;
  if (attrs['next.span_type'] || attrs['next.span_name']) return true;
  for (const prefix of NEXTJS_SPAN_PREFIXES) {
    if (span.name.startsWith(prefix)) return true;
  }
  // Drop any span that isn't a recognised application span (e.g. raw HTTP verb spans
  // like "GET"/"POST" emitted by @opentelemetry/instrumentation-http)
  return !isApplicationSpan(span);
}

export class PostgresSpanExporter implements SpanExporter {
  private _isShutdown = false;

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    if (this._isShutdown || spans.length === 0) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }

    // Filter out Next.js internal spans — only export application spans
    const appSpans = spans.filter((s) => !isNextJsInternalSpan(s));
    if (appSpans.length === 0) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }

    // OpenTelemetry's batch timer runs export in the span that ended first; the batch
    // holds many requests' spans, so its log lines belong to none of them. Tracing stays
    // suppressed, as OpenTelemetry has it, so the exporter's own writes are never traced
    context.with(suppressTracing(ROOT_CONTEXT), () => this.writeSpans(appSpans))
      .then(() => resultCallback({ code: ExportResultCode.SUCCESS }))
      .catch((error) => {
        const rootCause = (error as { cause?: Error }).cause;
        logger.error('Failed to export spans', error as Error, {
          count: appSpans.length,
          pgError: rootCause?.message ?? (error as Error).message,
        });
        resultCallback({ code: ExportResultCode.FAILED });
      });
  }

  async shutdown(): Promise<void> {
    this._isShutdown = true;
  }

  async forceFlush(): Promise<void> {
    // No internal buffering — BatchSpanProcessor handles batching
  }

  // ==========================================================================
  // PRIVATE
  // ==========================================================================

  private async writeSpans(spans: ReadableSpan[]): Promise<void> {
    // Analytics off: no traces are recorded (if the switches can't be read, they are, unless the
    // deployment setting turns Analytics off)
    try {
      const { isAreaOn } = await import('@/features/feature-switches/feature-switches.service');
      if (!(await isAreaOn('analytics'))) return;
    } catch {
      // Keep recording
    }
    const { analyticsDB } = await import('@/db/index');
    if (!analyticsDB) {
      logger.warn('Analytics DB not configured, dropping spans', { count: spans.length });
      return;
    }

    const { otelSpans } = await import('@/db/analytics-schema/otel-spans.schema');

    const rows = spans.map((span) => this.spanToRow(span)) as (typeof otelSpans.$inferInsert)[];

    await analyticsDB.insert(otelSpans).values(rows);

    logger.debug('Exported spans to PostgreSQL', { count: spans.length });
  }

  private spanToRow(span: ReadableSpan): Record<string, unknown> {
    // Below 'full' telemetry, content is dropped here, where every span is written
    const stored = storableSpanData(span.attributes as Record<string, unknown>, span.events);
    // ...and so are the visitor's words in its failure text, which the span's own content names
    const failure = storableFailureText(span.attributes as Record<string, unknown>, span.status.message, stored.events);
    const events = failure.events;
    const attrs = failure.redacted ? { ...stored.attributes, [ATTR.CONTENT_REDACTED]: true } : stored.attributes;
    const startMs = hrTimeToMs(span.startTime);
    const endMs = hrTimeToMs(span.endTime);

    return {
      traceId: span.spanContext().traceId,
      spanId: span.spanContext().spanId,
      parentSpanId: span.parentSpanContext?.spanId || null,
      operationName: span.name,
      serviceName: (span.resource.attributes['service.name'] as string) ?? 'alpha-search',
      spanKind: SPAN_KINDS[span.kind] ?? 'INTERNAL',
      startTime: new Date(startMs),
      endTime: new Date(endMs),
      durationMs: Math.round(endMs - startMs),
      statusCode: STATUS_CODES[span.status.code] ?? 'UNSET',
      statusMessage: failure.statusMessage ? scrubCredentials(failure.statusMessage) : null,

      // Denormalized fields — use undefined for missing values so Drizzle
      // omits them from the INSERT (avoids passing empty string to uuid columns)
      experienceId: (attrs[ATTR.EXPERIENCE_ID] as string) || undefined,
      experienceType: (attrs[ATTR.EXPERIENCE_TYPE] as string) || undefined,
      pipelineType: (attrs[ATTR.PIPELINE_TYPE] as string) || undefined,
      requestId: (attrs[ATTR.REQUEST_ID] as string) || undefined,
      sessionId: (attrs[ATTR.SESSION_ID] as string) || undefined,

      // Full payloads
      attributes: scrubbed(attrs),
      events: events.map((e) => ({
        name: e.name,
        timestamp: new Date(hrTimeToMs(e.time)).toISOString(),
        attributes: CONTENT_EVENTS.has(e.name) ? (e.attributes ?? {}) : scrubbed((e.attributes as Record<string, unknown>) ?? {}),
      })),
    };
  }
}

function hrTimeToMs(hrTime: [number, number]): number {
  return hrTime[0] * 1000 + hrTime[1] / 1_000_000;
}

/**
 * Attributes with credentials scrubbed from their text, as the logs and the analytics
 * events are: an error's message or stack (exception events) can carry a connection URL
 * with its password, or a key in a query string. A visitor's own words (content) are kept
 * as written: "Basic 12-pack" is a search, not a credential.
 */
// Content attributes that hold a failure's text, which is scrubbed like any error's
const ERROR_TEXT = /\.error$|\.retry_log$/;

function scrubbed(attributes: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(attributes).map(([key, value]) => [
    key,
    CONTENT_ATTRIBUTES.has(key) && !ERROR_TEXT.test(key) ? value
      : typeof value === 'string' ? scrubCredentials(value)
      : Array.isArray(value) ? value.map((v) => (typeof v === 'string' ? scrubCredentials(v) : v))
      : value,
  ]));
}
