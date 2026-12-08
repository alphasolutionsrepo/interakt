// src/features/mcp-oauth/oauth-flow.integration.test.ts

/**
 * Sign-in for AI apps end to end, through the real route handlers, the real provider
 * (oidc-provider), the real Postgres storage (PGlite with the migrations) and the real feature
 * switches and access checks. Only who is signed in to Interakt (the Auth.js session) is stubbed.
 * Plays an AI app: discovery, registering, the browser step (login, consent), the token calls,
 * and the admin MCP address, plus every refusal the sign-in must make.
 */

import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';


const ORIGIN = vi.hoisted(() => {
  process.env.NEXTAUTH_URL = 'http://localhost:3000';
  process.env.AUTH_SECRET = 'integration-secret-integration-secret';
  process.env.SECRETS_ENCRYPTION_KEY = 'ef'.repeat(32);
  process.env.CLIENT_IP_SOURCE = 'header:x-test-ip';
  return 'http://localhost:3000';
});

import { recordChange } from './change-record';
import { listConnections } from './connections.service';
import { consentCsrfToken } from './consent-csrf';
import { answerConsent, beginInteraction, isProblem, PROBLEM_TEXT, showConsent } from './interaction-flow';
import { deleteExpiredOAuthRecords, PostgresOAuthAdapter } from './oauth-adapter';
import { NEUTRAL_APP_NAME, CONNECTION_LIFETIME_TEXT, CONNECTION_LIFETIME_TEXT_NO_REFRESH, OAUTH_MAX_BODY_BYTES, OAUTH_MAX_FORM_BYTES, OAUTH_PATHS, OAUTH_RATE_LIMIT, REGISTRATION_LIMITS } from './oauth-config';
import { getOAuthProvider } from './oauth-provider';

import * as aasRoute from '@/app/.well-known/oauth-authorization-server/route';
import * as prmRoute from '@/app/.well-known/oauth-protected-resource/[[...path]]/route';
import * as oidcRoute from '@/app/.well-known/openid-configuration/route';
import * as pastActivityRoute from '@/app/api/ai-app-activity/route';
import * as activityRoute from '@/app/api/ai-app-connections/[grantId]/activity/route';
import * as pairRoute from '@/app/api/ai-app-connections/[grantId]/pair/route';
import * as passwordRoute from '@/app/api/users/[id]/change-password/route';
import * as adminMcpRoute from '@/app/api/v1/admin/mcp/route';
import * as oauthRoute from '@/app/oauth/[...path]/route';
import * as consentPage from '@/app/oauth/interaction/[uid]/consent/page';
import * as decisionRoute from '@/app/oauth/interaction/[uid]/decision/route';
import * as interactionRoute from '@/app/oauth/interaction/[uid]/route';
import { aiAppActivity } from '@/db/schema/ai-app-activity.schema';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { roles } from '@/db/schema/roles.schema';
import { user } from '@/db/schema/users.schema';
import { AccessDeniedError } from '@/features/access/access-policy';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import { writeUserChanges } from '@/features/access/user-access.service';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { rateLimiter } from '@/shared/api/rate-limit';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { hashPassword } from '@/shared/utils/auth-utils';
import { z } from '@/shared/validation/zod';

let testDb: AppTestDb;
let session: { user: { id: string; email: string } } | null = null;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
const stubs = vi.hoisted(() => ({ authFails: false, pageCookie: '', pageIp: '' }));
vi.mock('@/features/auth/auth.api.handlers', () => ({ auth: async () => { if (stubs.authFails) throw new Error('database went away'); return session; } }));
// The consent page reads the browser's cookies from the request headers
vi.mock('next/headers', () => ({ headers: async () => new Headers({ host: 'localhost:3000', ...(stubs.pageCookie ? { cookie: stubs.pageCookie } : {}), ...(stubs.pageIp ? { 'x-test-ip': stubs.pageIp } : {}) }) }));

// The change tools come later; a stand-in (made by the pairing tests, empty otherwise) shows the gate on the real route
const setupStub = vi.hoisted(() => ({ tools: [] as unknown[], effects: [] as string[] }));
vi.mock('./setup-tools', () => ({ SETUP_TOOLS: setupStub.tools, READ_TOOLS: [] }));

const MCP = `${ORIGIN}/api/v1/admin/mcp`;
const REDIRECT = 'http://localhost:33418/callback';
const VIEWER = '00000000-0000-4000-8000-000000000003';

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(async () => { await testDb.close(); });

let n = 0;
async function makeUser(roleId: string, isActive = true) {
  const [row] = await testDb.db.insert(user).values({ email: `ai${++n}@x.test`, roleId, isActive, firstName: 'First' }).returning();
  return { id: row.id, email: row.email };
}
const as = (u: { id: string; email: string } | null) => { session = u ? { user: u } : null; };

beforeEach(async () => {
  delete (globalThis as { __interaktOAuthProvider?: unknown }).__interaktOAuthProvider;
  await testDb.db.delete(oauthRecords);
  rateLimiter.clear();
  clearFeatureSwitchCache();
  as(null);
  stubs.authFails = false;
  stubs.pageCookie = '';
  stubs.pageIp = '';
});
async function switchOn(on = true) { await setFeatureSwitches({ 'ai-apps-admin': on }); }

// ── a browser and an AI app ──────────────────────────────────────────────────

class Browser {
  jar = new Map<string, string>();
  keep(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      const gone = value === '' || attrs.some((a) => /max-age=0/i.test(a) || (/expires=/i.test(a) && Date.parse(a.split('=')[1]) < Date.now()));
      if (gone) this.jar.delete(name); else this.jar.set(name, value);
    }
  }
  request(url: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    if (this.jar.size) headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    headers.set('x-test-ip', '203.0.113.9');
    return new Request(new URL(url, ORIGIN), { ...init, headers });
  }
  async oauth(url: string, init: RequestInit = {}) {
    const res = await oauthRoute.GET(this.request(url, init));
    this.keep(res);
    return res;
  }
}

const b64 = (b: Buffer) => b.toString('base64url');
const pkce = () => { const verifier = b64(randomBytes(32)); return { verifier, challenge: b64(createHash('sha256').update(verifier).digest()) }; };

async function register(redirectUris: string[] = [REDIRECT]) {
  const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9' },
    body: JSON.stringify({ client_name: 'Test app', redirect_uris: redirectUris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  }));
  return { res, body: (await res.json()) as { client_id?: string; error?: string } };
}

type AuthorizeOptions = { clientId: string; redirectUri?: string; scope?: string; resource?: string; challengeMethod?: string; omitChallenge?: boolean };
function authorizeUrl(o: AuthorizeOptions, challenge: string, state: string) {
  const q = new URLSearchParams({ response_type: 'code', client_id: o.clientId, redirect_uri: o.redirectUri ?? REDIRECT, scope: o.scope ?? 'mcp:admin offline_access', state, resource: o.resource ?? MCP });
  if (!o.omitChallenge) { q.set('code_challenge', challenge); q.set('code_challenge_method', o.challengeMethod ?? 'S256'); }
  return `/oauth/authorize?${q}`;
}

/**
 * The browser side of one authorization: follows the provider's redirects, runs the sign-in step
 * as whoever the Auth.js session is, and answers the consent form. Returns where the browser
 * ends up (the app's redirect address) and what the consent screen showed.
 */
async function authorize(browser: Browser, o: AuthorizeOptions & { allow?: boolean }) {
  const { verifier, challenge } = pkce();
  const state = b64(randomBytes(6));
  let res = await browser.oauth(authorizeUrl(o, challenge, state));
  let consent: Awaited<ReturnType<typeof showConsent>> | null = null;
  const trail: string[] = [];
  for (let hops = 0; hops < 8; hops++) {
    const location = res.headers.get('location');
    if (!location) {
      // A different person signed in on this browser: the provider asks (with a page that submits itself) to end the old session first
      const html = res.status === 200 ? await res.clone().text() : '';
      const form = html.match(/<form method="post" action="([^"]+)"/);
      if (!form) break;
      const fields = new URLSearchParams([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]] as [string, string]));
      trail.push('(session ends)');
      res = await browser.oauth(new URL(form[1]).pathname, { method: 'POST', body: fields, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      continue;
    }
    trail.push(new URL(location, ORIGIN).pathname);
    if (location.startsWith(o.redirectUri ?? REDIRECT)) return { location: new URL(location), verifier, state, consent, trail };
    const path = new URL(location, ORIGIN);
    if (path.pathname.startsWith('/oauth/interaction/')) {
      const uid = path.pathname.split('/').pop()!;
      const entry = await interactionRoute.GET(browser.request(path.pathname), { params: Promise.resolve({ uid }) });
      const to = entry.headers.get('location') ?? '';
      trail.push(`(entry → ${to.startsWith('http') ? new URL(to).pathname : to.split('?')[0]})`);
      if (to.startsWith('/login')) return { location: new URL(to, ORIGIN), verifier, state, consent, trail };
      if (to.startsWith(OAUTH_PATHS.consent(uid))) {
        const step = await showConsent(browser.request(to), uid, { userId: session!.user.id, email: session!.user.email });
        if (step.kind !== 'consent') return { location: path, verifier, state, consent: step, trail };
        consent = step;
        res = await decisionRoute.POST(
          browser.request(OAUTH_PATHS.decision(uid), { method: 'POST', body: new URLSearchParams({ csrf: step.view.csrf, action: o.allow === false ? 'deny' : 'allow' }) }),
          { params: Promise.resolve({ uid }) },
        );
      } else {
        res = await browser.oauth(to);
      }
      continue;
    }
    res = await browser.oauth(location);
  }
  throw new Error(`The authorization did not finish: ${trail.join(' → ')} :: ${res.status} ${(await res.clone().text()).slice(0, 900)}`);
}

async function token(params: Record<string, string>) {
  const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-ip': '203.0.113.9' }, body: new URLSearchParams(params) }));
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

async function mcp(accessToken: string | null, method: string, params: unknown = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' };
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  const res = await adminMcpRoute.POST(new NextRequest(MCP, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }));
  const text = await res.text();
  const data = text.split('\n').find((l) => l.startsWith('data: '));
  let json: { result?: { structuredContent?: Record<string, unknown>; tools?: Array<{ name: string }> } } | null = null;
  try { json = JSON.parse(data ? data.slice(6) : text); } catch { /* not JSON */ }
  return { status: res.status, www: res.headers.get('www-authenticate'), json, text };
}

/** Registers an app, signs `person` in and allows it: the tokens of one connection */
async function connect(person: { id: string; email: string }, browser = new Browser()) {
  const { body } = await register();
  as(person);
  const done = await authorize(browser, { clientId: body.client_id! });
  const code = done.location.searchParams.get('code')!;
  const tokens = await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: done.verifier, client_id: body.client_id!, resource: MCP });
  return { clientId: body.client_id!, browser, done, tokens };
}

// ── the tests ────────────────────────────────────────────────────────────────

