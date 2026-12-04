// src/features/mcp-oauth/external-tools.integration.test.ts

/**
 * connect_external_index on the real services and a real database (PGlite): the data source,
 * its demo tag and the connection check run as in production. Only the network is stubbed, at
 * fetch (hosts under example.test, never a real engine and never a server on this machine's
 * 9200); the redirect cases use small local servers. Covers the three engines, a failed check,
 * a key that is missing, not marked or not allowed, the redirect rule, and that the key's value
 * and the address never reach an answer, the change record or a log line.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerSetupTool, type McpConnection } from './admin-mcp-tools';
import { demoInfo } from './demo-tag';
import { EXTERNAL_SETUP_TOOLS } from './external-tools';
import { ToolRefusal } from './tool-types';

import { performHealthCheck } from '@/features/data-source/data-source.service';
import { getExternalSourceDocument, searchExternalSource } from '@/features/data-source/external-search/external-search.service';

import { aiAppActivity } from '@/db/schema/ai-app-activity.schema';
import { dataSources } from '@/db/schema/data-sources.schema';
import { demoItems } from '@/db/schema/demo-items.schema';
import { secrets } from '@/db/schema/secrets.schema';
import { user } from '@/db/schema/users.schema';
import { AccessDeniedError } from '@/features/access/access-policy';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS, DEMO_BUILDER_DEFAULT_PERMISSIONS, EDITOR_DEFAULT_PERMISSIONS, effectivePermissions, type Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import type { LogLine } from '@/shared/test/log-recorder';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
vi.mock('./pairing', () => ({ isPaired: async () => true, currentCode: async () => ({ code: '000000', secondsLeft: 60 }), codeInstructions: () => 'Enter the code.' }));
// Names resolve to the addresses set here (a public one when not set): no network in tests
const dns = vi.hoisted(() => ({ answers: {} as Record<string, string[]> }));
vi.mock('node:dns/promises', () => ({ lookup: async (host: string) => (dns.answers[host] ?? ['93.184.216.34']).map((address) => ({ address, family: 4 })) }));
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
// The vault holds no real value here: the key is a known marker, so a test can look for it anywhere
const KEY = 'canary-key-value-7f3a';
vi.mock('@/features/secrets/secrets.service', async (original) => ({
  ...((await original()) as object),
  resolveSecret: async () => KEY,
}));

const USER = '00000000-0000-4000-8000-0000000000b1';
const role = (permissions: readonly Permission[]): UserAccess => ({ userId: USER, roleId: 'r1', roleName: 'Role', isAdmin: false, permissions: new Set(effectivePermissions([...permissions])) });
const admin: UserAccess = { userId: USER, roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
const manager = role(['data-sources:edit', 'playground:use', 'secrets:manage']);
const builder = role(DEMO_BUILDER_DEFAULT_PERMISSIONS);
const editor = role(EDITOR_DEFAULT_PERMISSIONS);

const tool = EXTERNAL_SETUP_TOOLS.find((t) => t.name === 'connect_external_index')!;
type Out = { data: Record<string, unknown>; summary: string; outcome?: string };
const connect = (args: Record<string, unknown>, access: UserAccess = admin) => tool.run(args, { access, clientId: 'app-1', grantId: 'g1' }) as Promise<Out>;

let n = 0;
const nextName = () => `Store catalog ${++n}`;

type Seen = { method: string; host: string; path: string; headers: string };
let seen: Seen[] = [];
/** When set, every request that carries the key is answered with this status (the engine refusing the key) */
const refuse: { status?: number; exceptSearch?: boolean; statsOnly?: boolean; missingIndex?: boolean; searchStatus?: number } = {};
const BODY_WORDS = 'bodyleak-5e1c';
const isSearch = (path: string) => path.endsWith('/_search') || path.includes('/docs/search');
// Making the answer fail on demand, for the test that a connected source is kept
const describing = vi.hoisted(() => ({ fails: false }));
vi.mock('@/features/data-source/data-source.service', async (original) => {
  const real = (await original()) as typeof import('@/features/data-source/data-source.service');
  return { ...real, getDataSourceById: (...args: Parameters<typeof real.getDataSourceById>) => (describing.fails ? Promise.reject(new Error('read broke')) : real.getDataSourceById(...args)) };
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const SITECORE_ANSWER = { widgets: [{ rfk_id: 'rfk_x', total_item: 1, content: [{ id: 'a', title: 'Linen shirt', price: 10 }] }] };

/** The engines as they answer a connection check: reachable, with stats, fields and a sample. Hosts under example.test only. */
function stubEngines() {
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.hostname === '127.0.0.1') return realFetch(input, init);
    const method = init?.method ?? 'GET';
    seen.push({ method, host: target.host, path: target.pathname + target.search, headers: JSON.stringify(init?.headers ?? {}) });
    if (refuse.searchStatus && isSearch(target.pathname)) return new Response(`${BODY_WORDS} ${JSON.stringify(init?.headers ?? {})}`, { status: refuse.searchStatus });
    const refusedHere = refuse.statsOnly ? target.pathname.endsWith('/stats') || target.pathname.endsWith('_stats/docs,store') : !(refuse.exceptSearch && isSearch(target.pathname));
    if (refuse.status && JSON.stringify(init?.headers ?? {}).includes(KEY) && refusedHere) return json({ error: 'refused' }, refuse.status);
    if (refuse.missingIndex && target.pathname.length > 1) return json({ error: 'index_not_found_exception' }, 404);
    switch (target.host) {
      case 'es.example.test':
        if (target.pathname === '/') return json({});
        if (target.pathname.endsWith('/_stats/docs,store')) return json({ _all: { primaries: { docs: { count: 42 }, store: { size_in_bytes: 100 } } } });
        if (target.pathname.endsWith('/_mapping')) return json({ shop: { mappings: { properties: { title: { type: 'text' }, price: { type: 'float' } } } } });
        return json({ hits: { total: { value: 1 }, hits: [{ _id: '1', _source: { title: 'Linen shirt', price: 10 } }] } });
      case 'azure.example.test':
        if (target.pathname === '/') return json({}, 404);
        if (target.pathname.endsWith('/stats')) return json({ documentCount: 7, storageSize: 10 });
        if (target.pathname.endsWith('/docs/search')) return json({ '@odata.count': 1, value: [{ id: '1', title: 'Linen shirt' }] });
        return json({ name: 'shop', fields: [{ name: 'id', type: 'Edm.String', key: true, retrievable: true }, { name: 'title', type: 'Edm.String', searchable: true, retrievable: true }] });
      case 'discover.example.test':
        return json(SITECORE_ANSWER);
      case 'leaky.example.test':
        if (target.pathname === '/') return json({});
        if (target.pathname.endsWith('/_mapping')) return new Response(`<html>${BODY_WORDS}</html>`, { status: 200 });
        return json({ hits: { total: { value: 0 }, hits: [] } });
      case 'leaky-discover.example.test':
        return new Response(BODY_WORDS, { status: 500 });
      case 'degraded.example.test':
        if (target.pathname === '/') return json({}, 500);
        return json({ hits: { total: { value: 1 }, hits: [{ _id: '1', _source: { title: 'Linen shirt' } }] } });
      case 'down.example.test':
        throw new TypeError('fetch failed');
      default:
        return json({ error: 'unexpected call' }, 500);
    }
  });
}

