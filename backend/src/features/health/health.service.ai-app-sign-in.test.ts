// src/features/health/health.service.ai-app-sign-in.test.ts

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkAiAppSignInHealth } from './health.service';

const saved = { ...process.env };
beforeEach(() => { process.env.SECRETS_ENCRYPTION_KEY = 'ab'.repeat(32); process.env.AUTH_SECRET = 'a-long-enough-secret-for-tests-1234'; });
afterEach(() => { process.env = { ...saved }; });

describe('the Sign-in for AI apps health check', () => {
  it('is healthy with the encryption key and AUTH_SECRET set', async () => {
    expect(await checkAiAppSignInHealth()).toMatchObject({ name: 'Sign-in for AI apps', status: 'healthy', configOnly: true });
  });

  it('is unhealthy without SECRETS_ENCRYPTION_KEY, and says what to set', async () => {
    delete process.env.SECRETS_ENCRYPTION_KEY;
    const health = await checkAiAppSignInHealth();
    expect(health.status).toBe('unhealthy');
    expect(health.message).toMatch(/SECRETS_ENCRYPTION_KEY/);
    expect(health.task).toBeTruthy();
  });

  it('is unhealthy without AUTH_SECRET', async () => {
    delete process.env.AUTH_SECRET;
    delete process.env.NEXTAUTH_SECRET;
    expect((await checkAiAppSignInHealth()).message).toMatch(/AUTH_SECRET/);
  });
});
