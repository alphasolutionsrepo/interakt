// src/features/mcp-oauth/register-guard.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PostgresOAuthAdapter } from './oauth-adapter';
import { REGISTRATION_LIMITS } from './oauth-config';
import { checkRegistration, cleanAppName, isAllowedRedirectUri, isRegistrationRequest, imitatesKnownApp, isTrustedAiAppAddress, normalizeRegistration, readRegistrationBody } from './register-guard';

import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { SHARED_LIMIT_FACTOR } from '@/shared/api/client-ip';
import { rateLimiter } from '@/shared/api/rate-limit';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(async () => {
  await testDb.db.delete(oauthRecords);
  rateLimiter.clear();
  process.env.CLIENT_IP_SOURCE = 'header:x-test-ip';
});

const request = (ip = '203.0.113.7') => new Request('http://localhost:3000/oauth/register', { method: 'POST', headers: { 'x-test-ip': ip } });
const body = (redirect_uris: unknown) => JSON.stringify({ client_name: 'App', redirect_uris });

describe('redirect addresses', () => {
  it.each([
    'https://claude.ai/api/mcp/auth_callback',
    'https://claude.com/api/mcp/auth_callback',
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://chatgpt.com/connector/oauth/abc_DEF-123',
    'https://CLAUDE.AI/api/mcp/auth_callback',
    'http://localhost:33418/callback',
    'http://127.0.0.1:8080/callback',
    'http://localhost/callback',
  ])('allows %s', (uri) => expect(isAllowedRedirectUri(uri)).toBe(true));

  it.each([
    'https://evil.example/callback',
    'https://claude.ai/anything-else',
    'https://claude.ai/api/mcp/auth_callback/',
    'https://claude.ai/api/mcp/auth_callback/extra',
    'https://claude.ai/api/mcp/auth_callback?next=https://evil.example',
    'https://claude.ai/api/mcp/auth_callback?',
    'https://claude.ai/API/mcp/auth_callback',
    'https://claude.ai/api/%6dcp/auth_callback',
    'https://claude.ai/api/mcp/../mcp/auth_callback/x',
    'https://claude.com/connector/oauth/abc',
    'https://claude.ai/connector/oauth/abc',
    'https://chatgpt.com/connector/oauth/',
    'https://chatgpt.com/connector/oauth/abc/def',
    'https://chatgpt.com/connector/oauth/a b',
    'https://chatgpt.com/connector/oauth/abc?x=1',
    'https://chatgpt.com/connector/oauth/%2e%2e',
    'https://chatgpt.com/connector_platform_oauth_redirect/x',
    'https://chatgpt.com/',
    'https://www.chatgpt.com/connector_platform_oauth_redirect',
    'https://claude.ai@evil.example/api/mcp/auth_callback',
    'https://claude.ai.evil.example/cb',
    'https://evil.example/https://claude.ai/cb',
    'https://user:pw@claude.ai/cb',
    'https://claude.ai:8443/cb',
    'https://claude.ai/cb#frag',
    'http://claude.ai/cb',
    'http://localhost:3000/other',
    'http://localhost.evil.example/callback',
    'javascript:alert(1)',
    'myapp://callback',
    'not a url',
    '',
    42,
    null,
  ])('refuses %s', (uri) => expect(isAllowedRedirectUri(uri)).toBe(false));
});