describe('with the switch off (the default)', () => {
  it('answers 404 on every address: sign-in, registration, token, discovery, consent post and the admin address', async () => {
    const answers = await Promise.all([
      oauthRoute.GET(new Request(`${ORIGIN}/oauth/authorize?client_id=x`)),
      oauthRoute.POST(new Request(`${ORIGIN}/oauth/token`, { method: 'POST' })),
      oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, { method: 'POST', body: '{}' })),
      aasRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`)),
      oidcRoute.GET(new Request(`${ORIGIN}/.well-known/openid-configuration`)),
      prmRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`), { params: Promise.resolve({}) }),
      prmRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/v1/admin/mcp`), { params: Promise.resolve({ path: ['api', 'v1', 'admin', 'mcp'] }) }),
      decisionRoute.POST(new Request(`${ORIGIN}/oauth/interaction/x/decision`, { method: 'POST', body: new URLSearchParams({ action: 'allow' }) }), { params: Promise.resolve({ uid: 'x' }) }),
      adminMcpRoute.POST(new NextRequest(MCP, { method: 'POST', headers: { authorization: 'Bearer anything' }, body: '{}' })),
    ]);
    expect(answers.map((r) => r.status)).toEqual(Array(answers.length).fill(404));
  });

  it('is off for an installation that never touched the switches, and on once an Admin switches it on', async () => {
    expect((await aasRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).status).toBe(404);
    await switchOn();
    expect((await aasRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).status).toBe(200);
    await switchOn(false);
    expect((await aasRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).status).toBe(404);
  });

  it('refuses a registration without storing anything', async () => {
    await register();
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).toHaveLength(0);
  });
});

describe('discovery', () => {
  beforeEach(switchOn);

  it('publishes the protected resource at both addresses, bound to the exact admin address', async () => {
    const root = await (await prmRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`), { params: Promise.resolve({}) })).json();
    const path = await (await prmRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/v1/admin/mcp`), { params: Promise.resolve({ path: ['api', 'v1', 'admin', 'mcp'] }) })).json();
    expect(root).toMatchObject({ resource: MCP, authorization_servers: [ORIGIN], scopes_supported: expect.arrayContaining(['mcp:admin']) });
    expect(path).toEqual(root);
    const other = await prmRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/v1/mcp/admin`), { params: Promise.resolve({ path: ['api', 'v1', 'mcp', 'admin'] }) });
    expect(other.status).toBe(404);
  });

  it('never lets a cache keep either document, so switching the feature off takes effect at once', async () => {
    const prm = await prmRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`), { params: Promise.resolve({}) });
    expect(prm.headers.get('cache-control')).toBe('no-store');
    const aas = await aasRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`));
    expect(aas.headers.get('cache-control')).toBe('no-store');
    expect((await oidcRoute.GET(new Request(`${ORIGIN}/.well-known/openid-configuration`))).headers.get('cache-control')).toBe('no-store');
  });

  it('publishes the authorization server: code flow, S256 only, the issuer in the answer, apps by metadata document or registration', async () => {
    for (const route of [aasRoute, oidcRoute]) {
      const doc = await (await route.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).json();
      expect(doc).toMatchObject({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/oauth/authorize`,
        token_endpoint: `${ORIGIN}/oauth/token`,
        registration_endpoint: `${ORIGIN}/oauth/register`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: true,
      });
      expect(doc.scopes_supported).toEqual(expect.arrayContaining(['mcp:admin', 'offline_access']));
    }
  });
});

describe('registering an app', () => {
  beforeEach(switchOn);

  it('registers an app that sends people back to an address Interakt allows', async () => {
    const { res, body } = await register(['https://claude.ai/api/mcp/auth_callback']);
    expect(res.status).toBe(201);
    expect(body.client_id).toBeTruthy();
  });

  it('refuses a redirect address of another site, and stores nothing', async () => {
    const { res, body } = await register(['https://evil.example/steal']);
    expect(res.status).toBe(400);
    expect(body.error).toBe('invalid_redirect_uri');
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).toHaveLength(0);
  });

  it('refuses a registration body over the cap through the route, whatever length it declares, and stores nothing', async () => {
    const big = JSON.stringify({ client_name: 'Big', redirect_uris: [REDIRECT], pad: 'x'.repeat(REGISTRATION_LIMITS.maxBodyBytes) });
    const post = (headers: Record<string, string> = {}) => oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9', ...headers }, body: big }));
    for (const res of [await post(), await post({ 'content-length': '10' })]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata', error_description: 'The registration is too large.' });
    }
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).toHaveLength(0);
  });

  it.each(['/oauth/register', '/oauth/REGISTER', '/oauth/Register/', '/oauth/register/', '/OAUTH/register'])('holds %s to the guard, as the provider\'s router reads it as registration', async (path) => {
    const post = (redirect: string) => oauthRoute.POST(new Request(`${ORIGIN}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9' },
      body: JSON.stringify({ client_name: 'App', redirect_uris: [redirect] }),
    }));
    const refused = await post('https://evil.example/steal');
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe('invalid_redirect_uri');
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).toHaveLength(0);
    // The same address does reach the provider for an allowed one: the guard is not just refusing the form
    expect((await post(REDIRECT)).status).toBe(201);
  });

  it.each(['/oauth/%72egister', '/oauth//register', '/oauth/register//', '/oauth/register%2F'])('does not register anything through %s', async (path) => {
    const res = await oauthRoute.POST(new Request(`${ORIGIN}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9' },
      body: JSON.stringify({ client_name: 'App', redirect_uris: ['https://evil.example/steal'] }),
    }));
    expect(res.status).not.toBe(201);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).toHaveLength(0);
  });

  it('passes a rewritten registration on with the right length, even when the caller declared the original one', async () => {
    const original = JSON.stringify({ client_name: `  ${'A'.repeat(400)}\n`, redirect_uris: [REDIRECT] });
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9', 'content-length': String(Buffer.byteLength(original)) }, body: original,
    }));
    expect(res.status).toBe(201);
    expect(((await res.json()) as { client_name: string }).client_name).toHaveLength(REGISTRATION_LIMITS.maxNameLength);
  });

  it('stores an app\'s name bounded and clean, so the consent screen shows no more than that', async () => {
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9' },
      body: JSON.stringify({ client_name: `  Evil\u0007 ${'A'.repeat(300)}\n`, redirect_uris: [REDIRECT] }),
    }));
    expect(res.status).toBe(201);
    const { client_name } = (await res.json()) as { client_name: string };
    expect(client_name).toHaveLength(REGISTRATION_LIMITS.maxNameLength);
    expect(client_name).not.toMatch(/[\u0000-\u001f]/);
  });

  it('limits every registration per address (claude.ai redirects included), except from an AI service\'s published range', async () => {
    const post = (ip: string) => oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': ip }, body: JSON.stringify({ client_name: 'App', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
    }));
    for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests; i++) expect((await post('198.51.100.60')).status).toBe(201);
    expect((await post('198.51.100.60')).status).toBe(429);
    for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests * 3; i++) expect((await post('160.79.104.40')).status).toBe(201);
  });

  it('trusts the published range only once CLIENT_IP_SOURCE is set: with it unset, a forged X-Forwarded-For gets the per-address limit', async () => {
    vi.stubEnv('CLIENT_IP_SOURCE', '');
    try {
      const post = () => oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '160.79.104.5' }, body: JSON.stringify({ client_name: 'App', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
      }));
      for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests; i++) expect((await post()).status).toBe(201);
      expect((await post()).status).toBe(429);
      // set to say one proxy is in front, the same request is exempt
      vi.stubEnv('CLIENT_IP_SOURCE', 'forwarded-for:1');
      for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests * 2; i++) expect((await post()).status).toBe(201);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a registration with a NUL or a lone surrogate (400, not a 500 from the database), and answers a storage failure as JSON', async () => {
    const post = (text: string) => oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9' }, body: text }));
    for (const text of ['{"client_name":"A\\u0000","redirect_uris":["http://localhost/callback"]}', '{"client_name":"App\\ud83d","redirect_uris":["http://localhost/callback"]}']) {
      const res = await post(text);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata' });
    }
    vi.spyOn(PostgresOAuthAdapter.prototype, 'upsert').mockRejectedValue(new Error('database went away'));
    const failed = await post(JSON.stringify({ client_name: 'App', redirect_uris: [REDIRECT] }));
    vi.restoreAllMocks();
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(failed.headers.get('content-type')).toMatch(/json/);
    expect(await failed.json()).toHaveProperty('error');
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).toHaveLength(0);
  });

  it.each(['client_secret_basic', 'client_secret_post', 'private_key_jwt'])('refuses a registration asking for %s: public clients only, no secret is issued', async (method) => {
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9' },
      body: JSON.stringify({ client_name: 'App', redirect_uris: [REDIRECT], token_endpoint_auth_method: method }),
    }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata' });
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).toHaveLength(0);
  });

  it('never stores a client secret: an app that asks for nothing gets none, and the discovery document offers only "none"', async () => {
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9' }, body: JSON.stringify({ client_name: 'App', redirect_uris: [REDIRECT] }) }));
    expect(res.status).toBe(201);
    expect(await res.json()).not.toHaveProperty('client_secret');
    expect(JSON.stringify(await testDb.db.select().from(oauthRecords))).not.toContain('client_secret"');
    const doc = await (await aasRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).json();
    expect(doc.token_endpoint_auth_methods_supported).toEqual(['none']);
  });

  it('answers a registration with the provider\'s 201 even when the verified marker can not be written (the app just shows as not verified)', async () => {
    const original = PostgresOAuthAdapter.prototype.upsert;
    vi.spyOn(PostgresOAuthAdapter.prototype, 'upsert').mockImplementation(async function (this: PostgresOAuthAdapter, ...args: Parameters<typeof original>) {
      if ((this as unknown as { kind: string }).kind === 'VerifiedClient') throw new Error('database went away');
      return original.apply(this, args);
    });
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '160.79.104.9' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
    }));
    vi.restoreAllMocks();
    expect(res.status).toBe(201);
    expect(((await res.json()) as { client_id?: string }).client_id).toBeTruthy();
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'VerifiedClient'))).toHaveLength(0);
  });

  it('has no RP-initiated logout address (a registered app could name where it sends the browser)', async () => {
    const { body } = await register();
    for (const method of ['GET', 'POST'] as const) {
      const res = await oauthRoute[method](new Request(`${ORIGIN}/oauth/session/end?client_id=${body.client_id}&post_logout_redirect_uri=https://evil.example/`, { method }));
      expect(res.status).toBe(404);
      expect(res.headers.get('location')).toBeNull();
    }
  });

  const authorizeStep = (ip: string) => oauthRoute.GET(new Request(`${ORIGIN}/oauth/authorize?client_id=none`, { headers: { 'x-test-ip': ip } }));

  it('limits the browser steps per client address, and counts another address apart', async () => {
    for (let i = 0; i < OAUTH_RATE_LIMIT.perAddress; i++) expect((await authorizeStep('198.51.100.20')).status).not.toBe(429);
    const over = await authorizeStep('198.51.100.20');
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toBeTruthy();
    expect(over.headers.get('content-type')).toMatch(/json/);
    expect(await over.json()).toMatchObject({ error: 'temporarily_unavailable' });
    // A browser (it asks for HTML) gets a page it can read, not raw JSON
    const page = await oauthRoute.GET(new Request(`${ORIGIN}/oauth/authorize?client_id=none`, { headers: { 'x-test-ip': '198.51.100.20', accept: 'text/html,application/xhtml+xml' } }));
    expect(page.status).toBe(429);
    expect(page.headers.get('content-type')).toMatch(/html/);
    expect(await page.text()).toContain(PROBLEM_TEXT.busy);
    expect((await authorizeStep('198.51.100.21')).status).not.toBe(429);
    // The interaction steps share the count and send the browser to the page that explains
    const entry = await interactionRoute.GET(new Request(`${ORIGIN}/oauth/interaction/abc`, { headers: { 'x-test-ip': '198.51.100.20' } }), { params: Promise.resolve({ uid: 'abc' }) });
    expect(entry.status).toBe(303);
    expect(entry.headers.get('location')).toBe('/oauth/interaction/abc/consent?problem=busy');
  }, 60_000);

  it('counts the consent page with the other browser steps', async () => {
    const { body } = await register();
    as(await makeUser(ADMIN_ROLE_ID));
    for (let i = 0; i < OAUTH_RATE_LIMIT.perAddress; i++) await authorizeStep('198.51.100.22');
    stubs.pageIp = '198.51.100.22';
    const text = renderToStaticMarkup(await consentPage.default({ params: Promise.resolve({ uid: 'x' }), searchParams: Promise.resolve({}) }));
    expect(text).toContain(PROBLEM_TEXT.busy);
    expect(body.client_id).toBeTruthy();
  }, 60_000);

  describe('with no trusted client address (CLIENT_IP_SOURCE unset): everyone shares one address count', () => {
    let saved: string | undefined;
    beforeEach(() => { saved = process.env.CLIENT_IP_SOURCE; delete process.env.CLIENT_IP_SOURCE; });
    afterEach(() => { if (saved === undefined) delete process.env.CLIENT_IP_SOURCE; else process.env.CLIENT_IP_SOURCE = saved; });
    const anonymous = () => oauthRoute.GET(new Request(`${ORIGIN}/oauth/authorize?client_id=none`));
    const fillSharedCount = async () => {
      for (let i = 0; i < OAUTH_RATE_LIMIT.perAddress * 10 + 1; i++) if ((await anonymous()).status === 429) return;
      throw new Error('the shared count never filled');
    };
    const busy = (res: Response) => (res.headers.get('location') ?? '').includes('problem=busy');
    const decide = (uid = 'abc') => decisionRoute.POST(new Request(`${ORIGIN}/oauth/interaction/${uid}/decision`, { method: 'POST', body: new URLSearchParams({ action: 'allow' }) }), { params: Promise.resolve({ uid }) });
    const consent = async () => renderToStaticMarkup(await consentPage.default({ params: Promise.resolve({ uid: 'x' }), searchParams: Promise.resolve({}) }));

    it('stops anonymous steps once the shared count is used up, but a signed-in person still gets through', async () => {
      await fillSharedCount();
      expect((await anonymous()).status).toBe(429);
      as(await makeUser(ADMIN_ROLE_ID));
      const res = await decide();
      expect(busy(res)).toBe(false);
      expect(await consent()).not.toContain(PROBLEM_TEXT.busy);
      expect(busy(await interactionRoute.GET(new Request(`${ORIGIN}/oauth/interaction/abc`), { params: Promise.resolve({ uid: 'abc' }) }))).toBe(false);
    }, 120_000);

    it('holds a signed-in person to their own count, and not another person', async () => {
      const first = await makeUser(ADMIN_ROLE_ID);
      as(first);
      for (let i = 0; i < OAUTH_RATE_LIMIT.perAddress; i++) expect(busy(await decide())).toBe(false);
      expect(busy(await decide())).toBe(true);
      expect(await consent()).toContain(PROBLEM_TEXT.busy);
      as(await makeUser(ADMIN_ROLE_ID));
      expect(busy(await decide())).toBe(false);
      // Someone who is not signed in is still counted against the address
      as(null);
      expect((await anonymous()).status).not.toBe(404);
    }, 120_000);
  });

  it('never limits the server-to-server endpoints by address: token, jwks and both discovery documents are shared by every person using an AI app', async () => {
    const ip = { 'x-test-ip': '198.51.100.23' };
    const over = OAUTH_RATE_LIMIT.perAddress + 20;
    for (let i = 0; i < over; i++) {
      const answers = [
        (await oauthRoute.GET(new Request(`${ORIGIN}/oauth/jwks`, { headers: ip }))).status,
        (await oauthRoute.POST(new Request(`${ORIGIN}/oauth/token`, { method: 'POST', headers: { ...ip, 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code' }))).status,
      ];
      if (answers.includes(429)) throw new Error(`limited after ${i} rounds: ${answers}`);
    }
    for (let i = 0; i < 40; i++) {
      expect((await aasRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`, { headers: ip }))).status).toBe(200);
    }
    expect((await prmRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`, { headers: ip }), { params: Promise.resolve({}) })).status).toBe(200);
  }, 120_000);

  it('answers 404 to everyone while the switch is off, even from an address that used up its steps (off is checked first)', async () => {
    for (let i = 0; i < OAUTH_RATE_LIMIT.perAddress + 1; i++) await authorizeStep('198.51.100.24');
    await switchOn(false);
    expect((await authorizeStep('198.51.100.24')).status).toBe(404);
  }, 60_000);

  it('answers any other failure as a JSON server_error (500), not a framework error, and logs it', async () => {
    const provider = await getOAuthProvider();
    vi.spyOn(provider, 'callback').mockImplementation(() => { throw new Error('database went away'); });
    const res = await oauthRoute.GET(new Request(`${ORIGIN}/oauth/jwks`, { headers: { 'x-test-ip': '203.0.113.9' } }));
    vi.restoreAllMocks();
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toMatch(/json/);
    expect(await res.json()).toMatchObject({ error: 'server_error' });
  });

  it('answers 413 to an oversized consent form post', async () => {
    const { body } = await register();
    as(await makeUser(ADMIN_ROLE_ID));
    const browser = new Browser();
    const res = await browser.oauth(authorizeUrl({ clientId: body.client_id! }, pkce().challenge, 's'));
    const uid = new URL(res.headers.get('location')!, ORIGIN).pathname.split('/').pop()!;
    const post = await decisionRoute.POST(
      browser.request(OAUTH_PATHS.decision(uid), { method: 'POST', body: new URLSearchParams({ action: 'allow', csrf: 'x'.repeat(OAUTH_MAX_FORM_BYTES) }) }),
      { params: Promise.resolve({ uid }) },
    );
    expect(post.status).toBe(413);
  });

  it('answers 413 to an oversized post on any /oauth endpoint, such as the token endpoint', async () => {
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-ip': '203.0.113.9' }, body: `grant_type=authorization_code&pad=${'x'.repeat(OAUTH_MAX_BODY_BYTES)}` }));
    expect(res.status).toBe(413);
  });

  it('refuses a client metadata document that is not on the allow-list, without fetching it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await new Browser().oauth(authorizeUrl({ clientId: 'https://example.com/client.json' }, 'x'.repeat(43), 's'));
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/invalid_client/);
    expect(fetchSpy).not.toHaveBeenCalledWith('https://example.com/client.json', expect.anything());
    fetchSpy.mockRestore();
  });
});

describe('signing in', () => {
  beforeEach(switchOn);

  it('lets an app get a code and tokens as the person, after they allow it, and the tokens work on the admin address', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const { clientId, done, tokens } = await connect(admin);
    // The consent screen: the app's name, marked unverified (it registered itself), and what it may do in plain words
    expect(done.consent).toMatchObject({ kind: 'consent', view: { appName: 'Test app', verified: false } });
    expect((done.consent as { view: { scopes: Array<{ text: string }> } }).view.scopes.map((s) => s.text)).toEqual(expect.arrayContaining([
      'Use Interakt\'s admin tools as you, within your role',
    ]));
    expect(done.location.searchParams.get('iss')).toBe(ORIGIN);
    expect(done.location.searchParams.get('state')).toBe(done.state);
    expect(tokens.status).toBe(200);
    expect(tokens.body).toMatchObject({ token_type: 'Bearer', scope: expect.stringContaining('mcp:admin'), expires_in: 3600 });
    expect(tokens.body.refresh_token).toBeTruthy();
    expect(tokens.body.access_token).not.toMatch(/^eyJ/); // opaque, not a JWT

    const list = await mcp(tokens.body.access_token, 'tools/list');
    expect(list.json?.result?.tools?.map((t) => t.name)).toEqual(['overview', 'request_write_access']);
    const overview = await mcp(tokens.body.access_token, 'tools/call', { name: 'overview', arguments: {} });
    expect(overview.json?.result?.structuredContent).toMatchObject({ you: { userId: admin.id, role: 'Admin' } });
    expect(clientId).toBeTruthy();
  });

  it('needs PKCE with S256: no challenge and the plain method are both refused', async () => {
    const { body } = await register();
    as(await makeUser(ADMIN_ROLE_ID));
    for (const options of [{ omitChallenge: true }, { challengeMethod: 'plain' }]) {
      const res = await new Browser().oauth(authorizeUrl({ clientId: body.client_id!, ...options }, 'c'.repeat(43), 's'));
      expect(res.headers.get('location') ?? '').toMatch(/error=invalid_request/);
    }
  });

  it('refuses a wrong PKCE verifier at the token call', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const { body } = await register();
    as(admin);
    const done = await authorize(new Browser(), { clientId: body.client_id! });
    const bad = await token({ grant_type: 'authorization_code', code: done.location.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: b64(randomBytes(32)), client_id: body.client_id!, resource: MCP });
    expect(bad).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('refuses a resource that is not the admin address (invalid_target)', async () => {
    const { body } = await register();
    as(await makeUser(ADMIN_ROLE_ID));
    const res = await new Browser().oauth(authorizeUrl({ clientId: body.client_id!, resource: 'https://evil.example/mcp' }, 'c'.repeat(43), 's'));
    expect(res.headers.get('location') ?? '').toMatch(/error=invalid_target/);
  });

  it('refuses to reuse a code, and takes back what the first use issued', async () => {
    const { clientId, done, tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    const replay = await token({ grant_type: 'authorization_code', code: done.location.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: done.verifier, client_id: clientId, resource: MCP });
    expect(replay).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect((await mcp(tokens.body.access_token, 'tools/list')).status).toBe(401);
  });

  it('lets only one of two simultaneous redemptions of the same code through', async () => {
    const { body } = await register();
    as(await makeUser(ADMIN_ROLE_ID));
    const done = await authorize(new Browser(), { clientId: body.client_id! });
    const redeem = () => token({ grant_type: 'authorization_code', code: done.location.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: done.verifier, client_id: body.client_id!, resource: MCP });
    const answers = await Promise.all([redeem(), redeem()]);
    expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
    expect(answers.filter((a) => a.status !== 200).map((a) => a.body.error)).toEqual(['invalid_grant']);
  });

  it('issues plain bearer tokens even when the call carries a DPoP proof (the admin address reads no binding)', async () => {
    const { body } = await register();
    as(await makeUser(ADMIN_ROLE_ID));
    const done = await authorize(new Browser(), { clientId: body.client_id! });
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const input = `${part({ typ: 'dpop+jwt', alg: 'ES256', jwk: publicKey.export({ format: 'jwk' }) })}.${part({ jti: randomBytes(8).toString('hex'), htm: 'POST', htu: `${ORIGIN}/oauth/token`, iat: Math.floor(Date.now() / 1000) })}`;
    const proof = `${input}.${sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-ip': '203.0.113.9', dpop: proof },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: done.location.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: done.verifier, client_id: body.client_id!, resource: MCP }),
    }));
    const tokens = (await res.json()) as Record<string, string>;
    expect(res.status).toBe(200);
    expect(tokens.token_type).toBe('Bearer');
    expect((await mcp(tokens.access_token, 'tools/list')).status).toBe(200);
    const doc = await (await aasRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).json();
    expect(doc.dpop_signing_alg_values_supported).toBeUndefined();
  });

  it('has no pushed authorization request address: not in the discovery document, and not served', async () => {
    const doc = await (await aasRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).json();
    expect(doc.pushed_authorization_request_endpoint).toBeUndefined();
    expect(doc.require_pushed_authorization_requests).toBeUndefined();
    const par = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/par`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-ip': '203.0.113.9' }, body: new URLSearchParams({ client_id: 'x' }) }));
    expect(par.status).toBe(404);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'PushedAuthorizationRequest'))).toHaveLength(0);
  });

  it('leaves the person\'s Cancel as access_denied, with no code', async () => {
    const { body } = await register();
    as(await makeUser(ADMIN_ROLE_ID));
    const done = await authorize(new Browser(), { clientId: body.client_id!, allow: false });
    expect(done.location.searchParams.get('error')).toBe('access_denied');
    expect(done.location.searchParams.get('code')).toBeNull();
  });

  it('sends a person who is not signed in to Interakt to the login page with a way back (the page does it; the post route too)', async () => {
    const res = await decisionRoute.POST(new Request(`${ORIGIN}/oauth/interaction/abc/decision`, { method: 'POST', body: new URLSearchParams({ action: 'allow', csrf: 'x' }) }), { params: Promise.resolve({ uid: 'abc' }) });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/login?callbackUrl=%2Foauth%2Finteraction%2Fabc');
  });
});

