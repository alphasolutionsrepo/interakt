// src/features/ai-service/ai-service.tracing.telemetry-off.test.ts

/**
 * With an experience's telemetry Off, the model call made for it (a search summary's
 * streamed answer) records no span. Runs the real OTel SDK with the content policy and
 * the real Postgres span exporter, as telemetry.init wires them; only the insert is
 * captured. The summary stream hands its experience id to the model call exactly as
 * traceStreamChat is called here.
 */

import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = { operationName: string; parentSpanId: string | null; experienceId?: string };
const rows = vi.hoisted(() => [] as Row[]);
vi.mock('@/db/index', () => ({
  analyticsDB: { insert: () => ({ values: async (values: Row[]) => { rows.push(...values); } }) },
}));

import { ContentPolicyProcessor } from '@/features/telemetry/content-policy';
import { PostgresSpanExporter } from '@/features/telemetry/postgres-span-exporter';
import {
  clearAllTelemetryOverrides,
  initializeTelemetryConfig,
  setExperienceTelemetryOverride,
} from '@/features/telemetry/telemetry.config';

import { traceChat, traceStreamChat } from './ai-service.tracing';

const provider = new BasicTracerProvider({
  spanProcessors: [new ContentPolicyProcessor(), new BatchSpanProcessor(new PostgresSpanExporter())],
});
const config = { providerKey: 'ollama', modelKey: 'm' } as never;

async function* answer() {
  yield { content: 'hi', done: false };
  yield { content: '', done: true, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
}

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
beforeEach(() => {
  rows.length = 0;
});

describe('a streamed model call for an experience whose telemetry is Off', () => {
  it('records no span', async () => {
    for await (const _ of traceStreamChat(config, { messageCount: 2, hasTools: false, experienceId: 'exp-off' }, () => answer())) { /* drain */ }
    await provider.forceFlush();
    expect(rows.map((r) => r.operationName)).toEqual([]);
  });

  it('control: the non-streaming model call for the same experience records no span', async () => {
    await traceChat(config, { messageCount: 2, hasTools: false, experienceId: 'exp-off' }, async () => 'ok');
    await provider.forceFlush();
    expect(rows.map((r) => r.operationName)).toEqual([]);
  });

  it('control: at metadata the streamed call records its span', async () => {
    for await (const _ of traceStreamChat(config, { messageCount: 2, hasTools: false, experienceId: 'exp-metadata' }, () => answer())) { /* drain */ }
    await provider.forceFlush();
    expect(rows.map((r) => r.operationName)).toEqual(['ai.stream_chat']);
  });
});
