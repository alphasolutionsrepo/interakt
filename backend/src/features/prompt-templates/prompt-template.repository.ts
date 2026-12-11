// src/features/prompt-templates/prompt-template.repository.ts

/**
 * Prompt Template Repository — database queries
 */

import { eq, and, desc, max } from 'drizzle-orm';

import { db } from '@/db/index';
import { promptTemplates, aiExperiencePromptOverrides } from '@/db/schema/prompt-templates.schema';
import type { NewPromptTemplate } from '@/db/schema/prompt-templates.schema';
import { PG_FOREIGN_KEY_VIOLATION, PG_UNIQUE_VIOLATION, pgCode, pgConstraint } from '@/shared/db/pg-error';
import { NotFoundError } from '@/shared/errors/app-error';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('prompt-template-repository');

// ============================================================================
// READ
// ============================================================================

export async function getById(id: string) {
  return db.query.promptTemplates.findFirst({
    where: eq(promptTemplates.id, id),
  });
}

export async function getSystemDefault(step: string) {
  return db.query.promptTemplates.findFirst({
    where: and(
      eq(promptTemplates.step, step as any),
      eq(promptTemplates.isSystemDefault, true),
      eq(promptTemplates.status, 'active'),
    ),
  });
}

export async function listByStep(step: string) {
  return db
    .select()
    .from(promptTemplates)
    .where(eq(promptTemplates.step, step as any))
    .orderBy(desc(promptTemplates.version));
}

export async function listAll() {
  return db
    .select()
    .from(promptTemplates)
    .orderBy(desc(promptTemplates.createdAt));
}

/** The minimum a row needs for lineage assembly — kept structural so the logic is testable. */
export interface LineageNode {
  id: string;
  parentId: string | null;
  version: number;
}

/**
 * Every version in the same lineage as `id`, newest first.
 *
 * Version history used to be built by walking *up* the parent chain from whichever version you
 * opened, which meant the history depended on where you stood: from v4 you saw all four, but
 * from v3 you saw three and v4 did not exist. Parent pointers run child→parent, so an ancestor
 * can never reach its descendants that way — and an old version is exactly where you stand when
 * you want to move forward, which is the case that hid the option.
 *
 * So it climbs to the root, then collects everything below it. Children are walked rather than
 * assuming one line, because two versions can share a parent when one is created from a
 * rolled-back state. Rows for the same step that belong to a different lineage are excluded:
 * they are separate templates, not versions of this one.
 */
export function collectLineage<T extends LineageNode>(rows: T[], id: string): T[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const start = byId.get(id);
  if (!start) return [];

  // Climb to the root. `seen` guards a parent cycle, which the schema does not prevent and
  // which would otherwise hang the request rather than return a short history.
  let root = start;
  const seen = new Set<string>([root.id]);
  while (root.parentId) {
    const parent = byId.get(root.parentId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    root = parent;
  }

  const childrenOf = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.parentId) continue;
    const list = childrenOf.get(row.parentId);
    if (list) list.push(row);
    else childrenOf.set(row.parentId, [row]);
  }

  const lineage: T[] = [];
  const collected = new Set<string>();
  const frontier = [root];
  while (frontier.length > 0) {
    const row = frontier.pop()!;
    if (collected.has(row.id)) continue;
    collected.add(row.id);
    lineage.push(row);
    frontier.push(...(childrenOf.get(row.id) ?? []));
  }

  return lineage.sort((a, b) => b.version - a.version);
}

export async function getVersionHistory(id: string) {
  const target = await db.query.promptTemplates.findFirst({
    where: eq(promptTemplates.id, id),
  });
  if (!target) return [];

  // Every version of a step lives in this table, so one read covers the whole lineage and the
  // walk happens in memory. The alternative — a query per ancestor and per child — was a
  // round trip per version to reassemble something already fetchable in one.
  const siblings = await db
    .select()
    .from(promptTemplates)
    .where(eq(promptTemplates.step, target.step));

  return collectLineage(siblings, id);
}

// ============================================================================
// WRITE
// ============================================================================

/** The transaction handle drizzle passes to a transaction callback. */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Insert a row numbered one above the step's highest version, in the caller's transaction. */
async function insertNumbered(
  tx: Tx,
  data: Omit<NewPromptTemplate, 'version' | 'isSystemDefault'>,
  isSystemDefault: boolean,
) {
  const [{ top }] = await tx
    .select({ top: max(promptTemplates.version) })
    .from(promptTemplates)
    .where(eq(promptTemplates.step, data.step));
  const [created] = await tx
    .insert(promptTemplates)
    .values({ ...data, version: (top ?? 0) + 1, isSystemDefault })
    .returning();
  return created;
}

