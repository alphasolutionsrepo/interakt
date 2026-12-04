// src/features/mcp-oauth/upload-link.integration.test.ts

/**
 * The one-time upload link through the real tool, routes, services and a real database (PGlite),
 * with an in-memory search engine (never a server on this machine: CI has none): a link works once,
 * only for the person it was made for, expires, goes with Disconnect, stops when write access is
 * revoked or the person may no longer change the index, and a file that can not be read leaves it
 * unused. The role, the area switches and the change record are the real ones.
 */

import { eq, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnect } from './connections.service';
import { INDEX_SETUP_TOOLS } from './index-tools';
import { PostgresOAuthAdapter } from './oauth-adapter';
import { PAIRING, UPLOAD_NOT_FINISHED } from './oauth-config';
import { GRANT_PAIRING, unpair } from './pairing';
import { UPLOAD_LINK_KIND } from './upload-link';

import * as route from '@/app/api/ai-app-uploads/[token]/route';
import { aiAppActivity } from '@/db/schema/ai-app-activity.schema';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { searchIndex } from '@/db/schema/search-index.schema';
import { user } from '@/db/schema/users.schema';
import { AccessDeniedError } from '@/features/access/access-policy';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS, effectivePermissions, VIEWER_DEFAULT_PERMISSIONS, type Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import { TURNED_OFF_CODE } from '@/features/feature-switches/areas';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { applyFieldEntries, getFieldsBySearchIndexId, updateField } from '@/features/search-index/search-index-fields.service';
import { createSearchIndex, getSearchIndexById } from '@/features/search-index/search-index.service';
import { elasticsearchConfig } from '@/config';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { memoryEngines } from '@/shared/test/memory-search-engine';

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
  process.env.SECRETS_ENCRYPTION_KEY = 'ef'.repeat(32);
});

let testDb: AppTestDb;
let session: { user: { id: string } } | null = null;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
vi.mock('@/features/auth/auth.api.handlers', () => ({ auth: async () => session }));
vi.mock('@/features/search/providers', async (original) => (await import('@/shared/test/memory-search-engine')).providersWithMemoryEngine(original));
vi.mock('@/config/search-provider.config', async (original) =>
  Object.defineProperty({ ...((await original()) as object) }, 'selectedSearchProvider', { get: () => 'elasticsearch', enumerable: true }));

// The index check of a link failing on demand (a database error): on the nth call from now, or on every call when `on` is 0
const accessCheck = vi.hoisted(() => ({ error: null as Error | null, on: 0, calls: 0 }));
vi.mock('@/features/access/built-in', async (original) => {
  const real = (await original()) as typeof import('@/features/access/built-in');
  return {
    ...real,
    assertMayChangeAs: (...args: Parameters<typeof real.assertMayChangeAs>) => {
      accessCheck.calls += 1;
      return accessCheck.error && (accessCheck.on === 0 || accessCheck.on === accessCheck.calls) ? Promise.reject(accessCheck.error) : real.assertMayChangeAs(...args);
    },
  };
});

const EDITOR = '00000000-0000-4000-8000-000000000002';
const VIEWER = '00000000-0000-4000-8000-000000000003';
const GRANT = 'grant-upload-1';
const CLIENT = 'client-upload-1';

let n = 0;
const makeUser = async (roleId: string) => (await testDb.db.insert(user).values({ email: `u${++n}@x.test`, roleId, isActive: true, firstName: 'Una', lastName: `${n}` }).returning())[0].id;
const as = (id: string | null) => { session = id ? { user: { id } } : null; };
const accessOf = (userId: string, isAdmin = false, held: readonly Permission[] = ['search-indexes:edit', 'documents:edit']): UserAccess =>
  ({ userId, roleId: isAdmin ? ADMIN_ROLE_ID : EDITOR, roleName: 'x', isAdmin, permissions: new Set(isAdmin ? ALL_PERMISSIONS : effectivePermissions([...held])) });

const tool = INDEX_SETUP_TOOLS.find((t) => t.name === 'make_upload_link')!;
const DOCS = [{ title: 'Red jacket', price: 10 }, { title: 'Blue jacket', price: 20 }];
const DEAD = 'This link does not work. Ask the AI app for a new upload link.';

