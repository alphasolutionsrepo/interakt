// src/features/mcp/mcp-endpoint.e2e.test.ts

/**
 * An MCP client talking to a real HTTP server in front of the route: our own MCP client
 * (the one chat tools use) in the 2025-06-18 protocol, and raw requests in the 2026-07-28
 * protocol, which has no handshake and carries its envelope in every request. A loopback
 * node:http server forwards each request to the route handler; the engines are stubbed.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
vi.mock('@/features/auth/auth.api.handlers', () => ({ auth: async () => null }));
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
const spans = vi.hoisted(() => ({ attributes: [] as Array<Record<string, unknown>> }));
vi.mock('@/features/telemetry', async (original) => {
  const real = await original<typeof import('@/features/telemetry')>();
  return {
    ...real,
    withSpan: ((options: { attributes?: Record<string, unknown> }, fn: never) => {
      spans.attributes.push(options.attributes ?? {});
      return (real.withSpan as (o: unknown, f: unknown) => unknown)(options, fn);
    }) as typeof real.withSpan,
    flushTelemetry: vi.fn().mockResolvedValue(undefined),
    runWithTelemetryLevel: (_level: string, fn: () => unknown) => fn(),
    setExperienceTelemetryOverride: vi.fn(),
  };
});
const tracked = vi.hoisted(() => ({ searches: [] as Array<{ source?: string }> }));
vi.mock('@/features/analytics', () => ({ trackSearch: (event: { source?: string }) => { tracked.searches.push(event); } }));

import { seedExperience, seedSources, stubEngines } from './mcp-test-fixture';

import { POST } from '@/app/api/v1/mcp/[slug]/route';
import { callTool, probeAndDiscover } from '@/features/mcp-connection/mcp-client';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let server: http.Server;
let base = '';
let sources: Awaited<ReturnType<typeof seedSources>>;

/** Hands each request to the route handler, as Next would */
function serve(): http.Server {
  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const slug = req.url!.split('/').pop()!;
      const request = new NextRequest(`http://interakt.test${req.url}`, {
        method: req.method,
        headers: Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === 'string') as Array<[string, string]>),
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      const response = await POST(request, { params: Promise.resolve({ slug }) });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
  });
}

beforeAll(async () => {
  testDb = await createAppTestDb();
  sources = await seedSources(testDb.db);
  await seedExperience(testDb.db, { slug: 'docs', external: [sources.es] });
  server = serve();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/mcp`;
}, 60_000);
afterAll(async () => { server.close(); await testDb.close(); });
beforeEach(() => { stubEngines(); tracked.searches = []; spans.attributes = []; });
afterEach(() => vi.unstubAllGlobals());

const config = (slug: string) => ({ serverUrl: `${base}/${slug}`, transport: 'streamable-http' as const });

describe('our own MCP client (2025-06-18)', () => {
  it('discovers the search and fetch tools', async () => {
    const catalog = await probeAndDiscover(config('docs'));
    expect(catalog.tools.map((t) => t.name)).toEqual(['search', 'fetch']);
    expect(catalog.tools[0].inputSchema).toMatchObject({ required: ['query'] });
  });

  it('searches, recording the search as coming from an AI app, then fetches a hit by its id', async () => {
    const found = await callTool(config('docs'), 'search', { query: 'charging' });
    expect(found.isError).toBeFalsy();
    const hits = (found.structuredContent as { results: Array<{ id: string; title: string }> }).results;
    expect(hits.map((h) => h.title)).toEqual(['Wireless charging', 'Warranty']);
    expect(tracked.searches.map((s) => s.source)).toEqual(['mcp']);

    const doc = await callTool(config('docs'), 'fetch', { id: hits[0].id });
    expect(doc.isError).toBeFalsy();
    expect(doc.structuredContent).toMatchObject({ id: hits[0].id, title: 'Wireless charging', metadata: { price: 12 } });
  });

  it('is told an unknown experience is not found', async () => {
    await expect(probeAndDiscover(config('nothing-here'))).rejects.toThrow(/404/);
  });
});

describe('a client of the 2026-07-28 protocol', () => {
  const envelope = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'modern-test-client', version: '9.9' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const modern = (method: string, params: Record<string, unknown>, name?: string) =>
    fetch(`${base}/docs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(name && { 'mcp-name': name }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: envelope } }),
    });
  const read = async (res: Response) => {
    const text = await res.text();
    return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text) as { result?: any; error?: unknown }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  it('discovers the server without a handshake', async () => {
    const res = await modern('server/discover', {});
    expect(res.status).toBe(200);
    const { result } = await read(res);
    expect(JSON.stringify(result)).toContain('2026-07-28');
  });

  it('lists the tools with their titles and read-only hints', async () => {
    const { result } = await read(await modern('tools/list', {}));
    expect(result.tools.map((t: { name: string; title: string; annotations: { readOnlyHint: boolean } }) => [t.name, t.title, t.annotations.readOnlyHint])).toEqual([
      ['search', 'Search', true],
      ['fetch', 'Get document', true],
    ]);
  });

  it('calls a tool, and the search records which AI app asked', async () => {
    const { result } = await read(await modern('tools/call', { name: 'search', arguments: { query: 'charging' } }, 'search'));
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.results).toHaveLength(2);
    expect(tracked.searches.map((s) => s.source)).toEqual(['mcp']);
    expect(spans.attributes.some((a) => a['alpha.mcp.client_name'] === 'modern-test-client')).toBe(true);
  });
});