describe('the consent form', () => {
  beforeEach(switchOn);

  async function atConsent(again?: { browser: Browser; clientId: string; admin: { id: string; email: string }; scope: string; redirectUri?: string }) {
    const admin = again?.admin ?? await makeUser(ADMIN_ROLE_ID);
    const clientId = again?.clientId ?? (await register()).body.client_id!;
    as(admin);
    const browser = again?.browser ?? new Browser();
    const { verifier, challenge } = pkce();
    let res = await browser.oauth(authorizeUrl({ clientId, scope: again?.scope, redirectUri: again?.redirectUri }, challenge, 's'));
    for (let i = 0; i < 4; i++) {
      const uid = new URL(res.headers.get('location')!, ORIGIN).pathname.split('/').pop()!;
      const step = await beginInteraction(browser.request(`/oauth/interaction/${uid}`), uid, { userId: admin.id, email: admin.email });
      if (step.kind === 'consent') return { browser, uid, admin, step, verifier, clientId };
      if (step.kind !== 'redirect') throw new Error('unexpected step');
      res = await browser.oauth(step.to);
    }
    throw new Error('no consent screen');
  }
  const consentPageText = async (c: { browser: Browser; uid: string }) => {
    stubs.pageCookie = [...c.browser.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    return renderToStaticMarkup(await consentPage.default({ params: Promise.resolve({ uid: c.uid }), searchParams: Promise.resolve({}) }));
  };
  const post = (c: Awaited<ReturnType<typeof atConsent>>, form: Record<string, string>, headers: Record<string, string> = {}) =>
    decisionRoute.POST(c.browser.request(`/oauth/interaction/${c.uid}/decision`, { method: 'POST', body: new URLSearchParams(form), headers }), { params: Promise.resolve({ uid: c.uid }) });

  it('refuses an Allow without the CSRF token, or with a wrong one, and issues nothing', async () => {
    const c = await atConsent();
    for (const form of [{ action: 'allow' }, { action: 'allow', csrf: '' }, { action: 'allow', csrf: 'forged' }, { action: 'allow', csrf: c.step.kind === 'consent' ? c.step.view.csrf.slice(1) : '' }]) {
      expect((await post(c, form)).status).toBe(403);
    }
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(0);
  });

  it('refuses a token made for another person\'s sign-in', async () => {
    const c = await atConsent();
    const other = await makeUser(ADMIN_ROLE_ID);
    as(other);
    const answer = await answerConsent(c.browser.request(`/oauth/interaction/${c.uid}`), c.uid, { userId: other.id }, { action: 'allow', csrf: c.step.kind === 'consent' ? c.step.view.csrf : '' });
    expect(answer.kind).toBe('forbidden');
  });

  it('refuses to show the consent step to a different Interakt user than the one the provider signed in (login_required)', async () => {
    const c = await atConsent();
    const other = await makeUser(ADMIN_ROLE_ID);
    as(other);
    const step = await beginInteraction(c.browser.request(`/oauth/interaction/${c.uid}`), c.uid, { userId: other.id, email: other.email });
    expect(step.kind).toBe('redirect');
    expect((await c.browser.oauth((step as { to: string }).to)).headers.get('location')).toContain('error=login_required');
  });

  it('refuses to show the consent step to a person deactivated since the sign-in (access_denied)', async () => {
    const c = await atConsent();
    await testDb.db.update(user).set({ isActive: false }).where(eq(user.id, c.admin.id));
    const step = await beginInteraction(c.browser.request(`/oauth/interaction/${c.uid}`), c.uid, { userId: c.admin.id, email: c.admin.email });
    expect(step.kind).toBe('redirect');
    expect((await c.browser.oauth((step as { to: string }).to)).headers.get('location')).toContain('error=access_denied');
  });

  it('refuses an Allow from a person deactivated between sign-in and consent: access_denied, no grant', async () => {
    const c = await atConsent();
    await testDb.db.update(user).set({ isActive: false }).where(eq(user.id, c.admin.id));
    const answer = await answerConsent(c.browser.request(`/oauth/interaction/${c.uid}`), c.uid, { userId: c.admin.id }, { action: 'allow', csrf: c.step.kind === 'consent' ? c.step.view.csrf : '' });
    expect(answer).toMatchObject({ kind: 'redirect' });
    // The provider's resume address sends the browser back to the app with the refusal
    const resumed = await c.browser.oauth((answer as { to: string }).to);
    expect(resumed.headers.get('location')).toContain('error=access_denied');
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(0);
  });

  it('refuses a correct token for another person when the provider\'s sign-in is not theirs', async () => {
    const c = await atConsent();
    const other = await makeUser(ADMIN_ROLE_ID);
    as(other);
    // A valid token for `other` and this interaction, but the provider\'s session belongs to the first person
    const answer = await answerConsent(c.browser.request(`/oauth/interaction/${c.uid}`), c.uid, { userId: other.id }, { action: 'allow', csrf: consentCsrfToken(c.uid, other.id) });
    expect(answer.kind).toBe('forbidden');
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(0);
  });

  it('shows the consent page of an app that registered itself with the "Not verified" warning, the app name and what it may do', async () => {
    const c = await atConsent();
    const text = await consentPageText(c);
    expect(text).toContain('Not verified');
    expect(text).toContain('Test app');
    expect(text).toContain('Use Interakt');
    // Where it will send the person, in plain words, and the advice that goes with it
    expect(text).toContain('Signs in to:');
    expect(text).toContain('localhost:33418/callback');
    expect(text).toContain('Only continue if you started this from your own AI app just now.');
    // Said on every consent screen, whatever scope the app asked for
    expect(text).toContain(CONNECTION_LIFETIME_TEXT);
  });

  it('shows where an app will send the person (host and path), and names an app that gave no name neutrally', async () => {
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9' },
      body: JSON.stringify({ redirect_uris: ['https://chatgpt.com/connector/oauth/abc123'] }),
    }));
    expect(res.status).toBe(201);
    const client = ((await res.json()) as { client_id: string }).client_id;
    const c = await atConsent({ browser: new Browser(), clientId: client, admin: await makeUser(ADMIN_ROLE_ID), scope: 'mcp:admin', redirectUri: 'https://chatgpt.com/connector/oauth/abc123' });
    expect(c.step.kind === 'consent' && c.step.view).toMatchObject({ appName: NEUTRAL_APP_NAME, verified: false, destination: 'chatgpt.com/connector/oauth/abc123' });
    expect(await consentPageText(c)).toContain('chatgpt.com/connector/oauth/abc123');
  });

  /** Registers as an AI service would, from an address, and returns what the consent screen shows for it */
  async function registeredAs(name: string | undefined, uris: string[], ip: string) {
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': ip },
      body: JSON.stringify({ ...(name ? { client_name: name } : {}), redirect_uris: uris, ...(name === 'Claude' ? { interakt_verified: true } : {}) }),
    }));
    return { res, client: ((await res.clone().json()) as { client_id?: string }).client_id };
  }
  const viewFor = async (client: string, redirectUri: string) => {
    const c = await atConsent({ browser: new Browser(), clientId: client, admin: await makeUser(ADMIN_ROLE_ID), scope: 'mcp:admin', redirectUri });
    return { view: (c.step as { view: { appName: string; verified: boolean; destination: string | null } }).view, text: await consentPageText(c) };
  };
  const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

  it('accepts a claude.ai registration from Anthropic\'s range and shows it as verified, by the name it gave', async () => {
    const { res, client } = await registeredAs('Claude', [CLAUDE], '160.79.104.9');
    expect(res.status).toBe(201);
    const { view, text } = await viewFor(client!, CLAUDE);
    expect(view).toMatchObject({ appName: 'Claude', verified: true });
    expect(text).not.toContain('Not verified');
    // Said to every app, verified or not, by its own name when it is verified
    expect(text).toContain('Only continue if you started this from your own Claude just now.');
    expect(text).toContain('If someone sent you this link, choose Cancel.');
    expect(text).toContain('Read-only at first.');
    expect(text).toContain('Claude can view your Interakt setup but can&#x27;t change anything. To grant write access, you&#x27;ll enter a 6-digit code that Claude shows you.');
    // and in the connections list, once connected
  });

  it('does not mark a claude.ai registration verified by an address in the range while CLIENT_IP_SOURCE is unset', async () => {
    vi.stubEnv('CLIENT_IP_SOURCE', '');
    try {
      const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '160.79.104.9' },
        body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CLAUDE] }),
      }));
      expect(res.status).toBe(201);
      const { view } = await viewFor(((await res.json()) as { client_id: string }).client_id, CLAUDE);
      expect(view).toMatchObject({ verified: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('accepts the same registration from any other address but shows it as an app that calls itself that, not verified, with where it signs in', async () => {
    const { res, client } = await registeredAs('Claude', [CLAUDE], '198.51.100.9');
    expect(res.status).toBe(201);
    const { view, text } = await viewFor(client!, CLAUDE);
    expect(view).toMatchObject({ appName: 'An app that calls itself \u201cClaude\u201d (not verified)', verified: false, destination: 'claude.ai/api/mcp/auth_callback' });
    expect(text).toContain('Not verified');
    expect(text).toContain('Signs in to:');
    expect(text).toContain('Only continue if you started this from your own AI app just now.');
    expect(text).toContain('If someone sent you this link, choose Cancel.');
    expect(text).toContain('Read-only at first.');
    expect(text).toContain('can view your Interakt setup but can&#x27;t change anything. To grant write access, you&#x27;ll enter a 6-digit code that');
    // Once, not also in the list of what it may do
    expect(text.split('a year has passed').length - 1).toBe(1);
  });

  it('accepts a ChatGPT-named connector registration and shows it as not verified, with its destination (ChatGPT has no range to verify against)', async () => {
    const callback = 'https://chatgpt.com/connector/oauth/theirs123';
    const { res, client } = await registeredAs('ChatGPT', [callback], '160.79.104.9');
    expect(res.status).toBe(201);
    const { view, text } = await viewFor(client!, callback);
    expect(view).toMatchObject({ appName: 'An app that calls itself \u201cChatGPT\u201d (not verified)', verified: false, destination: 'chatgpt.com/connector/oauth/theirs123' });
    expect(text).toContain('chatgpt.com/connector/oauth/theirs123');
  });

  it('does not let an app mark itself verified: a verified marker in its own metadata changes nothing', async () => {
    // "Claude" from an ordinary address, saying in its metadata that it is verified
    const { res, client } = await registeredAs('Claude', [CLAUDE], '198.51.100.10');
    expect(res.status).toBe(201);
    expect((await viewFor(client!, CLAUDE)).view.verified).toBe(false);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'VerifiedClient'))).toHaveLength(0);
  });

  it('names the apps in the connections list by the same rule: a claim for an imitation, the name itself for Claude\'s own registration', async () => {
    const person = await makeUser(ADMIN_ROLE_ID);
    const claimed = (await registeredAs('ChatGPT', ['https://chatgpt.com/connector/oauth/zzz'], '198.51.100.11')).client!;
    const genuine = (await registeredAs('Claude', [CLAUDE], '160.79.104.9')).client!;
    for (const [i, clientId] of [claimed, genuine].entries()) {
      await new PostgresOAuthAdapter('Grant').upsert(`g-${i}`, { jti: `g-${i}`, accountId: person.id, clientId, iat: Math.floor(Date.now() / 1000) }, 3600);
      await new PostgresOAuthAdapter('AccessToken').upsert(`t-${i}`.padEnd(43, '_'), { jti: `t-${i}`.padEnd(43, '_'), grantId: `g-${i}` }, 3600);
    }
    const byName = Object.fromEntries((await listConnections({ userId: person.id })).map((c) => [c.appName, c.verified]));
    expect(byName).toEqual({ 'An app that calls itself \u201cChatGPT\u201d (not verified)': false, Claude: true });
  });

  it('states the shorter lifetime, not the 30-day one, for an app registered without the refresh_token grant', async () => {
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9' },
      body: JSON.stringify({ client_name: 'No refresh', redirect_uris: [REDIRECT], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
    }));
    const client = ((await res.json()) as { client_id: string }).client_id;
    const c = await atConsent({ browser: new Browser(), clientId: client, admin: await makeUser(ADMIN_ROLE_ID), scope: 'mcp:admin' });
    const text = await consentPageText(c);
    expect(text).toContain(CONNECTION_LIFETIME_TEXT_NO_REFRESH);
    expect(text).not.toContain(CONNECTION_LIFETIME_TEXT);
  });

  it('shows what is asked, not an empty list, when an app that was allowed before comes back for a little more', async () => {
    const first = await atConsent();
    const allowed = await post(first, { action: 'allow', csrf: first.step.kind === 'consent' ? first.step.view.csrf : '' });
    await first.browser.oauth(allowed.headers.get('location')!); // the provider finishes the first authorization and remembers the grant
    const again = await atConsent({ browser: first.browser, clientId: first.clientId, admin: first.admin, scope: 'mcp:admin openid' });
    const view = (again.step as { view: { scopes: Array<{ id: string; text: string }> } }).view;
    expect(view.scopes.map((x) => x.id)).toEqual(['mcp:admin']);
    expect(await consentPageText(again)).toContain('Use Interakt');

    // Allowing on the returning app's screen (the grant it already has) adds to that grant
    const [grantBefore] = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
    const res = await post(again, { action: 'allow', csrf: again.step.kind === 'consent' ? again.step.view.csrf : '' });
    expect(res.status).toBe(303);
    const grants = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
    expect(grants.map((g) => g.id)).toEqual([grantBefore.id]);
    expect((grants[0].payload as { openid?: { scope?: string } }).openid?.scope).toContain('openid');
  });

  describe('where a connection was allowed from', () => {
    const CHROME_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const SAFARI_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1';
    const allow = (c: Awaited<ReturnType<typeof atConsent>>, ua?: string) => post(c, { action: 'allow', csrf: c.step.kind === 'consent' ? c.step.view.csrf : '' }, ua ? { 'user-agent': ua } : {});

    it('keeps the label of the browser that clicked Allow, lists it for the person and for everyone, and stores no User-Agent or address', async () => {
      const c = await atConsent();
      expect((await allow(c, CHROME_MAC)).status).toBe(303);
      await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() + 3600_000) }).where(eq(oauthRecords.kind, 'Grant'));
      const [grant] = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
      await new PostgresOAuthAdapter('RefreshToken').upsert('rt-label', { jti: 'rt-label', grantId: grant.id }, 3600);
      expect((await listConnections({ userId: c.admin.id })).map((x) => x.connectedFrom)).toEqual(['Chrome on macOS']);
      expect((await listConnections()).map((x) => x.connectedFrom)).toEqual(['Chrome on macOS']);
      const stored = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'GrantDevice'));
      expect(stored).toHaveLength(1);
      expect(stored[0].grantId).toBe(grant.id);
      const text = JSON.stringify(stored);
      expect(text).not.toContain('Mozilla');
      expect(text).not.toContain('131.0');
      expect(text).not.toContain('203.0.113.9');
    });

    it('updates the label when the same connection is allowed again from another browser, and keeps it when the provider saves the grant', async () => {
      const first = await atConsent();
      const allowed = await allow(first, CHROME_MAC);
      await first.browser.oauth(allowed.headers.get('location')!);
      const again = await atConsent({ browser: first.browser, clientId: first.clientId, admin: first.admin, scope: 'mcp:admin openid' });
      expect((await allow(again, SAFARI_IOS)).status).toBe(303);
      const [grant] = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
      await new PostgresOAuthAdapter('RefreshToken').upsert('rt-label2', { jti: 'rt-label2', grantId: grant.id }, 3600);
      expect((await listConnections()).map((x) => x.connectedFrom)).toEqual(['Safari on iOS']);
      expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'GrantDevice'))).toHaveLength(1);
    });

    it('says "Unknown browser" without a User-Agent, and a connection from before this has none', async () => {
      const c = await atConsent();
      await allow(c);
      const [grant] = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
      await new PostgresOAuthAdapter('RefreshToken').upsert('rt-label3', { jti: 'rt-label3', grantId: grant.id }, 3600);
      expect((await listConnections())[0].connectedFrom).toBe('Unknown browser');
      await testDb.db.delete(oauthRecords).where(eq(oauthRecords.kind, 'GrantDevice'));
      expect((await listConnections())[0].connectedFrom).toBeNull();
    });

    it('removes the label with the connection', async () => {
      const c = await atConsent();
      await allow(c, CHROME_MAC);
      const [grant] = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
      await (await import('./connections.service')).disconnect(grant.id);
      expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'GrantDevice'))).toHaveLength(0);
    });
  });

  it('puts an existing grant back as it was, and keeps it, when the interaction can not be finished for a returning app', async () => {
    const again = await returningApp();
    const [before] = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
    expect((before.payload as { openid?: unknown }).openid).toBeUndefined();
    const provider = await getOAuthProvider();
    vi.spyOn(provider, 'interactionResult').mockRejectedValue(new Error('database went away'));
    const res = await post(again, { action: 'allow', csrf: again.step.kind === 'consent' ? again.step.view.csrf : '' });
    vi.restoreAllMocks();
    expect(res.headers.get('location')).toBe(`/oauth/interaction/${again.uid}/consent?problem=failed`);
    const grants = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
    expect(grants.map((g) => g.id)).toEqual([before.id]);
    expect((grants[0].payload as { openid?: unknown }).openid).toBeUndefined(); // the extension is not kept
  });

  it('removes a new grant when marking the app as used fails (separately from finishing the interaction)', async () => {
    const c = await atConsent();
    const original = PostgresOAuthAdapter.prototype.upsert;
    vi.spyOn(PostgresOAuthAdapter.prototype, 'upsert').mockImplementation(async function (this: PostgresOAuthAdapter, ...args: Parameters<typeof original>) {
      if ((this as unknown as { kind: string }).kind === 'ClientUse') throw new Error('database went away');
      return original.apply(this, args);
    });
    const res = await post(c, { action: 'allow', csrf: c.step.kind === 'consent' ? c.step.view.csrf : '' });
    vi.restoreAllMocks();
    expect(res.headers.get('location')).toBe(`/oauth/interaction/${c.uid}/consent?problem=failed`);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(0);
  });

  it('removes a grant saved just as the person was deactivated, and refuses (it would come back on reactivation)', async () => {
    const c = await atConsent();
    const provider = await getOAuthProvider();
    const save = provider.Grant.prototype.save;
    vi.spyOn(provider.Grant.prototype, 'save').mockImplementation(async function (this: unknown, ...args: Parameters<typeof save>) {
      const id = await save.apply(this as never, args);
      await testDb.db.update(user).set({ isActive: false }).where(eq(user.id, c.admin.id)); // the deactivation lands after the save
      return id;
    });
    const res = await post(c, { action: 'allow', csrf: c.step.kind === 'consent' ? c.step.view.csrf : '' });
    vi.restoreAllMocks();
    expect(res.status).toBe(303);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(0);
    const resumed = await c.browser.oauth(res.headers.get('location')!);
    expect(resumed.headers.get('location')).toContain('error=access_denied');
  });

  it('removes a new grant when the interaction can not be finished, so no half-made connection is listed', async () => {
    const c = await atConsent();
    const provider = await getOAuthProvider();
    vi.spyOn(provider, 'interactionResult').mockRejectedValue(new Error('database went away'));
    const res = await post(c, { action: 'allow', csrf: c.step.kind === 'consent' ? c.step.view.csrf : '' });
    vi.restoreAllMocks();
    expect(res.headers.get('location')).toBe(`/oauth/interaction/${c.uid}/consent?problem=failed`);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(0);
    expect(await listConnections({ userId: c.admin.id })).toEqual([]);
  });

  async function returningApp() {
    const first = await atConsent();
    const allowed = await post(first, { action: 'allow', csrf: first.step.kind === 'consent' ? first.step.view.csrf : '' });
    await first.browser.oauth(allowed.headers.get('location')!);
    return atConsent({ browser: first.browser, clientId: first.clientId, admin: first.admin, scope: 'mcp:admin openid' });
  }

  describe('coming back to a sign-in that was just allowed', () => {
    const csrfOf = (c: Awaited<ReturnType<typeof atConsent>>) => (c.step.kind === 'consent' ? c.step.view.csrf : '');
    const expiredLocation = (uid: string) => `/oauth/interaction/${uid}/consent?problem=expired`;
    const pageAt = async (c: { browser: Browser; uid: string }, problem?: string) => {
      stubs.pageCookie = [...c.browser.jar].map(([k, v]) => `${k}=${v}`).join('; ');
      return renderToStaticMarkup(await consentPage.default({ params: Promise.resolve({ uid: c.uid }), searchParams: Promise.resolve(problem ? { problem } : {}) }));
    };
    const allowed = async () => {
      const c = await atConsent();
      const res = await post(c, { action: 'allow', csrf: csrfOf(c) });
      await c.browser.oauth(res.headers.get('location')!);
      return c;
    };

    it('shows "You\'re connected" with the app name when the same person posts Allow again, and on the page itself', async () => {
      const c = await allowed();
      const again = await post(c, { action: 'allow', csrf: csrfOf(c) });
      expect(again.headers.get('location')).toBe(expiredLocation(c.uid));
      const html = await pageAt(c, 'expired');
      expect(html).toContain('You&#x27;re connected');
      expect(html).toContain('Test app can now use Interakt as you');
      expect(html).not.toContain(PROBLEM_TEXT.expired);
      const reloaded = await pageAt(c);
      expect(reloaded).toContain('You&#x27;re connected');
      expect(reloaded).toContain('/account/ai-apps');
    });

    it('stores the marker for ten minutes, so the hourly cleanup removes it', async () => {
      const c = await allowed();
      const rows = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'InteractionDone'));
      expect(rows).toHaveLength(1);
      const left = rows[0].expiresAt!.getTime() - Date.now();
      expect(left).toBeGreaterThan(9 * 60_000);
      expect(left).toBeLessThanOrEqual(10 * 60_000);
      expect(rows[0].payload).toMatchObject({ userId: c.admin.id, clientId: c.clientId });
    });

    it('keeps "expired" once the person has disconnected the app in the meantime', async () => {
      const c = await allowed();
      const { disconnect } = await import('./connections.service');
      expect(await pageAt(c, 'expired')).toContain('You&#x27;re connected');
      await disconnect(c.step.kind === 'consent' ? (await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant')))[0].id : '');
      const again = await post(c, { action: 'allow', csrf: csrfOf(c) });
      expect(again.headers.get('location')).toBe(expiredLocation(c.uid));
      expect(await pageAt(c, 'expired')).toContain(PROBLEM_TEXT.expired);
      expect(await pageAt(c)).toContain(PROBLEM_TEXT.expired);
    });

    it('keeps "expired" for a different signed-in person', async () => {
      const c = await allowed();
      as(await makeUser(ADMIN_ROLE_ID));
      expect(await pageAt(c, 'expired')).toContain(PROBLEM_TEXT.expired);
      expect(await pageAt(c)).toContain(PROBLEM_TEXT.expired);
    });

    it('keeps "expired" after a Cancel, and writes no marker', async () => {
      const c = await atConsent();
      const res = await post(c, { action: 'deny', csrf: csrfOf(c) });
      await c.browser.oauth(res.headers.get('location')!);
      expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'InteractionDone'))).toHaveLength(0);
      const again = await post(c, { action: 'allow', csrf: csrfOf(c) });
      expect(again.headers.get('location')).toBe(expiredLocation(c.uid));
      expect(await pageAt(c, 'expired')).toContain(PROBLEM_TEXT.expired);
    });

    it('keeps "expired" for an unknown sign-in and once the marker has run out', async () => {
      const c = await allowed();
      expect(await pageAt({ browser: c.browser, uid: 'u'.repeat(21) }, 'expired')).toContain(PROBLEM_TEXT.expired);
      await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRecords.kind, 'InteractionDone'));
      expect(await pageAt(c, 'expired')).toContain(PROBLEM_TEXT.expired);
    });
  });

  it('answers "expired" when the grant a returning app was extending is gone', async () => {
    const again = await returningApp();
    await testDb.db.delete(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
    const res = await post(again, { action: 'allow', csrf: again.step.kind === 'consent' ? again.step.view.csrf : '' });
    expect(res.headers.get('location')).toBe(`/oauth/interaction/${again.uid}/consent?problem=expired`);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(0);
  });

  it('removes the grant, rather than saving the extension, when the person is deactivated while a returning app is being allowed more', async () => {
    const again = await returningApp();
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(1);
    const provider = await getOAuthProvider();
    const save = provider.Grant.prototype.save;
    vi.spyOn(provider.Grant.prototype, 'save').mockImplementation(async function (this: unknown, ...args: Parameters<typeof save>) {
      const id = await save.apply(this as never, args);
      await testDb.db.update(user).set({ isActive: false }).where(eq(user.id, again.admin.id));
      return id;
    });
    const res = await post(again, { action: 'allow', csrf: again.step.kind === 'consent' ? again.step.view.csrf : '' });
    vi.restoreAllMocks();
    expect(res.status).toBe(303);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(0);
    expect((await again.browser.oauth(res.headers.get('location')!)).headers.get('location')).toContain('error=access_denied');
  });

  it('answers the consent post of a person with no session by sending them to log in, and one with a token for another person or a wrong one with 403, issuing nothing', async () => {
    const c = await atConsent();
    const csrf = c.step.kind === 'consent' ? c.step.view.csrf : '';
    as(null);
    const anonymous = await post(c, { action: 'allow', csrf });
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get('location')).toMatch(/^\/login\?callbackUrl=/);
    const other = await makeUser(ADMIN_ROLE_ID);
    as(other);
    expect((await post(c, { action: 'allow', csrf })).status).toBe(403); // the first person's token, another person signed in
    expect((await post(c, { action: 'allow', csrf: consentCsrfToken(c.uid, other.id) })).status).toBe(403); // a token that is theirs, for a sign-in that is not
    expect((await post(c, { action: 'allow', csrf: 'forged' })).status).toBe(403);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(0);
  });

  it('accepts an Allow with the right token', async () => {
    const c = await atConsent();
    const res = await post(c, { action: 'allow', csrf: c.step.kind === 'consent' ? c.step.view.csrf : '' });
    expect(res.status).toBe(303);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).toHaveLength(1);
  });
});