/** A connection as sign-in leaves it, with write access: the grant, the app's registration and the pairing */
async function connect(userId: string, grantId = GRANT) {
  await testDb.db.insert(oauthRecords).values([
    { kind: 'Grant', id: grantId, expiresAt: new Date(Date.now() + 86_400_000), payload: { jti: grantId, accountId: userId, clientId: CLIENT } },
    { kind: 'AccessToken', id: `at-${grantId}`, grantId, expiresAt: new Date(Date.now() + 3_600_000), payload: { grantId } },
  ]).onConflictDoNothing();
  await testDb.db.insert(oauthRecords).values({ kind: 'Client', id: CLIENT, payload: { client_id: CLIENT, client_name: 'Claude Code' } }).onConflictDoNothing();
  // Write access as a right code grants it: with its 30-day end (one with no end counts as none)
  await new PostgresOAuthAdapter(GRANT_PAIRING).upsert(grantId, { grantId, by: userId, pairedAt: new Date().toISOString() }, PAIRING.writeAccessDays * 86_400);
}

async function indexWithField(isBuiltIn = false) {
  const created = await createSearchIndex({ name: `links-${++n}`, displayName: `Links ${n}`, searchType: 'lexical', searchProvider: 'elasticsearch', providerSettings: {} } as never, adminId);
  await applyFieldEntries(created.id, [{ fieldName: 'title', fieldType: 'keyword', mapping: { mode: 'source', sourceField: 'title' }, attributes: { isSearchable: true, isFacetable: false, includeInResponse: true, boostValue: 1, isVectorSource: false } }], adminId);
  if (isBuiltIn) await testDb.db.update(searchIndex).set({ isBuiltIn: true }).where(eq(searchIndex.id, created.id));
  return created;
}

/** The link as the tool makes it for this person: the secret in its address */
async function linkFor(userId: string, indexId: string, isAdmin = false) {
  const made = await tool.run({ indexId }, { access: accessOf(userId, isAdmin), clientId: CLIENT, grantId: GRANT });
  const url = made.data.url as string;
  return { made, url, token: url.split('/').pop()! };
}

const call = (method: 'GET' | 'POST', token: string, body?: BodyInit, query = '') =>
  route[method](new NextRequest(`http://localhost/api/ai-app-uploads/${token}${query}`, { method, ...(body !== undefined && { body, headers: { 'Content-Type': 'application/json' } }) }), { params: Promise.resolve({ token }) });
const json = async (res: Response) => (await res.json()) as { data?: Record<string, unknown>; message?: string; code?: string };
const engineDocs = (name: string) => memoryEngines.of('elasticsearch').indexes.get(name)?.docs.size ?? 0;

