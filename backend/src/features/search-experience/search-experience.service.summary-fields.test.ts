// src/features/search-experience/search-experience.service.summary-fields.test.ts

/**
 * Saving the fields the AI summary reads (aiConfig.summary.contextFields): a list is stored, an
 * edit that does not send it keeps the saved list, and an empty list goes back to every field.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('./search-experience.repository', () => ({
  getSearchExperienceById: vi.fn(),
  isSlugUnique: vi.fn(async () => true),
  updateSearchExperience: vi.fn(async (_id: string, data: unknown) => data),
}));
vi.mock('./search-experience.cache', () => ({ invalidateExperience: vi.fn(async () => {}) }));
vi.mock('@/features/telemetry', () => ({ setExperienceTelemetryOverride: vi.fn() }));
vi.mock('@/features/global-settings', () => ({ getHybridSearchDefaults: vi.fn(async () => ({})) }));

import * as repository from './search-experience.repository';
import { updateSearchExperience } from './search-experience.service';

const saved = (contextFields?: string[]) => ({
  id: 'exp', slug: 'site', accessToken: 'tok', searchConfig: {}, toolsConfig: {},
  aiConfig: {
    enabled: true, providerId: null, modelId: null,
    summary: { enabled: true, maxResultsForContext: 10, ...(contextFields && { contextFields }) },
  },
});

const stored = () => (vi.mocked(repository.updateSearchExperience).mock.lastCall?.[1] as unknown as { aiConfig: { summary: Record<string, unknown> } })
  .aiConfig.summary;

beforeEach(() => vi.clearAllMocks());

describe('saving the fields the AI summary reads', () => {
  it('stores the list, trimmed', async () => {
    vi.mocked(repository.getSearchExperienceById).mockResolvedValue(saved() as never);
    await updateSearchExperience('exp', { aiConfig: { summary: { enabled: true, maxResultsForContext: 10, contextFields: [' name ', 'price'] } } } as never, 'admin');
    expect(stored().contextFields).toEqual(['name', 'price']);
  });

  it('keeps the saved list when an edit changes another summary setting', async () => {
    vi.mocked(repository.getSearchExperienceById).mockResolvedValue(saved(['name']) as never);
    await updateSearchExperience('exp', { aiConfig: { summary: { enabled: true, maxResultsForContext: 5 } } } as never, 'admin');
    expect(stored()).toMatchObject({ maxResultsForContext: 5, contextFields: ['name'] });
  });

  it('goes back to every field with an empty list', async () => {
    vi.mocked(repository.getSearchExperienceById).mockResolvedValue(saved(['name']) as never);
    await updateSearchExperience('exp', { aiConfig: { summary: { enabled: true, maxResultsForContext: 10, contextFields: [] } } } as never, 'admin');
    expect(stored().contextFields).toEqual([]);
  });

  it('refuses a blank field name or more than 200 names', async () => {
    vi.mocked(repository.getSearchExperienceById).mockResolvedValue(saved() as never);
    await expect(updateSearchExperience('exp', { aiConfig: { summary: { enabled: true, maxResultsForContext: 10, contextFields: ['  '] } } } as never, 'admin')).rejects.toThrow();
    const many = Array.from({ length: 201 }, (_, i) => `f${i}`);
    await expect(updateSearchExperience('exp', { aiConfig: { summary: { enabled: true, maxResultsForContext: 10, contextFields: many } } } as never, 'admin')).rejects.toThrow();
    expect(repository.updateSearchExperience).not.toHaveBeenCalled();
  });
});
