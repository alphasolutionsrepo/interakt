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
  externalIndexExists: vi.fn(async () => true),
  createSearchExperienceWithIndexes: vi.fn(async (data: unknown) => ({ id: 'new', indexes: [], externalSources: [], ...(data as object) })),
}));
vi.mock('./search-experience.cache', () => ({ invalidateExperience: vi.fn(async () => {}) }));
vi.mock('@/features/telemetry', () => ({ setExperienceTelemetryOverride: vi.fn() }));
vi.mock('@/features/global-settings', () => ({ getHybridSearchDefaults: vi.fn(async () => ({})) }));

import * as repository from './search-experience.repository';
import { createSearchExperience, updateSearchExperience } from './search-experience.service';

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

  it('stores a long list: an index can return hundreds of fields', async () => {
    vi.mocked(repository.getSearchExperienceById).mockResolvedValue(saved() as never);
    const fields = Array.from({ length: 1000 }, (_, i) => `f${i}`);
    await updateSearchExperience('exp', { aiConfig: { summary: { enabled: true, maxResultsForContext: 10, contextFields: fields } } } as never, 'admin');
    expect(stored().contextFields).toHaveLength(1000);
  });

  it('refuses a blank field name or more than 1,000 names', async () => {
    vi.mocked(repository.getSearchExperienceById).mockResolvedValue(saved() as never);
    await expect(updateSearchExperience('exp', { aiConfig: { summary: { enabled: true, maxResultsForContext: 10, contextFields: ['  '] } } } as never, 'admin')).rejects.toThrow();
    const many = Array.from({ length: 1001 }, (_, i) => `f${i}`);
    await expect(updateSearchExperience('exp', { aiConfig: { summary: { enabled: true, maxResultsForContext: 10, contextFields: many } } } as never, 'admin')).rejects.toThrow();
    expect(repository.updateSearchExperience).not.toHaveBeenCalled();
  });
});

describe('creating an experience with the fields the AI summary reads', () => {
  it('stores the list given at creation', async () => {
    await createSearchExperience({
      name: 'Shop', slug: 'shop',
      externalSources: [{ dataSourceId: '6f9619ff-8b86-4d11-b42d-00c04fc964ff' }],
      aiConfig: { enabled: true, providerId: null, modelId: null, summary: { enabled: true, maxResultsForContext: 10, contextFields: ['name', 'price'] } },
    } as never, 'admin');
    const created = vi.mocked(repository.createSearchExperienceWithIndexes).mock.lastCall?.[0] as unknown as { aiConfig: { summary: Record<string, unknown> } };
    expect(created.aiConfig.summary.contextFields).toEqual(['name', 'price']);
  });
});
