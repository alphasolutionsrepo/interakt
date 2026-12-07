// src/features/preview-page/preview-page.admin.handlers.ts

/**
 * The admin routes that turn an experience's hosted preview page on and off:
 *   POST   /api/<search-experiences|ai-experiences>/:id/preview   turn on (a new link, 30 days)
 *   DELETE /api/<search-experiences|ai-experiences>/:id/preview   turn off (the link stops at once)
 * The routes wrap these in the experience's edit permission (and Admin for a built-in one).
 */

import type { NextRequest } from 'next/server';

import { previewPath } from './preview-link';
import { PreviewRefusal, turnPreviewOff, turnPreviewOn, type PreviewKind } from './preview-page.service';

import { apiResponse } from '@/shared/api/response';
import { getCurrentUserId } from '@/shared/utils/auth-utils';

type Context = { params: Promise<{ id: string }> };

function failed(error: unknown, operation: string) {
  if (error instanceof PreviewRefusal) return apiResponse.refused(error, error.code, { operation });
  return apiResponse.error(error as Error, undefined, { operation });
}

export async function handleTurnPreviewOn(kind: PreviewKind, _request: NextRequest, context: Context) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized('You must be logged in');
    const { id } = await context.params;
    const { token, expiresAt } = await turnPreviewOn(kind, id, userId);
    return apiResponse.success({ path: previewPath(token), expiresAt: expiresAt.toISOString() });
  } catch (error) {
    return failed(error, 'turnPreviewOn');
  }
}

export async function handleTurnPreviewOff(kind: PreviewKind, _request: NextRequest, context: Context) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized('You must be logged in');
    const { id } = await context.params;
    await turnPreviewOff(kind, id, userId);
    return apiResponse.success({ off: true });
  } catch (error) {
    return failed(error, 'turnPreviewOff');
  }
}
