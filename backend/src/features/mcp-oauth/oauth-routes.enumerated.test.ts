// src/features/mcp-oauth/oauth-routes.enumerated.test.ts

/**
 * Every route and page under app/oauth and app/.well-known, found on disk (not listed by hand),
 * answers 404 while "AI apps: admin access" is off and does what it is designed to when on. A
 * new route there fails this test until it is added to EXPECTED_WHEN_ON, so it can't go live
 * without anyone deciding what it does with the switch on and off.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
  process.env.AUTH_SECRET = 'integration-secret-integration-secret';
  process.env.SECRETS_ENCRYPTION_KEY = 'ef'.repeat(32);
});

import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
const signedIn = vi.hoisted(() => ({ user: null as null | { id: string; email: string } }));
vi.mock('@/features/auth/auth.api.handlers', () => ({ auth: async () => (signedIn.user ? { user: signedIn.user } : null) }));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(() => { clearFeatureSwitchCache(); signedIn.user = null; });

const ORIGIN = 'http://localhost:3000';
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

// What each handler does with the switch ON and nobody signed in: [method and url, status]
// (a redirect to the login page for the browser steps, as designed)
const EXPECTED_WHEN_ON: Record<string, { url: string; status: number }> = {
  '.well-known/oauth-authorization-server/route.ts#GET': { url: '/.well-known/oauth-authorization-server', status: 200 },
  '.well-known/openid-configuration/route.ts#GET': { url: '/.well-known/openid-configuration', status: 200 },
  '.well-known/oauth-protected-resource/[[...path]]/route.ts#GET': { url: '/.well-known/oauth-protected-resource', status: 200 },
  'oauth/[...path]/route.ts#GET': { url: '/oauth/jwks', status: 200 },
  'oauth/[...path]/route.ts#POST': { url: '/oauth/token', status: 400 },
  'oauth/[...path]/route.ts#PUT': { url: '/oauth/jwks', status: 404 },
  'oauth/[...path]/route.ts#DELETE': { url: '/oauth/jwks', status: 404 },
  'oauth/interaction/[uid]/route.ts#GET': { url: '/oauth/interaction/x', status: 303 },
  'oauth/interaction/[uid]/decision/route.ts#POST': { url: '/oauth/interaction/x/decision', status: 303 },
};
const PAGES_WHEN_ON = ['oauth/interaction/[uid]/consent/page.tsx']; // no session: redirects to the login page

const routeFiles = import.meta.glob(['../../app/oauth/**/route.ts', '../../app/.well-known/**/route.ts']);
const pageFiles = import.meta.glob('../../app/oauth/**/page.tsx');
const relative = (key: string) => key.replace('../../app/', '');

async function call(routeModule: Record<string, unknown>, method: string, url: string): Promise<Response> {
  const handler = routeModule[method] as (request: Request, context: { params: Promise<Record<string, unknown>> }) => Promise<Response>;
  const init = method === 'GET' || method === 'HEAD' ? {} : { method, body: method === 'POST' ? new URLSearchParams({ action: 'allow' }) : undefined };
  return handler(new Request(`${ORIGIN}${url}`, { method, ...init }), { params: Promise.resolve({ uid: 'x', path: undefined }) });
}

