// src/features/guardrails/model-check/model-check.validation.ts

import {
  GUARD_ADAPTER_INFO,
  GUARD_ADAPTER_KEYS,
  GUARD_CATEGORIES,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  ON_ERROR_MODES,
  PROMPT_FORMATS,
  isServiceAdapter,
  supportedCategoriesFor,
} from './guard-catalog';
import type { ModelCheckRuleConfig } from './model-check.types';

import { z } from '@/shared/validation/zod';

/**
 * The config of a `model_check` rule. Refused when its adapter cannot check a category it
 * lists, so a rule never promises a check that silently does nothing.
 */
export const modelCheckConfigSchema = z
  .object({
    adapter: z.enum(GUARD_ADAPTER_KEYS),
    categories: z.array(z.enum(GUARD_CATEGORIES)).min(1),
    /** The provider of the guard model, or the OpenAI provider whose moderations endpoint checks */
    providerId: z.string().min(1).max(100).nullable().optional(),
    /** The guard model, as an administrator registered it under AI Providers; none for a service adapter */
    modelId: z.number().int().positive().nullable().optional(),
    promptFormat: z.enum(PROMPT_FORMATS).optional(),
    threshold: z.number().min(0).max(1).optional(),
    onError: z.enum(ON_ERROR_MODES).optional(),
    timeoutMs: z.number().int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).optional(),
    blockMessage: z.string().max(500).optional(),
  })
  .superRefine((config, ctx) => {
    const supported = supportedCategoriesFor(config.adapter, config.promptFormat);
    const unsupported = config.categories.filter((c) => !supported.includes(c));
    if (unsupported.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['categories'],
        message: `${GUARD_ADAPTER_INFO[config.adapter].label} cannot check: ${unsupported.join(', ')}`,
      });
    }
    if (!config.providerId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['providerId'],
        message: 'Choose what checks. An administrator makes guard models available under AI Providers',
      });
    } else if (!isServiceAdapter(config.adapter) && !config.modelId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['modelId'],
        message: 'Choose a guard model. An administrator makes them available under AI Providers',
      });
    }
  });

export type ModelCheckConfigInput = z.infer<typeof modelCheckConfigSchema>;

/** A stored rule config as a usable one, or null when it does not validate */
export function readModelCheckConfig(config: Record<string, unknown> | null | undefined): ModelCheckRuleConfig | null {
  const parsed = modelCheckConfigSchema.safeParse(config ?? {});
  return parsed.success ? parsed.data : null;
}
