import { NextRequest } from 'next/server';

import { forAdminOnly } from '@/features/access/admin-only';
import { PROMPT_DEFAULT_REFUSAL } from '@/features/access/permissions';
import { handleRollback } from '@/features/prompt-templates/prompt-template.api.handlers';

// Making a version the live default goes live for every experience: an Admin's call
export const POST = forAdminOnly('prompts:edit', PROMPT_DEFAULT_REFUSAL, async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  return handleRollback(request, context);
});