describe('the Interakt session decides every authorization', () => {
  beforeEach(switchOn);

  it('does not let a sign-in left in the browser from before finish an authorization: a second one still goes through our sign-in step', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const first = await connect(admin);
    // Same browser, provider session and grant still alive, but now nobody is signed in to Interakt
    as(null);
    const again = await authorize(first.browser, { clientId: first.clientId });
    expect(again.location.searchParams.get('code')).toBeNull();
    // It went to our sign-in step, which with nobody signed in to Interakt sends the browser to the login page
    expect(again.trail.some((step) => step.startsWith('/oauth/interaction/'))).toBe(true);
    expect(again.trail.at(-1)).toBe('(entry → /login)');
  });

  it('gives the tokens to the person signed in now, not the one whose sign-in the browser still holds', async () => {
    const a = await makeUser(ADMIN_ROLE_ID);
    const first = await connect(a);
    const b = await makeUser(VIEWER);
    as(b);
    const second = await authorize(first.browser, { clientId: first.clientId });
    expect(second.location.searchParams.get('error')).toBeNull();
    const tokens = await token({ grant_type: 'authorization_code', code: second.location.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: second.verifier, client_id: first.clientId, resource: MCP });
    const overview = await mcp(tokens.body.access_token, 'tools/call', { name: 'overview', arguments: {} });
    expect(overview.json?.result?.structuredContent).toMatchObject({ you: { userId: b.id } });
  });

  it('refuses a deactivated person at sign-in (access_denied)', async () => {
    const gone = await makeUser(ADMIN_ROLE_ID, false);
    const { body } = await register();
    as(gone);
    const done = await authorize(new Browser(), { clientId: body.client_id! });
    expect(done.location.searchParams.get('error')).toBe('access_denied');
    expect(done.location.searchParams.get('code')).toBeNull();
  });
});

