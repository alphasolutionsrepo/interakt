// src/features/tools/executors/data-source/search.external-source.connector-logs.test.ts

/**
 * A chat tool's external search runs the connector with the tool's filter values in scope, so
 * the connector's own log lines (a retried filter quotes its value in the engine's error text)
 * are redacted below Full telemetry, whatever the visitor wrote in the chat message.
 * The logger here applies the real log redaction before keeping a line.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { redactLogRecord } from '@/features/telemetry/log-content';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

const logs = vi.hoisted(() => [] as LogLine[]);
// Set below, once log-content is loaded: importing it inside the factory would wait on this very mock
const redactor = vi.hoisted(() => ({ run: undefined as undefined | ((m: string, c?: Record<string, unknown>) => { message: string; context?: Record<string, unknown> }) }));
vi.mock('@/shared/logger/logger', () => {
  const createLogger = (service: string) => ({
    warn: (rawMessage: string, rawContext: Record<string, unknown> = {}) => {
      const { message, context } = redactor.run?.(rawMessage, rawContext) ?? { message: rawMessage, context: rawContext };
      logs.push({ level: 'warn', service, message, context: context ?? {} });
    },
    debug: vi.fn(), info: vi.fn(), error: vi.fn(), child: () => createLogger(service),
  });
  return { createLogger, logger: createLogger('app') };
});
const experience = vi.hoisted(() => ({ id: 'exp-metadata' }));
vi.mock('@/features/search/search.service', () => ({ getExperienceContext: () => ({ experienceId: experience.id }) }));
vi.mock('@/features/analytics', () => ({ trackSearch: vi.fn() }));
vi.mock('@/features/data-source/data-source.service', () => ({ getDataSourceById: vi.fn(async () => ({ schema: null })) }));
const connector = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock('@/features/data-source/external-search/external-search.service', () => ({ getConnector: () => connector }));
vi.mock('@/features/search-index/search-index.service', () => ({ getSearchIndexById: vi.fn() }));
vi.mock('./shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./shared')>()),
  resolveDataSource: vi.fn(async () => ({ kind: 'external', provider: 'sitecore-search', dataSourceId: 'ds' })),
}));

import { createLogger } from '@/shared/logger/logger';

import { executeDataSourceSearch } from './search';

redactor.run = redactLogRecord;

// The model chose this value; the visitor's message ("linen shirts") never held it
const VALUE = 'quartz-7731-blue';

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
});
beforeEach(() => {
  logs.length = 0;
  experience.id = 'exp-metadata';
  // Like the Sitecore connector: warns with the engine's error text, which quotes the filter value
  connector.search.mockImplementationOnce(async () => {
    createLogger('sitecore-search').warn('Sitecore filter retry with the other value type failed', {
      fields: ['color'],
      error: `Sitecore Search returned HTTP 400: filter value '${VALUE}' not of the expected type`,
    });
    return { hits: [], total: 0, took: 1, unappliedFilters: [], unappliedSort: [] };
  });
});

const run = () => executeDataSourceSearch('ds', {}, { query: 'linen shirts', filters: [{ field: 'color', operator: 'eq', value: VALUE }] });

describe("a connector's own log line during a chat tool search", () => {
  it('has the filter value the model chose replaced, at metadata telemetry', async () => {
    await run();
    const line = logs.find((l) => l.service === 'sitecore-search');
    expect(line?.context.error).toBe("Sitecore Search returned HTTP 400: filter value [redacted:value] not of the expected type");
    expect(line?.context).toMatchObject({ fields: ['color'], contentRedacted: true });
    expect(JSON.stringify(logs)).not.toContain(VALUE);
  });

  it('control: is written as it is at full telemetry', async () => {
    experience.id = 'exp-full';
    await run();
    expect(logs.find((l) => l.service === 'sitecore-search')?.context.error).toContain(VALUE);
  });

  it('control: outside the tool call the same line is not redacted (no scope)', () => {
    expect(redactLogRecord('x', { error: VALUE }).context).toEqual({ error: VALUE });
  });
});
