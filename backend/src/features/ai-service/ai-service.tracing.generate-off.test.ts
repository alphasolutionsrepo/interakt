// src/features/ai-service/ai-service.tracing.generate-off.test.ts

/**
 * Text generation and embeddings made for an experience whose telemetry is Off record no
 * span either (the same as chat calls); with telemetry on they do.
 */

import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = { operationName: string };
const rows = vi.hoisted(() => [] as Row[]);
vi.mock('@/db/index', () => ({
  analyticsDB: { insert: () => ({ values: async (values: Row[]) => { rows.push(...values); } }) },
}));

import { ContentPolicyProcessor } from '@/features/telemetry/content-policy';
import { PostgresSpanExporter } from '@/features/telemetry/postgres-span-exporter';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';

import { traceGenerateEmbeddings, traceGenerateText } from './ai-service.tracing';

const provider = new BasicTracerProvider({ spanProcessors: [new ContentPolicyProcessor(), new BatchSpanProcessor(new PostgresSpanExporter())] });
const config = { providerKey: 'ollama', modelKey: 'm' } as never;

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-off', 'off');
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  trace.setGlobalTracerProvider(provider);
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
  trace.disable();
});
beforeEach(() => { rows.length = 0; });

const names = async () => { await provider.forceFlush(); return rows.map((r) => r.operationName); };

describe('generate text and embeddings', () => {
  it('record no span for an experience with telemetry Off', async () => {
    await traceGenerateText(config, async () => 'ok', { experienceId: 'exp-off' });
    await traceGenerateEmbeddings(config, async () => [[1]], { feature: 'search_query', experienceId: 'exp-off' });
    expect(await names()).toEqual([]);
  });

  it('record their span at metadata telemetry', async () => {
    await traceGenerateText(config, async () => 'ok', { experienceId: 'exp-metadata' });
    await traceGenerateEmbeddings(config, async () => [[1]], { experienceId: 'exp-metadata' });
    expect((await names()).sort()).toEqual(['ai.generate_embeddings', 'ai.generate_text']);
  });
});
