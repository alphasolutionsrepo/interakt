// src/features/mcp/mcp-endpoint.test.ts

/**
 * POST /api/v1/mcp/:slug on a real test database (PGlite) with the real route, services,
 * connectors and rate limiter; only the engines (HTTP), the feature switches and telemetry
 * are stubbed. Covers who may reach an experience and what the two tools return.
 */

import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
vi.mock('@/features/auth/auth.api.handlers', () => ({ auth: async () => null }));
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
vi.mock('@/features/telemetry', async (original) => ({
  ...(await original<typeof import('@/features/telemetry')>()),
  flushTelemetry: vi.fn().mockResolvedValue(undefined),
  runWithTelemetryLevel: (_level: string, fn: () => unknown) => fn(),
  setExperienceTelemetryOverride: vi.fn(),
}));
const tracked = vi.hoisted(() => ({ searches: [] as Array<{ source?: string; experienceSlug?: string }> }));
vi.mock('@/features/analytics', () => ({ trackSearch: (event: { source?: string; experienceSlug?: string }) => { tracked.searches.push(event); } }));
const managed = vi.hoisted(() => ({ get: vi.fn(), search: vi.fn() }));
vi.mock('@/features/search/search.service', async (original) => ({
  ...(await original<typeof import('@/features/search/search.service')>()),
  getDocumentByIdFromIndex: managed.get,
  searchById: managed.search,
}));

import { DISPLAY_CONFIG_WITH_HIDDEN_DESCRIPTION, seedExperience, seedSources, stubEngines, type EngineCalls } from './mcp-test-fixture';

import { GET as getDocumentRest } from '@/app/api/v1/documents/[documentId]/route';
import { POST } from '@/app/api/v1/mcp/[slug]/route';
import { searchExperiences } from '@/db/schema';
import * as service from '@/features/search-experience/search-experience.service';
import { rateLimiter } from '@/shared/api/rate-limit';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { featureSwitchesStub } from '@/shared/test/feature-switches-stub';


let sources: Awaited<ReturnType<typeof seedSources>>;
let engines: EngineCalls;
const ids: Record<string, string> = {};

beforeAll(async () => {
  testDb = await createAppTestDb();
  sources = await seedSources(testDb.db);
  const db = testDb.db;
  ids.es = await seedExperience(db, { slug: 'es', external: [sources.es] });
  ids.azure = await seedExperience(db, { slug: 'azure', external: [sources.azure] });
  ids.sitecore = await seedExperience(db, { slug: 'sitecore', external: [sources.sitecore] });
  ids.other = await seedExperience(db, { slug: 'other', external: [sources.esOther] });
  ids.managed = await seedExperience(db, { slug: 'managed', managed: [sources.managed] });
  ids.hidden = await seedExperience(db, { slug: 'hidden', external: [sources.es], displayConfig: DISPLAY_CONFIG_WITH_HIDDEN_DESCRIPTION });
  ids.off = await seedExperience(db, { slug: 'off', mcpAccess: 'off', external: [sources.es] });
  ids.inactive = await seedExperience(db, { slug: 'inactive', isActive: false, external: [sources.es] });
  ids.builtin = await seedExperience(db, { slug: 'builtin', isBuiltIn: true, external: [sources.es] });
  ids.limited = await seedExperience(db, { slug: 'limited', external: [sources.es], rateLimitConfig: { searchPerMinute: 60, mcpPerMinute: 2, mcpPerExperiencePerMinute: 3 } });
}, 60_000);
afterAll(() => testDb.close());

