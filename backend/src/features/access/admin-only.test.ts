// src/features/access/admin-only.test.ts

/**
 * forAdminOnly on its own: the permission gate answers first, then only an Admin reaches the
 * handler, and anyone else gets 403 with the route's own refusal.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({
  refusal: null as Response | null,
  access: null as { isAdmin: boolean } | null,
  rules: [] as unknown[],
}));

vi.mock('server-only', () => ({}));
vi.mock('./route-guard', () => ({
  SIGNED_IN: 'signed-in',
  // The permission gate: answers itself when it refuses, else runs the route
  withPermission: (rule: unknown, handler: (...args: unknown[]) => Promise<Response>) => {
    gate.rules.push(rule);
    return async (...args: unknown[]) => gate.refusal ?? handler(...args);
  },
  checkAccess: async () => ({ access: gate.access }),
}));

import { forAdminOnly, REQUIRES_ADMIN } from './admin-only';

const REFUSAL = 'Only an Admin can make a version the default.';
const handler = vi.fn(async (..._args: unknown[]) => new Response('ran', { status: 200 }));

beforeEach(() => {
  gate.refusal = null;
  gate.access = null;
  gate.rules.length = 0;
  handler.mockClear();
});

describe('forAdminOnly', () => {
  it('puts the permission gate first, with the rule it is given', async () => {
    forAdminOnly('prompts:edit', REFUSAL, handler);
    expect(gate.rules).toEqual(['prompts:edit']);
  });

  it("answers with the gate's refusal, and the handler does not run", async () => {
    gate.refusal = new Response('needs prompts:edit', { status: 403 });
    const res = await forAdminOnly('prompts:edit', REFUSAL, handler)('request');
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('needs prompts:edit');
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses a caller who holds the permission but is not an Admin, with the route\'s own message', async () => {
    gate.access = { isAdmin: false };
    const res = await forAdminOnly('prompts:edit', REFUSAL, handler)('request');
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).toContain(REFUSAL);
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses when the access cannot be read', async () => {
    gate.access = null;
    const res = await forAdminOnly('prompts:edit', REFUSAL, handler)('request');
    expect(res.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it('runs the handler for an Admin, with the request and context it was given', async () => {
    gate.access = { isAdmin: true };
    const res = await forAdminOnly('prompts:edit', REFUSAL, handler)('request', { params: 'p' });
    expect(await res.text()).toBe('ran');
    expect(handler).toHaveBeenCalledWith('request', { params: 'p' });
  });

  it('marks the route as Admin-only for the route snapshot', () => {
    const route = forAdminOnly('prompts:edit', REFUSAL, handler) as unknown as Record<symbol, unknown>;
    expect(route[REQUIRES_ADMIN]).toBe(true);
  });
});
