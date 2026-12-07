// app/api/search-experiences/[id]/preview/route.ts

/**
 * The hosted preview page of a search experience
 *
 * POST   /api/search-experiences/:id/preview - Turn on (a new link that works for 30 days)
 * DELETE /api/search-experiences/:id/preview - Turn off (the link stops working at once)
 */

import { NextRequest } from 'next/server';

import { forBuiltInChange } from '@/features/access/built-in';
import { handleTurnPreviewOff, handleTurnPreviewOn } from '@/features/preview-page/preview-page.admin.handlers';

export const POST = forBuiltInChange('search-experience', 'search-experiences:edit', async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleTurnPreviewOn('search', request, context);
});

export const DELETE = forBuiltInChange('search-experience', 'search-experiences:edit', async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleTurnPreviewOff('search', request, context);
});
