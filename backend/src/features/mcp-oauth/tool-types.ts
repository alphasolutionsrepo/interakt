// src/features/mcp-oauth/tool-types.ts

/**
 * What a tool of the admin MCP endpoint is: the shapes setup-tools.ts lists them in and
 * admin-mcp-tools.ts registers them from, and ToolRefusal, the one error a tool throws on
 * purpose. Types only (and that class), so a tool file and the lists need not import each other.
 */

import 'server-only';

import type { ZodType } from 'zod';

import type { AiAppActivityTarget } from '@/db/schema/ai-app-activity.schema';
import type { UserAccess } from '@/features/access/user-access';

/**
 * A refusal the AI app and the person may be told as it is: its message is plain words about
 * what to do ("Managed indexes are turned off. An admin can turn them on in Settings → Features.").
 * Never put a secret, engine error text or what a document says in one. The change record gets
 * only a generic line ("Refused: ..."), never this message.
 */
export class ToolRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolRefusal';
  }
}

/** Who a tool runs as: the person (within their role) and the connection it came in by */
export type ToolContext = { access: UserAccess; clientId: string; grantId: string };

export type SetupToolResult = {
  /** What the AI app is told, as data */
  data: Record<string, unknown>;
  /** What the change record says, in plain words: "Created index Fashion demo". No secrets, no document contents, no file names. */
  summary: string;
  target?: AiAppActivityTarget;
  /** 'failed' when the tool ran but the change did not (nothing could be loaded): the data is still told, and the record says failed. Done when left out. */
  outcome?: 'done' | 'failed';
};

type ToolBase = {
  name: string;
  title: string;
  description: string;
  inputSchema?: ZodType;
};

/** A tool that changes something: runs only on a paired connection, and is written to the change record */
export type SetupTool = ToolBase & {
  destructive?: boolean;
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<SetupToolResult>;
};

/** A tool that only looks (like `overview`): no pairing needed, nothing is written to the change record */
export type ReadTool = ToolBase & {
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<{ data: Record<string, unknown> }>;
};
