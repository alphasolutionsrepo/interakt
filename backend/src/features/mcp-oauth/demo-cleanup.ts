// src/features/mcp-oauth/demo-cleanup.ts

/**
 * clean_up_demo: removes what an AI app made for one demo (the items tagged with the demo's
 * name, demo-tag.ts), in two steps because it deletes:
 *  1. Without `confirm` it only looks: it lists what it would remove and what it keeps (each
 *     with its reason), writes nothing but a short-lived confirm record, and gives the app a
 *     confirmation value. The person is only asked to confirm: they never see or type it.
 *  2. With that code it removes exactly that list, in an order that frees each item before the
 *     one it depends on. The value is valid 10 minutes, once, for this connection and for exactly
 *     that list: if anything changed in between, or the value is wrong, nothing is removed.
 * The confirm record is an oauth_records row of the connection (kind DemoCleanup, its grant_id set),
 * so Disconnect and the hourly cleanup remove it like the connection's other records. A new
 * server is built for every request, so the record has to live in the database.
 *
 * Whose demos: the person's own, from any of their connections; an Admin may name `owner` (a
 * person's email) to clean up that person's demo of that name, and no one else's. Each item still needs the permission its admin delete route needs,
 * the built-in rule and the area switch: one the person may not remove is kept, and says why.
 * Also kept: an item someone else changed since the demo made it, and an index or data source
 * something outside the demo uses (a data source has no in-use check of its own and would
 * silently drop out of the experiences that search it).
 */

import 'server-only';

import { createHash, randomInt } from 'node:crypto';

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

import { demosOf, untagDemo, type DemoKind } from './demo-tag';
import { readCode, showCode } from './pairing';
import { requireAnyOf, requireArea, requireChangeable } from './tool-guards';
import { setupTool, ToolRefusal, type SetupToolResult } from './tool-types';

import { db } from '@/db/index';
import { aiExperiences, aiExperienceTools } from '@/db/schema/ai-experience.schema';
import { dataSources } from '@/db/schema/data-sources.schema';
import { demoItems } from '@/db/schema/demo-items.schema';
import { domainKnowledge } from '@/db/schema/domain-knowledge.schema';
import { indexingBatches } from '@/db/schema/indexing-batches.schema';
import { ingestionKeyIndexes, ingestionKeys } from '@/db/schema/ingestion-keys.schema';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { searchExperienceExternalSources, searchExperiences } from '@/db/schema/search-experience.schema';
import { searchIndex } from '@/db/schema/search-index.schema';
import { tools } from '@/db/schema/tools.schema';
import { user } from '@/db/schema/users.schema';
import { AccessDeniedError } from '@/features/access/access-policy';
import type { BuiltInKind } from '@/features/access/built-in';
import type { Permission } from '@/features/access/permissions';
import { can, type UserAccess } from '@/features/access/user-access';
import { deleteAIExperience } from '@/features/ai-experience/ai-experience.service';
import { LIVE_SOURCES } from '@/features/analytics/analytics.types';
import { deleteDataSource } from '@/features/data-source/data-source.service';
import type { Area } from '@/features/feature-switches/areas';
import { formatPreviewEnd, isPreviewExpired } from '@/features/preview-page/preview-link';
import { deleteSearchExperience } from '@/features/search-experience/search-experience.service';
import { findSearchIndexReferences } from '@/features/search-index/search-index.repository';
import { deleteSearchIndex, SearchIndexInUseError } from '@/features/search-index/search-index.service';
import { deleteTool } from '@/features/tools/tools.service';
import { createLogger } from '@/shared/logger/logger';
import { z } from '@/shared/validation/zod';

const logger = createLogger('admin-mcp-demo-cleanup');

const CONFIRM_RECORD = 'DemoCleanup';
const CONFIRM_MINUTES = 10;

type Loaded = { name: string; updatedBy: string | null };
type Label = { one: string; many: string };

