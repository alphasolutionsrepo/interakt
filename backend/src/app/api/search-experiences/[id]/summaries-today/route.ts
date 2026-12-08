// app/api/search-experiences/[id]/summaries-today/route.ts

/**
 * GET /api/search-experiences/:id/summaries-today - AI summaries made today (UTC), the daily cap and when it starts again
 */

import { NextRequest } from 'next/server';

import { withPermission } from '@/features/access/route-guard';
import { handleGetSummariesToday } from '@/features/search-experience/search-experience.admin.handlers';

export const GET = withPermission('search-experiences:view', async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleGetSummariesToday(request, context);
});
