// src/features/search-experience/search-experience.repository.index-language.test.ts

/**
 * An experience's indexes carry their text language (the summary is written in it), on
 * every path that loads an experience with its indexes. Real queries on real Postgres (PGlite).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

import * as repository from './search-experience.repository';

import { searchExperienceIndexes, searchExperiences, searchIndex } from '@/db/schema';

const U = '00000000-0000-4000-8000-0000000000aa';
let experienceId: string;
let accessToken: string;

beforeAll(async () => {
  testDb = await createAppTestDb();
  const [danish] = await testDb.db.insert(searchIndex).values({ name: 'dk-pans', displayName: 'Danish pans', language: 'danish', searchType: 'keyword', createdBy: U } as never).returning();
  const [plain] = await testDb.db.insert(searchIndex).values({ name: 'std-pans', displayName: 'Plain pans', searchType: 'keyword', createdBy: U } as never).returning();
  const [exp] = await testDb.db.insert(searchExperiences).values({ name: 'Shop', slug: 'shop', searchConfig: {}, aiConfig: {}, toolsConfig: {}, createdBy: U } as never).returning();
  experienceId = exp.id;
  accessToken = exp.accessToken;
  await testDb.db.insert(searchExperienceIndexes).values([
    { searchExperienceId: exp.id, searchIndexId: danish.id, sortOrder: 0 },
    { searchExperienceId: exp.id, searchIndexId: plain.id, sortOrder: 1 },
  ] as never);
}, 60_000);
afterAll(() => testDb.close());

const languages = (indexes: Array<{ searchIndex: { name: string; language?: string } }>) =>
  Object.fromEntries(indexes.map((i) => [i.searchIndex.name, i.searchIndex.language]));

describe('experience indexes carry their language', () => {
  const expected = { 'dk-pans': 'danish', 'std-pans': 'english' };

  it('when loaded by id', async () => {
    expect(languages((await repository.getSearchExperienceWithIndexes(experienceId))!.indexes)).toEqual(expected);
  });

  it('when loaded by access token', async () => {
    expect(languages((await repository.getSearchExperienceByAccessToken(accessToken))!.indexes)).toEqual(expected);
  });

  it('when the indexes are listed', async () => {
    expect(languages(await repository.getSearchExperienceIndexes(experienceId) as never)).toEqual(expected);
  });
});