type KindSpec = {
  /** What the admin delete route of this kind needs */
  permission: Permission;
  /** The area the admin route of this kind belongs to; none for a kind that is always on */
  area?: Area;
  builtInKind: BuiltInKind;
  label: Label;
  /** The item as it is now, or null when it is gone */
  load: (id: string) => Promise<Loaded | null>;
  /**
   * Why the item is more than the demo's own by now, or null: someone else's work is in it, or it is in use
   * (the row's last editor alone does not show either). `madeBy` is the person the demo was made as.
   */
  notOnlyTheDemos?: (id: string, madeBy: string) => Promise<string | null>;
  /**
   * What still uses the item after this clean-up, in a sentence, or null. `removing` holds "kind:id" of what goes
   * with it; `demo` holds every item of this demo, so a user that is a kept item of the demo is named as that.
   */
  usedOutside?: (id: string, removing: ReadonlySet<string>, demo: ReadonlySet<string>) => Promise<string | null>;
  remove: (id: string, userId: string) => Promise<unknown>;
};

const keyOf = (kind: string, id: string) => `${kind}:${id}`;
const count = (n: number, label: Label) => `${n} ${n === 1 ? label.one : label.many}`;
const sentence = (parts: string[]) => parts.join(' and ');

const EXPERIENCE: Label = { one: 'search experience', many: 'search experiences' };
const DATA_SOURCE: Label = { one: 'data source', many: 'data sources' };
const CHAT: Label = { one: 'chat experience', many: 'chat experiences' };
const TOOL: Label = { one: 'tool', many: 'tools' };

const KINDS: Record<DemoKind, KindSpec> = {
  'ai-experience': {
    permission: 'ai-experiences:edit',
    area: 'chat',
    builtInKind: 'ai-experience',
    label: CHAT,
    async load(id) {
      const [row] = await db.select({ name: aiExperiences.name, updatedBy: aiExperiences.updatedBy }).from(aiExperiences).where(eq(aiExperiences.id, id)).limit(1);
      return row ?? null;
    },
    // A chat experience set up for a website may be on a live page: its embed code is handed out by share_experience
    async notOnlyTheDemos(id) {
      const [row] = await db.select({ accessConfig: aiExperiences.accessConfig, previewToken: aiExperiences.previewToken, previewExpiresAt: aiExperiences.previewExpiresAt }).from(aiExperiences).where(eq(aiExperiences.id, id)).limit(1);
      if ((row?.accessConfig?.allowedOrigins ?? []).length > 0) return `It is set up for a website (it has allowed origins), so it may be on a live page. ${LEAVE_IT}`;
      return row ? previewLinkInUse(row) : null;
    },
    remove: deleteAIExperience,
  },
  tool: {
    permission: 'tools:edit',
    area: 'chat',
    builtInKind: 'tool',
    label: TOOL,
    async load(id) {
      const [row] = await db.select({ name: tools.name, updatedBy: tools.updatedBy }).from(tools).where(eq(tools.id, id)).limit(1);
      return row ?? null;
    },
    // A tool a chat experience outside the demo uses stays (deleting it is refused while it is in use), and so does its data source
    async usedOutside(id, removing, demo) {
      const users = await db.select({ id: aiExperienceTools.aiExperienceId }).from(aiExperienceTools).where(eq(aiExperienceTools.toolId, id));
      return usedBy([{ label: CHAT, keys: users.map((u) => keyOf('ai-experience', u.id)) }], removing, demo);
    },
    remove: deleteTool,
  },
  'search-experience': {
    permission: 'search-experiences:edit',
    area: 'search',
    builtInKind: 'search-experience',
    label: EXPERIENCE,
    async load(id) {
      const [row] = await db.select({ name: searchExperiences.name, updatedBy: searchExperiences.updatedBy }).from(searchExperiences).where(eq(searchExperiences.id, id)).limit(1);
      return row ?? null;
    },
    // An experience that was shared may be on a live page or in an AI app by now: its embed code is handed out by share_experience
    async notOnlyTheDemos(id) {
      const [row] = await db.select({ mcpAccess: searchExperiences.mcpAccess, allowedOrigins: searchExperiences.allowedOrigins, previewToken: searchExperiences.previewToken, previewExpiresAt: searchExperiences.previewExpiresAt }).from(searchExperiences).where(eq(searchExperiences.id, id)).limit(1);
      if (!row) return null;
      if (row.mcpAccess !== 'off') return 'Its AI-app link is on, so AI apps may be searching it. Turn the link off (share_experience with aiAppLink false) and clean up again, or remove it in Interakt.';
      if ((row.allowedOrigins ?? []).length > 0) return 'It is set up for a website (it has allowed origins), so it may be on a live page. Remove it in Interakt if it should go.';
      const preview = previewLinkInUse(row);
      if (preview) return preview;
      return hasRealSearches(id);
    },
    remove: deleteSearchExperience,
  },
  'data-source': {
    permission: 'data-sources:edit',
    builtInKind: 'data-source',
    label: DATA_SOURCE,
    async load(id) {
      const [row] = await db.select({ name: dataSources.name, updatedBy: dataSources.updatedBy }).from(dataSources).where(eq(dataSources.id, id)).limit(1);
      return row ?? null;
    },
    async usedOutside(id, removing, demo) {
      const [experiences, usedByTools] = await Promise.all([
        db.select({ id: searchExperienceExternalSources.searchExperienceId }).from(searchExperienceExternalSources).where(eq(searchExperienceExternalSources.dataSourceId, id)),
        db.select({ id: tools.id }).from(tools).where(eq(tools.dataSourceId, id)),
      ]);
      return usedBy([
        { label: EXPERIENCE, keys: experiences.map((e) => keyOf('search-experience', e.id)) },
        { label: TOOL, keys: usedByTools.map((t) => keyOf('tool', t.id)) },
      ], removing, demo);
    },
    remove: deleteDataSource,
  },
  'search-index': {
    permission: 'search-indexes:edit',
    area: 'managed-indexes',
    builtInKind: 'search-index',
    label: { one: 'search index', many: 'search indexes' },
    async load(id) {
      const [row] = await db.select({ name: searchIndex.displayName, updatedBy: searchIndex.updatedBy }).from(searchIndex).where(eq(searchIndex.id, id)).limit(1);
      return row ?? null;
    },
    notOnlyTheDemos: othersWorkInIndex,
    async usedOutside(id, removing, demo) {
      const references = await findSearchIndexReferences(id);
      return usedBy([
        { label: EXPERIENCE, keys: references.filter((r) => r.type === 'search_experience').map((r) => keyOf('search-experience', r.id)) },
        { label: DATA_SOURCE, keys: references.filter((r) => r.type !== 'search_experience').map((r) => keyOf('data-source', r.id)) },
      ], removing, demo);
    },
    remove: deleteSearchIndex,
  },
};

