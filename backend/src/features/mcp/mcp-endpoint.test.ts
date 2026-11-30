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
const logged = vi.hoisted(() => ({ infos: [] as string[] }));
vi.mock('@/shared/logger/logger', async (original) => {
  const real = await original<typeof import('@/shared/logger/logger')>();
  return {
    ...real,
    createLogger: (name: string) => {
      const logger = real.createLogger(name);
      if (name !== 'mcp-tools') return logger;
      return new Proxy(logger, { get: (target, key) => (key === 'info' ? (message: string) => { logged.infos.push(message); } : Reflect.get(target, key)) });
    },
  };
});
const understanding = vi.hoisted(() => ({ rewrites: [] as string[], interpretedWithModel: [] as string[] }));
vi.mock('@/features/search-experience/query-interpreter', async (original) => {
  const real = await original<typeof import('@/features/search-experience/query-interpreter')>();
  return {
    ...real,
    rewriteQueryForExternalSearch: async (input: Parameters<typeof real.rewriteQueryForExternalSearch>[0]) => {
      understanding.rewrites.push(input.query);
      return { query: input.query, outcome: 'skipped' } as Awaited<ReturnType<typeof real.rewriteQueryForExternalSearch>>;
    },
    applyQueryInterpretation: async (input: Parameters<typeof real.applyQueryInterpretation>[0]) => {
      if (input.aiConfig?.enabled && input.aiConfig.queryUnderstanding?.enabled) understanding.interpretedWithModel.push(input.query);
      return { query: input.query, filters: input.clientFilters };
    },
  };
});
const managed = vi.hoisted(() => ({ get: vi.fn(), search: vi.fn() }));
vi.mock('@/features/search/search.service', async (original) => ({
  ...(await original<typeof import('@/features/search/search.service')>()),
  getDocumentByIdFromIndex: managed.get,
  searchById: managed.search,
}));

import { DISPLAY_CONFIG_WITH_HIDDEN_DESCRIPTION, seedExperience, seedSources, stubEngines, wentTo, type EngineCalls } from './mcp-test-fixture';

import { GET as getDocumentRest } from '@/app/api/v1/documents/[documentId]/route';
import { POST } from '@/app/api/v1/mcp/[slug]/route';
import { searchExperiences } from '@/db/schema';
import { forgetAzureKeyFields } from '@/features/data-source/external-search/engines/azure-ai-search';
import * as repository from '@/features/search-experience/search-experience.repository';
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
  ids.azureSku = await seedExperience(db, { slug: 'azuresku', external: [sources.azureSku] });
  ids.azureNoKey = await seedExperience(db, { slug: 'azurenokey', external: [sources.azureNoKey] });
  ids.partial = await seedExperience(db, { slug: 'partial', external: [sources.es, sources.azure] });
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
  forgetAzureKeyFields();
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