describe('registration checks', () => {
  it('lets an app with allowed redirect addresses through', async () => {
    expect(await checkRegistration(request(), body(['https://claude.ai/api/mcp/auth_callback', 'http://localhost:1234/callback']))).toBeNull();
  });

  it('refuses a redirect address of any other host (invalid_redirect_uri), even among allowed ones', async () => {
    const refusal = await checkRegistration(request(), body(['https://claude.ai/api/mcp/auth_callback', 'https://evil.example/cb']));
    expect(refusal).toMatchObject({ status: 400, error: 'invalid_redirect_uri' });
  });

  it('refuses no redirect addresses, too many, a body that is not JSON, and a body that is too large', async () => {
    expect(await checkRegistration(request(), body([]))).toMatchObject({ error: 'invalid_redirect_uri' });
    expect(await checkRegistration(request(), '{}')).toMatchObject({ error: 'invalid_redirect_uri' });
    const many = Array.from({ length: REGISTRATION_LIMITS.maxRedirectUris + 1 }, () => 'http://localhost/callback');
    expect(await checkRegistration(request(), body(many))).toMatchObject({ error: 'invalid_redirect_uri' });
    expect(await checkRegistration(request(), 'not json')).toMatchObject({ error: 'invalid_client_metadata' });
    expect(await checkRegistration(request(), null)).toMatchObject({ error: 'invalid_client_metadata', description: 'The registration is too large.' });
  });

  it('reads the body with a cap: one over the limit is null, whatever its declared length, and is refused', async () => {
    const big = JSON.stringify({ redirect_uris: ['http://localhost/callback'], pad: 'x'.repeat(REGISTRATION_LIMITS.maxBodyBytes) });
    const withBody = (text: string, headers: Record<string, string> = {}) => new Request('http://localhost:3000/oauth/register', { method: 'POST', body: text, headers: { 'x-test-ip': '203.0.113.7', ...headers } });
    expect(await readRegistrationBody(withBody(big))).toBeNull();
    expect(await readRegistrationBody(withBody('{}', { 'content-length': String(REGISTRATION_LIMITS.maxBodyBytes + 1) }))).toBeNull();
    expect(await readRegistrationBody(withBody(body(['http://localhost/callback'])))).toBe(body(['http://localhost/callback']));
    expect(await checkRegistration(request(), await readRegistrationBody(withBody(big)))).toMatchObject({ status: 400, error: 'invalid_client_metadata' });
  });

  it.each(['sector_identifier_uri', 'jwks_uri', 'jwks', 'request_uris', 'post_logout_redirect_uris', 'initiate_login_uri', 'backchannel_logout_uri', 'frontchannel_logout_uri'])('refuses registration metadata that makes the server fetch or send the browser to an address of the app\'s choosing: %s', async (field) => {
    const withField = JSON.stringify({ client_name: 'App', redirect_uris: ['http://localhost/callback'], [field]: field === 'jwks' ? { keys: [] } : ['https://evil.example/x'] });
    expect(await checkRegistration(request(), withField)).toMatchObject({ status: 400, error: 'invalid_client_metadata' });
  });

  it('limits registrations per client address, and counts another address apart', async () => {
    const ok = body(['http://localhost/callback']);
    for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests; i++) expect(await checkRegistration(request('198.51.100.1'), ok)).toBeNull();
    expect(await checkRegistration(request('198.51.100.1'), ok)).toMatchObject({ status: 429, error: 'temporarily_unavailable' });
    expect(await checkRegistration(request('198.51.100.2'), ok)).toBeNull();
  });

  const hosted = () => body(['https://claude.ai/api/mcp/auth_callback']);

  it('limits registrations per address whatever the redirect hosts: claude.ai redirects from an ordinary address stop at the limit', async () => {
    for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests; i++) expect(await checkRegistration(request('198.51.100.50'), hosted())).toBeNull();
    expect(await checkRegistration(request('198.51.100.50'), hosted())).toMatchObject({ status: 429 });
    expect(await checkRegistration(request('198.51.100.51'), hosted())).toBeNull();
  });

  it('does not hold an AI service\'s published range to the per-address limit (only the total bounds it)', async () => {
    for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests * 3; i++) expect(await checkRegistration(request('160.79.104.17'), hosted())).toBeNull();
    for (const ip of ['160.79.111.255', '::ffff:160.79.105.9']) {
      for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests + 2; i++) expect(await checkRegistration(request(ip), hosted())).toBeNull();
    }
  });

  it('holds the addresses just outside the range to the limit', async () => {
    for (const ip of ['160.79.103.255', '160.79.112.0']) {
      for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests; i++) await checkRegistration(request(ip), hosted());
      expect(await checkRegistration(request(ip), hosted()), ip).toMatchObject({ status: 429 });
    }
  });

  it('treats an address that can not be read as not trusted: it is limited (on the shared count, at the higher limit)', async () => {
    const unreadable = () => new Request('http://localhost:3000/oauth/register', { method: 'POST' }); // no address header at all
    for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests * SHARED_LIMIT_FACTOR; i++) expect(await checkRegistration(unreadable(), hosted())).toBeNull();
    expect(await checkRegistration(unreadable(), hosted())).toMatchObject({ status: 429 });
  });

  it.each([['160.79.104.0', true], ['160.79.111.255', true], ['::ffff:160.79.104.1', true], ['160.79.103.255', false], ['160.79.112.0', false], ['10.0.0.1', false], ['2001:db8::1', false], [null, false]])('isTrustedAiAppAddress(%s) is %s', (address, trusted) => {
    expect(isTrustedAiAppAddress(address)).toBe(trusted);
  });

  it('stops taking registrations once the total is reached', async () => {
    const clients = new PostgresOAuthAdapter('Client');
    await testDb.db.insert(oauthRecords).values(Array.from({ length: REGISTRATION_LIMITS.maxClients }, (_, i) => ({ id: `c${i}`, kind: 'Client', payload: { client_id: `c${i}` } })));
    expect(await checkRegistration(request(), body(['http://localhost/callback']))).toMatchObject({ status: 503 });
    await clients.destroy('c0');
    expect(await checkRegistration(request(), body(['http://localhost/callback']))).toBeNull();
  });

  it('recognises only a POST to the registration address', () => {
    expect(isRegistrationRequest(new Request('http://localhost/oauth/register', { method: 'POST' }))).toBe(true);
    expect(isRegistrationRequest(new Request('http://localhost/oauth/register', { method: 'GET' }))).toBe(false);
    expect(isRegistrationRequest(new Request('http://localhost/oauth/register/abc', { method: 'POST' }))).toBe(false);
  });
});