/** The order things are removed in: what uses another thing goes before it (an experience, then its tools, then the data source and the index they use) */
const REMOVAL_ORDER = ['ai-experience', 'search-experience', 'tool', 'data-source', 'search-index'] as const satisfies readonly DemoKind[];

/**
 * "Still used by 1 search experience and 2 tools that are not part of this demo. ..." for users outside the demo,
 * "Still used by 1 search experience of this demo that is kept. ..." for a kept item of the demo itself, or null
 * when everything that uses the item goes with it.
 */
function usedBy(users: Array<{ label: Label; keys: string[] }>, removing: ReadonlySet<string>, demo: ReadonlySet<string>): string | null {
  const staying = users.map(({ label, keys }) => ({ label, keys: keys.filter((k) => !removing.has(k)) }));
  const phrase = (ofDemo: boolean) => {
    const parts = staying.map(({ label, keys }) => ({ label, n: keys.filter((k) => demo.has(k) === ofDemo).length })).filter(({ n }) => n > 0);
    return parts.length === 0 ? null : { words: sentence(parts.map(({ label, n }) => count(n, label))), one: parts.length === 1 && parts[0]!.n === 1 };
  };
  const outside = phrase(false);
  const kept = phrase(true);
  if (!outside && !kept) return null;
  return [
    outside && `Still used by ${outside.words} that ${outside.one ? 'is' : 'are'} not part of this demo. Remove that first, or keep this.`,
    kept && `Still used by ${kept.words} of this demo that ${kept.one ? 'is' : 'are'} kept (see ${kept.one ? 'its' : 'their'} reason). This can go once ${kept.one ? 'that is' : 'those are'} removed.`,
  ].filter(Boolean).join(' ');
}

const LEAVE_IT = 'Remove it in Interakt if it should go.';

/** Why an item stays while its hosted preview page link works (a link that ran out does not keep it), or null */
function previewLinkInUse(row: { previewToken: string | null; previewExpiresAt: Date | null }): string | null {
  if (!row.previewToken || isPreviewExpired(row.previewExpiresAt)) return null;
  return `Its preview page link is in use until ${formatPreviewEnd(row.previewExpiresAt!)}, so someone may be using it. Turn the preview page off (share_experience with previewLink false) and clean up again, or remove it in Interakt.`;
}