describe('every route under app/oauth and app/.well-known', () => {
  it('is found on disk, so the check below can not pass by listing nothing', () => {
    expect(Object.keys(routeFiles).length).toBeGreaterThanOrEqual(5);
    expect(Object.keys(pageFiles).length).toBeGreaterThanOrEqual(1);
  });

  it('has a decided answer for every method it exports (a new one must be added to EXPECTED_WHEN_ON)', async () => {
    const found: string[] = [];
    for (const [file, load] of Object.entries(routeFiles)) {
      const routeModule = (await load()) as Record<string, unknown>;
      for (const method of METHODS) if (typeof routeModule[method] === 'function') found.push(`${relative(file)}#${method}`);
    }
    expect(found.sort()).toEqual(Object.keys(EXPECTED_WHEN_ON).sort());
  });

  it('answers 404, whichever method, while the switch is off', async () => {
    await setFeatureSwitches({ 'ai-apps-admin': false });
    const wrong: string[] = [];
    for (const [file, load] of Object.entries(routeFiles)) {
      const routeModule = (await load()) as Record<string, unknown>;
      for (const method of METHODS.filter((m) => typeof routeModule[m] === 'function')) {
        const expected = EXPECTED_WHEN_ON[`${relative(file)}#${method}`];
        const res = await call(routeModule, method, expected?.url ?? '/oauth/x');
        if (res.status !== 404) wrong.push(`${relative(file)}#${method} -> ${res.status}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('does what it is designed to while the switch is on', async () => {
    await setFeatureSwitches({ 'ai-apps-admin': true });
    const wrong: string[] = [];
    for (const [file, load] of Object.entries(routeFiles)) {
      const routeModule = (await load()) as Record<string, unknown>;
      for (const method of METHODS.filter((m) => typeof routeModule[m] === 'function')) {
        const expected = EXPECTED_WHEN_ON[`${relative(file)}#${method}`];
        if (!expected) continue; // reported by the test above
        const res = await call(routeModule, method, expected.url);
        if (res.status !== expected.status) wrong.push(`${relative(file)}#${method} -> ${res.status}, expected ${expected.status}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('has a page that is 404 while off and redirects to the login page while on', async () => {
    expect(Object.keys(pageFiles).map(relative).sort()).toEqual([...PAGES_WHEN_ON].sort());
    const digest = async (switchedOn: boolean) => {
      await setFeatureSwitches({ 'ai-apps-admin': switchedOn });
      const [load] = Object.values(pageFiles);
      const page = ((await load()) as { default: (props: unknown) => Promise<unknown> }).default;
      try {
        await page({ params: Promise.resolve({ uid: 'x' }), searchParams: Promise.resolve({}) });
      } catch (error) {
        return String((error as { digest?: string }).digest);
      }
      return 'rendered';
    };
    expect(await digest(false)).toMatch(/404|NOT_FOUND/);
    expect(await digest(true)).toMatch(/^NEXT_REDIRECT;.*\/login/);
  });

  it('holds registration, in every form the provider\'s router reads as it, to the registration guard', async () => {
    await setFeatureSwitches({ 'ai-apps-admin': true });
    const [load] = Object.entries(routeFiles).filter(([file]) => relative(file) === 'oauth/[...path]/route.ts').map(([, l]) => l);
    const { POST } = (await load()) as { POST: (request: Request) => Promise<Response> };
    for (const path of ['/oauth/register', '/oauth/REGISTER', '/oauth/Register/', '/oauth/register/']) {
      const res = await POST(new Request(`${ORIGIN}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }) }));
      expect([path, res.status, ((await res.json()) as { error?: string }).error]).toEqual([path, 400, 'invalid_redirect_uri']);
    }
  });

  it('refuses the consent post of a caller who is signed in to Interakt but has no sign-in under way or a valid token (403), and sends one with no session to log in', async () => {
    await setFeatureSwitches({ 'ai-apps-admin': true });
    const [load] = Object.entries(routeFiles).filter(([file]) => relative(file) === 'oauth/interaction/[uid]/decision/route.ts').map(([, l]) => l);
    const { POST } = (await load()) as { POST: (request: Request, context: { params: Promise<{ uid: string }> }) => Promise<Response> };
    const post = () => POST(new Request(`${ORIGIN}/oauth/interaction/x/decision`, { method: 'POST', body: new URLSearchParams({ action: 'allow', csrf: 'forged' }) }), { params: Promise.resolve({ uid: 'x' }) });
    expect((await post()).status).toBe(303); // no session: the login page
    signedIn.user = { id: 'someone', email: 'someone@x.test' };
    expect((await post()).status).toBe(403); // signed in, but nothing to allow with that token
  });
});
