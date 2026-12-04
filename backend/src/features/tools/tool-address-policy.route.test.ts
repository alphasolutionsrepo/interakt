// src/features/tools/tool-address-policy.route.test.ts

/**
 * The address policy of an HTTP tool and an MCP connection: set by the server when one is saved,
 * by who saves it, and followed when it calls out. A role limited to public addresses (it holds
 * secrets:use without secrets:manage: the Demo builder) can save neither with an address inside a
 * private network, on the same rule as its external index data sources. Real routes, real
 * services, real database (PGlite); only the network is stubbed.
 */

import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeTool } from './tools.executor';

import * as connectionRoute from '@/app/api/mcp-connections/[id]/route';
import * as syncRoute from '@/app/api/mcp-connections/[id]/sync/route';
import * as testRoute from '@/app/api/mcp-connections/[id]/test/route';
import * as connectionsRoute from '@/app/api/mcp-connections/route';
import * as toolRoute from '@/app/api/tools/[id]/route';
import * as toolsRoute from '@/app/api/tools/route';
import { dataSources } from '@/db/schema/data-sources.schema';
import { mcpConnections } from '@/db/schema/mcp-connections.schema';
import { tools } from '@/db/schema/tools.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID, effectivePermissions, type Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import { executeMcpTool } from '@/features/mcp-connection/mcp-executor';
import { buildMcpToolId } from '@/features/mcp-connection/mcp-tool-resolver';
import { ADMIN_ACCESS, accessStub } from '@/shared/test/access-stub';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
let adminId: string;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
vi.mock('@/features/auth/auth.api.handlers', async () => (await import('@/shared/test/access-stub')).signedInAuth);
vi.mock('@/features/access/access.service', async () => (await import('@/shared/test/access-stub')).accessService);

const PRIVATE = 'http://10.0.0.5:8080';
const PUBLIC = 'https://93.184.216.34';
const IN_PRIVATE_NETWORK = 'That address is inside a private network. Ask someone who manages secrets to connect it.';

let admin: UserAccess;
const role = (...permissions: Permission[]): UserAccess => ({ userId: adminId, roleId: 'r1', roleName: 'Role', isAdmin: false, permissions: new Set(effectivePermissions(permissions)) });
/** Limited to public addresses: uses keys marked for demos, does not manage keys */
const demoBuilder = () => role('tools:edit', 'ai-experiences:edit', 'playground:use', 'secrets:use');
/** Changes tools, with no say over keys: trusted with any address, as before */
const editor = () => role('tools:edit');
const as = (access: UserAccess) => { accessStub.access = access; };

/** Every request that reached the network, by address */
const sent: string[] = [];