/**
 * Whose work besides the demo's is in an index: documents someone else or an ingestion key loaded, an ingestion key
 * that can still write to it, domain knowledge someone else added or changed. The index's own last editor
 * (refusalFor) shows none of these.
 */
async function othersWorkInIndex(id: string, madeBy: string): Promise<string | null> {
  const [loads, keys, knowledge] = await Promise.all([
    db.select({ n: sql<number>`count(*)::int` }).from(indexingBatches)
      .where(and(eq(indexingBatches.searchIndexId, id), sql`${indexingBatches.createdBy} is distinct from ${madeBy}`)),
    db.select({ n: sql<number>`count(*)::int` }).from(ingestionKeyIndexes).innerJoin(ingestionKeys, eq(ingestionKeys.id, ingestionKeyIndexes.ingestionKeyId))
      .where(and(eq(ingestionKeyIndexes.searchIndexId, id), isNull(ingestionKeys.revokedAt))),
    db.select({ n: sql<number>`count(*)::int` }).from(domainKnowledge)
      .where(and(eq(domainKnowledge.searchIndexId, id), sql`(${domainKnowledge.createdBy} is distinct from ${madeBy} or (${domainKnowledge.updatedBy} is not null and ${domainKnowledge.updatedBy} <> ${madeBy}))`)),
  ]);
  if ((loads[0]?.n ?? 0) > 0) return `Documents were loaded into it by someone else or with an ingestion key since this demo made it. ${LEAVE_IT}`;
  if ((keys[0]?.n ?? 0) > 0) return `An ingestion key can load documents into it, so something else may depend on it. ${LEAVE_IT}`;
  if ((knowledge[0]?.n ?? 0) > 0) return `Someone else added or changed its domain knowledge since this demo made it. ${LEAVE_IT}`;
  return null;
}

/** Whether a search experience has had searches that were not tests (a website or an AI app using it), in words, or null */
async function hasRealSearches(id: string): Promise<string | null> {
  try {
    const { analyticsDB } = await import('@/db/index');
    // No analytics database: nothing is recorded, so there is nothing to go by
    if (!analyticsDB) return null;
    const { searchEvents } = await import('@/db/analytics-schema');
    const [row] = await analyticsDB.select({ id: searchEvents.id }).from(searchEvents)
      .where(and(eq(searchEvents.experienceId, id), inArray(searchEvents.source, [...LIVE_SOURCES]))).limit(1);
    return row ? `It has had real searches (not tests), so it may be on a live page. ${LEAVE_IT}` : null;
  } catch (error) {
    logger.error('Checking a demo search experience for real searches failed', error instanceof Error ? error : new Error(String(error)), { experienceId: id });
    return 'Whether it has had real searches could not be checked just now, so it is kept. Try again shortly.';
  }
}

// ── The plan ─────────────────────────────────────────────────────────────────

type Item = { kind: DemoKind; id: string; name: string };
type Kept = Item & { reason: string };
type Plan = { remove: Item[]; keep: Kept[]; stale: Array<{ kind: DemoKind; id: string }>; fingerprint: string };
type Tag = { kind: string; itemId: string; userId: string };

const demoKeys = (tags: Tag[]): ReadonlySet<string> => new Set(tags.map((t) => keyOf(t.kind, t.itemId)));

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** Why this person may not remove an item the demo made, or null when they may (role, area, built-in rule, changed by someone else) */
async function refusalFor(access: UserAccess, spec: KindSpec, id: string, loaded: Loaded, madeBy: string): Promise<string | null> {
  if (!can(access, spec.permission)) return `Your role cannot delete ${spec.label.many}. Ask someone whose role can, or an Admin.`;
  if (spec.area) {
    try {
      await requireArea(spec.area);
    } catch (error) {
      if (error instanceof ToolRefusal) return error.message;
      throw error;
    }
  }
  try {
    await requireChangeable(access, id, spec.builtInKind);
  } catch (error) {
    if (error instanceof AccessDeniedError) return `${error.message} It is kept.`;
    throw error;
  }
  if (loaded.updatedBy && loaded.updatedBy !== madeBy) return 'Changed by someone else since this demo made it. Remove it in Interakt if it should go.';
  return null;
}