describe('the admin MCP address with the switch off', () => {
  it('answers a plain 404, as a route that does not exist: no area name and no "turned off" body, to a caller with or without a token', async () => {
    const { tokens } = await (async () => { await switchOn(); return connect(await makeUser(ADMIN_ROLE_ID)); })();
    await switchOn(false);
    for (const authorization of [undefined, `Bearer ${tokens.body.access_token}`]) {
      const res = await adminMcpRoute.POST(new NextRequest(MCP, { method: 'POST', headers: authorization ? { authorization } : {}, body: '{}' }));
      expect(res.status).toBe(404);
      const text = await res.text();
      expect(text).toBe(JSON.stringify({ error: 'not_found' }));
      expect(text).not.toMatch(/ai-apps-admin|FEATURE|turned off/i);
    }
  });
});

describe('the admin MCP address', () => {
  beforeEach(switchOn);

  /** A grant for the person (what a real token belongs to), so only the token's own fields are under test */
  async function seedGrant(accountId: string, id: string) {
    await testDb.db.insert(oauthRecords).values({ kind: 'Grant', id, expiresAt: new Date(Date.now() + 86400_000), payload: { jti: id, accountId, clientId: 'c' } });
  }

  it('answers a call with no token 401 with the challenge, and no error code (RFC 6750)', async () => {
    const res = await mcp(null, 'tools/list');
    expect(res.status).toBe(401);
    expect(res.www).toMatch(/^Bearer /);
    expect(res.www).toContain('scope="mcp:admin"');
    expect(res.www).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/v1/admin/mcp"`);
    expect(res.www).not.toContain('error=');
  });

  it('answers 405 (Allow: POST) to a signed-in caller\'s GET or DELETE', async () => {
    const { tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    for (const route of [adminMcpRoute.GET, adminMcpRoute.DELETE]) {
      const res = await route(new NextRequest(MCP, { headers: { authorization: `Bearer ${tokens.body.access_token}` } }));
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    }
  });

  it('refuses a token that is not shaped like ours without a database read, and looks up one that is', async () => {
    const provider = await getOAuthProvider();
    const find = vi.spyOn(provider.AccessToken, 'find');
    for (const bad of ['wrong', 'x'.repeat(42), 'x'.repeat(44), `${'x'.repeat(42)}!`, 'a b'.padEnd(43, 'c')]) {
      const res = await mcp(bad, 'tools/list');
      expect(res.status).toBe(401);
      expect(res.www).toContain('error="invalid_token"');
    }
    expect(find).not.toHaveBeenCalled();
    expect((await mcp('x'.repeat(43), 'tools/list')).status).toBe(401);
    expect(find).toHaveBeenCalledTimes(1);
    find.mockRestore();
  });

  it('never blocks by address: many bad tokens from one address are all answered 401, and a valid caller from it still gets in', async () => {
    const { tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    const attempt = (token: string) => adminMcpRoute.POST(new NextRequest(MCP, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-test-ip': '198.51.100.77', 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }));
    for (let i = 0; i < 150; i++) expect((await attempt('wrong')).status).toBe(401);
    expect((await attempt(tokens.body.access_token)).status).toBe(200);
  }, 60_000);

  it('refuses a token whose grant is gone (a refresh that raced a disconnect), and a token with no grant at all', async () => {
    const { tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    expect((await mcp(tokens.body.access_token, 'tools/list')).status).toBe(200);
    // Only the grant goes: the token a refresh made at that moment is still stored
    await testDb.db.delete(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
    const res = await mcp(tokens.body.access_token, 'tools/list');
    expect(res.status).toBe(401);
    expect(res.www).toMatch(/disconnected/);
  });

  it('answers a JSON server_error (not a bare 500) when the token can\'t be checked because the database failed', async () => {
    const { tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    const provider = await getOAuthProvider();
    vi.spyOn(provider.AccessToken, 'find').mockRejectedValue(new Error('database went away'));
    const res = await adminMcpRoute.POST(new NextRequest(MCP, { method: 'POST', headers: { authorization: `Bearer ${tokens.body.access_token}`, 'content-type': 'application/json' }, body: '{}' }));
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toMatch(/json/);
    expect(await res.json()).toMatchObject({ error: 'server_error' });
    vi.restoreAllMocks();
  });

  it('answers a database failure while the provider starts as a JSON server_error (not a framework 500), and a missing key as the 503', async () => {
    const { tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    const call = () => adminMcpRoute.POST(new NextRequest(MCP, { method: 'POST', headers: { authorization: `Bearer ${tokens.body.access_token}`, 'content-type': 'application/json' }, body: '{}' }));
    (globalThis as { __interaktOAuthProvider?: unknown }).__interaktOAuthProvider = Promise.reject(new Error('database went away'));
    const failed = await call();
    expect(failed.status).toBe(500);
    expect(failed.headers.get('content-type')).toMatch(/json/);
    expect(await failed.json()).toMatchObject({ error: 'server_error' });
    delete (globalThis as { __interaktOAuthProvider?: unknown }).__interaktOAuthProvider;
    const saved = process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    try {
      expect((await call()).status).toBe(503);
    } finally {
      process.env.SECRETS_ENCRYPTION_KEY = saved;
      delete (globalThis as { __interaktOAuthProvider?: unknown }).__interaktOAuthProvider;
    }
  });

  it('reads only Authorization: Bearer: a valid X-Access-Token without it is refused, and a bad one beside a good Bearer changes nothing', async () => {
    const { tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    const call = (headers: Record<string, string>) => adminMcpRoute.POST(new NextRequest(MCP, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }));
    expect((await call({ 'x-access-token': tokens.body.access_token })).status).toBe(401);
    expect((await call({ authorization: `Bearer ${tokens.body.access_token}`, 'x-access-token': 'junk' })).status).toBe(200);
    expect((await call({ authorization: 'Bearer junk', 'x-access-token': tokens.body.access_token })).status).toBe(401);
  });

  it('refuses a token it does not know, with invalid_token', async () => {
    const res = await mcp('not-a-token', 'tools/list');
    expect(res.status).toBe(401);
    expect(res.www).toContain('error="invalid_token"');
  });

  it('refuses a token made for another resource', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    await seedGrant(admin.id, 'grant-other-audience-token');
    await new PostgresOAuthAdapter('AccessToken').upsert('other-audience-token_______________________', { jti: 'other-audience-token_______________________', grantId: 'grant-other-audience-token', kind: 'AccessToken', format: 'opaque', accountId: admin.id, clientId: 'c', aud: 'https://evil.example/mcp', scope: 'mcp:admin', exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000) }, 3600);
    const res = await mcp('other-audience-token_______________________', 'tools/list');
    expect(res.status).toBe(401);
    expect(res.www).toMatch(/not issued for this resource/);
  });

  it('refuses a token with no audience at all, as well as one for another resource', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const id = 'no-audience-token'.padEnd(43, '_');
    await seedGrant(admin.id, 'grant-no-audience');
    await new PostgresOAuthAdapter('AccessToken').upsert(id, { jti: id, grantId: 'grant-no-audience', kind: 'AccessToken', format: 'opaque', accountId: admin.id, clientId: 'c', scope: 'mcp:admin', exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000) }, 3600);
    const res = await mcp(id, 'tools/list');
    expect(res.status).toBe(401);
    expect(res.www).toContain('error="invalid_token"');
  });

  it('refuses a token that belongs to no connection, with invalid_token', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const id = 'no-grant-token'.padEnd(43, '_');
    await new PostgresOAuthAdapter('AccessToken').upsert(id, { jti: id, kind: 'AccessToken', format: 'opaque', accountId: admin.id, clientId: 'c', aud: MCP, scope: 'mcp:admin', exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000) }, 3600);
    const res = await mcp(id, 'tools/list');
    expect(res.status).toBe(401);
    expect(res.www).toContain('error="invalid_token"');
    expect(res.www).toContain('This token belongs to no connection');
  });

  it('refuses a token without the admin scope', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    await seedGrant(admin.id, 'grant-no-scope-token');
    await new PostgresOAuthAdapter('AccessToken').upsert('no-scope-token_____________________________', { jti: 'no-scope-token_____________________________', grantId: 'grant-no-scope-token', kind: 'AccessToken', format: 'opaque', accountId: admin.id, clientId: 'c', aud: MCP, scope: 'offline_access', exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000) }, 3600);
    expect((await mcp('no-scope-token_____________________________', 'tools/list')).status).toBe(403);
  });

  it('refuses an expired token', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    await new PostgresOAuthAdapter('AccessToken').upsert('expired-token______________________________', { jti: 'expired-token______________________________', kind: 'AccessToken', format: 'opaque', accountId: admin.id, clientId: 'c', aud: MCP, scope: 'mcp:admin', exp: Math.floor(Date.now() / 1000) - 1, iat: Math.floor(Date.now() / 1000) - 3601 }, -1);
    expect((await mcp('expired-token______________________________', 'tools/list')).status).toBe(401);
  });

  it('follows the person\'s role as it is now: a Viewer\'s tokens show what a Viewer may see, and a role change applies at once', async () => {
    const viewer = await makeUser(VIEWER);
    const { tokens } = await connect(viewer);
    const before = await mcp(tokens.body.access_token, 'tools/call', { name: 'overview', arguments: {} });
    expect(before.json?.result?.structuredContent).toMatchObject({ you: { role: 'Viewer' }, searchIndexes: expect.anything() });
    const [bare] = await testDb.db.insert(roles).values({ name: `Bare ${++n}`, permissions: [] }).returning();
    await testDb.db.update(user).set({ roleId: bare.id }).where(eq(user.id, viewer.id));
    const after = await mcp(tokens.body.access_token, 'tools/call', { name: 'overview', arguments: {} });
    expect(after.json?.result?.structuredContent).toMatchObject({ searchIndexes: 'not allowed', searchExperiences: 'not allowed', dataSources: 'not allowed' });
  });

  it('refuses a deactivated person\'s token at once, and their refresh token', async () => {
    const person = await makeUser(ADMIN_ROLE_ID);
    const { clientId, tokens } = await connect(person);
    await testDb.db.update(user).set({ isActive: false }).where(eq(user.id, person.id));
    const call = await mcp(tokens.body.access_token, 'tools/list');
    expect(call.status).toBe(401);
    expect(call.www).toMatch(/deactivated/);
    const refreshed = await token({ grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: clientId, resource: MCP });
    expect(refreshed.status).toBe(400);
  });

  it('limits calls per person', async () => {
    const { tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    const answers: number[] = [];
    for (let i = 0; i < 125; i++) answers.push((await mcp(tokens.body.access_token, 'tools/list')).status);
    expect(answers.filter((s) => s === 429).length).toBeGreaterThan(0);
    expect(answers.slice(0, 100).every((s) => s === 200)).toBe(true);
  }, 60_000);
});

describe('what is stored', () => {
  beforeEach(switchOn);

  it('holds the interaction id in no stored row, though the provider keeps it in the address it returns to', async () => {
    const { body } = await register();
    as(await makeUser(ADMIN_ROLE_ID));
    const res = await new Browser().oauth(authorizeUrl({ clientId: body.client_id! }, pkce().challenge, 's'));
    const uid = new URL(res.headers.get('location')!, ORIGIN).pathname.split('/').pop()!;
    expect(uid.length).toBeGreaterThan(20);
    expect(JSON.stringify(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Interaction')))).not.toContain(uid);
  });

  it('holds no access token, refresh token or code in the clear, anywhere in any row, after a full sign-in and a refresh', async () => {
    const { clientId, done, tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    const next = await token({ grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: clientId, resource: MCP });
    expect(next.status).toBe(200);
    const stored = JSON.stringify(await testDb.db.select().from(oauthRecords));
    const secrets = [done.location.searchParams.get('code')!, tokens.body.access_token, tokens.body.refresh_token, next.body.access_token, next.body.refresh_token, done.verifier];
    for (const secret of secrets) {
      expect(secret.length).toBeGreaterThan(20);
      expect(stored).not.toContain(secret);
    }
    // and the tokens still work
    expect((await mcp(next.body.access_token, 'tools/list')).status).toBe(200);
  });
});

describe('refresh tokens', () => {
  beforeEach(switchOn);

  it('rotate: each refresh gives a new refresh token, and the old one is refused', async () => {
    const { clientId, tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    expect(tokens.body.refresh_token).toBeTruthy(); // given without prompt=consent
    const next = await token({ grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: clientId, resource: MCP });
    expect(next.status).toBe(200);
    expect(next.body.refresh_token).toBeTruthy();
    expect(next.body.refresh_token).not.toBe(tokens.body.refresh_token);
    expect((await mcp(next.body.access_token, 'tools/list')).status).toBe(200);
  });

  it('revoke the whole connection when an old refresh token is used again', async () => {
    const { clientId, tokens } = await connect(await makeUser(ADMIN_ROLE_ID));
    const next = await token({ grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: clientId, resource: MCP });
    const replay = await token({ grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: clientId, resource: MCP });
    expect(replay).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect((await mcp(next.body.access_token, 'tools/list')).status).toBe(401);
    const stillWorks = await token({ grant_type: 'refresh_token', refresh_token: next.body.refresh_token, client_id: clientId, resource: MCP });
    expect(stillWorks.status).toBe(400);
  });
});

describe('disconnecting', () => {
  beforeEach(switchOn);

  it('stops the app\'s tokens, access and refresh, when the person changes their password through the real route', async () => {
    const person = await makeUser(ADMIN_ROLE_ID);
    await testDb.db.update(user).set({ password: await hashPassword('Old-Passw0rd!') }).where(eq(user.id, person.id));
    const { clientId, tokens } = await connect(person);
    expect((await mcp(tokens.body.access_token, 'tools/list')).status).toBe(200);
    as(person);
    const changed = await passwordRoute.POST(new NextRequest(`${ORIGIN}/api/users/${person.id}/change-password`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'Old-Passw0rd!', newPassword: 'New-Passw0rd!x', confirmPassword: 'New-Passw0rd!x' }),
    }), { params: Promise.resolve({ id: person.id }) });
    expect(changed.status).toBe(200);
    expect((await mcp(tokens.body.access_token, 'tools/list')).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: clientId, resource: MCP })).status).toBe(400);
    expect(await listConnections({ userId: person.id })).toEqual([]);
  }, 30_000);

  it('stops the app at once: access token and refresh token both', async () => {
    const person = await makeUser(ADMIN_ROLE_ID);
    const { clientId, tokens } = await connect(person);
    const [connection] = await listConnections({ userId: person.id });
    expect(connection).toMatchObject({ appName: 'Test app', verified: false, userId: person.id });
    const { disconnect } = await import('./connections.service');
    await disconnect(connection.id);
    expect((await mcp(tokens.body.access_token, 'tools/list')).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: clientId, resource: MCP })).status).toBe(400);
    expect(await listConnections({ userId: person.id })).toEqual([]);
  });

  it('is what deactivating a user does to all of their apps, through the real deactivation, and no one else\'s', async () => {
    const a = await makeUser(ADMIN_ROLE_ID);
    const b = await makeUser(ADMIN_ROLE_ID);
    const { tokens } = await connect(a);
    await connect(b);
    await writeUserChanges(a.id, { isActive: false });
    expect(await listConnections({ userId: a.id })).toEqual([]);
    expect(await listConnections({ userId: b.id })).toHaveLength(1);
    expect((await mcp(tokens.body.access_token, 'tools/list')).status).toBe(401);
  });
});

