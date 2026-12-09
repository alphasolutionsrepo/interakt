// src/features/prompt-templates/prompt-template.resolver.ts

/**
 * Prompt Template Resolver
 *
 * Resolves which template version to use for a given pipeline step + experience.
 * Resolution order:
 *   1. Experience-specific override (ai_experience_prompt_overrides)
 *   2. System default (prompt_templates where isSystemDefault=true)
 *   3. Null (no template found — caller should fall back to hardcoded)
 *
 * Results are cached in memory for a short time (CACHE_TTL_MS).
 */

import { and, eq } from 'drizzle-orm';

import type { PromptTemplateStep, ResolvedTemplate } from './prompt-template.types';

import { db } from '@/db/index';
import { aiExperiencePromptOverrides, promptTemplates } from '@/db/schema/prompt-templates.schema';
import type { PromptTemplate } from '@/db/schema/prompt-templates.schema';
import { CacheManager } from '@/shared/cache/cache-manager';
import { createLogger } from '@/shared/logger/logger';


const logger = createLogger('prompt-template:resolver');

// ============================================================================
// CACHE
// ============================================================================

/**
 * How long a resolved template is kept. A change made on one app copy reaches the others
 * (each has its own cache) within this time; on the copy that made it, at once.
 */
export const CACHE_TTL_MS = 30 * 1000;

/** A cached answer; wrapped so "no template" can be cached too (CacheManager reads null as a miss). */
interface CachedResolution {
  template: ResolvedTemplate | null;
}

// Stored on globalThis: Next.js builds each route as its own bundle, so a module-level cache
// would be a separate copy per route and an invalidation in one would never reach the others.
const CACHE_KEY = '__promptTemplateCache';

function templateCache(): CacheManager {
  const g = globalThis as unknown as Record<string, CacheManager | undefined>;
  g[CACHE_KEY] ??= new CacheManager('prompt-templates', { defaultTTL: CACHE_TTL_MS, maxSize: 500 });
  return g[CACHE_KEY];
}

function cacheKey(step: PromptTemplateStep, experienceId?: string): string {
  return experienceId ? `${step}:${experienceId}` : `${step}:__default__`;
}

/** Clear all cached templates. Call after template updates. */
export function invalidateTemplateCache(): void {
  void templateCache().clear();
  logger.info('Template cache invalidated');
}

/** Clear cached templates for a specific step. */
export function invalidateTemplateCacheForStep(step: PromptTemplateStep): void {
  void templateCache().deleteByPrefix(`${step}:`);
}

// ============================================================================
// RESOLVER
// ============================================================================

/**
 * Resolve the prompt template for a pipeline step.
 *
 * @param step - Which pipeline step needs a prompt
 * @param experienceId - The experience ID (for override lookup)
 * @returns The resolved template, or null if no template exists in DB (or the lookup failed)
 */
export async function resolveTemplate(
  step: PromptTemplateStep,
  experienceId?: string,
): Promise<ResolvedTemplate | null> {
  try {
    // "No template" is cached too, so a missing one is not looked up on every turn. A lookup
    // that throws is not: the next turn tries again instead of keeping the failure for 30 s.
    const { template } = await templateCache().getOrSet<CachedResolution>(
      cacheKey(step, experienceId),
      async () => ({ template: await resolveFromDB(step, experienceId) }),
    );
    return template;
  } catch (error) {
    // The one log of a failed lookup: the caller treats null as "use the shipped text"
    // At error level, with the error: a lookup that fails on every turn (a database outage, a
    // migration not applied) quietly drops each customised prompt
    logger.error(
      'Could not look up the prompt template, using the shipped default',
      error instanceof Error ? error : { error: String(error) },
      { step, experienceId },
    );
    return null;
  }
}

// ============================================================================
// DB LOOKUP
// ============================================================================

async function resolveFromDB(
  step: PromptTemplateStep,
  experienceId?: string,
): Promise<ResolvedTemplate | null> {
  // 1. Check for experience-specific override
  if (experienceId) {
    const override = await db
      .select({
        templateId: aiExperiencePromptOverrides.templateId,
      })
      .from(aiExperiencePromptOverrides)
      .where(
        and(
          eq(aiExperiencePromptOverrides.aiExperienceId, experienceId),
          eq(aiExperiencePromptOverrides.step, step),
        ),
      )
      .limit(1);

    if (override.length > 0) {
      const template = await db
        .select()
        .from(promptTemplates)
        .where(eq(promptTemplates.id, override[0].templateId))
        .limit(1);

      if (template.length > 0) {
        return toResolvedTemplate(template[0] as PromptTemplate, 'override');
      }
    }
  }

  // 2. Fall back to system default
  const systemDefault = await db
    .select()
    .from(promptTemplates)
    .where(
      and(
        eq(promptTemplates.step, step),
        eq(promptTemplates.isSystemDefault, true),
        eq(promptTemplates.status, 'active'),
      ),
    )
    .limit(1);

  if (systemDefault.length > 0) {
    return toResolvedTemplate(systemDefault[0] as PromptTemplate, 'system_default');
  }

  return null;
}

function toResolvedTemplate(
  row: PromptTemplate,
  source: 'override' | 'system_default',
): ResolvedTemplate {
  return {
    id: row.id,
    step: row.step as PromptTemplateStep,
    version: row.version,
    content: row.content,
    metadata: row.metadata,
    isSystemDefault: row.isSystemDefault,
    source,
  };
}
