// src/features/mcp-oauth/preview-makes-nothing.integration.test.ts

/**
 * The promise the wrapper relies on when it lets a preview run without write access: a tool's
 * preview makes nothing. Checked for every tool whose schema takes `preview` (found from the
 * schemas, not a list), through the real wrapper, on a connection without write access, against
 * every table of a real database (PGlite). A new tool that takes a preview fails here until it
 * has a sample input below, and fails for good if anything is written before its preview stops.
 * The search engine is in memory and the AI defaults are stubbed: nothing here spends AI tokens.
 */

import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerSetupTool } from './admin-mcp-tools';
import { SETUP_TOOLS } from './setup-tools';

import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { rateLimiter } from '@/shared/api/rate-limit';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { memoryEngines } from '@/shared/test/memory-search-engine';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
// The engine behind an index is in memory: the real search provider would reach for a server on this machine
vi.mock('@/features/search/providers', async (original) => {
  const { providersWithMemoryEngine } = await import('@/shared/test/memory-search-engine');
  const engine = { name: 'elasticsearch', search: vi.fn(), getDocument: vi.fn(), autocomplete: vi.fn() };
  return { ...(await providersWithMemoryEngine(original)), providerRegistry: { list: () => [engine], get: () => engine }, initializeSearchProviders: vi.fn() };
});
const pairing = vi.hoisted(() => ({ paired: true }));
vi.mock('./pairing', () => ({ isPaired: async () => pairing.paired, currentCode: async () => ({ code: '000000', secondsLeft: 60 }), codeInstructions: () => 'Enter the code.' }));
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger([]));
// A default chat and embedding model are set, so the previews get past their model checks
vi.mock('@/features/ai-providers/ai-providers.service', async (original) => ({
  ...((await original()) as object),
  getResolvedDefaults: async () => ({ chat: { providerId: 'p1', modelId: 1 }, embedding: { providerId: 'p1', modelId: 2 } }),
  getProviderById: async () => ({ isEnabled: true }),
}));

const USER = '00000000-0000-4000-8000-0000000000d4';
const admin: UserAccess = { userId: USER, roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
const FIELDS = [
  { name: 'title', path: 'title', type: 'text' },
  { name: 'url', path: 'url', type: 'url' },
  { name: 'price', path: 'price', type: 'number' },
];

type Answer = { isError?: boolean; content: Array<{ text: string }> };
/** Runs a tool the way the server does: through registerSetupTool, as the admin on one connection */
function handlerOf(name: string): (args: Record<string, unknown>) => Promise<Answer> {
  let handler!: (args: Record<string, unknown>) => Promise<Answer>;
  const tool = SETUP_TOOLS.find((t) => t.name === name)!;
  registerSetupTool({ registerTool: (_n: string, _c: unknown, h: typeof handler) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, tool as never);
  return handler;
}

/** The number of rows in every table of the database */
async function rowCounts(): Promise<Record<string, number>> {
  const tables = await testDb.db.execute<{ table_name: string }>(sql`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`);
  const counts: Record<string, number> = {};
  for (const { table_name: table } of tables.rows) {
    const result = await testDb.db.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(table)}`);
    counts[table] = result.rows[0]!.n;
  }
  return counts;
}

/** Every tool whose schema takes `preview`, read as the wrapper reads it */
const previewing = SETUP_TOOLS.filter((t) => 'preview' in ((t.inputSchema as unknown as { shape?: Record<string, unknown> } | undefined)?.shape ?? {})).map((t) => t.name).sort();

/** An input each previewing tool accepts, given an index made beforehand */
const SAMPLES: Record<string, (indexId: string) => Record<string, unknown>> = {
  create_index: () => ({ name: 'Preview index', fields: FIELDS }),
  create_search_experience: (indexId) => ({ name: 'Preview search', indexIds: [indexId], aiSummary: true }),
  create_chat_experience: (indexId) => ({ name: 'Preview chat', indexIds: [indexId], topics: ['jackets'] }),
};

let indexId: string;

beforeAll(async () => {
  testDb = await createAppTestDb();
  await testDb.db.insert(user).values({ id: USER, email: 'previewer@x.test', roleId: ADMIN_ROLE_ID, isActive: true });
  memoryEngines.reset();
  rateLimiter.clear();
  clearFeatureSwitchCache();
  await setFeatureSwitches({ 'managed-indexes': true, search: true, chat: true, 'ai-summaries': true, playground: true, 'ai-apps': true });
  // An index for the experiences to use, made with write access
  pairing.paired = true;
  const made = await handlerOf('create_index')({ name: 'Jackets', fields: FIELDS });
  indexId = (JSON.parse(made.content[0]!.text) as { indexId: string }).indexId;
}, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(() => { pairing.paired = false; });

describe('a preview makes nothing, on every tool that takes one', () => {
  it('has a sample input for each tool whose schema takes preview', () => {
    expect(previewing.length).toBeGreaterThan(0);
    expect(Object.keys(SAMPLES).sort()).toEqual(previewing);
  });

  it.each(previewing)('%s: answered on a connection without write access, and no row of any table changes', async (name) => {
    const before = await rowCounts();
    const answer = await handlerOf(name)({ ...SAMPLES[name]!(indexId), preview: true });

    expect(answer.isError, answer.content[0]?.text).toBeUndefined();
    expect(JSON.parse(answer.content[0]!.text)).toMatchObject({ preview: true });
    expect(await rowCounts()).toEqual(before);
  });

  it('the same call without preview is refused there: write access is what the preview did without', async () => {
    const before = await rowCounts();
    const answer = await handlerOf('create_index')(SAMPLES.create_index!(indexId));
    expect(answer.isError).toBe(true);
    // Only the refusal is written, to Activity
    const after = await rowCounts();
    expect(after.ai_app_activity).toBe(before.ai_app_activity! + 1);
    expect({ ...after, ai_app_activity: 0 }).toEqual({ ...before, ai_app_activity: 0 });
  });
});
