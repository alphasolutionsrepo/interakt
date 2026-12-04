// src/features/feature-switches/route-areas.ai-apps.test.ts

/** Which areas the AI-app sign-in routes belong to: the admin address is switch-gated, the connection list is not. */

import { describe, expect, it } from 'vitest';

import { routeArea } from './route-areas';

describe('routes of sign-in for AI apps', () => {
  it.each(['GET', 'POST', 'DELETE'])('the admin MCP address (%s) needs AI apps: admin access', (method) => {
    expect(routeArea('/api/v1/admin/mcp', method)).toMatchObject({ areas: ['ai-apps-admin'], experience: false });
  });

  it('does not take /api/v1/admin/mcp for a search experience\'s MCP address (slug "admin"), which needs Search and AI apps (MCP)', () => {
    expect(routeArea('/api/v1/mcp/admin', 'POST')).toMatchObject({ areas: ['search', 'ai-apps'], experience: true });
  });

  it.each([['GET', '/api/ai-app-connections'], ['DELETE', '/api/ai-app-connections/abc'], ['DELETE', '/api/ai-app-connections/abc/pair']])('%s %s is always on: it only reduces access', (method, path) => {
    expect(routeArea(path, method)?.areas).toEqual([]);
  });

  it.each([['GET', '/api/ai-app-connections/abc/activity'], ['GET', '/api/ai-app-activity']])('%s %s is always on: it only reads the change record', (method, path) => {
    expect(routeArea(path, method)?.areas).toEqual([]);
  });

  it('POST /api/ai-app-connections/abc/pair is always on: it grants write access to a connection that already exists, and the admin address that would use it is switch-gated', () => {
    expect(routeArea('/api/ai-app-connections/abc/pair', 'POST')?.areas).toEqual([]);
    expect(routeArea('/api/v1/admin/mcp', 'POST')?.areas).toEqual(['ai-apps-admin']);
  });
});
