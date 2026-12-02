// src/features/mcp-oauth/demo-tag.ts

/**
 * The demo tag: what an AI app made as a demo (an index made by create_index, a data source made by connect_external_index, a chat experience and its tools made by create_chat_experience) is written to
 * demo_items with the person, the app and the connection, so a later clean-up can find exactly
 * those items and nothing else. Tagging is the tool's job and happens right after the item is
 * made; a failure to tag is logged and never undoes the item, so the change that was made
 * stands whatever the tag does (as with the change record).
 */

import 'server-only';

import { and, eq, inArray } from 'drizzle-orm';

import { appNameOf } from './connections.service';

import { db } from '@/db/index';
import { demoItems } from '@/db/schema/demo-items.schema';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('demo-tag');

export type DemoKind = 'search-index' | 'data-source' | 'search-experience' | 'ai-experience' | 'tool';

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
