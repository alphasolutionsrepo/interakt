// app/api/ai-app-uploads/[token]/route.ts

/**
 * GET  /api/ai-app-uploads/:token - which index a one-time upload link is for (the link's own person only)
 * POST /api/ai-app-uploads/:token - load the file into that index; uses the link up
 */

import type { NextRequest } from 'next/server';

import { withPermission } from '@/features/access/route-guard';
import { handleUploadLinkInfo, handleUploadViaLink } from '@/features/mcp-oauth/upload-link.api.handlers';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ token: string }> };

export const GET = withPermission('documents:edit', async (request: NextRequest, { params }: Context) => handleUploadLinkInfo(request, (await params).token));
export const POST = withPermission('documents:edit', async (request: NextRequest, { params }: Context) => handleUploadViaLink(request, (await params).token));