describe('names that borrow a trusted app\'s name', () => {
  it.each(['Claude', 'claude', 'CLAUDE', 'Claude Code', 'My Claude helper', 'Cl4ude', 'C1aude', 'Cl@ude', 'Chat GPT', 'chat-gpt', 'Chat_GPT!', 'ChatGPT', 'ch@tgpt', 'Open AI', 'Open-AI', 'Op3nA1', 'openai.com', 'Anthropic', 'Anthr0pic', 'Interakt', 'Interakt Admin', 'Inter4kt', 'Сlaude', 'сhаtgрt', 'Cláudé', 'ＣＬＡＵＤＥ', 'c l a u d e'])('refuses %s', (name) => {
    expect(imitatesKnownApp(name)).toBe(true);
  });

  it.each(['Cursor', 'My App', 'Chat helper', 'Open source notes', 'Clause', 'Claudia', 'Interact', 'Anthem', 'GPT tools', 'Open', 'Notes for Teams'])('lets %s through (not a look-alike)', (name) => {
    expect(imitatesKnownApp(name)).toBe(false);
  });

  it('refuses such a name at registration (400 invalid_client_metadata), and accepts an ordinary one or none', async () => {
    const named = (client_name: unknown) => JSON.stringify({ client_name, redirect_uris: ['http://localhost/callback'] });
    expect(await checkRegistration(request(), named('Claude'))).toMatchObject({ status: 400, error: 'invalid_client_metadata' });
    expect(await checkRegistration(request(), named('Ch@t GPT'))).toMatchObject({ status: 400, error: 'invalid_client_metadata' });
    expect(await checkRegistration(request(), named('My notes app'))).toBeNull();
    expect(await checkRegistration(request(), JSON.stringify({ redirect_uris: ['http://localhost/callback'] }))).toBeNull();
  });
});

