// src/features/mcp-oauth/admin-mcp.test.ts

/**
 * The admin MCP handler on its own (the token check is replaced by a stand-in): the limit per
 * client address comes before any token lookup, every request is logged, and the method and the
 * body are checked. The token check itself is in oauth-flow.integration.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ADMIN_MCP_INSTRUCTIONS, handleAdminMcp } from './admin-mcp';
import { READ_TOOLS, SETUP_TOOLS } from './setup-tools';
import { RECIPES, renderRecipe } from './demo-recipes';
import { MCP_RATE_LIMIT } from './oauth-config';

import { ADMIN_ROLE_ID, ALL_PERMISSIONS, effectivePermissions } from '@/features/access/permissions';
import { rateLimiter } from '@/shared/api/rate-limit';
import { featureSwitchesService } from '@/shared/test/feature-switches-stub';
import type { LogLine } from '@/shared/test/log-recorder';

vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
const authenticate = vi.hoisted(() => vi.fn());
vi.mock('./admin-mcp-auth', () => ({ authenticateAdminMcp: authenticate }));
const overview = vi.hoisted(() => vi.fn());
vi.mock('./admin-overview', () => ({ buildOverview: overview }));

const access = { userId: 'u1', roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
const signedIn = { token: 't', clientId: 'app-1', scopes: ['mcp:admin'], extra: { userId: 'u1', access, grantId: 'g1' } };

beforeEach(() => {
  logs.length = 0;
  rateLimiter.clear();
  authenticate.mockReset().mockResolvedValue(signedIn);
  overview.mockReset().mockResolvedValue({ you: 'someone' });
  process.env.CLIENT_IP_SOURCE = 'header:x-test-ip';
});

const call = (body: unknown, init: RequestInit & { ip?: string } = {}) =>
  handleAdminMcp(new Request('http://localhost:3000/api/v1/admin/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-test-ip': init.ip ?? '203.0.113.5', ...(init.headers as Record<string, string>) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  }));
const rpc = (method: string, params: unknown = {}, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const requestLogs = () => logs.filter((l) => l.message === 'Admin MCP request').map((l) => l.context);

describe('every request is logged', () => {
  it('with the person, the app, the method and, for a tool call, the tool', async () => {
    expect((await call(rpc('tools/list'))).status).toBe(200);
    expect((await call(rpc('tools/call', { name: 'overview', arguments: {} }))).status).toBe(200);
    expect(requestLogs()).toEqual([
      { userId: 'u1', clientId: 'app-1', method: 'tools/list', tool: undefined },
      { userId: 'u1', clientId: 'app-1', method: 'tools/call', tool: 'overview' },
    ]);
  });

  it('each message of a batch', async () => {
    await call([rpc('tools/list', {}, 1), rpc('tools/call', { name: 'overview' }, 2)]);
    expect(requestLogs().map((c) => c.method)).toEqual(['tools/list', 'tools/call']);
  });
});

describe('the demo recipes as prompts', () => {
  /** The JSON-RPC result of an answer, whether it came as JSON or as an event stream */
  const resultOf = async (res: Response) => {
    const text = await res.text();
    const json = text.trimStart().startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data:'))!.slice(5);
    return JSON.parse(json).result;
  };
  const narrow = { ...access, roleId: 'r1', roleName: 'Role', isAdmin: false, permissions: new Set(effectivePermissions(RECIPES[1]!.needs)) };

  it('lists one prompt per recipe to an Admin, and only the ones a narrower role can follow to that role', async () => {
    const adminList = await resultOf(await call(rpc('prompts/list')));
    expect(adminList.prompts.map((p: { name: string }) => p.name)).toEqual(RECIPES.map((r) => `recipe_${r.id}`));
    authenticate.mockResolvedValue({ ...signedIn, extra: { ...signedIn.extra, access: narrow } });
    const narrowList = await resultOf(await call(rpc('prompts/list')));
    expect(narrowList.prompts.map((p: { name: string }) => p.name)).toEqual([`recipe_${RECIPES[1]!.id}`]);
  });

  it('still serves the tools when the feature switches cannot be read: no prompts, one logged error', async () => {
    const failing = vi.spyOn(featureSwitchesService, 'isAreaOn').mockRejectedValue(new Error('settings table broke'));
    const tools = await resultOf(await call(rpc('tools/list')));
    const prompts = await (await call(rpc('prompts/list'))).text();
    failing.mockRestore();
    expect(tools.tools.map((t: { name: string }) => t.name)).toContain('overview');
    expect(prompts).not.toContain('recipe_');
    expect(logs.filter((l) => l.message === 'Admin MCP: the demo recipe prompts could not be listed')).toHaveLength(2);
  });

  it('gives a prompt the same plan as the demo_recipes tool, and logs which prompt was asked for', async () => {
    const got = await resultOf(await call(rpc('prompts/get', { name: `recipe_${RECIPES[0]!.id}` })));
    expect(got.messages).toHaveLength(1);
    expect(got.messages[0]).toMatchObject({ role: 'user', content: { type: 'text' } });
    expect(got.messages[0].content.text).toContain(renderRecipe(RECIPES[0]!));
    expect(got.messages[0].content.text).toContain('ask me where a step says ask');
    expect(requestLogs()).toEqual([{ userId: 'u1', clientId: 'app-1', method: 'prompts/get', tool: undefined, prompt: `recipe_${RECIPES[0]!.id}` }]);
  });
});

