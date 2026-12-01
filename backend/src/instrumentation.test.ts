// src/instrumentation.test.ts

/**
 * Boot wiring for graceful shutdown: register() takes over SIGTERM/SIGINT when Next.js has been
 * told to leave them (NEXT_MANUAL_SIG_HANDLE), which the Docker image and `npm run start`
 * (scripts/start.js) set.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const boot = vi.hoisted(() => ({ migrate: vi.fn() }));
vi.mock('@/shared/setup/auto-migrate', () => ({ runDevMigrations: boot.migrate }));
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
const jobs = vi.hoisted(() => ({ stop: vi.fn(async () => undefined) }));
vi.mock('@/features/jobs', () => ({ startJobs: vi.fn(), stopJobs: jobs.stop }));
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

  it('installs them before startup runs, so a stop during startup or after a failed startup still shuts down', async () => {
    vi.stubEnv('NEXT_MANUAL_SIG_HANDLE', 'true');
    boot.migrate.mockRejectedValueOnce(new Error('database unreachable'));
    await expect((await import('./instrumentation')).register()).rejects.toThrow('database unreachable');
    expect(signals().sort()).toEqual(['SIGINT', 'SIGTERM']);
  });

  it('adds no fallback when a second register() finds the shutdown handler already installed', async () => {
    vi.stubEnv('NEXT_MANUAL_SIG_HANDLE', 'true');
    const once = vi.spyOn(process, 'once').mockImplementation(() => process);
    const { register } = await import('./instrumentation');
    await register();
    await register();
    expect(signals().sort()).toEqual(['SIGINT', 'SIGTERM']);
    expect(once).not.toHaveBeenCalled();
    once.mockRestore();
  });

  it('leaves signals to Next.js when it is not set, but still asks the jobs engine to stop gracefully', async () => {
    vi.stubEnv('NEXT_MANUAL_SIG_HANDLE', '');
    const once = vi.spyOn(process, 'once').mockImplementation(() => process);
    await (await import('./instrumentation')).register();
    // No full shutdown handler
    expect(signals()).toEqual([]);
    // A one-off jobs stop for each signal, as before this change
    expect(once.mock.calls.map(([signal]) => signal).sort()).toEqual(['SIGINT', 'SIGTERM']);
    const onTerm = once.mock.calls.find(([signal]) => signal === 'SIGTERM')![1] as () => void;
    onTerm();
    await vi.waitFor(() => expect(jobs.stop).toHaveBeenCalledWith(10_000));
    once.mockRestore();
  });
});

describe('npm run start', () => {
  it('runs scripts/start.js, a node script, so it works on every platform (no VAR=value prefix)', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
    expect(pkg.scripts.start).toBe('node scripts/start.js');
  });

  it('starts next start in its own process with NEXT_MANUAL_SIG_HANDLE set, passing arguments on', () => {
    // A preload prints the variable as the process ends: the same process that ran next
    const dir = mkdtempSync(path.join(tmpdir(), 'start-script-'));
    const preload = path.join(dir, 'print-env.cjs');
    writeFileSync(preload, "process.on('exit', () => process.stdout.write('\\nSIG=' + process.env.NEXT_MANUAL_SIG_HANDLE + '\\n'));");
    const env = { ...process.env };
    delete env.NEXT_MANUAL_SIG_HANDLE;
    const out = execFileSync(process.execPath, ['--require', preload, path.resolve(__dirname, '../scripts/start.js'), '--help'], { env, encoding: 'utf8' });
    rmSync(dir, { recursive: true, force: true });
    expect(out).toContain('Usage: next start');
    expect(out).toContain('SIG=true');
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
