/**
 * Turning a hosted preview page on and off, and finding the experience a link belongs to, on the
 * real service and a real database (PGlite), for search and chat experiences alike.
 */

import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { currentPreview, lookupPreview, PreviewRefusal, turnPreviewOff, turnPreviewOn, type PreviewKind } from './preview-page.service';

import { aiExperiences } from '@/db/schema/ai-experience.schema';
import { searchExperiences } from '@/db/schema/search-experience.schema';
import { regenerateAccessToken as rotateChatToken } from '@/features/ai-experience/ai-experience.service';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { getSearchExperienceById, regenerateAccessToken as rotateSearchToken } from '@/features/search-experience/search-experience.service';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import type { LogLine } from '@/shared/test/log-recorder';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
const logs = vi.hoisted(() => [] as LogLine[]);
// The experience caches failing to clear on demand
const cacheDown = vi.hoisted(() => ({ value: false }));
vi.mock('@/features/search-experience/search-experience.cache', async (original) => {
  const real = (await original()) as typeof import('@/features/search-experience/search-experience.cache');
  return { ...real, invalidateExperience: (...args: Parameters<typeof real.invalidateExperience>) => (cacheDown.value ? Promise.reject(new Error('cache down')) : real.invalidateExperience(...args)) };
});
vi.mock('@/features/ai-experience/ai-experience.cache', async (original) => {
  const real = (await original()) as typeof import('@/features/ai-experience/ai-experience.cache');
  const cache = real.aiExperienceCache;
  return { ...real, aiExperienceCache: new Proxy(cache, { get: (target, key) => (key === 'clear' ? () => (cacheDown.value ? Promise.reject(new Error('cache down')) : target.clear()) : Reflect.get(target, key)) }) };
});
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));

const USER = '00000000-0000-4000-8000-0000000000aa';
const DAY = 24 * 60 * 60 * 1000;
let n = 0;

async function makeSearch(): Promise<string> {
  const [row] = await testDb.db.insert(searchExperiences).values({ name: `Store ${++n}`, slug: `store-${n}`, createdBy: USER, searchConfig: {} as never, aiConfig: {} as never, toolsConfig: {} as never }).returning({ id: searchExperiences.id });
  return row.id;
}
async function makeChat(): Promise<string> {
  const [row] = await testDb.db.insert(aiExperiences).values({ name: `Chat ${++n}`, slug: `chat-${n}`, createdBy: USER, personaConfig: {} as never, sessionConfig: {} as never, accessConfig: { embedConfig: { primaryColor: '#123456' } } as never, observabilityConfig: {} as never }).returning({ id: aiExperiences.id });
  return row.id;
}
const make = (kind: PreviewKind) => (kind === 'search' ? makeSearch() : makeChat());
const rowOf = async (kind: PreviewKind, id: string) => {
  const table = kind === 'search' ? searchExperiences : aiExperiences;
  return (await testDb.db.select().from(table).where(eq(table.id, id)))[0];
};
const change = (kind: PreviewKind, id: string, values: Record<string, unknown>) =>
  kind === 'search' ? testDb.db.update(searchExperiences).set(values).where(eq(searchExperiences.id, id)) : testDb.db.update(aiExperiences).set(values).where(eq(aiExperiences.id, id));

beforeAll(async () => {
  testDb = await createAppTestDb();
}, 60_000);
afterAll(() => testDb.close());
beforeEach(async () => {
  cacheDown.value = false;
  logs.length = 0;
  clearFeatureSwitchCache();
  await setFeatureSwitches({ search: true, chat: true, 'help-assistant': true });
});

