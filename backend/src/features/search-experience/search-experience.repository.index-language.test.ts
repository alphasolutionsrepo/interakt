// src/features/search-experience/search-experience.repository.index-language.test.ts

/**
 * An experience's indexes carry their text language (the summary is written in it), on
 * every path that loads an experience with its indexes. Real queries on real Postgres (PGlite).
 */

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it, vi } from 'vitest';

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

const expected = { 'dk-pans': 'danish', 'std-pans': 'english' };

describe('experience indexes carry their language', () => {
  it('when loaded by id', async () => {
    expect(languages((await repository.getSearchExperienceWithIndexes(experienceId))!.indexes)).toEqual(expected);
  });

  it('when loaded by access token', async () => {
    expect(languages((await repository.getSearchExperienceByAccessToken(accessToken))!.indexes)).toEqual(expected);
  });

  it('when the indexes are listed', async () => {
    expect(languages(await repository.getSearchExperienceIndexes(experienceId))).toEqual(expected);
  });

  it('when the indexes are listed, with language in the declared return type', async () => {
    type Listed = Awaited<ReturnType<typeof repository.getSearchExperienceIndexes>>[number];
    expectTypeOf<Listed['searchIndex']['language']>().toEqualTypeOf<string>();

    const listed = await repository.getSearchExperienceIndexes(experienceId);
    expect(Object.fromEntries(listed.map((i) => [i.searchIndex.name, i.searchIndex.language]))).toEqual(expected);
  });

  it('when the experience is created with its indexes', async () => {
    const [danish] = await testDb.db.select().from(searchIndex).where(eq(searchIndex.name, 'dk-pans'));
    const [plain] = await testDb.db.select().from(searchIndex).where(eq(searchIndex.name, 'std-pans'));
    const created = await repository.createSearchExperienceWithIndexes(
      { name: 'Shop 2', slug: 'shop-2', searchConfig: {}, aiConfig: {}, toolsConfig: {}, createdBy: U } as never,
      [{ searchIndexId: danish.id }, { searchIndexId: plain.id }] as never
    );

    expect(languages(created.indexes as never)).toEqual(expected);
  });
});