describe('the registration cap and the per-address allowance', () => {
  it('does not use up the address\'s allowance on registrations refused at the total', async () => {
    await testDb.db.insert(oauthRecords).values(Array.from({ length: REGISTRATION_LIMITS.maxClients }, (_, i) => ({ id: `cap${i}`, kind: 'Client', payload: { client_id: `cap${i}` } })));
    const ok = body(['http://localhost/callback']);
    for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests * 2; i++) expect(await checkRegistration(request('198.51.100.70'), ok)).toMatchObject({ status: 503 });
    await testDb.db.delete(oauthRecords);
    // The cap has room again, and the address still has all of its allowance
    for (let i = 0; i < REGISTRATION_LIMITS.perAddress.maxRequests; i++) expect(await checkRegistration(request('198.51.100.70'), ok)).toBeNull();
    expect(await checkRegistration(request('198.51.100.70'), ok)).toMatchObject({ status: 429 });
  });
});

describe('strings a registration can not store', () => {
  const withField = (value: unknown) => JSON.stringify({ client_name: 'App', redirect_uris: ['http://localhost/callback'], ...(value as object) });

  it.each([
    ['a lone high surrogate in another field', '{"client_name":"App","redirect_uris":["http://localhost/callback"],"client_uri":"https://x.example/\\ud800"}'],
    ['a lone low surrogate', '{"client_name":"App","redirect_uris":["http://localhost/callback"],"policy_uri":"\\udc00x"}'],
    ['a NUL in the name', '{"client_name":"A\\u0000pp","redirect_uris":["http://localhost/callback"]}'],
    ['a NUL deep inside a field', '{"client_name":"App","redirect_uris":["http://localhost/callback"],"contacts":[["a\\u0000b"]]}'],
    ['a lone surrogate in a key', '{"client_name":"App","redirect_uris":["http://localhost/callback"],"x\\ud800":"y"}'],
  ])('refuses %s as invalid_client_metadata (and does not alter other fields)', async (_label, text) => {
    expect(await checkRegistration(request(), text)).toMatchObject({ status: 400, error: 'invalid_client_metadata' });
  });

  it('accepts a pair of surrogates (an emoji) and other ordinary text', async () => {
    expect(await checkRegistration(request(), withField({ client_uri: 'https://x.example/😀', client_name: 'Café 😀' }))).toBeNull();
  });
});

describe('the name an app gives itself', () => {
  it('is cut by characters, never through a surrogate pair', () => {
    const name = cleanAppName(`${'a'.repeat(REGISTRATION_LIMITS.maxNameLength - 1)}😀😀😀`)!;
    expect(Array.from(name)).toHaveLength(REGISTRATION_LIMITS.maxNameLength);
    expect(name.endsWith('😀')).toBe(true);
    expect(name.isWellFormed()).toBe(true);
  });

  it.each(['\u061c', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069'])('has the direction-changing character U+%s removed', (mark) => {
    const cleaned = cleanAppName(`Safe${mark}App`)!;
    expect(cleaned).not.toContain(mark);
    expect(cleaned.replace(/\s/g, '')).toBe('SafeApp');
  });

  it('is trimmed, stripped of control characters and line breaks, and cut to the limit', () => {
    expect(cleanAppName('  My\u0000 app\n\u202e')).toBe('My app');
    expect(cleanAppName('x'.repeat(REGISTRATION_LIMITS.maxNameLength + 50))).toHaveLength(REGISTRATION_LIMITS.maxNameLength);
    expect(cleanAppName('   \n ')).toBeUndefined();
    expect(cleanAppName(42)).toBeUndefined();
  });

  it('is cleaned in the registration passed on, and nothing else in it changes', () => {
    const out = JSON.parse(normalizeRegistration(JSON.stringify({ client_name: ` ${'n'.repeat(500)}\n`, redirect_uris: ['http://localhost/callback'] })));
    expect(out.client_name).toHaveLength(REGISTRATION_LIMITS.maxNameLength);
    expect(out.redirect_uris).toEqual(['http://localhost/callback']);
  });
});