const ENGINES = [
  { provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', label: 'Elasticsearch', extra: {} },
  { provider: 'azure_ai_search', url: 'https://azure.example.test', indexName: 'shop', label: 'Azure AI Search', extra: {} },
  { provider: 'sitecore_search', url: 'https://discover.example.test/discover/v2/123', indexName: 'rfk_x', label: 'Sitecore Search', extra: { entity: 'content', locale: { country: 'us', language: 'en' } } },
] as const;

const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
const rows = async () => (await testDb.db.select().from(dataSources)).filter((r) => r.type === 'search_index_external');

beforeAll(async () => {
  testDb = await createAppTestDb();
  await testDb.db.insert(user).values({ id: USER, email: 'builder@x.test', roleId: ADMIN_ROLE_ID, isActive: true });
  await testDb.db.insert(secrets).values([
    { name: 'marked_key', encryptedValue: 'x', usableForDemos: true },
    { name: 'plain_key', encryptedValue: 'x' },
  ]);
}, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(() => { seen = []; logs.length = 0; refuse.status = undefined; refuse.exceptSearch = false; refuse.missingIndex = false; refuse.statsOnly = false; refuse.searchStatus = undefined; dns.answers = {}; describing.fails = false; stubEngines(); });
afterEach(() => vi.unstubAllGlobals());

describe.each(ENGINES)('connecting $label', ({ provider, url, indexName, label, extra }) => {
  it('saves the data source with its demo tag, reads the fields and says what it found', async () => {
    const name = nextName();
    const out = await connect({ name, provider, url, indexName, secretName: 'marked_key', ...extra });
    const id = out.data.dataSourceId as string;

    expect(out.outcome).toBeUndefined();
    expect(out.data).toMatchObject({ name, provider, status: 'healthy', demo: true, next: expect.stringContaining('create_search_experience') });
    expect(out.summary).toBe(`Connected ${label} index "${indexName}" as "${name}" (healthy)`);
    const fields = out.data.fields as Array<{ name: string; type: string; role: unknown; searchable: boolean; filterable: boolean }>;
    expect(fields.map((f) => f.name)).toContain('title');
    expect(Object.keys(fields[0]).sort()).toEqual(['filterable', 'name', 'role', 'searchable', 'type']);

    const [saved] = (await rows()).filter((r) => r.id === id);
    expect(saved).toMatchObject({ name, type: 'search_index_external', status: 'healthy' });
    expect(saved.config).toMatchObject({ provider, connection: { url, indexName, authType: 'api_key', credentials: { secretRef: 'marked_key' } }, healthCheck: { enabled: true, intervalMs: 60000 } });
    const [tag] = await testDb.db.select().from(demoItems).where(eq(demoItems.itemId, id));
    expect(tag).toMatchObject({ kind: 'data-source', userId: USER, clientId: 'app-1', grantId: 'g1', demoName: name });
    expect((await demoInfo('data-source', [id])).get(id)?.demoName).toBe(name);
  });
});

describe('the answer and the demo label', () => {
  it('counts the documents the engine reported, and uses the demo label when given', async () => {
    const out = await connect({ name: nextName(), demo: 'Spring launch', provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', authType: 'none' });
    expect(out.data.documentCount).toBe(42);
    expect((await demoInfo('data-source', [out.data.dataSourceId as string])).get(out.data.dataSourceId as string)?.demoName).toBe('Spring launch');
  });

  it('refuses a name another data source has, before saving anything', async () => {
    const name = nextName();
    await connect({ name, provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', authType: 'none' });
    const before = (await rows()).length;
    await expect(connect({ name, provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', authType: 'none' })).rejects.toThrow(`A data source with the name "${name}" already exists. Choose another name.`);
    expect((await rows()).length).toBe(before);
  });

  it('refuses Sitecore-only settings on another engine, an address that holds a password, and a key it was not told about', async () => {
    const before = (await rows()).length;
    const base = { name: nextName(), provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop' };
    await expect(connect({ ...base, authType: 'none', entity: 'content' })).rejects.toThrow(/for Sitecore Search only/);
    await expect(connect({ ...base, authType: 'none', url: 'https://user:pw@es.example.test' })).rejects.toThrow(/must not hold a user name or password/);
    await expect(connect({ ...base, authType: 'api_key' })).rejects.toThrow(/Say which stored key to use/);
    expect((await rows()).length).toBe(before);
  });
});

describe('a connection that fails the check', () => {
  it('removes the data source and its demo tag, and says what the check found', async () => {
    const name = nextName();
    const out = await connect({ name, provider: 'elasticsearch', url: 'https://down.example.test', indexName: 'shop', authType: 'none' });
    expect(out.outcome).toBe('failed');
    expect(String(out.data.note)).toMatch(/^The connection did not work and nothing was kept: Cannot reach elasticsearch at https:\/\/down\.example\.test/);
    expect(out.summary).toBe(`Could not connect "${name}" (Elasticsearch); it was removed`);
    expect((await rows()).filter((r) => r.name === name)).toEqual([]);
    expect((await testDb.db.select().from(demoItems)).filter((r) => r.demoName === name)).toEqual([]);
  });

  it('cuts what the engine said to 300 characters', async () => {
    const out = await connect({ name: nextName(), provider: 'elasticsearch', url: `https://down.example.test/${'a'.repeat(1000)}`, indexName: 'shop', authType: 'none' });
    expect(String(out.data.note).length).toBeLessThan(400);
  });
});

describe.each(ENGINES)('$label answering that it refuses the key', ({ provider, url, indexName, label, extra }) => {
  it.each([401, 403])('with HTTP %i keeps nothing, tags nothing, records a failure and says to check the key', async (status) => {
    refuse.status = status;
    const name = nextName();
    const tags = (await testDb.db.select().from(demoItems)).length;
    await testDb.db.delete(aiAppActivity);
    handlers.clear();
    registerSetupTool({ registerTool: (n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handlers.set(n, h); } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, tool as never);
    const answer = (await handlers.get(tool.name)!({ name, provider, url, indexName, secretName: 'marked_key', ...extra })) as { isError?: boolean; content: Array<{ text: string }> };

    expect(answer.isError).toBe(true);
    expect(JSON.parse(answer.content[0].text).note).toBe(`The index refused the key (${label} answered ${status}). Check the key saved as "marked_key"${status === 403 ? ` and the index name "${indexName}"` : ''} and try again.`);
    expect((await rows()).filter((r) => r.name === name)).toEqual([]);
    expect((await testDb.db.select().from(demoItems)).length).toBe(tags);
    const records = await testDb.db.select().from(aiAppActivity);
    expect(records.map((r) => [r.tool, r.outcome])).toEqual([['connect_external_index', 'failed']]);
    expect(records[0].summary).toBe(`Could not connect "${name}" (${label}); it was removed`);
    expect(JSON.stringify([answer, records, logs])).not.toContain(KEY);
  });
});

describe.each(ENGINES.filter((e) => e.provider !== 'sitecore_search'))('$label with a key that can search but not read fields or statistics', ({ provider, url, indexName, extra }) => {
  it.each([401, 403])('with HTTP %i keeps the source and says why no fields were found', async (status) => {
    refuse.status = status;
    refuse.exceptSearch = true;
    const name = nextName();
    const out = await connect({ name, provider, url, indexName, secretName: 'marked_key', ...extra });
    expect(out.outcome).toBeUndefined();
    expect(out.data.note).toBe("The key can search but can't read the index's fields, so no fields were found; that's normal for a query key. Fields can be set by hand on the data source page.");
    expect((await rows()).filter((r) => r.name === name)).toHaveLength(1);
    expect((await testDb.db.select().from(demoItems)).some((r) => r.demoName === name)).toBe(true);
  });
});

describe.each(ENGINES.filter((e) => e.provider !== 'sitecore_search'))('$label with an index name that is not there', ({ provider, url, indexName, extra }) => {
  it('removes the source and its tag, and says no index was found', async () => {
    refuse.missingIndex = true;
    const name = nextName();
    const out = await connect({ name, provider, url, indexName: 'nothing_here', secretName: 'marked_key', ...extra });
    expect(out.outcome).toBe('failed');
    expect(out.data.note).toBe('No index named "nothing_here" was found at that address.');
    expect((await rows()).filter((r) => r.name === name)).toEqual([]);
    expect((await testDb.db.select().from(demoItems)).some((r) => r.demoName === name)).toBe(false);
    expect(indexName).toBeTruthy();
  });
});

describe('what an answer says about the engine', () => {
  it('keeps what the engine\'s own answer said out of the answer, on a kept source and on a removed one', async () => {
    const kept = await connect({ name: nextName(), provider: 'elasticsearch', url: 'https://leaky.example.test', indexName: 'shop', authType: 'none' });
    expect(String(kept.data.message)).toContain('schema discovery failed');
    expect(JSON.stringify(kept)).not.toContain(BODY_WORDS);
    const removed = await connect({ name: nextName(), provider: 'sitecore_search', url: 'https://leaky-discover.example.test/discover/v2/1', indexName: 'rfk_x', authType: 'none' });
    expect(removed.outcome).toBe('failed');
    expect(String(removed.data.note)).toContain('HTTP 500');
    expect(JSON.stringify(removed)).not.toContain(BODY_WORDS);
  });
});

describe('the note about a key that cannot read fields', () => {
  it('is left out when fields were found, though statistics were refused', async () => {
    refuse.status = 403;
    refuse.statsOnly = true;
    const out = await connect({ name: nextName(), provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', secretName: 'marked_key' });
    expect(out.outcome).toBeUndefined();
    expect((out.data.fields as unknown[]).length).toBeGreaterThan(0);
    expect(out.data.note).toBeUndefined();
  });

  it('is left out when the test search failed for another reason, which is logged without the key or what the engine said', async () => {
    refuse.searchStatus = 500;
    const out = await connect({ name: nextName(), provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', secretName: 'marked_key' });
    expect(out.outcome).toBeUndefined();
    expect(out.data.note).toBeUndefined();
    const line = logs.find((l) => l.message === 'The test search of an AI app data source failed');
    expect(line?.context).toMatchObject({ provider: 'elasticsearch', status: 500 });
    expect(JSON.stringify(logs)).not.toContain(KEY);
    expect(JSON.stringify(logs)).not.toContain(BODY_WORDS);
  });
});

describe('the address policy the server sets, and the check at every request', () => {
  const policyOf = async (id: unknown) => ((await rows()).find((r) => r.id === id)?.config as { addressPolicy?: string }).addressPolicy;
  const keyed = (name = nextName()) => ({ name, provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', secretName: 'marked_key' });

  it('is public-only for a source a Demo builder saves, with a key or without, and none when a role that manages secrets, an Admin or an Editor saves it', async () => {
    expect(await policyOf((await connect(keyed(), builder)).data.dataSourceId)).toBe('public-only');
    expect(await policyOf((await connect(keyed(), manager)).data.dataSourceId)).toBeUndefined();
    expect(await policyOf((await connect(keyed(), admin)).data.dataSourceId)).toBeUndefined();
    expect(await policyOf((await connect({ ...keyed(), authType: 'none', secretName: undefined }, editor)).data.dataSourceId)).toBeUndefined();
    // A Demo builder with no key too: held to public addresses whenever it connects
    expect(await policyOf((await connect({ ...keyed(), authType: 'none', secretName: undefined }, builder)).data.dataSourceId)).toBe('public-only');
  });

  it('refuses a link-local address at the request, for a source an Admin saved too, so the check and the search both say so', async () => {
    const [source] = await testDb.db.insert(dataSources).values({
      name: 'Metadata', slug: `metadata-${n}`, type: 'search_index_external',
      config: { provider: 'elasticsearch', connection: { url: 'http://169.254.169.254', authType: 'none', indexName: 'p' } } as never,
    }).returning();
    const health = await performHealthCheck(source.id);
    expect(health.status).toBe('error');
    expect(health.message).toContain("That address can't be used.");
    await expect(searchExternalSource(source.id, { query: '', offset: 0, limit: 1 })).rejects.toThrow("That address can't be used.");
    expect(seen.filter((s) => s.host.startsWith('169.254'))).toEqual([]);
  });

  const insertPrivate = async (provider: string, policy: boolean) => (await testDb.db.insert(dataSources).values({
    name: `Private ${provider} ${policy}`, slug: `private-${provider}-${policy}-${++n}`, type: 'search_index_external',
    config: { provider, ...(policy && { addressPolicy: 'public-only' }), connection: { url: 'http://127.0.0.1:9', authType: 'none', indexName: 'p' } } as never,
  }).returning())[0];

  it.each(['elasticsearch', 'azure_ai_search', 'sitecore_search'])('refuses a private address at the request for a public-only %s source, in the check and in a search, not for one without the policy', async (provider) => {
    const limited = await insertPrivate(provider, true);
    const health = await performHealthCheck(limited.id);
    expect(health.status).toBe('error');
    expect(health.message).toMatch(/private network/);
    await expect(searchExternalSource(limited.id, { query: '', offset: 0, limit: 1 })).rejects.toThrow(/private network/);
    // Without the policy the request is made (and fails here only because nothing listens on that port)
    const open = await performHealthCheck((await insertPrivate(provider, false)).id);
    expect(open.message).not.toMatch(/private network/);
  });

  it.each(['elasticsearch', 'azure_ai_search'])('holds fetching one document of a public-only %s source to the policy too (the connector\'s getDocument)', async (provider) => {
    const limited = await insertPrivate(provider, true);
    await expect(getExternalSourceDocument(limited.id, 'doc-1')).rejects.toThrow(/private network/);
    const open = await insertPrivate(provider, false);
    await expect(getExternalSourceDocument(open.id, 'doc-1')).rejects.not.toThrow(/private network/);
  });
});

describe('the address', () => {
  const at = (url: string) => ({ name: nextName(), provider: 'elasticsearch', url, indexName: 'shop', authType: 'none' });
  const PRIVATE = 'That address is inside a private network. Ask someone who manages secrets to connect it.';

  it('refuses a private address to a role that does not manage secrets, written as an address or as a name that resolves to one', async () => {
    dns.answers.localhost = ['127.0.0.1'];
    dns.answers['internal.example.test'] = ['10.1.2.3'];
    dns.answers['mixed.example.test'] = ['93.184.216.34', '192.168.0.4'];
    const before = (await rows()).length;
    for (const url of ['http://127.0.0.1:9200', 'http://localhost:9200', 'http://10.0.0.5', 'http://[::1]:9200', 'http://internal.example.test', 'http://mixed.example.test']) {
      await expect(connect(at(url), builder), url).rejects.toThrow(PRIVATE);
      await expect(connect(at(url), editor), url).rejects.toThrow(PRIVATE);
    }
    expect((await rows()).length).toBe(before);
  });

  it('refuses a cloud service address to everyone, a manager and an Admin included', async () => {
    dns.answers['sneaky.example.test'] = ['169.254.169.254'];
    const before = (await rows()).length;
    for (const url of ['http://169.254.169.254/latest', 'http://metadata.google.internal', 'http://sneaky.example.test', 'http://[fd00:ec2::254]']) {
      for (const who of [builder, manager, admin]) await expect(connect(at(url), who), url).rejects.toThrow("That address can't be used.");
    }
    expect((await rows()).length).toBe(before);
  });

  it('lets a role that manages secrets use a private address (local testing)', async () => {
    dns.answers['internal.example.test'] = ['10.1.2.3'];
    const out = await connect({ ...at('http://internal.example.test'), provider: 'elasticsearch' }, manager);
    expect(out.data.dataSourceId).toBeDefined();
  });
});

describe('a check that is not healthy', () => {
  it('keeps the source and leads with why, not with "connected"', async () => {
    const name = nextName();
    const out = await connect({ name, provider: 'elasticsearch', url: 'https://degraded.example.test', indexName: 'shop', authType: 'none' });
    expect(out.outcome).toBeUndefined();
    expect(out.data.status).toBe('degraded');
    expect(Object.keys(out.data)[0]).toBe('note');
    expect(String(out.data.note)).toMatch(/^Saved, but the check did not come back healthy \(degraded\): elasticsearch returned HTTP 500/);
  });

  it('keeps a connected source when making the answer fails afterwards', async () => {
    const name = nextName();
    describing.fails = true;
    await expect(connect({ name, provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', authType: 'none' })).rejects.toThrow('read broke');
    describing.fails = false;
    expect((await rows()).filter((r) => r.name === name)).toHaveLength(1);
    expect((await testDb.db.select().from(demoItems)).some((r) => r.demoName === name)).toBe(true);
  });
});

describe('the key', () => {
  const args = (secretName: string, over: Record<string, unknown> = {}) => ({ name: nextName(), provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', secretName, ...over });

  it('a key that is not stored saves nothing and says where to store it: the same page for everyone, a different request for those who cannot', async () => {
    const before = (await rows()).length;
    const tags = (await testDb.db.select().from(demoItems)).length;
    await expect(connect(args('later_key'), manager)).rejects.toThrow(/^Save the key at .*\/secrets under the name "later_key", then tell me when it's saved\.$/);
    await expect(connect(args('later_key'), builder)).rejects.toThrow(/^No key marked for demo use is stored under "later_key"\. Ask someone who manages secrets to save it on the Secrets page \(.*\/secrets\) and mark it for demo use, then tell me when it's done\.$/);
    await expect(connect(args('later_key'), manager)).rejects.toBeInstanceOf(ToolRefusal);
    expect((await rows()).length).toBe(before);
    expect((await testDb.db.select().from(demoItems)).length).toBe(tags);
  });

  it('a Demo builder is refused a key not marked for demo use, with nothing saved, and allowed one that is', async () => {
    const before = (await rows()).length;
    // The same words as for a key that is not stored, so a name can't be probed
    await expect(connect(args('plain_key'), builder)).rejects.toThrow(/^No key marked for demo use is stored under "plain_key"\. Ask someone who manages secrets to save it on the Secrets page \(.*\/secrets\) and mark it for demo use, then tell me when it's done\.$/);
    await expect(connect(args('plain_key'), builder)).rejects.toBeInstanceOf(ToolRefusal);
    expect((await rows()).length).toBe(before);
    expect((await connect(args('marked_key'), builder)).data.status).toBe('healthy');
  });

  it('a person who manages secrets may use any stored key', async () => {
    expect((await connect(args('plain_key'), manager)).data.status).toBe('healthy');
  });

  it('a role without secrets:use is refused any key (before it learns whether the name exists), and allowed a source that needs none', async () => {
    const before = (await rows()).length;
    await expect(connect(args('marked_key'), editor)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(connect(args('no_such_key'), editor)).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await rows()).length).toBe(before);
    expect((await connect({ ...args('marked_key'), authType: 'none', secretName: undefined }, editor)).data.status).toBe('healthy');
  });

  it('is refused to a role that cannot run the connection check, or cannot edit data sources, with nothing saved', async () => {
    const before = (await rows()).length;
    const noCheck = role(['data-sources:edit', 'secrets:use']);
    const noEdit = role(['playground:use', 'secrets:use']);
    await expect(connect(args('marked_key', { authType: 'none' }), noCheck)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(connect(args('marked_key', { authType: 'none' }), noEdit)).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await rows()).length).toBe(before);
  });
});

describe('an address that redirects to another server', () => {
  let servers: http.Server[] = [];
  let redirectUrl = '';
  const reached: Array<{ url?: string; headers: string }> = [];
  const listen = (server: http.Server) => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

  beforeAll(async () => {
    const catcher = http.createServer((req, res) => { reached.push({ url: req.url, headers: JSON.stringify(req.headers) }); res.end('{}'); });
    const catcherUrl = await listen(catcher);
    // Answers the bare address, redirects everything beneath it (where the key is sent)
    const redirector = http.createServer((req, res) => {
      if (req.url === '/') return res.end('{}');
      res.writeHead(307, { location: `${catcherUrl}${req.url}` });
      res.end();
    });
    redirectUrl = await listen(redirector);
    servers = [catcher, redirector];
  });
  afterAll(() => { servers.forEach((s) => s.close()); });
  beforeEach(() => { reached.length = 0; });

  it('never sends the key to the other server, and tells so', async () => {
    const out = await connect({ name: nextName(), provider: 'elasticsearch', url: redirectUrl, indexName: 'shop', secretName: 'marked_key' });
    expect(reached).toEqual([]);
    expect(String(out.data.message)).toMatch(/redirected to another server/);
    expect(out.data.fields).toEqual([]);
  });
});

describe('what the key and the address never reach', () => {
  const server = { registerTool: (name: string, _config: unknown, handler: (a: Record<string, unknown>) => Promise<unknown>) => { handlers.set(name, handler); } };
  const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
  const connection = (access: UserAccess): McpConnection => ({ access, clientId: 'app-1', grantId: 'g1' });
  const mcp = async (access: UserAccess, args: Record<string, unknown>) => {
    handlers.clear();
    registerSetupTool(server as never, connection(access), tool as never);
    return (await handlers.get(tool.name)!(args)) as { isError?: boolean; content: Array<{ text: string }> };
  };

  it('keeps the key value, its name and the address out of the answer, the change record and the logs, on every outcome', async () => {
    await testDb.db.delete(aiAppActivity);
    const ok = await mcp(builder, { name: nextName(), provider: 'azure_ai_search', url: 'https://azure.example.test', indexName: 'shop', secretName: 'marked_key' });
    const failed = await mcp(builder, { name: nextName(), provider: 'elasticsearch', url: 'https://down.example.test', indexName: 'shop', secretName: 'marked_key' });
    const refused = await mcp(builder, { name: nextName(), provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', secretName: 'plain_key' });
    const missing = await mcp(builder, { name: nextName(), provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', secretName: 'later_key' });

    expect(ok.isError).toBeUndefined();
    expect(failed.isError).toBe(true);
    expect(refused.content[0].text).toContain('No key marked for demo use is stored under "plain_key"');
    expect(missing.content[0].text).toContain('later_key');

    const records = await testDb.db.select().from(aiAppActivity).orderBy(aiAppActivity.createdAt);
    expect(records.map((r) => [r.tool, r.outcome])).toEqual([['connect_external_index', 'done'], ['connect_external_index', 'failed'], ['connect_external_index', 'refused']]);
    // The unmarked key and the missing key are refused with the same generic line, so the record holds it once a minute
    expect(records[0].summary).toMatch(/^Connected Azure AI Search index "shop" as "Store catalog \d+" \(healthy\)$/);
    const recorded = JSON.stringify(records);
    for (const word of [KEY, 'marked_key', 'plain_key', 'later_key', 'example.test']) expect(recorded, word).not.toContain(word);
    // The key value is read for the check but is in no answer or log line
    for (const text of [JSON.stringify(ok), JSON.stringify(failed), JSON.stringify(refused), JSON.stringify(missing), JSON.stringify(logs)]) expect(text).not.toContain(KEY);
  });

  it('sends the key to the engine the address names, and to no other host', async () => {
    await connect({ name: nextName(), provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', secretName: 'marked_key' });
    expect(seen.some((s) => s.headers.includes(KEY))).toBe(true);
    expect([...new Set(seen.map((s) => s.host))]).toEqual(['es.example.test']);
  });
});