beforeEach(() => {
  engines = stubEngines();
  featureSwitchesStub.reset();
  tracked.searches = [];
  managed.get.mockReset();
  managed.search.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

let nextIp = 0;
/** One JSON-RPC request to an experience's MCP address, from its own address unless one is given */
async function rpc(slug: string, body: unknown, headers: Record<string, string> = {}, ip = `10.0.${Math.floor(++nextIp / 250)}.${nextIp % 250}`) {
  const res = await POST(
    new NextRequest(`http://interakt.test/api/v1/mcp/${slug}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': ip, ...headers },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ slug }) },
  );
  // The server may do its work while the body is read: read it all, so nothing runs on into the next test
  return new Response(await res.text(), res);
}

/** The JSON-RPC answer, whether the server sent JSON or one server-sent event */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a test reads whatever shape the tool answers
async function answerOf(res: Response): Promise<{ result?: any; error?: { code: number; message: string } }> {
  const text = await res.text();
  const data = /^data: (.*)$/m.exec(text)?.[1] ?? text;
  return JSON.parse(data);
}

const toolCall = (name: string, args: unknown, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const withoutRequestId = async (res: Response) => { const { requestId: _r, ...rest } = await res.json(); return rest; };

describe('who may reach an experience', () => {
  it('answers the same 404 for an unknown address, an experience with AI apps off, a deactivated one and the built-in help', async () => {
    const unknown = await rpc('no-such-experience', toolCall('search', { query: 'x' }));
    expect(unknown.status).toBe(404);
    const want = await withoutRequestId(unknown);
    for (const slug of ['off', 'inactive', 'builtin']) {
      const res = await rpc(slug, toolCall('search', { query: 'x' }));
      expect(res.status, slug).toBe(404);
      expect(await withoutRequestId(res), slug).toEqual(want);
    }
    expect(engines.requests).toEqual([]);
  });

  it('refuses a request from another web page (403) and accepts one with no Origin or its own', async () => {
    const refused = await rpc('es', toolCall('search', { query: 'x' }), { origin: 'https://evil.example' });
    expect(refused.status).toBe(403);
    expect(engines.requests).toEqual([]);
    expect((await rpc('es', toolCall('search', { query: 'x' }))).status).toBe(200);
    expect((await rpc('es', toolCall('search', { query: 'x' }), { origin: 'http://interakt.test' })).status).toBe(200);
  });

  it('refuses a foreign Origin even for an address that does not exist, before anything else', async () => {
    expect((await rpc('no-such-experience', toolCall('search', { query: 'x' }), { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('says the feature is turned off, once the installation turns AI apps (MCP) or Search off', async () => {
    for (const area of ['ai-apps', 'search'] as const) {
      featureSwitchesStub.off = new Set([area]);
      const res = await rpc('es', toolCall('search', { query: 'x' }));
      expect(res.status, area).toBe(404);
      expect((await res.json()).code, area).toBe('FEATURE_OFF');
    }
    expect(engines.requests).toEqual([]);
  });

  it('stops answering the moment an admin switches it off, even when another server still holds the experience cached', async () => {
    expect((await rpc('es', toolCall('search', { query: 'x' }))).status).toBe(200);
    // Changed behind the cache's back, as another server instance's save would be
    await testDb.db.update(searchExperiences).set({ mcpAccess: 'off' }).where(eq(searchExperiences.id, ids.es));
    try {
      expect((await rpc('es', toolCall('search', { query: 'x' }))).status).toBe(404);
    } finally {
      await testDb.db.update(searchExperiences).set({ mcpAccess: 'open' }).where(eq(searchExperiences.id, ids.es));
    }
  });

  it('stops answering right after the admin saves it Off through the service (the cache is dropped)', async () => {
    const experience = await seedExperience(testDb.db, { slug: 'switch', external: [sources.es] });
    expect((await rpc('switch', toolCall('search', { query: 'x' }))).status).toBe(200);
    await service.updateSearchExperience(experience, { mcpAccess: 'off' }, '00000000-0000-4000-8000-0000000000aa');
    expect((await rpc('switch', toolCall('search', { query: 'x' }))).status).toBe(404);
    await service.updateSearchExperience(experience, { mcpAccess: 'open' }, '00000000-0000-4000-8000-0000000000aa');
    expect((await rpc('switch', toolCall('search', { query: 'x' }))).status).toBe(200);
  });
});

describe('limits', () => {
  beforeEach(() => rateLimiter.clear());

  it('counts tool calls per caller, answers 429 with Retry-After, and does not count listing tools', async () => {
    const ip = '203.0.113.7';
    for (let i = 0; i < 5; i++) {
      expect((await rpc('limited', { jsonrpc: '2.0', id: i, method: 'tools/list' }, {}, ip)).status).toBe(200);
    }
    expect((await rpc('limited', toolCall('search', { query: 'a' }), {}, ip)).status).toBe(200);
    expect((await rpc('limited', toolCall('search', { query: 'b' }), {}, ip)).status).toBe(200);
    const third = await rpc('limited', toolCall('search', { query: 'c' }), {}, ip);
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBeTruthy();
    // Still listed
    expect((await rpc('limited', { jsonrpc: '2.0', id: 9, method: 'tools/list' }, {}, ip)).status).toBe(200);
  });

  it('holds the experience to its own total across callers', async () => {
    // 3 calls an experience a minute: three callers use it up, a fourth is refused
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
      expect((await rpc('limited', toolCall('search', { query: 'a' }), {}, ip)).status).toBe(200);
    }
    expect((await rpc('limited', toolCall('search', { query: 'a' }), {}, '198.51.100.4')).status).toBe(429);
  });
});

describe('the search tool', () => {
  it('returns id, title, url and snippet from the display fields, as structured content and the same JSON as text', async () => {
    const res = await rpc('es', toolCall('search', { query: 'charging' }));
    const { result } = await answerOf(res);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.results).toEqual([
      { id: `external:${sources.es}:a1`, title: 'Wireless charging', url: 'https://docs.example.test/charging', snippet: 'How to charge without a cable.' },
      { id: `external:${sources.es}:a2`, title: 'Warranty', url: 'https://docs.example.test/warranty', snippet: 'What the warranty covers.' },
    ]);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it('records the search as coming from an AI app', async () => {
    await rpc('es', toolCall('search', { query: 'charging' }));
    expect(tracked.searches.map((s) => s.source)).toEqual(['mcp']);
  });

  it('never returns a field the source keeps out of responses, not even one the display config names', async () => {
    const res = await rpc('hidden', toolCall('search', { query: 'charging' }));
    const text = await res.text();
    expect(text).toContain('Wireless charging');
    expect(text).not.toContain('SECRET-NOTE');
  });

  it('works on a managed index, naming the index in each hit id', async () => {
    managed.search.mockResolvedValue({
      hits: [{ id: 'd1', score: 1, source: { title: 'Managed doc', url: '/docs/d1', summary: 'In an index.' } }],
      total: { value: 1, relation: 'eq' },
      took: 1,
      pagination: { page: 1, pageSize: 10, totalPages: 1, totalItems: 1, hasNextPage: false, hasPreviousPage: false },
    });
    const { result } = await answerOf(await rpc('managed', toolCall('search', { query: 'doc' })));
    expect(result.structuredContent.results).toEqual([{ id: `index:${sources.managed}:d1`, title: 'Managed doc', url: '/docs/d1', snippet: 'In an index.' }]);
  });

  it('answers a failing source with an error result an AI app can read, not a stack trace', async () => {
    vi.stubGlobal('fetch', async () => new Response('{"error":"boom"}', { status: 500, headers: { 'content-type': 'application/json' } }));
    const { result } = await answerOf(await rpc('es', toolCall('search', { query: 'charging' })));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toMatch(/boom|es\.example/);
  });
});

describe('the fetch tool', () => {
  const fetchDoc = async (slug: string, id: string) => (await answerOf(await rpc(slug, toolCall('fetch', { id })))).result;

  it('gets a document of an external Elasticsearch index by its _id, with the fields it shows', async () => {
    const result = await fetchDoc('es', `external:${sources.es}:a1`);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      id: `external:${sources.es}:a1`,
      title: 'Wireless charging',
      url: 'https://docs.example.test/charging',
      metadata: { price: 12 },
    });
    expect(result.structuredContent.text).toContain('How to charge without a cable.');
    expect(JSON.stringify(result)).not.toContain('SECRET-NOTE');
    expect(engines.requests.some((r) => r.method === 'GET' && r.url.includes('/articles/_doc/a1'))).toBe(true);
  });

  it('gets a document of an external Azure AI Search index by its key', async () => {
    const result = await fetchDoc('azure', `external:${sources.azure}:a2`);
    expect(result.structuredContent).toMatchObject({ title: 'Warranty', url: 'https://docs.example.test/warranty' });
    expect(JSON.stringify(result)).not.toContain('SECRET-NOTE');
    expect(engines.requests.some((r) => r.method === 'GET' && r.url.includes("/docs('a2')"))).toBe(true);
  });

  it('finds a Sitecore Search document with an id filter, as that source has no get-by-id', async () => {
    const result = await fetchDoc('sitecore', `external:${sources.sitecore}:a2`);
    expect(result.structuredContent).toMatchObject({ title: 'Warranty' });
    expect(JSON.stringify(result)).not.toContain('SECRET-NOTE');
    const sent = engines.requests.find((r) => r.url.startsWith('https://discover.example.test'))!.body as { widget: { items: Array<{ search: { filter: unknown } }> } };
    expect(JSON.stringify(sent.widget.items[0].search.filter)).toContain('"name":"id"');
    expect(JSON.stringify(sent.widget.items[0].search.filter)).toContain('"value":"a2"');
  });

  it('gets a document of a managed index', async () => {
    managed.get.mockResolvedValue({ id: 'd1', fields: { title: 'Managed doc', summary: 'In an index.', url: '/docs/d1' }, indexId: sources.managed, indexName: 'docs-idx' });
    const result = await fetchDoc('managed', `index:${sources.managed}:d1`);
    expect(managed.get).toHaveBeenCalledWith(sources.managed, 'd1');
    expect(result.structuredContent).toMatchObject({ id: `index:${sources.managed}:d1`, title: 'Managed doc', url: '/docs/d1' });
  });

  it("cuts a long document's text", async () => {
    managed.get.mockResolvedValue({ id: 'd1', fields: { title: 'Long', summary: 'x'.repeat(50_000) }, indexId: sources.managed, indexName: 'docs-idx' });
    const result = await fetchDoc('managed', `index:${sources.managed}:d1`);
    expect(result.structuredContent.text.length).toBeLessThanOrEqual(20_000);
  });

  it("answers an id from another experience's source, or a made-up one, with an error and never asks that source", async () => {
    // The id names the first experience's source: this experience doesn't use it
    const foreign = await fetchDoc('other', `external:${sources.es}:a1`);
    expect(foreign.isError).toBe(true);
    expect(JSON.stringify(foreign)).not.toContain('Wireless charging');
    expect(engines.requests.filter((r) => r.url.startsWith('https://es.example.test'))).toEqual([]);
    // A source of the other kind with the same uuid is not the same source
    expect((await fetchDoc('es', `index:${sources.es}:a1`)).isError).toBe(true);
    expect((await fetchDoc('es', 'a1')).isError).toBe(true);
    expect((await fetchDoc('es', `external:${sources.es}:missing`)).isError).toBe(true);
  });
});

describe('the protocol', () => {
  it('lists the two read-only tools with their titles', async () => {
    const { result } = await answerOf(await rpc('es', { jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    expect(result.tools.map((t: { name: string; title: string; annotations: unknown }) => [t.name, t.title, t.annotations])).toEqual([
      ['search', 'Search', { readOnlyHint: true, destructiveHint: false, openWorldHint: false }],
      ['fetch', 'Get document', { readOnlyHint: true, destructiveHint: false, openWorldHint: false }],
    ]);
    expect(result.tools[0].description).toContain('Docs es');
    expect(result.tools[0].description).toContain('Help articles');
  });

  it('answers an unknown tool with a JSON-RPC error', async () => {
    const body = await answerOf(await rpc('es', toolCall('delete_everything', {})));
    expect(body.error ?? body.result?.isError).toBeTruthy();
  });

  it('exports POST only: GET and DELETE are answered 405 by the framework', async () => {
    const mod = await import('@/app/api/v1/mcp/[slug]/route');
    expect(Object.keys(mod).sort()).toEqual(['POST']);
  });
});

describe('the REST documents route, which shares the lookup', () => {
  it("finds a document of an external source and shows it the way search does (not-retrievable fields left out)", async () => {
    const [{ accessToken }] = await testDb.db.select().from(searchExperiences).where(eq(searchExperiences.id, ids.es));
    const res = await getDocumentRest(
      new NextRequest('http://interakt.test/api/v1/documents/a1', { headers: { 'x-access-token': accessToken, 'x-forwarded-for': '10.9.9.9' } }),
      { params: Promise.resolve({ documentId: 'a1' }) },
    );
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.document).toMatchObject({ id: 'a1', indexId: sources.es, fields: { title: 'Wireless charging' } });
    expect(JSON.stringify(data)).not.toContain('SECRET-NOTE');
    const missing = await getDocumentRest(
      new NextRequest('http://interakt.test/api/v1/documents/zzz', { headers: { 'x-access-token': accessToken, 'x-forwarded-for': '10.9.9.9' } }),
      { params: Promise.resolve({ documentId: 'zzz' }) },
    );
    expect(missing.status).toBe(404);
  });
});
