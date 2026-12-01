// src/shared/constants/mcp-access.ts

/**
 * Who may reach a search experience from AI apps (MCP). 'off' is the default.
 * The column is plain text: to add a way in (a key, a sign-in), add its value here and handle it
 * in features/mcp/mcp-endpoint.ts.
 */
export const MCP_ACCESS_VALUES = ['off', 'open'] as const;

export type McpAccess = (typeof MCP_ACCESS_VALUES)[number];