describe('the sign-in entry address and the consent page', () => {
  beforeEach(switchOn);

  const entry = (browser: Browser, uid: string) => interactionRoute.GET(browser.request(`/oauth/interaction/${uid}`), { params: Promise.resolve({ uid }) });
  async function started(person: { id: string; email: string } | null) {
    const { body } = await register();
    as(person ?? await makeUser(ADMIN_ROLE_ID));
    const browser = new Browser();
    const res = await browser.oauth(authorizeUrl({ clientId: body.client_id! }, pkce().challenge, 's'));
    const uid = new URL(res.headers.get('location')!, ORIGIN).pathname.split('/').pop()!;
    return { browser, uid };
  }

  it('is where the provider sends the browser, and sends one who is not signed in to the login page with a way back', async () => {
    const { browser, uid } = await started(null);
    as(null);
    const res = await entry(browser, uid);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/login?callbackUrl=${encodeURIComponent(`/oauth/interaction/${uid}`)}`);
  });

  it('finishes the sign-in step with a real redirect, then sends the browser on to the consent screen', async () => {
    const { browser, uid } = await started(null);
    const first = await entry(browser, uid); // login prompt: finished, on to the provider
    expect(first.status).toBe(303);
    const resumed = await browser.oauth(first.headers.get('location')!);
    const second = new URL(resumed.headers.get('location')!, ORIGIN).pathname.split('/').pop()!;
    const consent = await entry(browser, second);
    expect(consent.headers.get('location')).toBe(`/oauth/interaction/${second}/consent`);
  });

  it('says a sign-in that has expired or never existed has expired, in a fixed text', async () => {
    const { browser } = await started(null);
    const res = await entry(browser, 'no-such-interaction');
    expect(res.headers.get('location')).toBe('/oauth/interaction/no-such-interaction/consent?problem=expired');
  });

  it('is 404 with the switch off', async () => {
    const { browser, uid } = await started(null);
    await switchOn(false);
    expect((await entry(browser, uid)).status).toBe(404);
  });

  it('keeps the consent page from changing anything: a sign-in step still to do goes back to the entry address', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const { browser, uid } = await started(admin);
    const step = await showConsent(browser.request(OAUTH_PATHS.consent(uid)), uid, { userId: admin.id });
    expect(step).toEqual({ kind: 'redirect', to: `/oauth/interaction/${uid}` });
    // still at the login prompt: nothing was finished by looking at the page
    const again = await entry(browser, uid);
    expect(again.headers.get('location')).toMatch(/\/oauth\/authorize\//);
  });
});

describe('when a sign-in step fails', () => {
  beforeEach(switchOn);
  afterEach(() => vi.restoreAllMocks());

  const entry = (browser: Browser, uid: string) => interactionRoute.GET(browser.request(`/oauth/interaction/${uid}`), { params: Promise.resolve({ uid }) });
  async function started() {
    const { body } = await register();
    as(await makeUser(ADMIN_ROLE_ID));
    const browser = new Browser();
    const res = await browser.oauth(authorizeUrl({ clientId: body.client_id! }, pkce().challenge, 's'));
    return { browser, uid: new URL(res.headers.get('location')!, ORIGIN).pathname.split('/').pop()! };
  }
  const pageText = async (uid: string, problem?: string) =>
    renderToStaticMarkup(await consentPage.default({ params: Promise.resolve({ uid }), searchParams: Promise.resolve({ problem }) }));

  it('does not call a failure to read the interaction "expired": it is logged and the person is told something went wrong', async () => {
    const { browser, uid } = await started();
    const provider = await getOAuthProvider();
    vi.spyOn(provider, 'interactionDetails').mockRejectedValue(new Error('database went away'));
    const res = await entry(browser, uid);
    expect(res.headers.get('location')).toBe(`/oauth/interaction/${uid}/consent?problem=failed`);
    expect(PROBLEM_TEXT.failed).not.toBe(PROBLEM_TEXT.expired);
  });

  it('says "unsupported" for a prompt it has no step for', async () => {
    const { browser, uid } = await started();
    const provider = await getOAuthProvider();
    vi.spyOn(provider, 'interactionDetails').mockResolvedValue({ uid, prompt: { name: 'select_account', details: {} }, params: {} } as never);
    const res = await entry(browser, uid);
    expect(res.headers.get('location')).toBe(`/oauth/interaction/${uid}/consent?problem=unsupported`);
    expect(await pageText(uid, 'unsupported')).toContain(PROBLEM_TEXT.unsupported);
  });

  it('sends a failure inside the provider to the page that explains it, not to a bare 500', async () => {
    const { browser, uid } = await started();
    const provider = await getOAuthProvider();
    vi.spyOn(provider, 'interactionResult').mockRejectedValue(new Error('database went away'));
    const res = await entry(browser, uid);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/oauth/interaction/${uid}/consent?problem=failed`);
  });

  it('answers a setup problem on the open endpoints with a general message, not the name of the missing setting', async () => {
    const saved = process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    delete (globalThis as { __interaktOAuthProvider?: unknown }).__interaktOAuthProvider;
    try {
      const res = await oauthRoute.GET(new Request(`${ORIGIN}/oauth/jwks`));
      expect(res.status).toBe(503);
      expect(JSON.stringify(await res.json())).not.toMatch(/SECRETS_ENCRYPTION_KEY|openssl|AUTH_SECRET/);
    } finally {
      process.env.SECRETS_ENCRYPTION_KEY = saved;
      delete (globalThis as { __interaktOAuthProvider?: unknown }).__interaktOAuthProvider;
    }
  });

  it('explains a setup problem (a missing key) on the route and on the consent page, instead of a bare 500', async () => {
    const { browser, uid } = await started();
    const saved = process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    delete (globalThis as { __interaktOAuthProvider?: unknown }).__interaktOAuthProvider;
    try {
      expect((await entry(browser, uid)).headers.get('location')).toBe(`/oauth/interaction/${uid}/consent?problem=setup`);
      expect(await pageText(uid)).toContain(PROBLEM_TEXT.setup);
    } finally {
      process.env.SECRETS_ENCRYPTION_KEY = saved;
      delete (globalThis as { __interaktOAuthProvider?: unknown }).__interaktOAuthProvider;
    }
  });

  it('shows a failure on the consent page itself as the explained "something went wrong"', async () => {
    const { uid } = await started();
    const provider = await getOAuthProvider();
    vi.spyOn(provider, 'interactionDetails').mockRejectedValue(new Error('database went away'));
    expect(await pageText(uid)).toContain(PROBLEM_TEXT.failed);
  });
});

describe('asking again for more', () => {
  beforeEach(switchOn);

  it('re-asks for consent when an app already allowed comes back asking for more, and adds to the same grant rather than making a second', async () => {
    const person = await makeUser(ADMIN_ROLE_ID);
    const { body } = await register();
    const browser = new Browser();
    as(person);
    const first = await authorize(browser, { clientId: body.client_id!, scope: 'mcp:admin' });
    expect(first.consent).toMatchObject({ kind: 'consent' });
    const [grantBefore] = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
    expect((grantBefore.payload as { openid?: unknown }).openid).toBeUndefined();

    // The same app, in the same browser, now also asks for the OpenID scope the grant does not hold
    const second = await authorize(browser, { clientId: body.client_id!, scope: 'mcp:admin openid' });
    expect(second.consent).toMatchObject({ kind: 'consent' });
    const secondTokens = await token({ grant_type: 'authorization_code', code: second.location.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: second.verifier, client_id: body.client_id!, resource: MCP });
    expect(secondTokens.status).toBe(200);
    const grants = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'));
    expect(grants).toHaveLength(1);
    expect(grants[0].id).toBe(grantBefore.id);
    expect((grants[0].payload as { openid?: { scope?: string } }).openid?.scope).toContain('openid');
    expect(await listConnections({ userId: person.id })).toHaveLength(1);
  });
});

describe('an app on the allow-list (client metadata document), such as Claude Code', () => {
  beforeEach(switchOn);
  afterEach(() => vi.restoreAllMocks());

  const CIMD = 'https://claude.ai/oauth/claude-code-client-metadata';
  // What the allow-listed URL serves: its own address as client_id, loopback callbacks, no secret
  const document = (over: Record<string, unknown> = {}) => ({
    client_id: CIMD, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...over,
  });
  function serve(doc: unknown) {
    const real = globalThis.fetch;
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => (String(input) === CIMD ? Response.json(doc as object) : real(input, init)));
  }

  it("signs in claude.ai by its published identity: its own callback, consent as Claude (verified), token, overview", async () => {
    const CLAUDE_AI = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
    const callback = 'https://claude.ai/api/mcp/auth_callback';
    // What claude.ai serves at that address (fetched 2 Dec 2026)
    const doc = { client_id: CLAUDE_AI, client_name: 'Claude', client_uri: 'https://claude.ai', redirect_uris: [callback],
      grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'], response_types: ['code'], token_endpoint_auth_method: 'none' };
    const real = globalThis.fetch;
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => (String(input) === CLAUDE_AI ? Response.json(doc) : real(input, init)));
    const person = await makeUser(ADMIN_ROLE_ID);
    as(person);
    const done = await authorize(new Browser(), { clientId: CLAUDE_AI, redirectUri: callback });
    expect(done.consent).toMatchObject({ kind: 'consent', view: { appName: 'Claude', verified: true, destination: null } });
    expect(done.location.href.startsWith(callback)).toBe(true);
    const tokens = await token({ grant_type: 'authorization_code', code: done.location.searchParams.get('code')!, redirect_uri: callback, code_verifier: done.verifier, client_id: CLAUDE_AI, resource: MCP });
    expect(tokens.status).toBe(200);
    const overview = await mcp(tokens.body.access_token, 'tools/call', { name: 'overview', arguments: {} });
    expect(overview.json?.result?.structuredContent).toMatchObject({ you: { userId: person.id } });
    expect(fetched).toHaveBeenCalledWith(CLAUDE_AI, expect.anything());
    expect(await listConnections({ userId: person.id })).toMatchObject([{ appName: 'Claude', verified: true }]);
  });

  it('signs in through the real routes with a loopback callback on a random port: consent (verified), token, and the overview works', async () => {
    const fetched = serve(document());
    const redirectUri = `http://localhost:${20000 + Math.floor(Math.random() * 30000)}/callback`;
    const person = await makeUser(ADMIN_ROLE_ID);
    as(person);
    const done = await authorize(new Browser(), { clientId: CIMD, redirectUri });
    expect(done.consent).toMatchObject({ kind: 'consent', view: { appName: 'Claude Code', verified: true, destination: null } });
    expect(done.location.href.startsWith(redirectUri)).toBe(true);
    const tokens = await token({ grant_type: 'authorization_code', code: done.location.searchParams.get('code')!, redirect_uri: redirectUri, code_verifier: done.verifier, client_id: CIMD, resource: MCP });
    expect(tokens.status).toBe(200);
    const overview = await mcp(tokens.body.access_token, 'tools/call', { name: 'overview', arguments: {} });
    expect(overview.json?.result?.structuredContent).toMatchObject({ you: { userId: person.id } });
    expect(fetched).toHaveBeenCalledWith(CIMD, expect.anything());
    // Listed as verified, by the allow-list's name
    expect(await listConnections({ userId: person.id })).toMatchObject([{ appName: 'Claude Code', verified: true }]);
  });

  it('refuses a metadata document whose client_id is not its own address', async () => {
    serve(document({ client_id: 'https://claude.ai/oauth/another-client' }));
    as(await makeUser(ADMIN_ROLE_ID));
    const res = await new Browser().oauth(authorizeUrl({ clientId: CIMD, redirectUri: 'http://localhost:40000/callback' }, pkce().challenge, 's'));
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/invalid_client/);
  });
});

describe('the sign-in entry address, further failures and look-alike inputs', () => {
  beforeEach(switchOn);
  afterEach(() => vi.restoreAllMocks());

  const entry = (browser: Browser, uid: string) => interactionRoute.GET(browser.request(`/oauth/interaction/${uid}`), { params: Promise.resolve({ uid }) });
  async function started() {
    const { body } = await register();
    as(await makeUser(ADMIN_ROLE_ID));
    const browser = new Browser();
    const res = await browser.oauth(authorizeUrl({ clientId: body.client_id! }, pkce().challenge, 's'));
    return { browser, uid: new URL(res.headers.get('location')!, ORIGIN).pathname.split('/').pop()! };
  }

  it.each(['a/b', '../x', 'a?b=c', 'a#b', '//evil.example', 'x'.repeat(65), 'a b', 'é'])('never puts a crafted interaction id (%s) into an address: the entry and the decision go to the "expired" page', async (uid) => {
    const { browser } = await started();
    const entryRes = await interactionRoute.GET(browser.request('/oauth/interaction/x'), { params: Promise.resolve({ uid }) });
    expect(entryRes.status).toBe(303);
    expect(entryRes.headers.get('location')).toBe('/oauth/interaction/invalid/consent?problem=expired');
    const decisionRes = await decisionRoute.POST(browser.request('/oauth/interaction/x/decision', { method: 'POST', body: new URLSearchParams({ action: 'allow' }) }), { params: Promise.resolve({ uid }) });
    expect(decisionRes.headers.get('location')).toBe('/oauth/interaction/invalid/consent?problem=expired');
    // and the page itself shows the problem, never going on with the id
    expect(renderToStaticMarkup(await consentPage.default({ params: Promise.resolve({ uid }), searchParams: Promise.resolve({}) }))).toContain(PROBLEM_TEXT.expired);
  });

  it('encodes an interaction id wherever it goes into an address', () => {
    expect(OAUTH_PATHS.consent('a/b?c#d')).toBe('/oauth/interaction/a%2Fb%3Fc%23d/consent');
    expect(OAUTH_PATHS.decision('a b')).toBe('/oauth/interaction/a%20b/decision');
  });

  it('does not let the interaction cookie of one sign-in act on the address of another: expired, and the other is untouched', async () => {
    const a = await started();
    const b = await started();
    const res = await entry(a.browser, b.uid);
    expect(res.headers.get('location')).toBe(`/oauth/interaction/${b.uid}/consent?problem=expired`);
    const interactions = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Interaction'));
    expect(interactions).toHaveLength(2);
    expect(interactions.every((r) => !(r.payload as { result?: unknown }).result)).toBe(true);
  });

  it('sends a failed session lookup to the consent page\'s explanation, like other interaction failures, not a bare 500', async () => {
    const { browser, uid } = await started();
    stubs.authFails = true;
    const res = await entry(browser, uid);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/oauth/interaction/${uid}/consent?problem=failed`);
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])('treats ?problem=%s as no problem (only the page\'s own problems are shown)', async (word) => {
    expect(isProblem(word)).toBe(false);
    const { browser, uid } = await started();
    stubs.pageCookie = [...browser.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    // No problem shown: the page goes on to the sign-in step (a redirect), instead of rendering an error with no text
    await expect(consentPage.default({ params: Promise.resolve({ uid }), searchParams: Promise.resolve({ problem: word }) })).rejects.toMatchObject({ digest: expect.stringMatching(/^NEXT_REDIRECT/) });
  });

  it('refuses a registration naming a sector identifier address without fetching it', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch');
    const res = await oauthRoute.POST(new Request(`${ORIGIN}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '203.0.113.9' },
      body: JSON.stringify({ client_name: 'App', redirect_uris: [REDIRECT], sector_identifier_uri: 'https://internal.example/sector.json' }),
    }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata' });
    expect(fetched).not.toHaveBeenCalled();
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).toHaveLength(0);
  });
});

