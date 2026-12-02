// app/api/ai-app-connections/route.ts

/**
 * GET /api/ai-app-connections - the AI apps you connected (?scope=all: everyone's, needs users:manage)
 */

import { SIGNED_IN, withPermission } from '@/features/access/route-guard';
import { handleListConnections } from '@/features/mcp-oauth/connections.api.handlers';

export const GET = withPermission(SIGNED_IN, handleListConnections);