beforeAll(async () => {
  testDb = await createAppTestDb();
  const [row] = await testDb.db.insert(user).values({ email: 'admin@x.test', roleId: ADMIN_ROLE_ID, isActive: true, firstName: 'Admin' }).returning();
  adminId = row!.id;
  admin = { ...ADMIN_ACCESS, userId: adminId };
  accessStub.session = { user: { id: adminId } };
}, 60_000);
afterAll(() => { accessStub.reset(); return testDb.close(); });
beforeEach(() => {
  as(admin);
  sent.length = 0;
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    sent.push(String(input instanceof Request ? input.url : input));
    return new Response(JSON.stringify({ items: [{ id: 1 }], jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ok' }], tools: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => vi.unstubAllGlobals());

const tag = () => `t${Math.random().toString(36).slice(2, 8)}`;
const httpConfig = (baseUrl: string, extra: Record<string, unknown> = {}) => ({ baseUrl, method: 'GET', responseMapping: { resultsPath: '$.items' }, ...extra });
const json = async (res: Response) => ({ status: res.status, body: await res.json() as { data?: Record<string, unknown> } & Record<string, unknown> });

const createTool = (executorConfig: Record<string, unknown>) => {
  const slug = tag();
  return Promise.resolve(toolsRoute.POST(new NextRequest('http://localhost/api/tools', { method: 'POST', body: JSON.stringify({ name: slug, slug, executorType: 'http', aiDescription: 'Looks up orders by their id', executorConfig }) }))).then(json);
};
const updateTool = (id: string, body: Record<string, unknown>) =>
  Promise.resolve(toolRoute.PUT(new NextRequest(`http://localhost/api/tools/${id}`, { method: 'PUT', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })).then(json);
const storedConfig = async (id: string) => (await testDb.db.select().from(tools).where(eq(tools.id, id)))[0]!.executorConfig as Record<string, unknown>;
const toolCount = async () => (await testDb.db.select({ id: tools.id }).from(tools)).length;

const createConnection = (serverUrl: string) => {
  const slug = tag();
  return Promise.resolve(connectionsRoute.POST(new NextRequest('http://localhost/api/mcp-connections', { method: 'POST', body: JSON.stringify({ name: slug, slug, serverUrl }) }))).then(json);
};
const updateConnection = (id: string, body: Record<string, unknown>) =>
  Promise.resolve(connectionRoute.PATCH(new NextRequest(`http://localhost/api/mcp-connections/${id}`, { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })).then(json);
const storedConnection = async (id: string) => (await testDb.db.select().from(mcpConnections).where(eq(mcpConnections.id, id)))[0]!;
const connectionCount = async () => (await testDb.db.select({ id: mcpConnections.id }).from(mcpConnections)).length;

describe('saving an HTTP tool', () => {
  it('refuses a role limited to public addresses an address inside a private network, and stores nothing', async () => {
    as(demoBuilder());
    const before = await toolCount();
    const { status, body } = await createTool(httpConfig(`${PRIVATE}/orders`));
    expect(status).toBe(403);
    expect(JSON.stringify(body)).toContain(IN_PRIVATE_NETWORK);
    expect(await toolCount()).toBe(before);
  });

  it('gives that role\'s tool the public-only policy, whatever the client sends', async () => {
    as(demoBuilder());
    const made = await createTool(httpConfig(`${PUBLIC}/orders`));
    expect(made.status).toBe(201);
    expect((await storedConfig(made.body.data!.id as string)).addressPolicy).toBe('public-only');
  });

  it('gives no policy to a tool saved by an Admin or by a role with no say over keys, and drops one the client sends', async () => {
    for (const who of [admin, editor()]) {
      as(who);
      const made = await createTool(httpConfig(`${PRIVATE}/orders`, { addressPolicy: 'public-only' }));
      expect(made.status).toBe(201);
      expect(await storedConfig(made.body.data!.id as string)).not.toHaveProperty('addressPolicy');
    }
  });

  it('lets that role rename a tool an Admin pointed at a private address, but not change what it calls', async () => {
    const made = await createTool(httpConfig(`${PRIVATE}/orders`));
    const id = made.body.data!.id as string;
    const config = await storedConfig(id);
    as(demoBuilder());
    expect((await updateTool(id, { name: 'Orders, renamed', executorConfig: config })).status).toBe(200);
    expect((await updateTool(id, { name: 'Orders, renamed again' })).status).toBe(200);
    expect(await storedConfig(id)).toEqual(config);

    const moved = await updateTool(id, { executorConfig: { ...config, baseUrl: `${PRIVATE}/admin` } });
    expect(moved.status).toBe(403);
    expect(JSON.stringify(moved.body)).toContain(IN_PRIVATE_NETWORK);
    expect(await storedConfig(id)).toEqual(config);
  });

  it('keeps the policy when a role with no limit of its own edits the tool, and clears it when an Admin does', async () => {
    as(demoBuilder());
    const made = await createTool(httpConfig(`${PUBLIC}/orders`));
    const id = made.body.data!.id as string;

    as(editor());
    const inside = await updateTool(id, { executorConfig: httpConfig(`${PRIVATE}/orders`) });
    expect(inside.status).toBe(403);
    expect((await updateTool(id, { executorConfig: httpConfig(`${PUBLIC}/v2/orders`) })).status).toBe(200);
    expect(await storedConfig(id)).toMatchObject({ baseUrl: `${PUBLIC}/v2/orders`, addressPolicy: 'public-only' });

    as(admin);
    expect((await updateTool(id, { executorConfig: httpConfig(`${PRIVATE}/orders`) })).status).toBe(200);
    expect(await storedConfig(id)).not.toHaveProperty('addressPolicy');
  });
});

describe('running an HTTP tool', () => {
  const insertTool = async (executorConfig: Record<string, unknown>) => {
    const slug = tag();
    const [row] = await testDb.db.insert(tools).values({ name: slug, slug, aiDescription: 'Looks up orders by their id', executorType: 'http', executorConfig } as never).returning();
    return row!.id;
  };

  it('does not call an address inside a private network for a tool with the public-only policy, and calls it for one without', async () => {
    const limited = await insertTool(httpConfig(`${PRIVATE}/orders`, { addressPolicy: 'public-only' }));
    const refused = await executeTool(limited, { query: 'boots' });
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/private network/);
    expect(sent).toEqual([]);

    const free = await insertTool(httpConfig(`${PRIVATE}/orders`));
    expect((await executeTool(free, { query: 'boots' })).success).toBe(true);
    expect(sent).toEqual([`${PRIVATE}/orders`]);
  });

  it('calls a public address for a tool with the public-only policy', async () => {
    const limited = await insertTool(httpConfig(`${PUBLIC}/orders`, { addressPolicy: 'public-only' }));
    expect((await executeTool(limited, { query: 'boots' })).success).toBe(true);
    expect(sent).toEqual([`${PUBLIC}/orders`]);
  });
});

describe('running a search tool on an external index', () => {
  it('does not call an address inside a private network when the data source has the public-only policy, and calls it when it has none', async () => {
    const make = async (addressPolicy?: 'public-only') => {
      const slug = tag();
      const [source] = await testDb.db.insert(dataSources).values({
        name: slug, slug, type: 'search_index_external',
        config: { provider: 'elasticsearch', connection: { url: PRIVATE, indexName: 'shop', authType: 'none' }, ...(addressPolicy && { addressPolicy }) } as never,
      }).returning();
      const [tool] = await testDb.db.insert(tools).values({ name: slug, slug: `${slug}-search`, aiDescription: 'Searches the shop', executorType: 'data_source', operation: 'search', dataSourceId: source!.id, executorConfig: {} } as never).returning();
      return tool!.id;
    };
    const refused = await executeTool(await make('public-only'), { query: 'boots' });
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/private network/);
    expect(sent).toEqual([]);

    await executeTool(await make(), { query: 'boots' });
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((url) => url.startsWith(PRIVATE))).toBe(true);
  });
});

describe('saving an MCP connection', () => {
  it('refuses a role limited to public addresses an address inside a private network, stores nothing and calls nothing', async () => {
    as(demoBuilder());
    const before = await connectionCount();
    const { status, body } = await createConnection(`${PRIVATE}/mcp`);
    expect(status).toBe(403);
    expect(JSON.stringify(body)).toContain(IN_PRIVATE_NETWORK);
    expect(await connectionCount()).toBe(before);
    expect(sent).toEqual([]);
  });

  it('gives that role\'s connection the public-only policy, and none to an Admin\'s or to one saved by a role with no say over keys', async () => {
    as(demoBuilder());
    const theirs = await createConnection(`${PUBLIC}/mcp`);
    expect(theirs.status).toBe(201);
    expect((await storedConnection(theirs.body.data!.id as string)).addressPolicy).toBe('public-only');

    for (const who of [admin, editor()]) {
      as(who);
      const made = await createConnection(`${PRIVATE}/mcp`);
      expect(made.status).toBe(201);
      expect((await storedConnection(made.body.data!.id as string)).addressPolicy).toBeNull();
    }
  });

  it('lets that role rename or deactivate a connection an Admin pointed at a private address, but not move it', async () => {
    const made = await createConnection(`${PRIVATE}/mcp`);
    const id = made.body.data!.id as string;
    as(demoBuilder());
    expect((await updateConnection(id, { name: 'Renamed', isActive: false })).status).toBe(200);
    // The edit form sends the address and the sign-in setting back unchanged
    expect((await updateConnection(id, { name: 'Renamed again', serverUrl: `${PRIVATE}/mcp`, authConfig: { type: 'none' } })).status).toBe(200);
    expect(await storedConnection(id)).toMatchObject({ name: 'Renamed again', serverUrl: `${PRIVATE}/mcp`, addressPolicy: null, isActive: false });

    const moved = await updateConnection(id, { serverUrl: `${PRIVATE}/other` });
    expect(moved.status).toBe(403);
    expect(JSON.stringify(moved.body)).toContain(IN_PRIVATE_NETWORK);
    expect((await storedConnection(id)).serverUrl).toBe(`${PRIVATE}/mcp`);
  });

  it('keeps the policy when a role with no limit of its own moves the connection, and clears it when an Admin does', async () => {
    as(demoBuilder());
    const made = await createConnection(`${PUBLIC}/mcp`);
    const id = made.body.data!.id as string;

    as(editor());
    expect((await updateConnection(id, { serverUrl: `${PRIVATE}/mcp` })).status).toBe(403);
    expect((await updateConnection(id, { serverUrl: `${PUBLIC}/v2/mcp` })).status).toBe(200);
    expect(await storedConnection(id)).toMatchObject({ serverUrl: `${PUBLIC}/v2/mcp`, addressPolicy: 'public-only' });

    as(admin);
    expect((await updateConnection(id, { serverUrl: `${PRIVATE}/mcp` })).status).toBe(200);
    expect((await storedConnection(id)).addressPolicy).toBeNull();
  });
});

describe('checking an MCP connection (sync and test)', () => {
  it('does not call an address inside a private network for a connection with the public-only policy, on sync or on test, and reports the reason', async () => {
    const slug = tag();
    const [row] = await testDb.db.insert(mcpConnections).values({ name: slug, slug, serverUrl: `${PRIVATE}/mcp`, authConfig: { type: 'none' }, addressPolicy: 'public-only' }).returning();
    for (const route of [syncRoute, testRoute]) {
      const res = await Promise.resolve(route.POST(new NextRequest(`http://localhost/api/mcp-connections/${row!.id}/x`, { method: 'POST' }), { params: Promise.resolve({ id: row!.id }) })).then(json);
      expect(JSON.stringify(res.body)).toMatch(/private network/);
      expect(sent).toEqual([]);
    }
    expect((await storedConnection(row!.id)).status).toBe('error');
  });
});

describe('saving a tool that becomes an HTTP tool, and a connection whose sign-in changes', () => {
  it('applies the rule when a role limited to public addresses changes only how a connection signs in', async () => {
    const made = await createConnection(`${PRIVATE}/mcp`);
    const id = made.body.data!.id as string;
    await testDb.db.update(mcpConnections).set({ authConfig: { type: 'header', secretRef: 'k', headerName: 'x-key' } }).where(eq(mcpConnections.id, id));
    as(demoBuilder());
    // Dropping the key is a change to what is sent: refused for this role either as a key change or as a private address
    expect((await updateConnection(id, { authConfig: { type: 'none' } })).status).toBe(403);
    expect((await storedConnection(id)).authConfig).toMatchObject({ type: 'header' });
  });
});

describe('calling a tool of an MCP connection', () => {
  const insertConnection = async (serverUrl: string, addressPolicy: 'public-only' | null) => {
    const slug = tag();
    const [row] = await testDb.db.insert(mcpConnections).values({ name: slug, slug, serverUrl, authConfig: { type: 'none' }, addressPolicy }).returning();
    return row!;
  };

  it('does not call an address inside a private network for a connection with the public-only policy, and calls it for one without', async () => {
    const limited = await insertConnection(`${PRIVATE}/mcp`, 'public-only');
    const refused = await executeMcpTool(buildMcpToolId(limited.id, 'lookup'), {});
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/private network/);
    expect(sent).toEqual([]);

    const free = await insertConnection(`${PRIVATE}/mcp`, null);
    await executeMcpTool(buildMcpToolId(free.id, 'lookup'), {});
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent)).toEqual(new Set([`${PRIVATE}/mcp`]));
  });
});
