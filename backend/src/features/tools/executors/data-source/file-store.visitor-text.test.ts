// src/features/tools/executors/data-source/file-store.visitor-text.test.ts

/**
 * A file-store search that fails with an error repeating the visitor's query is recorded in
 * search analytics without it while the experience's telemetry is below 'full', as the
 * Search tool's other sources are.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { trackSearch } = vi.hoisted(() => ({ trackSearch: vi.fn() }));
vi.mock('@/features/analytics', () => ({ trackSearch }));
vi.mock('@/features/search/search.service', () => ({ getExperienceContext: () => ({ experienceId: 'exp-metadata', experienceSlug: 'shop' }) }));
vi.mock('@/features/embedding/embedding.service', () => ({ embed: vi.fn(async () => [0.1, 0.2]) }));
vi.mock('@/features/knowledge-base/knowledge-base.repository', () => ({
  searchChunks: vi.fn(async () => []),
  keywordSearchChunks: vi.fn(),
}));

import { executeFileStoreSearch } from './file-store';

import * as kbRepository from '@/features/knowledge-base/knowledge-base.repository';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';

const QUERY = 'jane-doe-48213 refund';

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
});
beforeEach(() => trackSearch.mockClear());

describe('a failed file-store search, at metadata telemetry', () => {
  it('is recorded without the query the error repeats', async () => {
    vi.mocked(kbRepository.keywordSearchChunks).mockRejectedValueOnce(new Error(`syntax error in tsquery: "${QUERY}"`));

    const result = await executeFileStoreSearch('ds', {}, { query: QUERY });

    expect(result.success).toBe(false);
    const event = trackSearch.mock.calls[0][0] as { errorMessage?: string };
    expect(event.errorMessage).not.toMatch(/jane|48213/);
    expect(event.errorMessage).toContain('[redacted:query]');
  });
});
