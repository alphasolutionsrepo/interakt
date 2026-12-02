// src/features/mcp-oauth/change-record.ts

/**
 * The change record of AI apps (table ai_app_activity): one row for every change an AI app tried
 * to make as a person (done, refused because the connection could only look, or failed), and for
 * allowing changes and going back to look-only. Short plain text only: never a secret or what a
 * document says. Writing it never fails the change itself: a failure is logged.
 */

import 'server-only';

import { desc, eq } from 'drizzle-orm';

import { db } from '@/db/index';
import { aiAppActivity, type AiAppActivityTarget } from '@/db/schema/ai-app-activity.schema';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('ai-app-activity');

export type ChangeOutcome = 'done' | 'refused' | 'failed';

export type ChangeEntry = {
  userId: string;
  clientId: string;
  grantId: string;
  appName: string;
  tool: string;
  outcome: ChangeOutcome;
  summary: string;
  target?: AiAppActivityTarget;
};

export type ChangeRecord = { id: string; at: string; tool: string; outcome: ChangeOutcome; summary: string; target: AiAppActivityTarget | null };

/** The most a summary may hold, so a tool can never put a document into the record */
const MAX_SUMMARY = 300;

export async function recordChange(entry: ChangeEntry): Promise<void> {
  try {
    await db.insert(aiAppActivity).values({ ...entry, summary: entry.summary.slice(0, MAX_SUMMARY), target: entry.target ?? null });
  } catch (error) {
    logger.error('Could not write the AI app change record', error instanceof Error ? error : new Error(String(error)), { userId: entry.userId, grantId: entry.grantId, tool: entry.tool });
  }
}

/** The latest records of one connection, newest first */
export async function recentChanges(grantId: string, limit = 20): Promise<ChangeRecord[]> {
  const rows = await db.select().from(aiAppActivity).where(eq(aiAppActivity.grantId, grantId)).orderBy(desc(aiAppActivity.createdAt)).limit(limit);
  return rows.map((r) => ({ id: r.id, at: r.createdAt.toISOString(), tool: r.tool, outcome: r.outcome as ChangeOutcome, summary: r.summary, target: r.target }));
}
