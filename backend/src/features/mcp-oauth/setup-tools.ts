// src/features/mcp-oauth/setup-tools.ts

/**
 * The tools of the admin MCP endpoint besides `overview`. SETUP_TOOLS change something in
 * Interakt: each is registered by createAdminMcpServer through one wrapper (registerSetupTool in
 * admin-mcp-tools.ts) that refuses it until the connection is paired and writes the change
 * record, so a tool listed here needs neither check of its own. READ_TOOLS only look
 * (registerReadTool): they need no pairing and write no record. Each tool still checks the
 * person's role itself (tool-guards.ts), as the matching admin route does.
 */

import 'server-only';

import { CHAT_SETUP_TOOLS } from './chat-tools';
import { cleanUpDemoTool } from './demo-cleanup';
import { demoRecipesTool } from './demo-recipes';
import { EXPERIENCE_READ_TOOLS, EXPERIENCE_SETUP_TOOLS } from './experience-tools';
import { EXTERNAL_SETUP_TOOLS } from './external-tools';
import { INDEX_READ_TOOLS, INDEX_SETUP_TOOLS } from './index-tools';
import { PROMPT_READ_TOOLS, PROMPT_SETUP_TOOLS } from './prompt-tools';

export const SETUP_TOOLS = [...INDEX_SETUP_TOOLS, ...EXTERNAL_SETUP_TOOLS, ...EXPERIENCE_SETUP_TOOLS, ...CHAT_SETUP_TOOLS, ...PROMPT_SETUP_TOOLS, cleanUpDemoTool];

export const READ_TOOLS = [...INDEX_READ_TOOLS, ...EXPERIENCE_READ_TOOLS, ...PROMPT_READ_TOOLS, demoRecipesTool];
