// src/features/prompt-templates/prompt-template.service.ts

/**
 * Prompt Template Service — business logic layer
 *
 * Handles template CRUD, versioning, seeding, and cache management.
 */

import { contentProblems, liveCheck } from './prompt-template.content-check';
import { SYSTEM_DEFAULT_TEMPLATES } from './prompt-template.defaults';
import { isOperatorChosen } from './prompt-template.operator-chosen';
import * as repo from './prompt-template.repository';
import { invalidateTemplateCache, invalidateTemplateCacheForStep } from './prompt-template.resolver';
import { isSearchPromptStep, type PromptTemplateStep } from './prompt-template.types';

import { AccessDeniedError } from '@/features/access/access-policy';
import { PROMPT_DEFAULT_REFUSAL } from '@/features/access/permissions';
import { ConflictError, NotFoundError, ValidationError } from '@/shared/errors/app-error';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('prompt-template-service');

/** A save that still collided after its retries (others saving at the same moment) is a 409, not a 500. */
async function saveOrConflict<T>(save: () => Promise<T>): Promise<T> {
  try {
    return await save();
  } catch (error) {
    if (repo.isDuplicateError(error)) throw new ConflictError('Someone else saved a version of this prompt at the same moment. Please try again.');
    throw error;
  }
}

/** Said when the live version changed between looking at a change and making it */
export const LIVE_CHANGED_MEANWHILE = 'Another version of this prompt was made live after you looked. Look at the prompt again before making a version live.';

/** New text must pass every check before it is saved. */
function assertContentOk(step: string, content: string) {
  const problems = contentProblems(step, content);
  if (problems.length > 0) throw new ValidationError(problems.join(' '));
}

/**
 * An existing version made live is refused only for what would break the step. Text stored
 * before the checks existed may name variables the step no longer fills; those render empty,
 * so they come back as warnings.
 */
function assertLiveOk(step: string, content: string, context: Record<string, unknown>): string[] {
  const { problems, warnings } = liveCheck(step, content);
  if (problems.length > 0) throw new ValidationError(problems.join(' '));
  if (warnings.length > 0) logger.warn('Version made live uses variables the step does not fill', { step, ...context, warnings });
  return warnings;
}

// ============================================================================
// READ
// ============================================================================

export async function getTemplateById(id: string) {
  return repo.getById(id);
}

export async function getSystemDefault(step: PromptTemplateStep) {
  return repo.getSystemDefault(step);
}

export async function listTemplates() {
  return repo.listAll();
}

export async function listTemplatesByStep(step: PromptTemplateStep) {
  return repo.listByStep(step);
}

export async function getVersionHistory(id: string) {
  return repo.getVersionHistory(id);
}

/** Get the current active template for each step (system defaults). */
export async function getSystemDefaults() {
  const defaults: Record<string, Awaited<ReturnType<typeof repo.getSystemDefault>>> = {};

  for (const { step } of SYSTEM_DEFAULT_TEMPLATES) {
    defaults[step] = await repo.getSystemDefault(step);
  }

  return defaults;
}

// ============================================================================
// WRITE — CREATE NEW VERSION
// ============================================================================

/**
 * Create a new version of a template.
 * The parent version remains unchanged (immutable). The new version is for the same step,
 * numbered after the step's highest, and carries the parent's metadata: what a step provides
 * is the shipped default's to say, not the request's.
 *
 * `makeDefault` saves and promotes in one transaction, so there is never a saved version the
 * person believes is live but is not. Only an Admin may do that (`isAdmin`, from the route).
 */
export async function createVersion(input: {
  parentId: string;
  content: string;
  label?: string;
  createdBy?: string;
  makeDefault?: boolean;
  isAdmin?: boolean;
}) {
  if (input.makeDefault && !input.isAdmin) throw new AccessDeniedError(PROMPT_DEFAULT_REFUSAL);

  const parent = await repo.getById(input.parentId);
  if (!parent) throw new NotFoundError('Parent template not found');
  if (parent.status !== 'active') throw new ValidationError('That version is not an active version of this step.');

  assertContentOk(parent.step, input.content);

  const newVersion = (await saveOrConflict(() => repo.createNextVersion(
    {
      step: parent.step,
      parentId: parent.id,
      label: input.label ?? null,
      content: input.content,
      metadata: parent.metadata,
      status: 'active',
      createdBy: input.createdBy,
    },
    input.makeDefault ? { promote: { by: input.createdBy } } : {},
  )))!;
  if (input.makeDefault) invalidateTemplateCacheForStep(newVersion.step as PromptTemplateStep);

  logger.info('New template version created', {
    id: newVersion.id,
    step: newVersion.step,
    version: newVersion.version,
    parentId: parent.id,
    madeDefault: input.makeDefault ?? false,
    createdBy: input.createdBy,
  });

  return newVersion;
}

