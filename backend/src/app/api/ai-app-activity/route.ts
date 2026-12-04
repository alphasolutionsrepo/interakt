// app/api/ai-app-activity/route.ts

/**
 * GET /api/ai-app-activity - the change record of your AI apps that are no longer connected
 * (?scope=all: of everyone you may manage, needs users:manage)
 */

import { SIGNED_IN, withPermission } from '@/features/access/route-guard';
import { handlePastActivity } from '@/features/mcp-oauth/connections.api.handlers';

export const GET = withPermission(SIGNED_IN, handlePastActivity);
