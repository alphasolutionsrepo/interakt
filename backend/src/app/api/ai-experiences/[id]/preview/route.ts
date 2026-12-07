// app/api/ai-experiences/[id]/preview/route.ts

/**
 * The hosted preview page of a chat experience
 *
 * POST   /api/ai-experiences/:id/preview - Turn on (a new link that works for 30 days)
 * DELETE /api/ai-experiences/:id/preview - Turn off (the link stops working at once)
 */

import { NextRequest } from 'next/server';

import { forBuiltInChange } from '@/features/access/built-in';
import { handleTurnPreviewOff, handleTurnPreviewOn } from '@/features/preview-page/preview-page.admin.handlers';

export const POST = forBuiltInChange('ai-experience', 'ai-experiences:edit', async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleTurnPreviewOn('chat', request, context);
});

export const DELETE = forBuiltInChange('ai-experience', 'ai-experiences:edit', async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleTurnPreviewOff('chat', request, context);
});