/**
 * A step's first default, numbered after any rows it already has. No retry, unlike
 * createNextVersion: when two app copies seed at once the loser must fail (the database
 * refuses the duplicate version or second default) and stop, not add a second row.
 */
export async function insertFirstDefault(data: Omit<NewPromptTemplate, 'version' | 'isSystemDefault'>) {
  const row = await db.transaction(async (tx) => {
    return insertNumbered(tx, data, true);
  });
  logger.info('Prompt template created', { id: row.id, step: row.step, version: row.version });
  return row;
}

/** Whether the error is the database refusing a duplicate (step, version) or second default. */
export function isDuplicateError(error: unknown): boolean {
  return pgCode(error) === PG_UNIQUE_VIOLATION;
}

/**
 * Make one version the step's default, in the caller's transaction: the old default is cleared
 * and the new one set together, so the step never has none or two. Records who did it.
 * Only an active version of that step can be promoted.
 */
async function promote(tx: Tx, id: string, step: string, promotedBy?: string) {
  await tx
    .update(promptTemplates)
    .set({ isSystemDefault: false, updatedAt: new Date() })
    .where(and(eq(promptTemplates.step, step as any), eq(promptTemplates.isSystemDefault, true)));

  const now = new Date();
  const [row] = await tx
    .update(promptTemplates)
    .set({ isSystemDefault: true, promotedBy: promotedBy ?? null, promotedAt: promotedBy ? now : null, updatedAt: now })
    .where(and(
      eq(promptTemplates.id, id),
      eq(promptTemplates.step, step as any),
      eq(promptTemplates.status, 'active'),
    ))
    .returning();
  // Throwing rolls the transaction back, so the old default is kept
  if (!row) throw new NotFoundError('That version is not an active version of this step.');
  return row;
}

/**
 * Make a version the step's default. `onlyIfDefaultIs` makes it conditional, as in
 * createNextVersion: the default row is locked and the change is made only while the default is
 * still that version (null: while the step has none). Returns null when the condition no longer holds.
 */
export async function setSystemDefault(id: string, step: string, promotedBy?: string, options: { onlyIfDefaultIs?: string | null } = {}) {
  const row = await retryOnDuplicate(() => db.transaction(async (tx) => {
    if (options.onlyIfDefaultIs !== undefined && !(await defaultStillIs(tx, step, options.onlyIfDefaultIs))) return null;
    return promote(tx, id, step, promotedBy);
  }));
  return row;
}

/** Locks the step's default row (until the transaction ends) and says whether it is still `expectedId`; null expects none */
async function defaultStillIs(tx: Tx, step: string, expectedId: string | null) {
  const [current] = await tx
    .select({ id: promptTemplates.id })
    .from(promptTemplates)
    .where(and(eq(promptTemplates.step, step as any), eq(promptTemplates.isSystemDefault, true)))
    .for('update');
  return (current?.id ?? null) === expectedId;
}

/** Tries a few times when two writers collide on the unique indexes; the next try sees the other's row. */
export async function retryOnDuplicate<T>(write: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (!isDuplicateError(error) || attempt >= attempts) throw error;
    }
  }
}

/**
 * Save a new version of a step, numbered one above the step's highest (not one above its
 * parent: after a rollback the parent is not the latest). Optionally make it the default in the
 * same transaction, so a failure leaves neither.
 *
 * `onlyIfDefaultIs` makes it conditional: the step's default row is locked and the version is
 * saved only while it is still that row. The seeder uses it so two app copies upgrading at once
 * make one version, not two. Returns null when the condition no longer holds.
 */
export async function createNextVersion(
  data: Omit<NewPromptTemplate, 'version' | 'isSystemDefault'>,
  options: { promote?: { by?: string }; onlyIfDefaultIs?: string } = {},
) {
  const row = await retryOnDuplicate(() => db.transaction(async (tx) => {
    if (options.onlyIfDefaultIs && !(await defaultStillIs(tx, data.step, options.onlyIfDefaultIs))) return null;

    const created = await insertNumbered(tx, data, false);

    return options.promote ? promote(tx, created.id, created.step, options.promote.by) : created;
  }));

  return row;
}

/** The step's newest version with exactly this text, or undefined */
export async function latestWithContent(step: string, content: string, executor: Pick<typeof db, 'select'> = db) {
  const [row] = await executor
    .select()
    .from(promptTemplates)
    .where(and(eq(promptTemplates.step, step as any), eq(promptTemplates.content, content)))
    .orderBy(desc(promptTemplates.version))
    .limit(1);
  return row;
}