// ============================================================================
// WRITE — ROLLBACK
// ============================================================================

/**
 * Make a version the system default for its step (a rollback, or moving forward to a newer
 * one). Records who did it, so the seeder knows a person chose it and leaves it alone.
 * Only an active version can be made the default.
 */
/**
 * Make a version the step's live version. `onlyIfLiveIs` (null: the step has none) refuses with a
 * ConflictError, changing nothing, when someone made another version live after the caller looked.
 */
export async function rollbackSystemDefault(targetVersionId: string, promotedBy?: string, options: { onlyIfLiveIs?: string | null } = {}) {
  const target = await repo.getById(targetVersionId);
  if (!target) throw new NotFoundError('Target template not found');
  if (target.status !== 'active') throw new ValidationError('Only an active version can be made the default.');
  const warnings = assertLiveOk(target.step, target.content, { versionId: target.id });

  const promoted = await saveOrConflict(() => repo.setSystemDefault(target.id, target.step, promotedBy, { onlyIfDefaultIs: options.onlyIfLiveIs }));
  if (!promoted) throw new ConflictError(LIVE_CHANGED_MEANWHILE);
  invalidateTemplateCacheForStep(target.step as PromptTemplateStep);

  logger.info('System default changed', {
    step: target.step,
    newDefaultId: target.id,
    version: target.version,
    promotedBy,
  });

  return warnings.length > 0 ? { ...promoted, warnings } : promoted;
}

// ============================================================================
// EXPERIENCE OVERRIDES
// ============================================================================

export async function getExperienceOverrides(experienceId: string) {
  return repo.getExperienceOverrides(experienceId);
}

export async function setExperienceOverride(
  experienceId: string,
  step: PromptTemplateStep,
  templateId: string,
  setBy?: string,
) {
  if (isSearchPromptStep(step)) throw new ValidationError('The search steps have one prompt for the whole app, so an experience cannot override them.');
  const template = await repo.getById(templateId);
  if (!template) throw new NotFoundError('Template not found');
  if (template.step !== step) {
    throw new ValidationError(`That template is for ${template.step}, not ${step}.`);
  }
  if (template.status !== 'active') throw new ValidationError('That version is not an active version of this step.');
  const warnings = assertLiveOk(template.step, template.content, { versionId: template.id, experienceId });

  const result = await repo.setExperienceOverride(experienceId, step, templateId, setBy);
  invalidateTemplateCache();
  return warnings.length > 0 ? { ...result, warnings } : result;
}

export async function removeExperienceOverride(experienceId: string, step: PromptTemplateStep) {
  await repo.removeExperienceOverride(experienceId, step);
  invalidateTemplateCache();
}

// ============================================================================
// SEEDING — create system defaults from code definitions
// ============================================================================

/**
 * Seed and upgrade system default prompt templates from the code-defined defaults.
 * Idempotent, and called at application startup.
 *
 * Upgrades matter because shipped defaults change: when the turn planner gained
 * `{{toolWorkflow}}` and `{{personaInstructions}}`, an install that had already
 * seeded v1 would previously have kept it forever, because this function only
 * ever inserted missing rows. The behavior still worked (the planner appends
 * those blocks when a template omits them) but the operator could not reposition
 * them and the editor did not list the new variables.
 *
 * Upgrades follow the immutable-version model rather than editing in place: a new
 * version is created as a child of the current default and promoted, so the
 * previous version survives and `rollbackSystemDefault` can restore it.
 *
 * A default a person chose is never touched: one a person made the default (promotedBy,
 * set by a rollback or "make default") or one a person wrote (createdBy). Seeded rows carry
 * neither. That is what separates "a shipped default nobody has an opinion about" from "a
 * deliberate choice", and only the former is superseded automatically. A rollback to a seeded
 * version therefore sticks across restarts. Newer shipped text for such a step is saved as a
 * version that is not live, once, for an Admin to make live.
 *
 * Safe when several app copies start at once: the database refuses a second row with the same
 * (step, version) or a second default, and that refusal means another copy already did it.
 */
