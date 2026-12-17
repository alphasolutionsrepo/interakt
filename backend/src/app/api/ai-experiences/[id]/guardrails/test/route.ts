// app/api/ai-experiences/[id]/guardrails/test/route.ts

/**
 * POST /api/ai-experiences/:id/guardrails/test - Try a model check rule on a text
 */

import { NextRequest } from 'next/server';

import { forBuiltInChange } from '@/features/access/built-in';
import { handleTestModelCheck } from '@/features/guardrails/model-check/model-check.api.handlers';

export const POST = forBuiltInChange('ai-experience', 'ai-experiences:edit', async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleTestModelCheck(request, context);
});
