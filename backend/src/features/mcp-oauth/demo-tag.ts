// src/features/mcp-oauth/demo-tag.ts

/**
 * The demo tag: what an AI app made as a demo (an index made by create_index, a data source made by connect_external_index, a chat experience and its tools made by create_chat_experience) is written to
 * demo_items with the person, the app and the connection, so a later clean-up can find exactly
 * those items and nothing else. Tagging is the tool's job and happens right after the item is
 * made; a failure to tag is logged and never undoes the item, so the change that was made
 * stands whatever the tag does (as with the change record).
 */

import 'server-only';

import { and, desc, eq, inArray, max, min, or, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';

import { appNameOf } from './connections.service';

import { db } from '@/db/index';
import { aiExperiences } from '@/db/schema/ai-experience.schema';
import { dataSources } from '@/db/schema/data-sources.schema';
import { demoItems } from '@/db/schema/demo-items.schema';
import { searchExperiences } from '@/db/schema/search-experience.schema';
import { searchIndex } from '@/db/schema/search-index.schema';
import { tools } from '@/db/schema/tools.schema';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('demo-tag');

export type DemoKind = 'search-index' | 'data-source' | 'search-experience' | 'ai-experience' | 'tool';

/** The table each kind of item lives in: a kind added to DemoKind must say where it lives, so the sweep below covers it */
const DEMO_TABLES: Record<DemoKind, PgTable & { id: PgColumn }> = {
  'search-index': searchIndex,
  'data-source': dataSources,
  'search-experience': searchExperiences,
  'ai-experience': aiExperiences,
  tool: tools,
};

/** Who made the item: the connection's person, app and grant */
export type DemoMaker = { userId: string; clientId: string; grantId: string };

export type DemoInfo = { demoName: string; by: string; at: string };

/** Writes the tag. Returns whether it was written; a failure is logged, never thrown. */
export async function tagDemo(kind: DemoKind, itemId: string, who: DemoMaker, demoName: string): Promise<boolean> {
  try {
    await db.insert(demoItems).values({
      kind,
      itemId,
      demoName: demoName.slice(0, 200),
      userId: who.userId,
      clientId: who.clientId,
      grantId: who.grantId,
      appName: await appNameOf(who.clientId).catch(() => who.clientId),
    }).onConflictDoNothing();
    return true;
  } catch (error) {
    logger.error('Could not tag a demo item', error instanceof Error ? error : new Error(String(error)), { kind, itemId, userId: who.userId, grantId: who.grantId });
    return false;
  }
}

/** Removes the tag of an item that was taken away again. A failure is thrown: the caller says the item is still there. */
export async function untagDemo(kind: DemoKind, itemId: string): Promise<void> {
  await db.delete(demoItems).where(and(eq(demoItems.kind, kind), eq(demoItems.itemId, itemId)));
}

/** The tag of each of these items that has one, by item id */
export async function demoInfo(kind: DemoKind, itemIds: readonly string[]): Promise<Map<string, DemoInfo>> {
  if (itemIds.length === 0) return new Map();
  const rows = await db.select().from(demoItems).where(and(eq(demoItems.kind, kind), inArray(demoItems.itemId, [...itemIds])));
  return new Map(rows.map((r) => [r.itemId, { demoName: r.demoName, by: r.appName, at: r.createdAt.toISOString() }]));
}

/**
 * Removes the tags of items that are gone (deleted in the admin screens, or by a clean-up that
 * could not remove the tag). Returns how many tags went. A tag of an item that is there stays.
 */
export async function removeOrphanDemoTags(): Promise<number> {
  let removed = 0;
  for (const [kind, table] of Object.entries(DEMO_TABLES)) {
    const gone = await db.delete(demoItems)
      .where(and(eq(demoItems.kind, kind), sql`not exists (select 1 from ${table} where ${table.id} = ${demoItems.itemId})`))
      .returning({ itemId: demoItems.itemId });
    removed += gone.length;
  }
  return removed;
}

type DemoSummary = { name: string; items: Partial<Record<DemoKind, number>>; first: string; app: string };

/** Tags whose item still exists */
const itemExists = () => or(...Object.entries(DEMO_TABLES).map(([kind, table]) => and(eq(demoItems.kind, kind), sql`exists (select 1 from ${table} where ${table.id} = ${demoItems.itemId})`)));

/** The demos a person made (counting only items that still exist), newest first (at most `limit`): the label, how many items of each kind, when the first was made and by which app */
export async function demosOf(userId: string, limit = 20): Promise<DemoSummary[]> {
  const names = await db.select({ name: demoItems.demoName }).from(demoItems)
    .where(and(eq(demoItems.userId, userId), itemExists())).groupBy(demoItems.demoName).orderBy(desc(max(demoItems.createdAt))).limit(limit);
  if (names.length === 0) return [];
  const rows = await db.select({ name: demoItems.demoName, kind: demoItems.kind, count: sql<number>`count(*)::int`, first: min(demoItems.createdAt), app: min(demoItems.appName) })
    .from(demoItems).where(and(eq(demoItems.userId, userId), inArray(demoItems.demoName, names.map((n) => n.name)), itemExists())).groupBy(demoItems.demoName, demoItems.kind);
  return names.map(({ name }) => {
    const mine = rows.filter((r) => r.name === name);
    const first = mine.map((r) => r.first).filter((d): d is Date => d !== null).sort((a, b) => a.getTime() - b.getTime())[0];
    return {
      name,
      items: Object.fromEntries(mine.map((r) => [r.kind, r.count])),
      first: (first ?? new Date(0)).toISOString(),
      app: mine[0]?.app ?? '',
    };
  });
}
