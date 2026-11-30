// src/features/search-experience/autocomplete.service.visitor-text.test.ts

/**
 * A public type-ahead whose engine fails with an error that repeats what the visitor typed is
 * logged with it replaced and marked below Full telemetry, as written at Full.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
vi.mock('@/shared/api/public-route', () => ({ isPublicRequest: () => true }));
vi.mock('@/shared/api/request-id', () => ({ currentRequestId: () => 'req-1' }));
const engine = vi.hoisted(() => ({ name: 'elasticsearch', autocomplete: vi.fn() }));
vi.mock('@/features/search/providers', () => ({ providerRegistry: { list: () => [engine], get: () => engine }, initializeSearchProviders: vi.fn() }));
vi.mock('@/features/search-index/search-index.service', () => ({
  getSearchIndexById: vi.fn(async () => ({ id: 'idx', name: 'products', searchProvider: 'elasticsearch', fields: [{ fieldName: 'title', isIndexed: true, isAutocomplete: true, isSearchable: true, providerFieldSettings: { isAutocomplete: true } }] })),
}));

import { getAutocompleteSuggestions } from './autocomplete.service';
import type { SearchExperienceWithIndexes } from './search-experience.types';

import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

const TYPED = 'jane-doe-48213';
const experience = (id: string) => ({
  id, slug: 's', searchConfig: { autocomplete: { enabled: true, minLength: 2, maxSuggestions: 5 } },
  indexes: [{ searchIndexId: 'idx', searchIndex: { id: 'idx', name: 'products', displayName: 'Products', isActive: true } }],
}) as unknown as SearchExperienceWithIndexes;
const failure = () => logs.find((l) => l.message === 'Autocomplete failed for an index');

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
  engine.autocomplete.mockReset().mockRejectedValue(new Error(`Failed to parse prefix [${TYPED}]`));
});

describe('the public autocomplete failure log', () => {
  it('has the typed text replaced and is marked at metadata', async () => {
    await getAutocompleteSuggestions(experience('exp-metadata'), { query: TYPED });
    expect(failure()).toBeDefined();
    expect(JSON.stringify(logs, (_k, v) => (v instanceof Error ? { message: v.message, stack: v.stack } : v))).not.toMatch(/jane|48213/i);
    expect(failure()?.context).toMatchObject({ contentRedacted: true, redactionReason: 'telemetry level metadata' });
    expect((failure()?.context.err as Error).message).toBe('Failed to parse prefix [redacted:query]');
  });

  it('is exact and unmarked at full', async () => {
    await getAutocompleteSuggestions(experience('exp-full'), { query: TYPED });
    expect((failure()?.context.err as Error).message).toContain(TYPED);
    expect(failure()?.context).not.toHaveProperty('contentRedacted');
  });
});