/** A request with a body of our own making (a stream with no Content-Length, a batch, text that isn't JSON) */
async function rawRpc(slug: string, body: BodyInit | null, headers: Record<string, string> = {}, ip = '192.0.2.50') {
  const res = await POST(
    new NextRequest(`http://interakt.test/api/v1/mcp/${slug}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': ip, ...headers },
      body,
      duplex: 'half',
    }),
    { params: Promise.resolve({ slug }) },
  );
  return new Response(await res.text(), res);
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

  it('stops a flood from one caller before looking anything up, whatever the address or method', async () => {
    const ip = '203.0.113.99';
    const lookups = vi.spyOn(repository, 'getSearchExperienceBySlug');
    for (let i = 0; i < 300; i++) {
      expect((await rpc(`no-such-${i % 3}`, { jsonrpc: '2.0', id: i, method: 'tools/list' }, {}, ip)).status).toBe(404);
    }
    expect(lookups).toHaveBeenCalled();
    lookups.mockClear();
    const refused = await rpc('es', { jsonrpc: '2.0', id: 301, method: 'tools/list' }, {}, ip);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBeTruthy();
    expect(lookups).not.toHaveBeenCalled();
    // Another caller is not affected
    expect((await rpc('es', { jsonrpc: '2.0', id: 302, method: 'tools/list' }, {}, '203.0.113.100')).status).toBe(200);
    lookups.mockRestore();
  }, 30_000);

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

describe('the request body', () => {
  beforeEach(() => rateLimiter.clear());

  it('refuses a body larger than 100 KB that says so in Content-Length (413)', async () => {
    const res = await rawRpc('es', JSON.stringify({ pad: 'x'.repeat(150_000) }));
    expect(res.status).toBe(413);
    expect(engines.requests).toEqual([]);
  });

  it('refuses a body sent in chunks past the cap, without ever holding it whole (413)', async () => {
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        // 64 KB a piece, for ever: only the cap stops the reader
        sent += 64_000;
        controller.enqueue(new TextEncoder().encode('x'.repeat(64_000)));
      },
    });
    const res = await rawRpc('es', stream);
    expect(res.status).toBe(413);
    expect(sent).toBeLessThan(1_000_000);
  });

  it('answers text that is not JSON with a JSON-RPC parse error (400), and an empty body the same', async () => {
    for (const body of ['{"jsonrpc":', '']) {
      const res = await rawRpc('es', body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
  });

  it('counts each tools/call of a batch (and not the other messages in it)', async () => {
    // 2 calls a minute for 'limited': a batch of three is over it, before anything runs
    const calls = [1, 2, 3].map((id) => toolCall('search', { query: 'a' }, id));
    expect((await rawRpc('limited', JSON.stringify(calls))).status).toBe(429);
    expect(engines.requests).toEqual([]);
    // A batch of listings is free, however long
    const lists = [1, 2, 3, 4, 5].map((id) => ({ jsonrpc: '2.0', id, method: 'tools/list' }));
    expect((await rawRpc('limited', JSON.stringify(lists), {}, '192.0.2.51')).status).not.toBe(429);
  });
});

describe('the search tool', () => {
  it('returns id, title, url and snippet from the display fields, as structured content and the same JSON as text', async () => {
    const res = await rpc('es', toolCall('search', { query: 'charging' }));
    const { result } = await answerOf(res);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.results).toEqual([
      { id: `external:${sources.es}:a1`, fetchable: true, title: 'Wireless charging', url: 'https://docs.example.test/charging', snippet: 'How to charge without a cable.' },
      { id: `external:${sources.es}:a2`, fetchable: true, title: 'Warranty', url: 'https://docs.example.test/warranty', snippet: 'What the warranty covers.' },
    ]);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it("never runs Interakt's query understanding model, even on an experience that has it on", async () => {
    const ai = { enabled: true, queryUnderstanding: { enabled: true } };
    await seedExperience(testDb.db, { slug: 'qu-ext', external: [sources.es], aiConfig: ai });
    await seedExperience(testDb.db, { slug: 'qu-managed', managed: [sources.managed], aiConfig: ai });
    managed.search.mockResolvedValue({ hits: [], total: { value: 0, relation: 'eq' } });
    understanding.rewrites.length = 0;
    understanding.interpretedWithModel.length = 0;
    expect((await answerOf(await rpc('qu-ext', toolCall('search', { query: 'charging' })))).result.isError).toBeFalsy();
    await rpc('qu-managed', toolCall('search', { query: 'pans' }));
    expect(understanding.rewrites).toEqual([]);
    expect(understanding.interpretedWithModel).toEqual([]);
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
    expect(result.structuredContent.results).toEqual([{ id: `index:${sources.managed}:d1`, fetchable: true, title: 'Managed doc', url: '/docs/d1', snippet: 'In an index.' }]);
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
    expect(engines.requests.some((r) => r.method === 'POST' && r.host === 'es.example.test' && r.path === '/articles/_search' && JSON.stringify(r.body).includes('"ids":{"values":["a1"]}'))).toBe(true);
  });

  it('gets a document of an external Azure AI Search index by its key', async () => {
    const result = await fetchDoc('azure', `external:${sources.azure}:a2`);
    expect(result.structuredContent).toMatchObject({ title: 'Warranty', url: 'https://docs.example.test/warranty' });
    expect(JSON.stringify(result)).not.toContain('SECRET-NOTE');
    expect(engines.requests.some((r) => r.method === 'GET' && r.host === 'azure.example.test' && r.path === "/indexes/articles/docs('a2')?api-version=2024-07-01")).toBe(true);
  });

  it('finds a Sitecore Search document with an id filter, as that source has no get-by-id', async () => {
    const result = await fetchDoc('sitecore', `external:${sources.sitecore}:a2`);
    expect(result.structuredContent).toMatchObject({ title: 'Warranty' });
    expect(JSON.stringify(result)).not.toContain('SECRET-NOTE');
    const sent = engines.requests.find((r) => wentTo(r, 'discover.example.test'))!.body as { widget: { items: Array<{ search: { filter: unknown } }> } };
    expect(JSON.stringify(sent.widget.items[0].search.filter)).toContain('"name":"id"');
    expect(JSON.stringify(sent.widget.items[0].search.filter)).toContain('"value":"a2"');
  });

  it('gets a document of a managed index', async () => {
    managed.get.mockResolvedValue({ id: 'd1', fields: { title: 'Managed doc', summary: 'In an index.', url: '/docs/d1' }, indexId: sources.managed, indexName: 'docs-idx' });
    const result = await fetchDoc('managed', `index:${sources.managed}:d1`);
    expect(managed.get).toHaveBeenCalledWith(sources.managed, 'd1', { asSearchShows: true });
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
    expect(engines.requests.filter((r) => wentTo(r, 'es.example.test'))).toEqual([]);
    // A source of the other kind with the same uuid is not the same source
    expect((await fetchDoc('es', `index:${sources.es}:a1`)).isError).toBe(true);
    expect((await fetchDoc('es', 'a1')).isError).toBe(true);
    expect((await fetchDoc('es', `external:${sources.es}:missing`)).isError).toBe(true);
  });
});

describe('fetch when things go wrong', () => {
  const fetchDoc = async (slug: string, id: string) => answerOf(await rpc(slug, toolCall('fetch', { id })));

  it('treats a key Azure rejects as malformed (400) as a document that is not there, not a source failure', async () => {
    engines = stubEngines({ azureGetStatus: 400 });
    const res = await rpc('azure', toolCall('fetch', { id: `external:${sources.azure}:bad key` }));
    expect(res.status).toBe(200);
    const { result } = await answerOf(res);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Document not found.');
  });

  it('answers the REST route 404, not a failure, for a key Azure rejects', async () => {
    engines = stubEngines({ azureGetStatus: 400 });
    const [{ accessToken }] = await testDb.db.select().from(searchExperiences).where(eq(searchExperiences.id, ids.azure));
    const res = await getDocumentRest(
      new NextRequest('http://interakt.test/api/v1/documents/bad', { headers: { 'x-access-token': accessToken, 'x-forwarded-for': '10.8.8.8' } }),
      { params: Promise.resolve({ documentId: 'bad' }) },
    );
    expect(res.status).toBe(404);
  });

  it('answers an error result, not a 500, when the source is down, and does not leak what the engine said', async () => {
    engines = stubEngines({ down: true });
    for (const [slug, source] of [['es', sources.es], ['azure', sources.azure], ['sitecore', sources.sitecore]] as const) {
      const res = await rpc(slug, toolCall('fetch', { id: `external:${source}:a1` }));
      expect(res.status, slug).toBe(200);
      const { result } = await answerOf(res);
      expect(result.isError, slug).toBe(true);
      expect(JSON.stringify(result), slug).not.toMatch(/example\.test|down/);
      expect(result.content[0].text, slug).not.toBe('Document not found.');
    }
  });

  it('answers the REST documents route with an error that does not repeat what a failing engine said', async () => {
    engines = stubEngines({ down: true });
    for (const id of [ids.es, ids.azure, ids.sitecore]) {
      const [{ accessToken }] = await testDb.db.select().from(searchExperiences).where(eq(searchExperiences.id, id));
      const res = await getDocumentRest(
        new NextRequest('http://interakt.test/api/v1/documents/a1', { headers: { 'x-access-token': accessToken, 'x-forwarded-for': '10.7.7.7' } }),
        { params: Promise.resolve({ documentId: 'a1' }) },
      );
      expect(res.status).toBe(503);
      const body = await res.text();
      expect(JSON.parse(body)).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
      expect(body).not.toMatch(/example\.test|"down"|\bdown\b/);
    }
  });

  it('finds another source\'s document when one source is down', async () => {
    engines = stubEngines({ down: ['azure.example.test'] });
    // The id names the Elasticsearch source: only it is asked, so the Azure outage does not matter
    expect((await fetchDoc('partial', `external:${sources.es}:a1`)).result.isError).toBeFalsy();
    expect((await fetchDoc('partial', `external:${sources.azure}:a1`)).result.isError).toBe(true);
  });

  it('is a source failure, not "not found", when Elasticsearch says the index is missing or refuses the request', async () => {
    for (const [status, error] of [[404, { type: 'index_not_found_exception', reason: 'no such index' }], [401, { type: 'security_exception', reason: 'bad key' }], [400, { type: 'illegal_argument_exception', reason: 'bad' }]] as const) {
      vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error, status }), { status, headers: { 'content-type': 'application/json' } }));
      const { result } = await fetchDoc('es', `external:${sources.es}:a1`);
      expect(result.isError, String(status)).toBe(true);
      expect(result.content[0].text, String(status)).not.toBe('Document not found.');
    }
  });

  it("gives every Azure search hit an id that fetch finds, from the index's own key field (an index keyed on sku)", async () => {
    const { result } = await answerOf(await rpc('azuresku', toolCall('search', { query: 'charging' })));
    const hit = result.structuredContent.results[0];
    expect(hit.id).toBe(`external:${sources.azureSku}:a1`);
    // The key field comes from the stored schema: no request for the index definition (it needs an admin key)
    expect(engines.requests.filter((r) => /^\/indexes\/[^/]+$/.test(new URL(r.path, 'https://x.test').pathname))).toEqual([]);
    const doc = (await fetchDoc('azuresku', hit.id)).result;
    expect(doc.isError).toBeFalsy();
    expect(doc.structuredContent).toMatchObject({ title: 'Wireless charging' });
  });
});

describe('a source whose schema was saved before keys were recorded', () => {
  it('reads the key from the index once, so every hit has an id that fetch finds', async () => {
    const { result } = await answerOf(await rpc('azurenokey', toolCall('search', { query: 'charging' })));
    const hit = result.structuredContent.results[0];
    expect(hit.id).toBe(`external:${sources.azureNoKey}:a1`);
    expect(hit.fetchable).toBe(true);
    const doc = (await answerOf(await rpc('azurenokey', toolCall('fetch', { id: hit.id })))).result;
    expect(doc.structuredContent).toMatchObject({ title: 'Wireless charging' });
  });
});

describe('a source whose hits have no usable id', () => {
  it('returns each hit without an id, says it cannot be fetched, and logs the source once', async () => {
    engines = stubEngines({ azureDefinitionStatus: 403 });
    for (let i = 0; i < 2; i++) {
      const { result } = await answerOf(await rpc('azurenokey', toolCall('search', { query: 'charging' })));
      const { results, note } = result.structuredContent;
      expect(results.map((r: { id: unknown; fetchable: boolean; title: string }) => [r.id, r.fetchable, r.title])).toEqual([[null, false, 'Wireless charging'], [null, false, 'Warranty']]);
      expect(note).toMatch(/cannot be fetched/);
    }
    expect(logged.infos.filter((m) => /no id/.test(m))).toHaveLength(1);
  });

  it('marks hits with an id as fetchable', async () => {
    const { result } = await answerOf(await rpc('es', toolCall('search', { query: 'charging' })));
    expect(result.structuredContent.results.every((r: { fetchable: boolean }) => r.fetchable)).toBe(true);
    expect(result.structuredContent.note).toBeUndefined();
  });
});

describe('the 2026-07-28 request shape', () => {
  beforeEach(() => rateLimiter.clear());
  const envelope = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'c', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
  const modern = (method: string, params: Record<string, unknown> = {}, headerMethod = method, ip = '192.0.2.77') =>
    rpc('limited', { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: envelope } },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': headerMethod, ...(method === 'tools/call' && { 'mcp-name': 'search' }) }, ip);

  it('counts tools/call, answering 429 past the limit, and does not count server/discover or tools/list', async () => {
    for (let i = 0; i < 4; i++) {
      expect((await modern('server/discover')).status).toBe(200);
      expect((await modern('tools/list')).status).toBe(200);
    }
    expect((await modern('tools/call', { name: 'search', arguments: { query: 'a' } })).status).toBe(200);
    expect((await modern('tools/call', { name: 'search', arguments: { query: 'b' } })).status).toBe(200);
    const third = await modern('tools/call', { name: 'search', arguments: { query: 'c' } });
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBeTruthy();
  });

  it('counts a request whose header says tools/call even when its body says otherwise', async () => {
    // The SDK itself refuses the mismatch (400); it was counted first
    expect((await modern('tools/list', {}, 'tools/call')).status).not.toBe(429);
    expect((await modern('tools/list', {}, 'tools/call')).status).not.toBe(429);
    expect((await modern('tools/list', {}, 'tools/call')).status).toBe(429);
  });
});

describe('partial results', () => {
  it('flags a search as partial when one source failed and another answered', async () => {
    engines = stubEngines({ down: ['azure.example.test'] });
    const { result } = await answerOf(await rpc('partial', toolCall('search', { query: 'charging' })));
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.partial).toBe(true);
    expect(result.structuredContent.results.length).toBeGreaterThan(0);
  });

  it('does not flag it when every source answered', async () => {
    const { result } = await answerOf(await rpc('partial', toolCall('search', { query: 'charging' })));
    expect(result.structuredContent.partial).toBeUndefined();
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
