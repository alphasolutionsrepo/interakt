// src/features/guardrails/model-check/model-check.api.handlers.ts

/**
 * POST /api/ai-experiences/:id/guardrails/test — the editor's test box: runs one draft
 * model_check rule over a text, on the input or output side, and answers with what the
 * model decided and how long it took. The rule comes from the request, not the saved
 * config, so an operator sees a rule work before saving it.
 */

import type { NextRequest } from 'next/server';

import { GUARD_STAGES } from './guard-catalog';
import { runModelChecks } from './model-check.service';
import { modelCheckConfigSchema } from './model-check.validation';

import { getAIExperienceById } from '@/features/ai-experience/ai-experience.service';
import { readJsonBody } from '@/shared/api/read-json-body';
import { apiResponse } from '@/shared/api/response';
import { z } from '@/shared/validation/zod';

const testRequestSchema = z.object({
  stage: z.enum(GUARD_STAGES).default('input'),
  text: z.string().min(1).max(20_000),
  rule: z.object({
    name: z.string().max(255).optional(),
    action: z.enum(['block', 'warn', 'redact', 'reroute']).default('block'),
    config: modelCheckConfigSchema,
  }),
});

type Context = { params: Promise<{ id: string }> };

export async function handleTestModelCheck(request: NextRequest, context: Context) {
  try {
    const { id } = await context.params;
    const experience = await getAIExperienceById(id);
    if (!experience) return apiResponse.notFound('AI experience not found');

    const parsed = testRequestSchema.safeParse(await readJsonBody(request));
    if (!parsed.success) return apiResponse.validationError(parsed.error);
    const { stage, text, rule } = parsed.data;

    const result = await runModelChecks(
      stage,
      text,
      [{ id: 'test', name: rule.name || 'Test rule', type: 'model_check', config: rule.config, action: rule.action, enabled: true, priority: 0 }],
      { experienceId: experience.id },
    );
    const check = result.checks[0];
    return apiResponse.success({
      outcome: result.outcome,
      blockMessage: result.blockMessage,
      check: check && {
        model: check.model,
        adapter: check.adapter,
        promptFormat: check.promptFormat,
        outcome: check.outcome,
        action: check.action,
        flagged: check.flagged,
        durationMs: check.durationMs,
        chunks: check.chunks,
        onError: check.onError,
        error: check.error,
      },
    });
  } catch (error) {
    return apiResponse.error(error as Error, undefined, { operation: 'testModelCheck' });
  }
}