// ── pairing: read-only until the person enters the AI app's code ─────────────

describe('an AI app is read-only until its person enters the code it shows', () => {
  beforeEach(async () => {
    await switchOn();
    await testDb.db.delete(aiAppActivity);
    setupStub.effects.length = 0;
    setupStub.tools.splice(0, setupStub.tools.length, {
      name: 'make_thing',
      title: 'Make a thing',
      description: 'Makes a thing.',
      inputSchema: z.object({ name: z.string() }),
      run: async (args: { name: string }) => { setupStub.effects.push(args.name); return { data: { made: args.name }, summary: `Created thing ${args.name}`, target: { type: 'thing', name: args.name } }; },
    });
  });
  afterEach(() => { setupStub.tools.length = 0; });

  type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
  const tool = async (accessToken: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await mcp(accessToken, 'tools/call', { name, arguments: args });
    return (res.json as unknown as { result: ToolResult }).result;
  };
  const codeIn = (result: ToolResult) => result.content[0].text.match(/(\d{3})-(\d{3})/)!.slice(1).join('');
  const grantOf = async (person: { id: string }) => (await listConnections({ userId: person.id }))[0].id;
  const pair = (person: { id: string; email: string } | null, grantId: string, code: unknown) => {
    as(person);
    return pairRoute.POST(new NextRequest(`${ORIGIN}/api/ai-app-connections/${grantId}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) }), { params: Promise.resolve({ grantId }) });
  };
  const unpair = (person: { id: string; email: string }, grantId: string) => {
    as(person);
    return pairRoute.DELETE(new NextRequest(`${ORIGIN}/api/ai-app-connections/${grantId}/pair`, { method: 'DELETE' }), { params: Promise.resolve({ grantId }) });
  };
  const message = async (res: Response) => ((await res.json()) as { message?: string }).message;
  const rowsOf = async (grantId: string) => (await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.grantId, grantId))).filter((r) => r.kind === 'PairingCode' || r.kind === 'GrantPairing');

  /** A connected person who has asked for a code */
  async function waiting(roleId = ADMIN_ROLE_ID) {
    const person = await makeUser(roleId);
    const { tokens } = await connect(person);
    const accessToken = tokens.body.access_token;
    const shown = await tool(accessToken, 'request_write_access');
    return { person, accessToken, grantId: await grantOf(person), shown, code: codeIn(shown) };
  }

  it('starts read-only: overview works, request_write_access lists in tools, and the connection is read-only', async () => {
    const person = await makeUser(ADMIN_ROLE_ID);
    const { tokens } = await connect(person);
    expect((await tool(tokens.body.access_token, 'overview')).isError).toBeUndefined();
    const listed = (await mcp(tokens.body.access_token, 'tools/list')).json!.result!.tools!.map((t) => t.name);
    expect(listed).toEqual(expect.arrayContaining(['overview', 'request_write_access', 'make_thing']));
    expect((await listConnections({ userId: person.id }))[0].changes).toEqual({ state: 'read-only', since: null, until: null });
  });

  it('request_write_access gives a code in the words the person is to pass on, the same code while it is live, and the connection then says a code is pending', async () => {
    const { person, accessToken, shown, code } = await waiting();
    expect(shown.isError).toBeUndefined();
    expect(shown.content[0].text).toMatch(new RegExp(`^This connection is read-only\\. To grant Test app write access for 30 days, the person who signed in opens http://localhost:3000/account/ai-apps \\(in Interakt, click your initials at the top right, then Connected AI apps\\) and enters this code: \\d{3}-\\d{3}\\. The code expires in 10 minutes\\.$`));
    expect(codeIn(await tool(accessToken, 'request_write_access'))).toBe(code);
    expect((await listConnections({ userId: person.id }))[0].changes.state).toBe('code-pending');
  });

  it('refuses a change before the code is entered: plain words with the code, nothing changed, and it is written to the record', async () => {
    const { accessToken, grantId, code } = await waiting();
    const refused = await tool(accessToken, 'make_thing', { name: 'A' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('This connection is read-only.');
    expect(refused.content[0].text).toContain('Nothing was changed.');
    expect(codeIn(refused)).toBe(code);
    expect(setupStub.effects).toEqual([]);
    const rows = await testDb.db.select().from(aiAppActivity).where(eq(aiAppActivity.grantId, grantId));
    expect(rows).toMatchObject([{ tool: 'make_thing', outcome: 'refused', appName: 'Test app', summary: 'Refused: write access not granted (make a thing)' }]);
  });

  it('refuses a change on a connection nobody asked a code for, and gives it one', async () => {
    const person = await makeUser(ADMIN_ROLE_ID);
    const { tokens } = await connect(person);
    const refused = await tool(tokens.body.access_token, 'make_thing', { name: 'A' });
    expect(refused.isError).toBe(true);
    expect(codeIn(refused)).toMatch(/^\d{6}$/);
    expect(setupStub.effects).toEqual([]);
  });

  it('a wrong code is refused and counted; the right one grants write access, and then the change runs, is recorded, and request_write_access says so', async () => {
    const { person, accessToken, grantId, code } = await waiting();
    const wrong = code === '000000' ? '111111' : '000000';
    const bad = await pair(person, grantId, wrong);
    expect(bad.status).toBe(400);
    expect(await message(bad)).toBe('That code doesn\'t match. Check the code Test app showed you.');
    expect((await tool(accessToken, 'make_thing', { name: 'A' })).isError).toBe(true);
    const [stored] = await rowsOf(grantId);
    expect(stored.payload.attempts).toBe(1);

    expect((await pair(person, grantId, `${code.slice(0, 3)}-${code.slice(3)}`)).status).toBe(200);
    expect(await rowsOf(grantId).then((r) => r.map((x) => x.kind))).toEqual(['GrantPairing']);
    expect((await listConnections({ userId: person.id }))[0].changes).toMatchObject({ state: 'write-access' });
    expect((await tool(accessToken, 'request_write_access')).content[0].text).toMatch(/^This connection has write access until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\. After that, the next change asks for a new code\.$/);
    const done = await tool(accessToken, 'make_thing', { name: 'B' });
    expect(done.isError).toBeUndefined();
    expect(setupStub.effects).toEqual(['B']);
    const rows = await testDb.db.select().from(aiAppActivity).where(eq(aiAppActivity.grantId, grantId));
    expect(rows.map((r) => `${r.outcome}:${r.summary}`).sort()).toEqual(['done:Write access granted (code confirmed)', 'done:Created thing B', 'refused:Refused: write access not granted (make a thing)'].sort());
    expect(rows.find((r) => r.summary === 'Created thing B')?.target).toEqual({ type: 'thing', name: 'B' });
  });

  it('refuses a code that is not 6 digits without counting it', async () => {
    const { person, grantId } = await waiting();
    for (const typed of ['12345', 'abcdef', '', 123456, null]) expect((await pair(person, grantId, typed)).status).toBe(400);
    expect((await rowsOf(grantId))[0].payload.attempts).toBe(0);
  });

  it('only the connection\'s own person can grant write access: another signed-in person, even an Admin who may manage them, gets 403, and nothing is granted', async () => {
    const { grantId, code } = await waiting();
    const other = await makeUser(ADMIN_ROLE_ID);
    const viewer = await makeUser(VIEWER);
    for (const who of [other, viewer]) {
      const res = await pair(who, grantId, code);
      expect(res.status).toBe(403);
      expect((await unpair(who, grantId)).status).toBe(403);
    }
    expect((await rowsOf(grantId)).map((r) => r.kind)).toEqual(['PairingCode']);
    expect((await rowsOf(grantId))[0].payload.attempts).toBe(0);
    expect((await pair(null, grantId, code)).status).toBe(401);
    expect((await pair(other, 'no-such-grant', code)).status).toBe(404);
  });

  it('an expired code is refused, and the next request_write_access makes a new one', async () => {
    const { person, accessToken, grantId, code } = await waiting();
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(and(eq(oauthRecords.kind, 'PairingCode'), eq(oauthRecords.id, grantId)));
    const res = await pair(person, grantId, code);
    expect(res.status).toBe(400);
    expect(await message(res)).toBe('There is no code pending. Ask Test app for a new code.');
    expect((await listConnections({ userId: person.id }))[0].changes.state).toBe('read-only');
    const fresh = await tool(accessToken, 'request_write_access');
    expect(fresh.content[0].text).toContain('The code expires in 10 minutes.');
    expect((await pair(person, grantId, codeIn(fresh))).status).toBe(200);
  });

  it('five wrong codes void the code, even the right one then; the next request_write_access makes a new one', async () => {
    const { person, accessToken, grantId, code } = await waiting();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) expect(await message(await pair(person, grantId, wrong))).toContain('doesn\'t match');
    const fifth = await pair(person, grantId, wrong);
    expect(await message(fifth)).toBe('Too many wrong codes. Ask Test app for a new code.');
    const after = await pair(person, grantId, code);
    expect(after.status).toBe(400);
    expect(await message(after)).toBe('There is no code pending. Ask Test app for a new code.');
    expect(await rowsOf(grantId)).toEqual([]);
    expect((await pair(person, grantId, codeIn(await tool(accessToken, 'request_write_access')))).status).toBe(200);
  });

  it('counts a right code on the fifth try as right, not as too many', async () => {
    const { person, grantId, code } = await waiting();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) await pair(person, grantId, wrong);
    expect((await pair(person, grantId, code)).status).toBe(200);
  });

  it('limits the tries per person: the 11th in a minute is a 429, whatever the code', async () => {
    const { person, grantId, code } = await waiting();
    for (let i = 0; i < 10; i++) await pair(person, grantId, '000000');
    const res = await pair(person, grantId, code);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBeTruthy();
  });

  it('revoked: the next change is refused again and needs a new code; it is recorded', async () => {
    const { person, accessToken, grantId, code } = await waiting();
    await pair(person, grantId, code);
    expect((await tool(accessToken, 'make_thing', { name: 'A' })).isError).toBeUndefined();
    expect((await unpair(person, grantId)).status).toBe(200);
    const refused = await tool(accessToken, 'make_thing', { name: 'B' });
    expect(refused.isError).toBe(true);
    expect(codeIn(refused)).not.toBe('');
    expect(setupStub.effects).toEqual(['A']);
    const rows = await testDb.db.select().from(aiAppActivity).where(eq(aiAppActivity.grantId, grantId));
    expect(rows.map((r) => r.summary)).toContain('Write access revoked');
    expect((await listConnections({ userId: person.id }))[0].changes.state).toBe('code-pending');
  });

  it('a pairing does not carry to another connection of the same person', async () => {
    const { person, grantId, code } = await waiting();
    await pair(person, grantId, code);
    const second = await connect(person);
    const refused = await tool(second.tokens.body.access_token, 'make_thing', { name: 'A' });
    expect(refused.isError).toBe(true);
    expect(setupStub.effects).toEqual([]);
  });

  it('never tells the AI app the signed-in person\'s email, in the code text or in a refusal', async () => {
    const { person, accessToken, shown } = await waiting();
    const refused = await tool(accessToken, 'make_thing', { name: 'A' });
    expect(shown.content[0].text).not.toContain(person.email);
    expect(refused.content[0].text).not.toContain(person.email);
  });

  it('two requests at the same moment show the same code, and it works', async () => {
    const person = await makeUser(ADMIN_ROLE_ID);
    const { tokens } = await connect(person);
    const accessToken = tokens.body.access_token;
    const results = await Promise.all([tool(accessToken, 'request_write_access'), tool(accessToken, 'make_thing', { name: 'A' }), tool(accessToken, 'request_write_access')]);
    const codes = results.map(codeIn);
    expect(new Set(codes).size).toBe(1);
    expect(await rowsOf(await grantOf(person))).toHaveLength(1);
    expect((await pair(person, await grantOf(person), codes[0])).status).toBe(200);
  });

  it('revoking when there is no write access answers success and records nothing', async () => {
    const { person, grantId } = await waiting();
    const res = await unpair(person, grantId);
    expect(res.status).toBe(200);
    expect(await testDb.db.select().from(aiAppActivity).where(eq(aiAppActivity.grantId, grantId))).toEqual([]);
    // a revoke clears any pending code too
    expect((await listConnections({ userId: person.id }))[0].changes.state).toBe('read-only');
  });

  describe('when the change record can not be written', () => {
    const failRecord = () => {
      const real = testDb.db.insert.bind(testDb.db);
      return vi.spyOn(testDb.db, 'insert').mockImplementation(((table: unknown) => { if (table === aiAppActivity) throw new Error('record store down'); return real(table as never); }) as never);
    };
    afterEach(() => vi.restoreAllMocks());

    it('a right code still grants write access and answers success', async () => {
      const { person, accessToken, grantId, code } = await waiting();
      failRecord();
      expect((await pair(person, grantId, code)).status).toBe(200);
      expect((await tool(accessToken, 'make_thing', { name: 'B' })).isError).toBeUndefined();
    });

    it('a refusal is still a refusal with the code, not a failure', async () => {
      const { accessToken, code } = await waiting();
      failRecord();
      const refused = await tool(accessToken, 'make_thing', { name: 'A' });
      expect(refused.content[0].text).toContain('This connection is read-only.');
      expect(codeIn(refused)).toBe(code);
    });
  });

  it('writes the same refusal of one tool once a minute, and again after that', async () => {
    const { accessToken, grantId } = await waiting();
    for (let i = 0; i < 3; i++) await tool(accessToken, 'make_thing', { name: 'A' });
    const refusals = () => testDb.db.select().from(aiAppActivity).where(and(eq(aiAppActivity.grantId, grantId), eq(aiAppActivity.outcome, 'refused')));
    expect(await refusals()).toHaveLength(1);
    await testDb.db.update(aiAppActivity).set({ createdAt: new Date(Date.now() - 61_000) });
    await tool(accessToken, 'make_thing', { name: 'A' });
    expect(await refusals()).toHaveLength(2);
  });

  it('a different refusal of the same tool within the minute is its own row, and simultaneous identical ones are one row', async () => {
    const { grantId } = await waiting();
    const refusals = () => testDb.db.select().from(aiAppActivity).where(and(eq(aiAppActivity.grantId, grantId), eq(aiAppActivity.outcome, 'refused')));
    const entry = { userId: '00000000-0000-4000-8000-000000000001', clientId: 'c1', grantId, tool: 'make_thing', outcome: 'refused' as const };
    await Promise.all(Array.from({ length: 5 }, () => recordChange({ ...entry, summary: 'Refused: write access not granted (make a thing)' })));
    expect(await refusals()).toHaveLength(1);
    await recordChange({ ...entry, summary: 'Refused: your role can\'t make a thing' });
    await recordChange({ ...entry, summary: 'Refused: your role can\'t make a thing' });
    expect((await refusals()).map((r) => r.summary).sort()).toEqual(['Refused: write access not granted (make a thing)', 'Refused: your role can\'t make a thing']);
  });

  it('a change the person\'s role does not allow is a refusal, told not to retry, not a failure', async () => {
    setupStub.tools.splice(0, 1, { name: 'delete_thing', title: 'Delete a thing', description: 'x', run: async () => { throw new AccessDeniedError('Your role may not delete'); } });
    const { person, accessToken, grantId, code } = await waiting();
    await pair(person, grantId, code);
    const res = await tool(accessToken, 'delete_thing');
    expect(res).toMatchObject({ isError: true });
    expect(res.content[0].text).toBe('Your role does not allow this change. Nothing was changed.');
    expect(await testDb.db.select().from(aiAppActivity).where(eq(aiAppActivity.tool, 'delete_thing'))).toMatchObject([{ outcome: 'refused', summary: 'Refused: your role can\'t delete a thing' }]);
  });

  describe('lapses 30 days after it was granted', () => {
    const lapse = (grantId: string) => testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(and(eq(oauthRecords.kind, 'GrantPairing'), eq(oauthRecords.id, grantId)));

    it('the grant ends 30 days after the right code: the list says when', async () => {
      const { person, grantId, code } = await waiting();
      await pair(person, grantId, code);
      const [stored] = (await rowsOf(grantId)).filter((r) => r.kind === 'GrantPairing');
      expect(Math.abs(stored.expiresAt!.getTime() - (Date.now() + 30 * 86_400_000))).toBeLessThan(60_000);
      const { changes } = (await listConnections({ userId: person.id }))[0];
      expect(changes).toMatchObject({ state: 'write-access', until: stored.expiresAt!.toISOString() });
    });

    it('after that, a change is refused with a new code, the list says read-only, and reading still works', async () => {
      const { person, accessToken, grantId, code } = await waiting();
      await pair(person, grantId, code);
      expect((await tool(accessToken, 'make_thing', { name: 'A' })).isError).toBeUndefined();
      await lapse(grantId);
      const refused = await tool(accessToken, 'make_thing', { name: 'B' });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain('This connection is read-only.');
      expect(codeIn(refused)).toMatch(/^\d{6}$/);
      expect(setupStub.effects).toEqual(['A']);
      expect((await listConnections({ userId: person.id }))[0].changes).toMatchObject({ state: 'code-pending', since: null, until: null });
      expect((await tool(accessToken, 'request_write_access')).content[0].text).toContain('This connection is read-only.');
      expect((await tool(accessToken, 'overview')).isError).toBeUndefined();
      // The new code grants it again, for another 30 days from now
      expect((await pair(person, grantId, codeIn(refused))).status).toBe(200);
      const [again] = (await rowsOf(grantId)).filter((r) => r.kind === 'GrantPairing');
      expect(Math.abs(again.expiresAt!.getTime() - (Date.now() + 30 * 86_400_000))).toBeLessThan(60_000);
      expect((await listConnections({ userId: person.id }))[0].changes).toMatchObject({ state: 'write-access', until: again.expiresAt!.toISOString() });
    });

    it('a grant with no end (made before write access lapsed) counts as none everywhere: the gate, request_write_access and the list', async () => {
      const { person, accessToken, grantId, code } = await waiting();
      await pair(person, grantId, code);
      await testDb.db.update(oauthRecords).set({ expiresAt: null }).where(and(eq(oauthRecords.kind, 'GrantPairing'), eq(oauthRecords.id, grantId)));
      const refused = await tool(accessToken, 'make_thing', { name: 'A' });
      expect(refused.isError).toBe(true);
      expect(setupStub.effects).toEqual([]);
      expect((await tool(accessToken, 'request_write_access')).content[0].text).toContain('This connection is read-only.');
      expect((await listConnections({ userId: person.id }))[0].changes.state).toBe('code-pending');
      // The new code grants it, this time with an end
      expect((await pair(person, grantId, codeIn(refused))).status).toBe(200);
      expect((await listConnections({ userId: person.id }))[0].changes).toMatchObject({ state: 'write-access', until: expect.any(String) });
    });

    it('revoking one that has lapsed answers success, removes it, and records nothing', async () => {
      const { person, grantId, code } = await waiting();
      await pair(person, grantId, code);
      await lapse(grantId);
      const before = (await testDb.db.select().from(aiAppActivity).where(eq(aiAppActivity.grantId, grantId))).length;
      expect((await unpair(person, grantId)).status).toBe(200);
      expect(await rowsOf(grantId)).toEqual([]);
      expect(await testDb.db.select().from(aiAppActivity).where(eq(aiAppActivity.grantId, grantId))).toHaveLength(before);
    });

    it('the hourly cleanup removes a lapsed one', async () => {
      const { person, grantId, code } = await waiting();
      await pair(person, grantId, code);
      await lapse(grantId);
      await deleteExpiredOAuthRecords();
      expect(await rowsOf(grantId)).toEqual([]);
    });
  });

  describe('goes with the connection', () => {
    it('disconnecting removes the code and the pairing', async () => {
      const { person, grantId, code } = await waiting();
      await pair(person, grantId, code);
      await tool((await connect(person)).tokens.body.access_token, 'request_write_access');
      const { disconnect } = await import('./connections.service');
      await disconnect(grantId);
      expect(await rowsOf(grantId)).toEqual([]);
    });

    it('a pending code is removed with the connection too', async () => {
      const { grantId } = await waiting();
      expect(await rowsOf(grantId)).toHaveLength(1);
      const { disconnect } = await import('./connections.service');
      await disconnect(grantId);
      expect(await rowsOf(grantId)).toEqual([]);
    });

    it('changing the password removes them', async () => {
      const { person, grantId, code } = await waiting();
      await pair(person, grantId, code);
      await testDb.db.update(user).set({ password: await hashPassword('Old-Passw0rd!') }).where(eq(user.id, person.id));
      as(person);
      const changed = await passwordRoute.POST(new NextRequest(`${ORIGIN}/api/users/${person.id}/change-password`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'Old-Passw0rd!', newPassword: 'New-Passw0rd!x', confirmPassword: 'New-Passw0rd!x' }),
      }), { params: Promise.resolve({ id: person.id }) });
      expect(changed.status).toBe(200);
      expect(await rowsOf(grantId)).toEqual([]);
    });

    it('deactivating the person removes them', async () => {
      const { person, grantId } = await waiting();
      await writeUserChanges(person.id, { isActive: false });
      expect(await rowsOf(grantId)).toEqual([]);
    });

    it('the hourly cleanup removes ones whose connection is gone', async () => {
      const orphan = 'grant-that-is-gone';
      await new PostgresOAuthAdapter('GrantPairing').upsert(orphan, { grantId: orphan, by: 'x', pairedAt: new Date().toISOString() }, 0);
      await new PostgresOAuthAdapter('PairingCode').upsert(orphan, { grantId: orphan, encrypted: 'x', attempts: 0 }, 600);
      expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, orphan))).toHaveLength(2);
      await deleteExpiredOAuthRecords();
      expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, orphan))).toEqual([]);
    });
  });

  it('never stores the code in the clear, in any row', async () => {
    const { grantId, code } = await waiting();
    const all = JSON.stringify(await testDb.db.select().from(oauthRecords));
    expect(all).not.toContain(code);
    expect(all).not.toContain(`${code.slice(0, 3)}-${code.slice(3)}`);
    expect(await rowsOf(grantId)).toHaveLength(1);
  });

  describe('the change record', () => {
    it('is read by the connection\'s person and by a user manager, not by anyone else, and holds no code or token', async () => {
      const { person, accessToken, grantId, code } = await waiting();
      await tool(accessToken, 'make_thing', { name: 'A' });
      await pair(person, grantId, code);
      await tool(accessToken, 'make_thing', { name: 'B' });
      const read = async (who: { id: string; email: string }) => {
        as(who);
        const res = await activityRoute.GET(new NextRequest(`${ORIGIN}/api/ai-app-connections/${grantId}/activity`), { params: Promise.resolve({ grantId }) });
        return { status: res.status, body: (await res.json()) as { data?: Array<{ summary: string; outcome: string }> } };
      };
      const own = await read(person);
      expect(own.status).toBe(200);
      expect(own.body.data!.map((r) => r.summary)).toEqual(['Created thing B', 'Write access granted (code confirmed)', 'Refused: write access not granted (make a thing)']);
      expect((await read(await makeUser(ADMIN_ROLE_ID))).status).toBe(200);
      expect((await read(await makeUser(VIEWER))).status).toBe(404);
      const text = JSON.stringify(own.body) + JSON.stringify(await testDb.db.select().from(aiAppActivity));
      expect(text).not.toContain(code);
      expect(text).not.toContain(accessToken);
    });

    it('keeps its rows when the connection is disconnected, and the cleanup removes them after a year', async () => {
      const { accessToken, grantId } = await waiting();
      await tool(accessToken, 'make_thing', { name: 'A' });
      const { disconnect } = await import('./connections.service');
      await disconnect(grantId);
      expect(await testDb.db.select().from(aiAppActivity).where(eq(aiAppActivity.grantId, grantId))).toHaveLength(1);
      await deleteExpiredOAuthRecords();
      expect(await testDb.db.select().from(aiAppActivity)).toHaveLength(1);
      await testDb.db.update(aiAppActivity).set({ createdAt: new Date(Date.now() - 366 * 86_400_000) });
      await deleteExpiredOAuthRecords();
      expect(await testDb.db.select().from(aiAppActivity)).toEqual([]);
    });

    describe('of apps that are no longer connected', () => {
      type Past = { status: number; body: { data?: Array<{ summary: string; appName: string; userId: string }>; message?: string } };
      const readPast = async (who: { id: string; email: string }, scope?: 'all'): Promise<Past> => {
        as(who);
        const res = await pastActivityRoute.GET(new NextRequest(`${ORIGIN}/api/ai-app-activity${scope ? '?scope=all' : ''}`));
        return { status: res.status, body: await res.json() };
      };
      const summariesOf = (past: Past, userId: string) => past.body.data!.filter((r) => r.userId === userId).map((r) => r.summary);
      /** A person with one app that made a change and was then disconnected, and one still connected that made one too */
      async function oneGoneOneLeft(roleId = ADMIN_ROLE_ID) {
        const gone = await waiting(roleId);
        await pair(gone.person, gone.grantId, gone.code);
        await tool(gone.accessToken, 'make_thing', { name: 'Gone' });
        const { tokens } = await connect(gone.person);
        await tool(tokens.body.access_token, 'make_thing', { name: 'Left' });
        const { disconnect } = await import('./connections.service');
        await disconnect(gone.grantId);
        return gone.person;
      }

      it('are listed for their person after the disconnect (the connection\'s own route then says not found), and not those of apps still connected', async () => {
        const person = await oneGoneOneLeft();
        const past = await readPast(person);
        expect(past.status).toBe(200);
        expect(past.body.data!.map((r) => r.summary)).toEqual(['Created thing Gone', 'Write access granted (code confirmed)']);
        expect(past.body.data![0]).toMatchObject({ appName: 'Test app', userId: person.id });
        expect(past.body.data!.map((r) => r.summary)).not.toContain('Refused: write access not granted (make a thing)');
      });

      it('are all of a person\'s records once none of their apps is connected, a record with no connection included, the latest 50, newest first', async () => {
        const person = await makeUser(ADMIN_ROLE_ID);
        const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
        await testDb.db.insert(aiAppActivity).values([
          { userId: person.id, clientId: 'c', grantId: null, appName: 'Old app', tool: 'x', outcome: 'done', summary: 'No connection kept', createdAt: at(1) },
          ...Array.from({ length: 51 }, (_, i) => ({ userId: person.id, clientId: 'c', grantId: 'gone-grant', appName: 'Old app', tool: 'x', outcome: 'done', summary: `Change ${i}`, createdAt: at(10 + i) })),
        ]);
        const past = await readPast(person);
        expect(past.status).toBe(200);
        const summaries = past.body.data!.map((r) => r.summary);
        expect(summaries).toHaveLength(50);
        expect(summaries.slice(0, 3)).toEqual(['No connection kept', 'Change 0', 'Change 1']);
        expect(summaries).not.toContain('Change 49');
      });

      it('a record of a person who has since been deleted is not listed, not even to an Admin (as in the connections list), and does not fail the list', async () => {
        const gone = await makeUser(VIEWER);
        await testDb.db.insert(aiAppActivity).values({ userId: gone.id, clientId: 'c', grantId: 'g-of-deleted', appName: 'Old app', tool: 'x', outcome: 'done', summary: 'Made before deletion' });
        await testDb.db.delete(user).where(eq(user.id, gone.id));
        const admin = await makeUser(ADMIN_ROLE_ID);
        const seen = await readPast(admin, 'all');
        expect(seen.status).toBe(200);
        // mayManage treats a deleted person as not one to show: nothing of theirs
        expect(seen.body.data!.filter((r) => r.userId === gone.id)).toEqual([]);
      });

      it('a record with no connection is listed while another app of the person is still connected', async () => {
        const person = await oneGoneOneLeft();
        await testDb.db.insert(aiAppActivity).values({ userId: person.id, clientId: 'c', grantId: null, appName: 'Old app', tool: 'x', outcome: 'done', summary: 'No connection kept' });
        expect((await readPast(person)).body.data![0].summary).toBe('No connection kept');
      });

      it('with ?scope=all, a user manager who may manage none of the people with records gets an empty list', async () => {
        await oneGoneOneLeft(ADMIN_ROLE_ID);
        const [bare] = await testDb.db.insert(roles).values({ name: `Bare managers ${++n}`, permissions: ['users:read', 'users:manage'] }).returning();
        const seen = await readPast(await makeUser(bare.id), 'all');
        expect(seen.status).toBe(200);
        // May manage only themselves (they have no records): nothing of anyone else
        expect(seen.body.data).toEqual([]);
      });

      it('are your own only, without ?scope=all', async () => {
        const someoneElse = await oneGoneOneLeft();
        const me = await makeUser(ADMIN_ROLE_ID);
        const past = await readPast(me);
        expect(past.status).toBe(200);
        expect(summariesOf(past, someoneElse.id)).toEqual([]);
      });

      it('with ?scope=all: a user manager sees those of the people they may manage, not of an Admin they may not; a person who may not manage users is refused', async () => {
        const viewerPerson = await oneGoneOneLeft(VIEWER);
        const adminPerson = await oneGoneOneLeft(ADMIN_ROLE_ID);
        // A role may manage only people whose role it could give: the Viewer's rights, and users:manage
        const [viewerRole] = await testDb.db.select().from(roles).where(eq(roles.id, VIEWER));
        const [managerRole] = await testDb.db.insert(roles).values({ name: `Managers ${++n}`, permissions: [...viewerRole.permissions, 'users:read', 'users:manage'] }).returning();
        const manager = await makeUser(managerRole.id);
        const seen = await readPast(manager, 'all');
        expect(seen.status).toBe(200);
        expect(summariesOf(seen, viewerPerson.id)).toEqual(['Created thing Gone', 'Write access granted (code confirmed)']);
        expect(summariesOf(seen, adminPerson.id)).toEqual([]);
        // An Admin manages everyone
        const admin = await readPast(await makeUser(ADMIN_ROLE_ID), 'all');
        expect(summariesOf(admin, adminPerson.id)).toEqual(['Created thing Gone', 'Write access granted (code confirmed)']);
        expect((await readPast(await makeUser(VIEWER), 'all')).status).toBe(403);
      });
    });

    it('records a change that failed, with no detail of the failure', async () => {
      setupStub.tools.splice(0, 1, { name: 'break_thing', title: 'Break a thing', description: 'x', run: async () => { throw new Error('secret detail: password=hunter2'); } });
      const { person, accessToken, grantId, code } = await waiting();
      await pair(person, grantId, code);
      const failed = await tool(accessToken, 'break_thing');
      expect(failed).toMatchObject({ isError: true });
      expect(failed.content[0].text).toBe('That change could not be made. Try again shortly.');
      const rows = await testDb.db.select().from(aiAppActivity).where(eq(aiAppActivity.tool, 'break_thing'));
      expect(rows).toMatchObject([{ outcome: 'failed', summary: 'Failed: break a thing' }]);
      expect(JSON.stringify(rows)).not.toContain('hunter2');
    });
  });
});