describe('what every AI app is told when it connects', () => {
  it('answers initialize with instructions to plan with the person first, naming only tools that exist', async () => {
    const res = await call(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }));
    const text = await res.text();
    const json = text.trimStart().startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data:'))!.slice(5);
    const { instructions } = JSON.parse(json).result as { instructions: string };

    expect(instructions).toBe(ADMIN_MCP_INSTRUCTIONS);
    expect(instructions).toContain('show the person a short plan and wait for their yes');
    expect(instructions).toContain('preview: true');
    // Every tool it names is a tool the server has, and each tool that makes something is named
    const names = [...SETUP_TOOLS, ...READ_TOOLS].map((t) => t.name);
    const named = instructions.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
    expect(named.filter((n) => !names.includes(n))).toEqual([]);
    // ...and loading data into an index asks first too
    for (const maker of ['create_index', 'connect_external_index', 'load_documents', 'create_search_experience', 'create_chat_experience']) expect(named).toContain(maker);
    // The tools it says take a preview do take one
    for (const name of ['create_index', 'create_search_experience', 'create_chat_experience']) {
      expect(Object.keys((SETUP_TOOLS.find((t) => t.name === name)!.inputSchema as unknown as { shape: Record<string, unknown> }).shape)).toContain('preview');
    }
  });
});

describe('a request refused after sign-in is logged with why', () => {
  const refusals = () => logs.filter((l) => l.message === 'Admin MCP request refused').map((l) => l.context);

  it('for the per-person limit, the method and a body that is too large or not JSON', async () => {
    await handleAdminMcp(new Request('http://localhost:3000/api/v1/admin/mcp', { method: 'GET', headers: { 'x-test-ip': '203.0.113.5' } }));
    await call('not json');
    await call(JSON.stringify({ pad: 'x'.repeat(MCP_RATE_LIMIT.maxBodyBytes) }));
    for (let i = 0; i < MCP_RATE_LIMIT.maxRequests; i++) await call(rpc('tools/list'));
    await call(rpc('tools/list'));
    expect(refusals().map((c) => c.reason)).toEqual(['method-not-allowed', 'not-json', 'too-large', 'rate-limited']);
    expect(refusals()[0]).toMatchObject({ userId: 'u1', clientId: 'app-1', httpMethod: 'GET' });
  });
});

