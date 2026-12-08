// src/features/prompt-templates/prompt-template.step-prompt.ts

/**
 * The system prompt for a chat step: the template an experience's step resolves to (its override,
 * else the system default), rendered with the step's variables.
 *
 * The only fallback is the shipped default text (prompt-template.defaults.ts), rendered the same
 * way. There is no second copy of the prompt in the pipeline to drift from it. The fallback is
 * used when the database has no template or cannot be read, and is logged as a warning: a step
 * running on the shipped text while an operator believes their own is live is worth seeing.
 *
 * Which template answered (id, version, source) is recorded on the active span, so a trace says
 * which prompt produced an answer.
 *
 * Kept free of database imports (the resolver is loaded when first used), so pipeline unit
 * tests that never reach a database can load it.
 */

import type { AIPromptUse } from '@/features/analytics/analytics.types';
import { ATTR } from '@/features/telemetry/attribute-keys';
import { addSpanAttributes } from '@/features/telemetry/tracing-utils';
import { createLogger } from '@/shared/logger/logger';

import { shippedDefaultFor } from './prompt-template.defaults';
import { renderTemplate } from './prompt-template.renderer';
import type { PromptTemplateStep } from './prompt-template.types';

const logger = createLogger('prompt-template:step-prompt');

/** Where a prompt came from. 'inline_fallback' is the shipped default, used with no database template. */
export interface PromptSource {
  templateId: string | null;
  version: number | null;
  source: 'override' | 'system_default' | 'inline_fallback';
}

export interface LoadedStepTemplate {
  content: string;
  source: PromptSource;
}

const FALLBACK_SOURCE: PromptSource = { templateId: null, version: null, source: 'inline_fallback' };

function shippedContent(step: PromptTemplateStep): string {
  const shipped = shippedDefaultFor(step);
  if (!shipped) throw new Error(`No shipped default prompt for step ${step}`);
  return shipped.content;
}

/** The template text for a step, and where it came from. Never throws. */
export async function loadStepTemplate(step: PromptTemplateStep, experienceId?: string): Promise<LoadedStepTemplate> {
  try {
    const { resolveTemplate } = await import('./prompt-template.resolver');
    const template = await resolveTemplate(step, experienceId);
    if (template) {
      return {
        content: template.content,
        source: { templateId: template.id, version: template.version, source: template.source },
      };
    }
    // A failed lookup was already logged (once, as a warning) by the resolver
    logger.debug('No prompt template stored for step, using the shipped default', { step, experienceId });
  } catch (error) {
    logger.warn('Could not load the prompt template, using the shipped default', {
      step,
      experienceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { content: shippedContent(step), source: FALLBACK_SOURCE };
}

/**
 * loadStepTemplate, bounded: when the read has not finished within `ms`, the shipped default is
 * used (source 'inline_fallback', no template id or version) and the read is left to finish on
 * its own (the resolver caches it, so a later call may find it). Never throws.
 */
export async function loadStepTemplateWithin(step: PromptTemplateStep, ms: number): Promise<LoadedStepTemplate> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, ms)); });
  try {
    const loaded = await Promise.race([loadStepTemplate(step), late]);
    if (loaded) return loaded;
    logger.warn('Prompt template read took too long, using the shipped default', { step, ms });
    return { content: shippedContent(step), source: FALLBACK_SOURCE };
  } finally {
    clearTimeout(timer);
  }
}

/** The span attributes that say which template a step's prompt came from. */
export function promptSourceAttributes(step: PromptTemplateStep, source: PromptSource): Record<string, string | number> {
  return {
    [ATTR.PROMPT_STEP]: step,
    [ATTR.PROMPT_TEMPLATE_ID]: source.templateId ?? '',
    [ATTR.PROMPT_TEMPLATE_VERSION]: source.version ?? 0,
    [ATTR.PROMPT_SOURCE]: source.source,
  };
}

/** The prompt's origin as stored on the model call's usage row (see AIServiceOptions.prompts). */
export function promptUse(step: PromptTemplateStep, source: PromptSource): AIPromptUse {
  return { step, templateId: source.templateId, version: source.version, source: source.source };
}

/** Put the prompt's origin on the active span. */
export function recordPromptSource(step: PromptTemplateStep, source: PromptSource): void {
  addSpanAttributes(promptSourceAttributes(step, source));
}

/**
 * Render a loaded template. A template that fails to render falls back to the shipped default
 * (logged), rather than failing the turn. Records nothing: for a caller that has no active span
 * yet (see renderStepPrompt, which does).
 *
 * `finish` adjusts the rendered text knowing which template text produced it (the planner adds
 * blocks an older custom template does not place itself).
 */
export function renderLoadedTemplate(
  step: PromptTemplateStep,
  experienceId: string | undefined,
  loaded: LoadedStepTemplate,
  variables: Record<string, string | undefined>,
  finish: (rendered: string, templateContent: string) => string = (rendered) => rendered,
): { prompt: string; source: PromptSource } {
  try {
    return { prompt: finish(renderTemplate(loaded.content, variables), loaded.content), source: loaded.source };
  } catch (error) {
    logger.warn('Could not render the prompt template, using the shipped default', {
      step,
      experienceId,
      templateId: loaded.source.templateId,
      error: error instanceof Error ? error.message : String(error),
    });
    const shipped = shippedContent(step);
    return { prompt: finish(renderTemplate(shipped, variables), shipped), source: FALLBACK_SOURCE };
  }
}

/** Load, render and record a step's prompt on the active span. */
export async function renderStepPrompt(
  step: PromptTemplateStep,
  experienceId: string | undefined,
  variables: Record<string, string | undefined>,
  finish?: (rendered: string, templateContent: string) => string,
): Promise<{ prompt: string; source: PromptSource }> {
  const rendered = renderLoadedTemplate(step, experienceId, await loadStepTemplate(step, experienceId), variables, finish);
  recordPromptSource(step, rendered.source);
  return rendered;
}