/** What a clean-up of these tagged items would do now: what goes, what stays and why, which tags point at items that are gone */
async function planCleanup(access: UserAccess, demo: string, owner: string, tags: Tag[]): Promise<Plan> {
  const remove: Item[] = [];
  const keep: Kept[] = [];
  const stale: Plan['stale'] = [];
  const removing = new Set<string>();
  const inDemo = demoKeys(tags);
  for (const kind of REMOVAL_ORDER) {
    const spec = KINDS[kind];
    for (const tag of tags.filter((t) => t.kind === kind)) {
      const loaded = await spec.load(tag.itemId);
      if (!loaded) {
        stale.push({ kind, id: tag.itemId });
        continue;
      }
      const item = { kind, id: tag.itemId, name: loaded.name };
      const reason = (await refusalFor(access, spec, tag.itemId, loaded, tag.userId))
        ?? (await spec.notOnlyTheDemos?.(tag.itemId, tag.userId))
        ?? (await spec.usedOutside?.(tag.itemId, removing, inDemo))
        ?? null;
      if (reason) {
        keep.push({ ...item, reason });
      } else {
        remove.push(item);
        removing.add(keyOf(kind, tag.itemId));
      }
    }
  }
  const ids = (list: Array<{ kind: string; id: string }>) => list.map((i) => keyOf(i.kind, i.id)).sort().join(',');
  return { remove, keep, stale, fingerprint: sha(`${demo}|${owner}|remove:${ids(remove)}|keep:${ids(keep)}|stale:${ids(stale)}`) };
}

// ── The confirm record ───────────────────────────────────────────────────────

async function saveConfirm(grantId: string, code: string, fingerprint: string): Promise<void> {
  const payload = { codeHash: sha(code), fingerprint };
  const expiresAt = new Date(Date.now() + CONFIRM_MINUTES * 60_000);
  await db.insert(oauthRecords)
    .values({ kind: CONFIRM_RECORD, id: grantId, grantId, payload, expiresAt })
    .onConflictDoUpdate({ target: [oauthRecords.kind, oauthRecords.id], set: { payload, grantId, expiresAt, createdAt: new Date() } });
}

/** Takes the connection's live confirm record: one statement, so a code works once even when two calls use it at the same moment */
async function takeConfirm(grantId: string): Promise<{ codeHash: string; fingerprint: string } | null> {
  const [row] = await db.delete(oauthRecords)
    .where(and(eq(oauthRecords.kind, CONFIRM_RECORD), eq(oauthRecords.id, grantId), sql`${oauthRecords.expiresAt} > now()`))
    .returning({ payload: oauthRecords.payload });
  return row ? { codeHash: String(row.payload.codeHash), fingerprint: String(row.payload.fingerprint) } : null;
}

const NOT_VALID = 'That confirmation is no longer valid for this list (it expired, was already used, or the demo changed). Nothing was removed. Call clean_up_demo without confirm to show the person the list again and ask them to confirm.';

// ── The tool ─────────────────────────────────────────────────────────────────

/** An AI app often sends "" for an input it leaves out: read as left out, not as a value */
const blankAsLeftOut = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), schema);

const cleanUpSchema = z.object({
  demo: z.string().min(1).max(200).describe('The demo label the items were made under (the `demo` you passed when making them, or the name of the first item)'),
  confirm: blankAsLeftOut(z.string().max(20).optional()).describe('The confirm value the first call returned, passed back once the person has confirmed. Leave out to see what would be removed'),
  owner: blankAsLeftOut(z.string().max(200).optional()).describe('Admin only: the email of the person whose demo of this name to clean up, instead of your own'),
});

const describeItem = ({ kind, name }: Item) => ({ kind: KINDS[kind].label.one, name });

/** Removes the tags of items that are gone; returns how many went. A tag that cannot be removed is logged: the hourly sweep takes it later. */
async function clearTags(items: Array<{ kind: DemoKind; id: string }>): Promise<number> {
  let cleared = 0;
  for (const { kind, id } of items) {
    try {
      await untagDemo(kind, id);
      cleared++;
    } catch (error) {
      logger.error('Removing a demo tag failed', error instanceof Error ? error : new Error(String(error)), { kind, itemId: id });
    }
  }
  return cleared;
}

