// src/features/health/health.service.system.test.ts

/**
 * The real checkSystemHealth, with only the database, search engine and AI provider stubbed:
 * the client-address check is part of it, and a problem there makes the whole status degraded.
 */

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/db/index', () => ({ db: { execute: async () => [] } }));
vi.mock('@/features/search/providers', () => ({
  getDefaultSearchEngineProvider: () => ({
    name: 'Stub',
    type: 'stub',
    checkHealth: async () => ({ connected: true, clusterStatus: 'green' }),
  }),
}));
vi.mock('@/features/ai-providers/ai-providers.repository', () => ({
  listProviders: async () => [{ id: 'p1', providerKey: 'ollama', displayName: 'Ollama', baseUrl: 'http://10.0.0.5:11434', isEnabled: true }],
}));
const switches = vi.hoisted(() => ({ aiAppsAdmin: false as boolean | Error }));
vi.mock('@/features/feature-switches/feature-switches.service', () => ({
  isAreaOn: async (area: string) => {
    if (area !== 'ai-apps-admin') return true;
    if (switches.aiAppsAdmin instanceof Error) throw switches.aiAppsAdmin;
    return switches.aiAppsAdmin;
  },
}));
const realFetch = globalThis.fetch;
globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof fetch;

import { checkSystemHealth } from './health.service';

import { clientIp, resetClientAddressSetup } from '@/shared/api/client-ip';

afterEach(() => {
  switches.aiAppsAdmin = false;
  vi.unstubAllEnvs();
  resetClientAddressSetup();
});
afterAll(() => { globalThis.fetch = realFetch; });

describe('checkSystemHealth', () => {
  it('includes the client-address check, healthy while requests match the setting', async () => {
    const health = await checkSystemHealth();
    expect(health.services.map((s) => s.name)).toContain('Client addresses');
    expect(health.status).toBe('healthy');
  });

  it('is degraded when the client-address check is', async () => {
    for (let i = 0; i < 5; i++) clientIp({ headers: new Headers() });
    const health = await checkSystemHealth();
    expect(health.services.find((s) => s.name === 'Client addresses')?.status).toBe('degraded');
    expect(health.status).toBe('degraded');
  });

  it('has no sign-in for AI apps check while that switch is off (the default), or when the switch can\'t be read', async () => {
    expect((await checkSystemHealth()).services.map((s) => s.name)).not.toContain('Sign-in for AI apps');
    switches.aiAppsAdmin = new Error('database down');
    expect((await checkSystemHealth()).services.map((s) => s.name)).not.toContain('Sign-in for AI apps');
  });

  it('includes the sign-in for AI apps check while the switch is on, and a missing key makes the status unhealthy', async () => {
    switches.aiAppsAdmin = true;
    vi.stubEnv('SECRETS_ENCRYPTION_KEY', 'ab'.repeat(32));
    vi.stubEnv('AUTH_SECRET', 'a-long-enough-secret-for-tests-1234');
    const healthy = await checkSystemHealth();
    expect(healthy.services.find((s) => s.name === 'Sign-in for AI apps')?.status).toBe('healthy');
    vi.stubEnv('SECRETS_ENCRYPTION_KEY', '');
    const broken = await checkSystemHealth();
    expect(broken.services.find((s) => s.name === 'Sign-in for AI apps')?.status).toBe('unhealthy');
    expect(broken.status).toBe('unhealthy');
  });
});
