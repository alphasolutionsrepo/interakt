// src/instrumentation.test.ts

/**
 * Boot wiring for graceful shutdown: register() takes over SIGTERM/SIGINT when Next.js has been
 * told to leave them (NEXT_MANUAL_SIG_HANDLE), and `npm run start` sets that.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/setup/auto-migrate', () => ({ runDevMigrations: vi.fn() }));
vi.mock('@/features/analytics', () => ({ initializeAnalyticsConfig: vi.fn(), startAnalyticsCollector: vi.fn() }));
vi.mock('@/features/telemetry', () => ({
  initializeTelemetryConfig: vi.fn(),
  initializeTelemetry: vi.fn(),
  loadTelemetryOverridesFromDB: vi.fn(),
}));
vi.mock('@/features/search/providers', () => ({ initializeSearchProviders: vi.fn() }));
vi.mock('@/shared/seeders', () => ({ runStartupSeeding: vi.fn() }));
vi.mock('@/features/ai-providers/provider-key-migration', () => ({ moveProviderKeysToVault: vi.fn() }));
vi.mock('@/shared/setup/upgrade-preflight', () => ({ runUpgradePreflight: vi.fn() }));
vi.mock('@/shared/setup/admin-seed', () => ({ seedAdminFromYaml: vi.fn() }));
vi.mock('@/features/feature-switches/feature-switches.service', () => ({ isAreaOn: async () => false }));
vi.mock('@/shared/seeders/docs/docs-search.seeder', () => ({ buildDocsSearchOnStartup: vi.fn() }));
vi.mock('@/features/jobs', () => ({ startJobs: vi.fn() }));
vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

describe('register() and shutdown handlers', () => {
  let on: ReturnType<typeof vi.spyOn>;
  const signals = () => on.mock.calls.map(([signal]) => signal);

  beforeEach(() => {
    delete (globalThis as { __interaktShutdown?: unknown }).__interaktShutdown;
    vi.resetModules();
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    on = vi.spyOn(process, 'on').mockImplementation(() => process);
  });
  afterEach(() => {
    on.mockRestore();
    vi.unstubAllEnvs();
    delete (globalThis as { __interaktShutdown?: unknown }).__interaktShutdown;
  });

  it('installs the SIGTERM and SIGINT handlers when NEXT_MANUAL_SIG_HANDLE is set', async () => {
    vi.stubEnv('NEXT_MANUAL_SIG_HANDLE', 'true');
    await (await import('./instrumentation')).register();
    expect(signals().sort()).toEqual(['SIGINT', 'SIGTERM']);
  });

  it('leaves signals to Next.js when it is not set', async () => {
    vi.stubEnv('NEXT_MANUAL_SIG_HANDLE', '');
    await (await import('./instrumentation')).register();
    expect(signals()).toEqual([]);
  });
});

describe('npm run start', () => {
  it('sets NEXT_MANUAL_SIG_HANDLE so Next.js does not exit on the signal itself', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
    expect(pkg.scripts.start).toMatch(/NEXT_MANUAL_SIG_HANDLE=true\s+next start/);
  });
});

describe('the Docker image', () => {
  const dockerfile = () => readFileSync(path.resolve(__dirname, '../docker/Dockerfile'), 'utf8');

  it('sets NEXT_MANUAL_SIG_HANDLE', () => {
    expect(dockerfile()).toMatch(/^ENV NEXT_MANUAL_SIG_HANDLE=true$/m);
  });

  it('runs node as the main process, so a stop signal reaches the shutdown handler (not npm, whose shell stops it)', () => {
    const cmd = dockerfile().match(/^CMD (.+)$/m)?.[1];
    expect(cmd && JSON.parse(cmd)[0]).toBe('node');
  });
});