/** "(1 search experience, 1 data source)" for what was removed, in removal order; empty when nothing was */
function breakdown(removed: Item[]): string {
  const parts = REMOVAL_ORDER.map((kind) => [kind, removed.filter((i) => i.kind === kind).length] as const).filter(([, n]) => n > 0).map(([kind, n]) => count(n, KINDS[kind].label));
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/** The id of the person with this email, or a refusal */
async function ownerOf(email: string): Promise<{ id: string; email: string }> {
  const rows = await db.select({ id: user.id, email: user.email }).from(user).where(sql`lower(${user.email}) = ${email.trim().toLowerCase()}`).limit(2);
  if (rows.length === 0) throw new ToolRefusal('No person with that email was found. Check the address.');
  // Emails that differ only in capitals: an exact match is that person, otherwise it cannot be told who is meant
  const exact = rows.find((r) => r.email === email.trim());
  if (rows.length > 1 && !exact) throw new ToolRefusal('More than one person has that email with different capital letters. Give the email exactly as it is shown on the Users page.');
  return exact ?? rows[0]!;
}

/** Why no demo was found, in words that say what to do next */
async function noDemoMessage(access: UserAccess, demo: string, owner: string): Promise<string> {
  if (owner !== access.userId) return `No demo called "${demo}" was found for that person.`;
  if (access.isAdmin) {
    // How many, not who: the answer goes to the AI app, and other people's emails are not its to hold
    const others = await db.selectDistinct({ userId: demoItems.userId }).from(demoItems).where(eq(demoItems.demoName, demo));
    if (others.length > 0) return `None of your demos is called "${demo}". ${others.length === 1 ? '1 other person has' : `${others.length} other people have`} a demo with that name. Call again with owner set to that person's email.`;
  }
  const names = (await demosOf(access.userId)).map((d) => d.name);
  return `No demo called "${demo}" was found among your demos. ${names.length > 0 ? `Your demos: ${names.join(', ')}.` : 'You have not made any demos.'}`;
}

/** The first call: what would be removed and kept, and the code to remove exactly that */
async function preview(demo: string, plan: Plan, grantId: string): Promise<SetupToolResult> {
  const willKeep = plan.keep.map((k) => ({ ...describeItem(k), reason: k.reason }));
  if (plan.remove.length === 0) {
    // The first call changes nothing, so tags of items that are gone are left to the hourly sweep
    return {
      data: {
        demo,
        nothingToRemove: willKeep.length > 0 ? 'Nothing can be removed; see willKeep for why.' : 'There is nothing to remove for this demo.',
        willKeep,
        ...(plan.stale.length > 0 && { staleRecords: `${count(plan.stale.length, { one: 'leftover record', many: 'leftover records' })} of items that are already gone will be cleared by the hourly job.` }),
      },
      summary: `Looked at a demo clean-up: nothing to remove, kept ${plan.keep.length}`,
      target: { type: 'demo', name: demo },
      record: false,
    };
  }
  const code = showCode(String(randomInt(0, 1_000_000)).padStart(6, '0'));
  await saveConfirm(grantId, code.replace('-', ''), plan.fingerprint);
  return {
    data: {
      demo,
      willRemove: plan.remove.map(describeItem),
      willKeep,
      staleTags: plan.stale.length,
      confirm: code,
      expiresInMinutes: CONFIRM_MINUTES,
      next: 'Show the person this list and ask them to confirm. Only if they agree, call clean_up_demo again with the same demo and this confirm value. Do not ask the person to type anything, and do not call it a code.',
    },
    summary: `Looked at a demo clean-up: ${plan.remove.length} to remove`,
    target: { type: 'demo', name: demo },
    record: false,
  };
}

/** The second call: removes the confirmed list in order, re-checking each item against what was actually removed so far */
async function removeAll(access: UserAccess, demo: string, plan: Plan, inDemo: ReadonlySet<string>, ownerEmail?: string): Promise<SetupToolResult> {
  const removed: Item[] = [];
  const kept: Kept[] = [...plan.keep];
  const gone = new Set<string>();
  let couldNot = 0;
  for (const item of plan.remove) {
    const spec = KINDS[item.kind];
    const keepIt = (reason: string) => kept.push({ ...item, reason });
    try {
      const used = await spec.usedOutside?.(item.id, gone, inDemo);
      if (used) { keepIt(used); continue; }
      await spec.remove(item.id, access.userId);
    } catch (error) {
      if (error instanceof SearchIndexInUseError) {
        keepIt('Now used by something outside this demo. Remove that first, or keep this.');
      } else {
        couldNot++;
        logger.error('Removing a demo item failed', error instanceof Error ? error : new Error(String(error)), { kind: item.kind, itemId: item.id, userId: access.userId });
        keepIt('Could not be removed. Try again.');
      }
      continue;
    }
    gone.add(keyOf(item.kind, item.id));
    removed.push(item);
    await clearTags([item]);
  }
  const staleTagsRemoved = await clearTags(plan.stale);
  // A delete that really failed makes the run a failure, also when other items went: it is not filed as done.
  // Items kept because something now uses them are an answer, not an error.
  const failed = couldNot > 0;
  return {
    data: {
      demo,
      removed: removed.map(describeItem),
      kept: kept.map((k) => ({ ...describeItem(k), reason: k.reason })),
      staleTagsRemoved,
      ...(failed && { incomplete: `${count(couldNot, { one: 'item', many: 'items' })} could not be removed${removed.length > 0 ? '; the rest of the list was' : ''}. Call clean_up_demo again to show the person what is left.` }),
    },
    summary: `Cleaned up a demo${ownerEmail ? ` of ${ownerEmail}` : ''}: removed ${removed.length}${breakdown(removed)}, ${failed ? `could not remove ${couldNot}, ` : ''}kept ${kept.length - couldNot}`,
    target: { type: 'demo', name: demo },
    ...(failed && { outcome: 'failed' as const }),
  };
}

export const cleanUpDemoTool = setupTool({
  name: 'clean_up_demo',
  title: 'Clean up demo',
  destructive: true,
  description:
    'Removes what you made for one demo (the search experience, data source and search index made under the same demo label), in two steps. '
    + 'First call it with just the demo label: it lists what it would remove and what it keeps with the reason, changes nothing, and returns a confirm value valid for 10 minutes. '
    + 'Show the person the list and ask them to confirm; only if they agree, call it again with the same demo and that confirm value (the person never types it). If anything changed in between, nothing is removed. '
    + 'It keeps anything the person\'s role may not delete, anything someone else changed or loaded documents into since the demo made it, a search experience that is in use (its AI-app link is on, its preview page link is in use, it has allowed origins, or it has had real searches), and any index or data source that something else still uses. '
    + 'It cleans up only your own demos; an Admin can pass owner (a person\'s email) for that person\'s demo of that name.',
  inputSchema: cleanUpSchema,
  async run(input, { access, grantId }) {
    // Taken first, whatever was typed and whatever is refused below: a refused try always uses the confirmation up, as the refusal says
    const record = input.confirm === undefined ? null : await takeConfirm(grantId);
    requireAnyOf(access, ...Object.values(KINDS).map((k) => k.permission));
    if (input.owner !== undefined && !access.isAdmin) throw new ToolRefusal('Only an Admin can clean up someone else\'s demo.');
    const other = input.owner === undefined ? undefined : await ownerOf(input.owner);
    const owner = other?.id ?? access.userId;
    const tags = await db.select({ kind: demoItems.kind, itemId: demoItems.itemId, userId: demoItems.userId }).from(demoItems)
      .where(and(eq(demoItems.demoName, input.demo), inArray(demoItems.kind, Object.keys(KINDS)), eq(demoItems.userId, owner)));
    if (tags.length === 0) throw new ToolRefusal(await noDemoMessage(access, input.demo, owner));

    if (input.confirm === undefined) return preview(input.demo, await planCleanup(access, input.demo, owner, tags), grantId);

    const typed = readCode(input.confirm);
    if (!typed || !record) throw new ToolRefusal(NOT_VALID);
    const plan = await planCleanup(access, input.demo, owner, tags);
    if (record.codeHash !== sha(typed) || record.fingerprint !== plan.fingerprint) throw new ToolRefusal(NOT_VALID);
    return removeAll(access, input.demo, plan, demoKeys(tags), other && other.id !== access.userId ? other.email : undefined);
  },
});
