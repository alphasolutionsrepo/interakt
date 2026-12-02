// src/features/jobs/handlers/oauth-cleanup.handler.ts

/**
 * Worker for the `oauth-cleanup` queue: removes the expired sign-in records of AI apps (access
 * tokens, codes, sessions, interactions) and the apps that registered themselves and were never allowed within an hour, or went unused for a month. Readers already treat an expired record as absent;
 * this keeps the table small. Also removes the demo tags of items that are gone (demo-tag.ts). Runs whether or not the feature switch is on, so records made
 * before it was switched off still go.
 */

export async function oauthCleanupWorker(): Promise<{ removed: number; orphanDemoTags: number }> {
  // Imported lazily so the database client only loads when a job runs
  const { deleteExpiredOAuthRecords } = await import('@/features/mcp-oauth/oauth-adapter');
  const { removeOrphanDemoTags } = await import('@/features/mcp-oauth/demo-tag');
  return { removed: await deleteExpiredOAuthRecords(), orphanDemoTags: await removeOrphanDemoTags() };
}
