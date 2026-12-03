// src/features/mcp-oauth/setup-tools.ts

/**
 * The tools of the admin MCP endpoint that change something in Interakt. Each is registered by
 * createAdminMcpServer through one wrapper (registerSetupTool in admin-mcp-tools.ts) that refuses
 * it until the connection is paired and writes the change record, so a tool listed here needs
 * neither check of its own. None yet; they come with the setup tools.
 */

import 'server-only';

import type { ZodType } from 'zod';

import type { AiAppActivityTarget } from '@/db/schema/ai-app-activity.schema';
import type { UserAccess } from '@/features/access/user-access';

export type SetupToolResult = {
  /** What the AI app is told, as data */
  data: Record<string, unknown>;
  /** What the change record says, in plain words: "Created index Fashion demo". No secrets, no document contents. */
  summary: string;
  target?: AiAppActivityTarget;
};

export type SetupTool = {
  name: string;
  title: string;
  description: string;
  inputSchema?: ZodType;
  destructive?: boolean;
  /** Runs as the person, within their role: `access` is theirs */
  run: (args: Record<string, unknown>, ctx: { access: UserAccess }) => Promise<SetupToolResult>;
};

export const SETUP_TOOLS: SetupTool[] = [];
