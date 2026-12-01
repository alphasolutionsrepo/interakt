// src/features/mcp-oauth/admin-mcp.test.ts

/**
 * The admin MCP handler on its own (the token check is replaced by a stand-in): the limit per
 * client address comes before any token lookup, every request is logged, and the method and the
 * body are checked. The token check itself is in oauth-flow.integration.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleAdminMcp } from './admin-mcp';
import { MCP_RATE_LIMIT } from './oauth-config';

import { ADMIN_ROLE_ID, ALL_PERMISSIONS } from '@/features/access/permissions';
import { rateLimiter } from '@/shared/api/rate-limit';
import type { LogLine } from '@/shared/test/log-recorder';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
const authenticate = vi.hoisted(() => vi.fn());
vi.mock('./admin-mcp-auth', () => ({ authenticateAdminMcp: authenticate }));
vi.mock('./admin-overview', () => ({ buildOverview: async () => ({ you: 'someone' }) }));

const access = { userId: 'u1', roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
const signedIn = { token: 't', clientId: 'app-1', scopes: ['mcp:admin'], extra: { userId: 'u1', access } };

beforeEach(() => {
  logs.length = 0;
  rateLimiter.clear();
  authenticate.mockReset().mockResolvedValue(signedIn);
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

describe('a request refused after sign-in is logged with why', () => {
  const refusals = () => logs.filter((l) => l.message === 'Admin MCP request refused').map((l) => l.context);

  it('for the per-person limit, the method and a body that is too large or not JSON', async () => {
    await handleAdminMcp(new Request('http://localhost:3000/api/v1/admin/mcp', { method: 'GET', headers: { 'x-test-ip': '203.0.113.5' } }));
    await call('not json');
    await call(JSON.stringify({ pad: 'x'.repeat(MCP_RATE_LIMIT.maxBodyBytes) }));
    for (let i = 0; i < MCP_RATE_LIMIT.maxRequests - 3; i++) await call(rpc('tools/list'));
    await call(rpc('tools/list'));
    expect(refusals().map((c) => c.reason)).toEqual(['method-not-allowed', 'not-json', 'too-large', 'rate-limited']);
    expect(refusals()[0]).toMatchObject({ userId: 'u1', clientId: 'app-1', httpMethod: 'GET' });
  });
});

describe('before anything is read', () => {
  it('limits calls per client address before the token is looked up: the check is not even asked once over the limit', async () => {
    for (let i = 0; i < MCP_RATE_LIMIT.perAddress; i++) await call(rpc('tools/list'), { ip: '198.51.100.9' });
    expect(authenticate).toHaveBeenCalledTimes(MCP_RATE_LIMIT.perAddress);
    const over = await call(rpc('tools/list'), { ip: '198.51.100.9' });
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toBeTruthy();
    expect(authenticate).toHaveBeenCalledTimes(MCP_RATE_LIMIT.perAddress);
    // Another address is counted apart (and another person, so the per-person limit is not what answers)
    authenticate.mockResolvedValue({ ...signedIn, extra: { ...signedIn.extra, userId: 'u2' } });
    expect((await call(rpc('tools/list'), { ip: '198.51.100.10' })).status).toBe(200);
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