describe.each<PreviewKind>(['search', 'chat'])('the preview page of a %s experience', (kind) => {
  it('turns on with a random 32-byte token and an end date 30 days out', async () => {
    const id = await make(kind);
    const before = Date.now();
    const link = await turnPreviewOn(kind, id, USER);
    expect(link.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link.expiresAt.getTime() - before).toBeGreaterThanOrEqual(30 * DAY);
    expect(link.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(30 * DAY);
    expect(await rowOf(kind, id)).toMatchObject({ previewToken: link.token, previewExpiresAt: link.expiresAt, updatedBy: USER });
    expect(await currentPreview(kind, id)).toEqual(link);
  });

  it('makes a different token each time it is turned on, and the old one finds nothing', async () => {
    const id = await make(kind);
    const first = await turnPreviewOn(kind, id, USER);
    const second = await turnPreviewOn(kind, id, USER);
    expect(second.token).not.toBe(first.token);
    expect(await lookupPreview(first.token)).toEqual({ available: false, reason: 'not-found' });
    expect(await lookupPreview(second.token)).toMatchObject({ available: true });
  });

  it('turns off by clearing the token and the end date, and the link stops at once', async () => {
    const id = await make(kind);
    const { token } = await turnPreviewOn(kind, id, USER);
    await turnPreviewOff(kind, id, USER);
    expect(await rowOf(kind, id)).toMatchObject({ previewToken: null, previewExpiresAt: null });
    expect(await lookupPreview(token)).toEqual({ available: false, reason: 'not-found' });
    expect(await currentPreview(kind, id)).toBeNull();
    await expect(turnPreviewOff(kind, id, USER)).resolves.toBeUndefined();
  });

  it('finds the experience by a valid link, with the token the widget needs', async () => {
    const id = await make(kind);
    const { token, expiresAt } = await turnPreviewOn(kind, id, USER);
    const row = await rowOf(kind, id);
    expect(await lookupPreview(token)).toEqual({
      available: true,
      kind,
      name: row.name,
      accessToken: row.accessToken,
      embedConfig: kind === 'chat' ? { primaryColor: '#123456' } : {},
      expiresAt,
    });
  });

  it('says expired once the end date has passed, and a link with no end date counts as expired', async () => {
    const id = await make(kind);
    const { token } = await turnPreviewOn(kind, id, USER);
    await change(kind, id, { previewExpiresAt: new Date(Date.now() - 1000) });
    expect(await lookupPreview(token)).toEqual({ available: false, reason: 'expired' });
    await change(kind, id, { previewExpiresAt: null });
    expect(await lookupPreview(token)).toEqual({ available: false, reason: 'expired' });
  });

  it('is unavailable for a deactivated experience, and again once it is activated', async () => {
    const id = await make(kind);
    const { token } = await turnPreviewOn(kind, id, USER);
    await change(kind, id, { isActive: false });
    expect(await lookupPreview(token)).toEqual({ available: false, reason: 'inactive' });
    await change(kind, id, { isActive: true });
    expect(await lookupPreview(token)).toMatchObject({ available: true });
  });

  it('is unavailable for an experience that became built in, and cannot be turned on for one', async () => {
    const id = await make(kind);
    const { token } = await turnPreviewOn(kind, id, USER);
    await change(kind, id, { isBuiltIn: true });
    expect(await lookupPreview(token)).toEqual({ available: false, reason: 'built-in' });
    const builtIn = await make(kind);
    await change(kind, builtIn, { isBuiltIn: true });
    await expect(turnPreviewOn(kind, builtIn, USER)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('built-in') });
    expect(await rowOf(kind, builtIn)).toMatchObject({ previewToken: null, previewExpiresAt: null });
  });

  it('is unavailable while its area is off, and keeps the link for when it is on again', async () => {
    const id = await make(kind);
    const { token } = await turnPreviewOn(kind, id, USER);
    await setFeatureSwitches({ [kind]: false });
    clearFeatureSwitchCache();
    expect(await lookupPreview(token)).toEqual({ available: false, reason: 'area-off' });
    await setFeatureSwitches({ [kind]: true });
    clearFeatureSwitchCache();
    expect(await lookupPreview(token)).toMatchObject({ available: true });
  });

  it('says not found for an id that names nothing', async () => {
    await expect(turnPreviewOn(kind, '00000000-0000-4000-8000-000000000999', USER)).rejects.toBeInstanceOf(PreviewRefusal);
    await expect(turnPreviewOff(kind, 'not-an-id', USER)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('keeps the token out of the logs', async () => {
    const id = await make(kind);
    const { token } = await turnPreviewOn(kind, id, USER);
    await lookupPreview(token);
    await turnPreviewOff(kind, id, USER);
    expect(JSON.stringify(logs)).not.toContain(token);
  });
});

describe.each<PreviewKind>(['search', 'chat'])('when the %s experience cache cannot be cleared', (kind) => {
  it('still turns the preview on and off, the link works, and the failure is logged', async () => {
    const id = await make(kind);
    cacheDown.value = true;
    const link = await turnPreviewOn(kind, id, USER);
    expect((await rowOf(kind, id)).previewToken).toBe(link.token);
    expect((await lookupPreview(link.token)).available).toBe(true);
    await turnPreviewOff(kind, id, USER);
    expect((await rowOf(kind, id)).previewToken).toBeNull();
    expect(logs.filter((l) => l.message === 'Preview page: the experience cache could not be cleared after a change')).toHaveLength(2);
  });
});

describe('looking a link up', () => {
  it('finds nothing for an unknown, empty or malformed token, without asking the database', async () => {
    for (const token of ['', 'x', 'A'.repeat(43), `${'A'.repeat(42)}'`, "' OR '1'='1", '%', 'A'.repeat(1000)]) {
      expect(await lookupPreview(token), token).toEqual({ available: false, reason: 'not-found' });
    }
  });

  it('is not fooled by an experience whose access token or slug is the same text', async () => {
    const id = await makeSearch();
    const row = await rowOf('search', id);
    expect(await lookupPreview(row.accessToken)).toEqual({ available: false, reason: 'not-found' });
    expect(await lookupPreview(row.slug)).toEqual({ available: false, reason: 'not-found' });
  });

  it('shows a change made to the experience at once (the database is read each time, not a cache)', async () => {
    const id = await makeSearch();
    await getSearchExperienceById(id);
    const { token } = await turnPreviewOn('search', id, USER);
    expect(await lookupPreview(token)).toMatchObject({ available: true });
    await testDb.db.execute(sql`UPDATE search_experiences SET preview_token = NULL WHERE id = ${id}`);
    expect(await lookupPreview(token)).toEqual({ available: false, reason: 'not-found' });
  });

  it('shows a turned-on preview in the experience as the admin reads it (the cached copy is dropped)', async () => {
    const id = await makeSearch();
    expect(await getSearchExperienceById(id)).toMatchObject({ previewToken: null });
    const { token } = await turnPreviewOn('search', id, USER);
    expect(await getSearchExperienceById(id)).toMatchObject({ previewToken: token });
    await turnPreviewOff('search', id, USER);
    expect(await getSearchExperienceById(id)).toMatchObject({ previewToken: null });
  });

  it.each(['search', 'chat'] as const)('ends an issued %s link when the access token is rotated', async (kind) => {
    const id = await make(kind);
    const { token } = await turnPreviewOn(kind, id, USER);
    expect(await lookupPreview(token)).toMatchObject({ available: true });
    const before = (await rowOf(kind, id)).accessToken;
    if (kind === 'search') await rotateSearchToken(id, USER);
    else await rotateChatToken(id, USER);
    const row = await rowOf(kind, id);
    expect(row.accessToken).not.toBe(before);
    expect(row).toMatchObject({ previewToken: null, previewExpiresAt: null });
    expect(await lookupPreview(token)).toEqual({ available: false, reason: 'not-found' });
    expect(await currentPreview(kind, id)).toBeNull();
  });
});
