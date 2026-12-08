// instrumentation.ts

/**
 * Next.js Instrumentation
 *
 * This file runs once when the Next.js server starts.
 * Used for initialization tasks like:
 * - Starting the analytics collector
 * - Database seeding
 *
 * @see https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation
 */

export async function register() {
  // Only run on the server
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // One owner for SIGTERM/SIGINT: stop the jobs engine, drain analytics, shut down telemetry
    // and close providers before the process exits (needs NEXT_MANUAL_SIG_HANDLE, set by the
    // Docker image and `npm run start`). First, before anything else boots: with that variable
    // Next.js leaves signals alone, so a stop during startup, or after a startup step throws,
    // would otherwise wait for the hard kill. The steps load their modules when a signal comes.
    const { installShutdownHandlers } = await import('@/shared/setup/graceful-shutdown');
    const { shutdownSteps } = await import('@/shared/setup/shutdown-steps');
    const installed = installShutdownHandlers(shutdownSteps);
    // Only when Next.js owns the signal: a second register() finds the handler already installed
    if (!installed && !process.env.NEXT_MANUAL_SIG_HANDLE) {
      // Without it (`npm run dev`, a custom start command) Next.js owns the signal and exits at
      // once; as before, the jobs engine is still asked to stop gracefully meanwhile
      const stopJobsOnSignal = async () => (await import('@/features/jobs')).stopJobs(10_000);
      process.once('SIGTERM', () => void stopJobsOnSignal());
      process.once('SIGINT', () => void stopJobsOnSignal());
    }

    // Dev-only: apply Drizzle migrations to both DBs before anything else
    // touches them. Production deploys are expected to run migrations
    // explicitly as a deploy step.
    const { runDevMigrations } = await import('@/shared/setup/auto-migrate');
    await runDevMigrations();

    // Initialize analytics config (feature flags) first
    const { initializeAnalyticsConfig, startAnalyticsCollector } = await import(
      '@/features/analytics'
    );
    initializeAnalyticsConfig();

    // Start analytics collector (fire-and-forget, non-blocking)
    startAnalyticsCollector({
      enabled: process.env.ENABLE_ANALYTICS !== 'false',
      flushIntervalMs: parseInt(process.env.ANALYTICS_FLUSH_INTERVAL ?? '5000', 10),
      batchSize: parseInt(process.env.ANALYTICS_BATCH_SIZE ?? '100', 10),
      logStats: process.env.NODE_ENV === 'development',
    });

    // Initialize OpenTelemetry tracing
    const { initializeTelemetryConfig, initializeTelemetry, loadTelemetryOverridesFromDB } = await import(
      '@/features/telemetry'
    );
    initializeTelemetryConfig();
    await initializeTelemetry();

    // Load per-experience telemetry overrides from DB (blocking to avoid race condition
    // where early requests ignore per-experience settings)
    await loadTelemetryOverridesFromDB();

    // Initialize search providers (Elasticsearch, Azure AI Search, etc.)
    const { initializeSearchProviders } = await import(
      '@/features/search/providers'
    );
    initializeSearchProviders();

    // Run seeding (AI provider catalog + prompt templates). The AI provider catalog respects
    // ENABLE_AUTO_SEEDING; the prompt templates are seeded either way.
    const { runStartupSeeding } = await import('@/shared/seeders');
    await runStartupSeeding();

    // Move AI provider keys saved on the provider (before the Secrets Vault held them) into the vault
    const { moveProviderKeysToVault } = await import('@/features/ai-providers/provider-key-migration');
    await moveProviderKeysToVault();

    // Report configuration retired by the chat-pipeline consolidation. Logs only —
    // never mutates data, never blocks startup.
    const { runUpgradePreflight } = await import('@/shared/setup/upgrade-preflight');
    await runUpgradePreflight();

    // Seed the admin user from setup/setup.config.yaml if no admin exists yet.
    // This is what makes `npm run dev` self-bootstrapping.
    const { seedAdminFromYaml } = await import('@/shared/setup/admin-seed');
    await seedAdminFromYaml();

    // Build in-app docs search (index + experience over the product docs) in the
    // background. Runs regardless of ENABLE_AUTO_SEEDING: like the Help
    // Assistant it's a feature, not sample data. Skips when the docs are unchanged.
    // Not when the Help assistant is turned off for this installation (if the switches can't
    // be read, it builds as before).
    const { isAreaOn } = await import('@/features/feature-switches/feature-switches.service');
    if (await isAreaOn('help-assistant').catch(() => true)) {
      const { buildDocsSearchOnStartup } = await import('@/shared/seeders/docs/docs-search.seeder');
      void buildDocsSearchOnStartup();
    }

    // Start the background jobs engine (pg-boss). Fire-and-forget: failures are
    // logged inside startJobs and must not block server boot. Respects
    // ENABLE_JOBS. Runs in-process; safe across multiple replicas.
    const { startJobs } = await import('@/features/jobs');
    void startJobs();

  }
}