/**
 * The step's version with exactly this text, saving it as a new version (not live) when the
 * step has none. For newer shipped text on a step whose default a person chose: it is kept
 * ready to make live, once, however often the app starts. The step's default row is locked
 * first, so app copies starting together save it once.
 */
export async function saveVersionWithContent(data: Omit<NewPromptTemplate, 'version' | 'isSystemDefault'>) {
  return retryOnDuplicate(() => db.transaction(async (tx) => {
    await tx
      .select({ id: promptTemplates.id })
      .from(promptTemplates)
      .where(and(eq(promptTemplates.step, data.step), eq(promptTemplates.isSystemDefault, true)))
      .for('update');
    const existing = await latestWithContent(data.step, data.content, tx);
    if (existing) return { row: existing, created: false };
    return { row: await insertNumbered(tx, data, false), created: true };
  }));
}

/**
 * Overwrite a seeded system-default template's content in place.
 *
 * Used only by seedSystemDefaults to bring an untouched v1 seed row back in line
 * with the code-defined default. User-authored versions are separate rows and are
 * never rewritten — see the guard in seedSystemDefaults.
 */
export async function updateContent(
  id: string,
  data: { label?: string | null; content: string; metadata: NewPromptTemplate['metadata'] },
) {
  const [row] = await db
    .update(promptTemplates)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(promptTemplates.id, id))
    .returning();

  if (!row) {
    throw new Error(`Prompt template not found: ${id}`);
  }
  logger.info('Prompt template content updated', { id: row.id, step: row.step });
  return row;
}

export async function updateStatus(id: string, status: 'draft' | 'active' | 'archived') {
  const [row] = await db
    .update(promptTemplates)
    .set({ status, updatedAt: new Date() })
    .where(eq(promptTemplates.id, id))
    .returning();
  return row;
}

/**
 * Rename a template without versioning it.
 *
 * The label is not part of the versioned artifact — only `content` is — so correcting one
 * must not mint a version. Used by the seeder when a shipped default's label changes but
 * its content has not.
 */
export async function updateLabel(id: string, label: string) {
  const [row] = await db
    .update(promptTemplates)
    .set({ label, updatedAt: new Date() })
    .where(eq(promptTemplates.id, id))
    .returning();
  return row;
}

// ============================================================================
// EXPERIENCE OVERRIDES
// ============================================================================

export async function getExperienceOverrides(experienceId: string) {
  return db
    .select()
    .from(aiExperiencePromptOverrides)
    .where(eq(aiExperiencePromptOverrides.aiExperienceId, experienceId));
}

export async function getExperienceOverride(experienceId: string, step: string) {
  return db.query.aiExperiencePromptOverrides.findFirst({
    where: and(
      eq(aiExperiencePromptOverrides.aiExperienceId, experienceId),
      eq(aiExperiencePromptOverrides.step, step as any),
    ),
    with: { template: true },
  });
}

/**
 * Point an experience's step at a template: one upsert, so there is never a moment with no
 * override or two. The first person to set it stays as created_by; updated_by is the latest.
 */
export async function setExperienceOverride(
  experienceId: string,
  step: string,
  templateId: string,
  setBy?: string,
) {
  try {
    const [row] = await db
      .insert(aiExperiencePromptOverrides)
      .values({ aiExperienceId: experienceId, step: step as any, templateId, createdBy: setBy, updatedBy: setBy })
      .onConflictDoUpdate({
        target: [aiExperiencePromptOverrides.aiExperienceId, aiExperiencePromptOverrides.step],
        set: { templateId, updatedBy: setBy ?? null, updatedAt: new Date() },
      })
      .returning();

    logger.info('Experience prompt override set', { experienceId, step, templateId });
    return row;
  } catch (error) {
    // The experience (or the template, deleted since it was read) is gone
    if (pgCode(error) === PG_FOREIGN_KEY_VIOLATION) {
      const constraint = pgConstraint(error) ?? '';
      throw new NotFoundError(constraint.includes('template_id') ? 'Template not found' : 'Experience not found');
    }
    throw error;
  }
}

export async function removeExperienceOverride(experienceId: string, step: string) {
  await db
    .delete(aiExperiencePromptOverrides)
    .where(and(
      eq(aiExperiencePromptOverrides.aiExperienceId, experienceId),
      eq(aiExperiencePromptOverrides.step, step as any),
    ));

  logger.info('Experience prompt override removed', { experienceId, step });
}