export async function seedSystemDefaults() {
  const counts = { created: 0, upgraded: 0, skipped: 0 };
  const operatorOwned: string[] = [];
  const failed: string[] = [];

  for (const def of SYSTEM_DEFAULT_TEMPLATES) {
    try {
      const outcome = await seedStep(def);
      if (outcome === 'operatorOwned') {
        operatorOwned.push(def.step);
        counts.skipped++;
      } else {
        counts[outcome]++;
      }
    } catch (error) {
      if (repo.isDuplicateError(error)) {
        // Another app copy seeded or upgraded this step first
        counts.skipped++;
      } else {
        // One step failing must not leave the others unseeded; it is reported once all have run
        logger.error('Could not seed the system default prompt template', { step: def.step, error });
        failed.push(def.step);
      }
    }
  }
  const { created, upgraded, skipped } = counts;

  if (created > 0 || upgraded > 0) {
    // Resolved templates are cached; a promoted new version would otherwise keep serving the
    // superseded content for the life of the process.
    invalidateTemplateCache();
    logger.info('Seeded prompt templates', { created, upgraded, skipped });
  } else {
    logger.debug('All prompt templates already current', { skipped });
  }

  if (operatorOwned.length > 0) {
    logger.warn(
      'Newer shipped prompt text exists for steps whose default a person chose: the chosen version stays live, and the new text is saved as a version to make live',
      { steps: operatorOwned },
    );
  }

  if (failed.length > 0) throw new Error(`Could not seed the prompt templates for: ${failed.join(', ')}`);
}

type SeedOutcome = 'created' | 'upgraded' | 'skipped' | 'operatorOwned';

/** Seeds, upgrades or leaves alone one step's system default. Throws on failure; the caller decides what that means. */
async function seedStep(def: (typeof SYSTEM_DEFAULT_TEMPLATES)[number]): Promise<SeedOutcome> {
  const existing = await repo.getSystemDefault(def.step);

  if (!existing) {
    await repo.insertFirstDefault({
      step: def.step as any,
      parentId: null,
      label: def.label,
      content: def.content,
      metadata: def.metadata,
      status: 'active',
    });
    return 'created';
  }

  const operatorChosen = isOperatorChosen(existing);

  // Already current. A label-only difference is corrected in place rather than by
  // versioning: the label is not part of the versioned artifact, and a row whose label
  // disagrees with its own version number misleads anyone choosing between templates.
  if (existing.content === def.content) {
    if (existing.label !== def.label && !operatorChosen) {
      await repo.updateLabel(existing.id, def.label);
      invalidateTemplateCacheForStep(def.step);
      logger.info('Refreshed system default prompt template label', {
        step: def.step,
        version: existing.version,
        label: def.label,
      });
    }
    return 'skipped';
  }

  // A person chose this version: it stays live. The newer shipped text is saved beside it (not
  // live), so an Admin can make it live in one click; the upgrade preflight names the version.
  if (operatorChosen) {
    const { row, created } = await repo.saveVersionWithContent({
      step: def.step as any,
      parentId: existing.id,
      label: def.label,
      content: def.content,
      metadata: def.metadata,
      status: 'active',
    });
    if (!created) return 'skipped'; // saved on an earlier start, or a person already has it
    logger.info('Saved newer shipped prompt text as a version, not live: a person chose the default', {
      step: def.step,
      version: row.version,
      liveVersion: existing.version,
    });
    return 'operatorOwned';
  }

  // Saved and promoted together, and only while the default is still the one read above:
  // an app copy that got there first has already upgraded this step.
  const next = await repo.createNextVersion(
    {
      step: def.step as any,
      parentId: existing.id,
      label: def.label,
      content: def.content,
      metadata: def.metadata,
      status: 'active',
    },
    { promote: {}, onlyIfDefaultIs: existing.id },
  );
  if (!next) return 'skipped';
  invalidateTemplateCacheForStep(def.step);

  logger.info('Upgraded system default prompt template', {
    step: def.step,
    fromVersion: existing.version,
    toVersion: next.version,
    previousVersionId: existing.id,
  });
  return 'upgraded';
}
