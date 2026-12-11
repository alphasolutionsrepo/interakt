// src/features/prompt-templates/prompt-template.resolver.cache.test.ts

/**
 * The resolver's cache on a real Postgres (PGlite): a change reaches every copy of the module
 * (Next.js builds each route as its own bundle), a cached answer lasts 30 seconds, and a failed
 * lookup is not kept.
 */

import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { shippedDefaultFor } from './prompt-template.defaults';

import { promptTemplates } from '@/db/schema/prompt-templates.schema';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { reported, type LogLine } from '@/shared/test/log-recorder';


let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(() => testDb.close());

const STEP = 'response_synthesis_lightweight';
type Resolver = typeof import('./prompt-template.resolver');

async function freshResolver(): Promise<Resolver> {
  vi.resetModules();
  return import('./prompt-template.resolver');
}

const setContent = (content: string) =>
  testDb.db.update(promptTemplates).set({ content }).where(eq(promptTemplates.step, STEP));

beforeEach(async () => {
  logs.length = 0;
  await testDb.db.delete(promptTemplates);
  const shipped = shippedDefaultFor(STEP)!;
  await testDb.db.insert(promptTemplates).values({
    step: STEP, version: 1, content: 'first', metadata: shipped.metadata, status: 'active', isSystemDefault: true,
  });
  (await freshResolver()).invalidateTemplateCache();
});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the template cache', () => {
  it('keeps an answer, so a change made behind its back is not seen yet', async () => {
    const resolver = await freshResolver();
    expect((await resolver.resolveTemplate(STEP))?.content).toBe('first');
    await setContent('second');
    expect((await resolver.resolveTemplate(STEP))?.content).toBe('first');
  });

  it('is cleared by an invalidation from another copy of the module, so every route sees the change', async () => {
    const readingCopy = await freshResolver();
    expect((await readingCopy.resolveTemplate(STEP))?.content).toBe('first');
    await setContent('second');

    // The route that saves the change is a separate bundle: its own copy of the module
    const savingCopy = await freshResolver();
    expect(savingCopy).not.toBe(readingCopy);
    savingCopy.invalidateTemplateCache();

    expect((await readingCopy.resolveTemplate(STEP))?.content).toBe('second');
  });

  it('is cleared for one step by another copy, and not for the others', async () => {
    const readingCopy = await freshResolver();
    await readingCopy.resolveTemplate(STEP);
    await setContent('second');
    (await freshResolver()).invalidateTemplateCacheForStep('turn_planner');
    expect((await readingCopy.resolveTemplate(STEP))?.content).toBe('first');
    (await freshResolver()).invalidateTemplateCacheForStep(STEP);
    expect((await readingCopy.resolveTemplate(STEP))?.content).toBe('second');
  });

  it('lasts 30 seconds', async () => {
    const resolver = await freshResolver();
    expect(resolver.CACHE_TTL_MS).toBe(30_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    await resolver.resolveTemplate(STEP);
    await setContent('second');
    vi.advanceTimersByTime(29_000);
    expect((await resolver.resolveTemplate(STEP))?.content).toBe('first');
    vi.advanceTimersByTime(2_000);
    expect((await resolver.resolveTemplate(STEP))?.content).toBe('second');
  });

  it('keeps "no template" for a step too, so a missing one is not looked up every turn', async () => {
    const resolver = await freshResolver();
    expect(await resolver.resolveTemplate('turn_planner')).toBeNull();
    await testDb.db.insert(promptTemplates).values({
      step: 'turn_planner', version: 1, content: 'late', metadata: shippedDefaultFor('turn_planner')!.metadata, status: 'active', isSystemDefault: true,
    });
    expect(await resolver.resolveTemplate('turn_planner')).toBeNull();
  });

  it('does not keep a null that came from a database error', async () => {
    const resolver = await freshResolver();
    const select = vi.spyOn(testDb.db, 'select').mockImplementationOnce(() => { throw new Error('connection lost'); });
    expect(await resolver.resolveTemplate(STEP)).toBeNull();
    expect(select).toHaveBeenCalled();
    // Logged as an error, with the error itself, so alerting sees it (the step falls back quietly)
    const failed = reported(logs).filter((line) => line.message.includes('Could not look up the prompt template'));
    expect(failed).toHaveLength(1);
    expect(failed[0].level).toBe('error');
    expect((failed[0].context.err as Error).message).toBe('connection lost');
    // The next turn asks again and gets the template
    expect((await resolver.resolveTemplate(STEP))?.content).toBe('first');
  });
});
