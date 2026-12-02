// src/features/mcp-oauth/change-record.ts

/**
 * The change record of AI apps (table ai_app_activity): one row for every change an AI app tried
 * to make as a person (done, refused because the connection was read-only, or failed), and for
 * granting and revoking write access. Short plain text only: never a secret or what a
 * document says. Writing it (and looking up the app's name for it) never fails what it records: a
 * failure is logged, so a granted write access or a refusal stands whatever the record does.
 */

import 'server-only';

import { and, desc, eq, gt } from 'drizzle-orm';

import { appNameOf } from './connections.service';

import { db } from '@/db/index';
import { aiAppActivity, type AiAppActivityTarget } from '@/db/schema/ai-app-activity.schema';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('ai-app-activity');

export type ChangeOutcome = 'done' | 'refused' | 'failed';

export type ChangeEntry = {
  userId: string;
  clientId: string;
  grantId: string;
  tool: string;
  outcome: ChangeOutcome;
  summary: string;
  target?: AiAppActivityTarget;
};

export type ChangeRecord = { id: string; at: string; tool: string; outcome: ChangeOutcome; summary: string; target: AiAppActivityTarget | null };

/** The most a summary may hold, so a tool can never put a document into the record */
const MAX_SUMMARY = 300;

/** The same refusal or failure of one tool on one connection is written once a minute: an app that keeps asking can't fill the record */
const REPEAT_SECONDS = 60;

export async function recordChange(entry: ChangeEntry): Promise<void> {
  try {
    if (entry.outcome !== 'done') {
      const [same] = await db.select({ id: aiAppActivity.id }).from(aiAppActivity)
        .where(and(eq(aiAppActivity.grantId, entry.grantId), eq(aiAppActivity.tool, entry.tool), eq(aiAppActivity.outcome, entry.outcome), gt(aiAppActivity.createdAt, new Date(Date.now() - REPEAT_SECONDS * 1000))))
        .limit(1);
      if (same) return;
    }
    await db.insert(aiAppActivity).values({ ...entry, appName: await appNameOf(entry.clientId), summary: entry.summary.slice(0, MAX_SUMMARY), target: entry.target ?? null });
  } catch (error) {
    logger.error('Could not write the AI app change record', error instanceof Error ? error : new Error(String(error)), { userId: entry.userId, grantId: entry.grantId, tool: entry.tool });
  }
}

/** The latest records of one connection, newest first */
export async function recentChanges(grantId: string, limit = 20): Promise<ChangeRecord[]> {
  const rows = await db.select().from(aiAppActivity).where(eq(aiAppActivity.grantId, grantId)).orderBy(desc(aiAppActivity.createdAt)).limit(limit);
  return rows.map((r) => ({ id: r.id, at: r.createdAt.toISOString(), tool: r.tool, outcome: r.outcome as ChangeOutcome, summary: r.summary, target: r.target }));
}