let adminId: string;
let editorId: string;
beforeAll(async () => {
  testDb = await createAppTestDb();
  adminId = await makeUser(ADMIN_ROLE_ID);
}, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(async () => {
  accessCheck.error = null;
  accessCheck.on = 0;
  accessCheck.calls = 0;
  memoryEngines.reset();
  await testDb.db.delete(oauthRecords);
  await testDb.db.delete(aiAppActivity);
  clearFeatureSwitchCache();
  await setFeatureSwitches({ 'managed-indexes': true, 'ai-apps-admin': true });
  editorId = await makeUser(EDITOR);
  await connect(editorId);
  as(editorId);
});

describe('make_upload_link', () => {
  it('gives an address with a 43-character secret and the minutes it works, on any index the role may change, and stores only a hash', async () => {
    const index = await indexWithField();
    const { made, url, token } = await linkFor(editorId, index.id);
    expect(url).toBe(`http://localhost:3000/account/ai-apps/upload/${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.data).toMatchObject({ validMinutes: 30, indexName: index.displayName });
    // Not demo-tagged and not made by the tool: still allowed
    const rows = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, UPLOAD_LINK_KIND));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(rows[0]).toMatchObject({ grantId: GRANT });
    expect(rows[0].expiresAt!.getTime() - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(rows[0].payload).toEqual({ userId: editorId, clientId: CLIENT, grantId: GRANT, searchIndexId: index.id });
    // The change record line has no secret
    expect(made.summary).toBe(`Made an upload link for "${index.displayName}"`);
    expect(made.summary).not.toContain(token);
  });

  it('refuses a Viewer, the built-in help\'s index to an Editor (not to an Admin), and says "turned off" with Managed indexes off', async () => {
    const index = await indexWithField();
    await expect(tool.run({ indexId: index.id }, { access: accessOf(editorId, false, VIEWER_DEFAULT_PERMISSIONS), clientId: CLIENT, grantId: GRANT })).rejects.toBeInstanceOf(AccessDeniedError);
    const builtIn = await indexWithField(true);
    await expect(tool.run({ indexId: builtIn.id }, { access: accessOf(editorId), clientId: CLIENT, grantId: GRANT })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(linkFor(adminId, builtIn.id, true)).resolves.toBeDefined();
    await setFeatureSwitches({ 'managed-indexes': false });
    clearFeatureSwitchCache();
    await expect(linkFor(adminId, index.id, true)).rejects.toThrow('Managed indexes are turned off');
  });
});

describe('opening and using a link', () => {
  it('shows the index, loads the file, records it and fills the engine; a second try is "does not work"', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);

    const info = await json(await call('GET', token));
    expect(info.data).toMatchObject({ indexName: index.displayName, appName: expect.stringContaining('Claude Code'), maxBytes: 10 * 1024 * 1024, maxDocuments: 10000 });

    const res = await call('POST', token, JSON.stringify(DOCS), '?name=jackets.json');
    expect(res.status).toBe(200);
    expect((await json(res)).data).toMatchObject({ indexName: index.displayName, total: 2, indexed: 2, failed: 0 });
    expect(engineDocs(index.name)).toBe(2);
    const after = await getSearchIndexById(index.id);
    expect(after?.lastJob).toMatchObject({ kind: 'upload', status: 'succeeded' });
    // A fresh index made by this first upload has nothing waiting for a reindex
    expect(after?.requiresReindex).toBe(false);

    const [row] = await testDb.db.select().from(aiAppActivity);
    expect(row).toMatchObject({ tool: 'upload_link', outcome: 'done', userId: editorId, grantId: GRANT, summary: `Loaded 2 of 2 documents into "${index.displayName}" from a file` });
    expect(JSON.stringify(row)).not.toContain(token);
    expect(JSON.stringify(row)).not.toContain('jackets.json');

    for (const method of ['GET', 'POST'] as const) {
      const again = await call(method, token, method === 'POST' ? JSON.stringify(DOCS) : undefined);
      expect(again.status).toBe(404);
      expect((await json(again)).message).toBe(DEAD);
    }
    expect(engineDocs(index.name)).toBe(2);
  });

  it('accepts { documents: [...] } as well as a bare list', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    expect((await call('POST', token, JSON.stringify({ documents: DOCS }))).status).toBe(200);
    expect(engineDocs(index.name)).toBe(2);
  });

  it('lets only one of two uploads at the same moment use the link', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    const results = await Promise.all([call('POST', token, JSON.stringify(DOCS)), call('POST', token, JSON.stringify(DOCS))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(await testDb.db.select().from(aiAppActivity)).toHaveLength(1);
  });

  it('answers a link made for someone else exactly like one that does not exist, and leaves it usable by its person', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    const other = await makeUser(EDITOR);
    as(other);
    const stranger = await call('POST', token, JSON.stringify(DOCS));
    const nothing = await call('POST', 'A'.repeat(43), JSON.stringify(DOCS));
    const junk = await call('GET', 'short');
    expect([stranger.status, nothing.status, junk.status]).toEqual([404, 404, 404]);
    expect(await json(stranger)).toMatchObject({ message: DEAD });
    expect((await json(nothing)).message).toBe(DEAD);
    expect(engineDocs(index.name)).toBe(0);
    as(editorId);
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(200);
  });

  it('does not work once it has expired', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    await testDb.db.update(oauthRecords).set({ expiresAt: sql`now() - interval '1 second'` }).where(eq(oauthRecords.kind, UPLOAD_LINK_KIND));
    expect((await json(await call('GET', token))).message).toBe(DEAD);
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(404);
    expect(engineDocs(index.name)).toBe(0);
  });

  it('goes with Disconnect', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    await disconnect(GRANT);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, UPLOAD_LINK_KIND))).toHaveLength(0);
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(404);
  });

  it('does not work after write access is revoked, and loads nothing', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    await unpair(GRANT);
    expect((await call('GET', token)).status).toBe(404);
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(404);
    expect(engineDocs(index.name)).toBe(0);
  });

  it('a link that stopped working after the page opened is not used up by a send: it works again once write access is granted again', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    expect((await call('GET', token)).status).toBe(200);
    await unpair(GRANT);
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(404);
    // Granted again (as a right code does): the same link still loads the file
    await new PostgresOAuthAdapter(GRANT_PAIRING).upsert(GRANT, { grantId: GRANT, by: editorId, pairedAt: new Date().toISOString() }, PAIRING.writeAccessDays * 86_400);
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(200);
    expect(engineDocs(index.name)).toBe(2);
  });

  it('does not work once the index has become the built-in help\'s (an Editor may not change it)', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    await testDb.db.update(searchIndex).set({ isBuiltIn: true }).where(eq(searchIndex.id, index.id));
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(404);
    expect(engineDocs(index.name)).toBe(0);
  });
});

describe('a check that fails for a reason of ours is not "this link does not work"', () => {
  it('answers 500 with a request id on opening and on sending (link untouched), and the link still works afterwards', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    accessCheck.error = new Error('connection terminated');
    for (const method of ['GET', 'POST'] as const) {
      const res = await call(method, token, method === 'POST' ? JSON.stringify(DOCS) : undefined);
      const body = await json(res) as { message?: string; requestId?: string };
      expect(res.status).toBe(500);
      expect(body.message).not.toBe(DEAD);
      expect(JSON.stringify(body)).not.toContain('connection terminated');
      expect(body.requestId).toBeTruthy();
    }
    accessCheck.error = null;
    expect((await call('GET', token)).status).toBe(200);
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(200);
    expect(engineDocs(index.name)).toBe(2);
  });

  it('still answers "does not work" when the check refuses the person (the index became the built-in help\'s)', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    accessCheck.error = new AccessDeniedError('no');
    const res = await call('GET', token);
    expect(res.status).toBe(404);
    expect((await json(res)).message).toBe(DEAD);
  });
});

describe('a link whose upload does not go through is still used up, and says so', () => {
  const engineName = (index: { name: string }) => index.name;

  it('answers "did not finish" and records a failed change when a check fails after the link was used up', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    // The first check (before the link is used) passes; the second (after) fails
    accessCheck.error = new Error('connection terminated');
    accessCheck.on = accessCheck.calls + 2;
    const res = await call('POST', token, JSON.stringify(DOCS));
    const body = await json(res);
    expect(res.status).toBe(500);
    expect(body).toMatchObject({ code: UPLOAD_NOT_FINISHED, message: 'The upload did not finish. Ask the AI app for a new upload link.' });
    expect(JSON.stringify(body)).not.toContain('connection terminated');
    const [row] = await testDb.db.select().from(aiAppActivity);
    expect(row).toMatchObject({ tool: 'upload_link', outcome: 'failed', userId: editorId, summary: 'Loading a file did not finish', target: { type: 'search-index', id: index.id } });
    expect(JSON.stringify(row)).not.toContain('connection terminated');
    accessCheck.error = null;
    for (const method of ['GET', 'POST'] as const) expect((await call(method, token, method === 'POST' ? JSON.stringify(DOCS) : undefined)).status).toBe(404);
    expect(engineDocs(index.name)).toBe(0);
  });

  it('answers "did not finish" and records a refusal when the link stops working in the moment between the check and its use', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    // The check before use passes; the one after use is refused (write access lost in between)
    accessCheck.error = new AccessDeniedError('no');
    accessCheck.on = accessCheck.calls + 2;
    const res = await call('POST', token, JSON.stringify(DOCS));
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ code: UPLOAD_NOT_FINISHED, message: 'The upload did not finish. Ask the AI app for a new upload link.' });
    const [row] = await testDb.db.select().from(aiAppActivity);
    expect(row).toMatchObject({ tool: 'upload_link', outcome: 'refused', summary: 'Loading a file did not finish', target: { type: 'search-index', id: index.id } });
    accessCheck.error = null;
    expect(engineDocs(index.name)).toBe(0);
  });

  it('records a failed upload that the engine refused as a whole, with the counts, and the link stays used', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    memoryEngines.of('elasticsearch').failNextWrite = new Error('search service down');

    const res = await call('POST', token, JSON.stringify(DOCS), '?name=jackets.json');
    expect(res.status).toBe(207);
    expect((await json(res)).data).toMatchObject({ total: 2, indexed: 0, failed: 2 });
    const [row] = await testDb.db.select().from(aiAppActivity);
    expect(row).toMatchObject({ tool: 'upload_link', outcome: 'failed', summary: `Loaded 0 of 2 documents into "${index.displayName}" from a file` });
    expect(JSON.stringify(row)).not.toContain('search service down');
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(404);
    expect(engineDocs(engineName(index))).toBe(0);
  });

  it('records a partly loaded file as done with the true counts, and lists the first ten problems only', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    const docs = Array.from({ length: 14 }, (_, i) => ({ title: `Jacket ${i}`, price: i }));
    const provider = memoryEngines.of('elasticsearch').provider;
    const real = provider.bulkIndex.bind(provider);
    vi.spyOn(provider, 'bulkIndex').mockImplementationOnce(async (name, documents) => {
      const ok = await real(name, documents.slice(0, 2));
      return { ...ok, success: false, indexed: 2, failed: 12, errors: documents.slice(2).map((_, i) => ({ index: i + 2, error: 'rejected' })) };
    });

    const res = await call('POST', token, JSON.stringify(docs));
    const body = await json(res);
    expect(res.status).toBe(207);
    expect(body.data).toMatchObject({ total: 14, indexed: 2, failed: 12 });
    expect((body.data!.errors as unknown[]).length).toBe(10);
    const [row] = await testDb.db.select().from(aiAppActivity);
    expect(row).toMatchObject({ outcome: 'done', summary: `Loaded 2 of 14 documents into "${index.displayName}" from a file` });
    expect((await call('GET', token)).status).toBe(404);
  });

  it('records a thrown failure as failed (no error text), answers that the upload did not finish, and the link stays used', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    // The batch can not be recorded (a database error before the engine is reached): the upload throws
    await testDb.db.execute(sql`ALTER TABLE indexing_batches RENAME TO indexing_batches_away`);
    let res: Response;
    try {
      res = await call('POST', token, JSON.stringify(DOCS));
    } finally {
      await testDb.db.execute(sql`ALTER TABLE indexing_batches_away RENAME TO indexing_batches`);
    }
    const body = await json(res);
    expect(res.status).toBe(500);
    expect(body).toMatchObject({ code: UPLOAD_NOT_FINISHED, message: 'The upload did not finish. Ask the AI app for a new upload link.' });
    expect(JSON.stringify(body)).not.toContain('relation "indexing_batches" does not exist');
    const [row] = await testDb.db.select().from(aiAppActivity);
    expect(row).toMatchObject({ tool: 'upload_link', outcome: 'failed', userId: editorId, summary: `Loading a file into "${index.displayName}" did not finish` });
    expect(JSON.stringify(row)).not.toContain('relation "indexing_batches" does not exist');
    expect((await getSearchIndexById(index.id))?.lastJob).toMatchObject({ kind: 'upload', status: 'failed' });
    for (const method of ['GET', 'POST'] as const) expect((await call(method, token, method === 'POST' ? JSON.stringify(DOCS) : undefined)).status).toBe(404);
  });
});

describe('a file that can not be read leaves the link unused', () => {
  it('refuses a body over the cap before using the link', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    const tooBig = await call('POST', token, `[{"title":"${'x'.repeat(10 * 1024 * 1024)}"}]`);
    expect(tooBig.status).toBe(400);
    expect((await json(tooBig)).message).toContain('too large');
    expect((await call('GET', token)).status).toBe(200);
  });

  it('refuses more documents than the configured limit before using the link (a limit lowered below 10,000 too)', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    const limits = elasticsearchConfig.indexing as { maxDocumentsPerUpload: number };
    const before = limits.maxDocumentsPerUpload;
    limits.maxDocumentsPerUpload = 1;
    try {
      const over = await call('POST', token, JSON.stringify(DOCS));
      expect(over.status).toBe(400);
      expect((await json(over)).message).toBe('The file must hold a list of 1 to 1 documents (objects).');
    } finally { limits.maxDocumentsPerUpload = before; }
    expect(engineDocs(index.name)).toBe(0);
    // The link was not used up
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(200);
  });

  it('refuses an id the index engine cannot hold (Azure AI Search), leaves the link usable, and does not touch Elasticsearch', async () => {
    const azure = await createSearchIndex({ name: `links-${++n}`, displayName: `Links ${n}`, searchType: 'lexical', searchProvider: 'azure-ai-search', providerSettings: {} } as never, adminId);
    const uniqueId = (await getFieldsBySearchIndexId(azure.id)).find((f) => f.fieldName === 'uniqueId')!;
    await updateField(uniqueId.id, { mappingConfig: { mode: 'source', transform: 'none' }, sourceFieldName: 'sku', sourceFieldPath: 'sku' } as Parameters<typeof updateField>[1], adminId);
    const { token } = await linkFor(editorId, azure.id, true);
    for (const bad of [{ sku: 'a/1' }, { sku: 12.5 }]) {
      const refused = await call('POST', token, JSON.stringify([{ sku: 'ok_1' }, bad]));
      expect(refused.status).toBe(400);
      expect((await json(refused)).message).toContain('1 of 2 documents have an id with characters Azure AI Search does not allow');
    }
    expect((await call('GET', token)).status).toBe(200);
    expect(await testDb.db.select().from(aiAppActivity)).toHaveLength(0);
    // Plain ids go through on the same link
    expect((await call('POST', token, JSON.stringify([{ sku: 'ok_1' }, { sku: 7 }]))).status).toBe(200);

    const es = await indexWithField();
    const esLink = await linkFor(editorId, es.id);
    expect((await call('POST', esLink.token, JSON.stringify([{ title: 'a/1', sku: 'a/1' }]))).status).toBe(200);
  });

  it('refuses text that is not JSON, and JSON that is not a list of documents, in plain words', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    const notJson = await call('POST', token, 'name,price\nA,1');
    expect(notJson.status).toBe(400);
    expect((await json(notJson)).message).toContain('not valid JSON');
    for (const body of ['{"a":1}', '[]', '[1,2]', '"text"']) {
      const res = await call('POST', token, body);
      expect(res.status).toBe(400);
      expect((await json(res)).message).toContain('list of 1 to 10,000 documents');
    }
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(200);
  });
});

describe('who and what may reach the routes', () => {
  it('needs a session, and documents:edit (a Viewer is refused and the link stays)', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    as(null);
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(401);
    as(await makeUser(VIEWER));
    expect((await call('GET', token)).status).toBe(403);
    expect((await call('POST', token, JSON.stringify(DOCS))).status).toBe(403);
    as(editorId);
    expect((await call('GET', token)).status).toBe(200);
  });

  it('answers "turned off" when Managed indexes is off, and "does not work" when AI apps: admin access is off', async () => {
    const index = await indexWithField();
    const { token } = await linkFor(editorId, index.id);
    await setFeatureSwitches({ 'managed-indexes': false });
    clearFeatureSwitchCache();
    const off = await call('POST', token, JSON.stringify(DOCS));
    expect(off.status).toBe(404);
    expect((await json(off)).code).toBe(TURNED_OFF_CODE);
    await setFeatureSwitches({ 'managed-indexes': true, 'ai-apps-admin': false });
    clearFeatureSwitchCache();
    for (const method of ['GET', 'POST'] as const) {
      const res = await call(method, token, method === 'POST' ? JSON.stringify(DOCS) : undefined);
      expect(res.status).toBe(404);
      expect((await json(res)).message).toBe(DEAD);
    }
    expect(engineDocs(index.name)).toBe(0);
  });
});