describe('before anything is read', () => {
  it('never blocks by address: bad tokens from one address are each answered (and logged), and valid people from the same address all get through', async () => {
    authenticate.mockResolvedValue(new Response(null, { status: 401 }));
    for (let i = 0; i < 300; i++) expect((await call(rpc('tools/list'), { ip: '198.51.100.9' })).status).toBe(401);
    for (let i = 0; i < 300; i++) {
      authenticate.mockResolvedValueOnce({ ...signedIn, extra: { ...signedIn.extra, userId: `person-${i}` } });
      expect((await call(rpc('tools/list'), { ip: '198.51.100.9' })).status).toBe(200);
    }
  });

  it('counts a batch as one call per message: a batch of N uses N of the person\'s allowance, and one over the limit is 429', async () => {
    const batch = (n: number) => Array.from({ length: n }, (_, i) => rpc('tools/list', {}, i + 1));
    expect((await call(batch(MCP_RATE_LIMIT.maxRequests - 1))).status).not.toBe(429);
    expect((await call(rpc('tools/list'))).status).toBe(200); // the 120th message
    const over = await call(batch(5));
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toBeTruthy();
    expect(logs.find((l) => l.message === 'Admin MCP request refused' && l.context.reason === 'rate-limited')?.context).toMatchObject({ messages: 5 });
  });

  it('does not use up what is left when a batch does not fit: the calls that are left can still be made', async () => {
    const batch = (n: number) => Array.from({ length: n }, (_, i) => rpc('tools/list', {}, i + 1));
    expect((await call(batch(MCP_RATE_LIMIT.maxRequests - 5))).status).not.toBe(429);
    const refused = await call(batch(10));
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBeTruthy();
    for (let i = 0; i < 5; i++) expect((await call(rpc('tools/list'))).status).toBe(200);
    expect((await call(rpc('tools/list'))).status).toBe(429);
  });

  it('refuses a batch bigger than the whole allowance for good (413, no Retry-After), and a refused batch uses none of the allowance', async () => {
    const batch = (n: number) => Array.from({ length: n }, (_, i) => rpc('tools/list', {}, i + 1));
    const tooBig = await call(batch(MCP_RATE_LIMIT.maxRequests + 1));
    expect(tooBig.status).toBe(413);
    expect(tooBig.headers.get('retry-after')).toBeNull();
    expect(JSON.stringify(await tooBig.json())).toContain(`at most ${MCP_RATE_LIMIT.maxRequests} messages`);
    // Not JSON and over-cap bodies did not count either: the whole allowance is still there
    await call('not json');
    await call(batch(MCP_RATE_LIMIT.maxRequests + 50));
    for (let i = 0; i < MCP_RATE_LIMIT.maxRequests; i++) expect((await call(rpc('tools/list'))).status).toBe(200);
    expect((await call(rpc('tools/list'))).status).toBe(429);
  });

  it('leaves a server-side failure of the token check to the layer that has its cause (it logs it once, there)', async () => {
    authenticate.mockResolvedValue(Response.json({ error: 'server_error' }, { status: 500 }));
    for (let i = 0; i < 5; i++) expect((await call(rpc('tools/list'))).status).toBe(500);
    expect(logs.filter((l) => l.level === 'error' || l.message === 'Admin MCP request refused')).toHaveLength(0);
  });

  it('logs a request refused at the token check, with the reason and a label for the address (never the address)', async () => {
    authenticate.mockResolvedValue(new Response(null, { status: 401 }));
    await call(rpc('tools/list'), { ip: '198.51.100.40' });
    const [line] = logs.filter((l) => l.message === 'Admin MCP request refused');
    expect(line.context).toMatchObject({ reason: 'token', status: 401 });
    expect(JSON.stringify(line.context)).not.toContain('198.51.100.40');
  });

  it('answers a failing overview as an MCP tool error with a general message, and logs the cause with the person and app', async () => {
    overview.mockRejectedValue(new Error('relation "secret_table" does not exist'));
    const res = await call(rpc('tools/call', { name: 'overview', arguments: {} }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('Could not read the overview');
    expect(text).toContain('isError');
    expect(text).not.toContain('secret_table');
    const line = logs.find((l) => l.message === 'Admin MCP: the overview failed');
    expect(line?.context).toMatchObject({ userId: 'u1', clientId: 'app-1', tool: 'overview' });
  });

  it('answers 405 to anything but a POST, for a signed-in caller', async () => {
    const res = await handleAdminMcp(new Request('http://localhost:3000/api/v1/admin/mcp', { method: 'GET', headers: { 'x-test-ip': '203.0.113.5' } }));
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });

  it('refuses a body over the cap (413) and one that is not JSON (400), as JSON-RPC errors, without logging a request', async () => {
    const big = await call(JSON.stringify({ pad: 'x'.repeat(MCP_RATE_LIMIT.maxBodyBytes) }));
    expect(big.status).toBe(413);
    const bad = await call('not json');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32700 } });
    expect(requestLogs()).toEqual([]);
  });

  it('hands the token check\'s own answer (401/403) back as it is', async () => {
    authenticate.mockResolvedValue(new Response(null, { status: 401 }));
    expect((await call(rpc('tools/list'))).status).toBe(401);
  });
});
