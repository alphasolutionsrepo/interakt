// src/features/mcp-oauth/change-record.ts

/**
 * The change record of AI apps (table ai_app_activity): one row for every change an AI app tried
 * to make as a person (done, refused because the connection was read-only, or failed), and for
 * granting and revoking write access. Short plain text only: never a secret or what a
 * document says. Writing it (and looking up the app's name for it) never fails what it records: a
 * failure is logged, so a granted write access or a refusal stands whatever the record does.
 */

import 'server-only';

import { and, desc, eq, gt, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';

import { appNameOf } from './connections.service';

import { db } from '@/db/index';
import { aiAppActivity, type AiAppActivityTarget } from '@/db/schema/ai-app-activity.schema';
import { user } from '@/db/schema/users.schema';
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

/** A record of an app that is no longer connected: which app (its name at the time) and whose */
export type PastChangeRecord = ChangeRecord & { appName: string; userId: string; userName: string | null; userEmail: string | null };

/** The most a summary may hold, so a tool can never put a document into the record */
const MAX_SUMMARY = 300;

/** The same refusal or failure (same tool and same words) on one connection is written once a minute: an app that keeps asking can't fill the record */
const REPEAT_SECONDS = 60;

export async function recordChange(entry: ChangeEntry): Promise<void> {
  try {
    const row = { ...entry, appName: await appNameOf(entry.clientId), summary: entry.summary.slice(0, MAX_SUMMARY), target: entry.target ?? null };
    if (entry.outcome === 'done') {
      await db.insert(aiAppActivity).values(row);
      return;
    }
    // The check and the write run under a lock on this exact refusal, so refusals at the same moment write one row
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${[entry.grantId, entry.tool, entry.outcome, row.summary].join('\u001f')}, 0))`);
      const [same] = await tx.select({ id: aiAppActivity.id }).from(aiAppActivity)
        .where(and(eq(aiAppActivity.grantId, entry.grantId), eq(aiAppActivity.tool, entry.tool), eq(aiAppActivity.outcome, entry.outcome), eq(aiAppActivity.summary, row.summary), gt(aiAppActivity.createdAt, new Date(Date.now() - REPEAT_SECONDS * 1000))))
        .limit(1);
      if (!same) await tx.insert(aiAppActivity).values(row);
    });
  } catch (error) {
    logger.error('Could not write the AI app change record', error instanceof Error ? error : new Error(String(error)), { userId: entry.userId, grantId: entry.grantId, tool: entry.tool });
  }
}

/** The latest records of one connection, newest first */
export async function recentChanges(grantId: string, limit = 20): Promise<ChangeRecord[]> {
  const rows = await db.select().from(aiAppActivity).where(eq(aiAppActivity.grantId, grantId)).orderBy(desc(aiAppActivity.createdAt)).limit(limit);
  return rows.map((r) => ({ id: r.id, at: r.createdAt.toISOString(), tool: r.tool, outcome: r.outcome as ChangeOutcome, summary: r.summary, target: r.target }));
}

/**
 * The latest records, newest first, of these people's apps that are no longer listed as connected
 * (disconnected, or no longer working): the rows outlive the connection, and the list's cards only
 * show the records of the ones still there. `connected` is the ids of the connections that are.
 */
export async function pastChanges(userIds: string[], connected: string[], limit = 50): Promise<PastChangeRecord[]> {
  if (userIds.length === 0) return [];
  const rows = await db
    .select({ row: aiAppActivity, email: user.email, firstName: user.firstName, lastName: user.lastName })
    .from(aiAppActivity)
    .leftJoin(user, eq(user.id, aiAppActivity.userId))
    .where(and(
      inArray(aiAppActivity.userId, userIds),
      connected.length > 0 ? or(isNull(aiAppActivity.grantId), notInArray(aiAppActivity.grantId, connected)) : undefined,
    ))
    .orderBy(desc(aiAppActivity.createdAt))
    .limit(limit);
  return rows.map(({ row: r, email, firstName, lastName }) => ({
    id: r.id, at: r.createdAt.toISOString(), tool: r.tool, outcome: r.outcome as ChangeOutcome, summary: r.summary, target: r.target,
    appName: r.appName, userId: r.userId, userName: [firstName, lastName].filter(Boolean).join(' ') || null, userEmail: email ?? null,
  }));
}

/** The people who have records (for the list of everyone's: who to check the caller may manage) */
export async function peopleWithChanges(): Promise<string[]> {
  const rows = await db.selectDistinct({ userId: aiAppActivity.userId }).from(aiAppActivity);
  return rows.map((r) => r.userId);
}
