// src/features/mcp-oauth/tool-types.ts

/**
 * What a tool of the admin MCP endpoint is: the shapes setup-tools.ts lists them in and
 * admin-mcp-tools.ts registers them from, ToolRefusal, the one error a tool throws on purpose,
 * and setupTool/readTool, which type a tool's `run` from its input schema. Kept apart from the
 * tool files, so a tool file and the lists need not import each other.
 */

import 'server-only';

import type { ZodType } from 'zod';

import type { AiAppActivityTarget } from '@/db/schema/ai-app-activity.schema';
import type { UserAccess } from '@/features/access/user-access';
import type { Area } from '@/features/feature-switches/areas';
import { z } from '@/shared/validation/zod';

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
  /** false: nothing was changed (a preview, a list), so no change record is written. Written when left out. */
  record?: false;
};

type ToolBase = {
  name: string;
  title: string;
  description: string;
  inputSchema?: ZodType;
  /** The feature areas an Admin can switch off that this tool needs (it refuses itself when one is off). None: the tool does not depend on an area. */
  areas?: Area[];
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

/** The `preview` input of a tool that makes something: the same words on each, so an AI app learns it once */
export const previewInput = z.boolean().default(false).describe('true: make nothing. Returns what would be made, the choices made for you and the ones you can change, to show the person before they say yes. Call again without preview once they agree');

/** What a preview answers: the plan, and that nothing was made. No change record is written for it. */
export function previewResult(what: string, plan: Record<string, unknown>): SetupToolResult {
  return {
    data: {
      preview: true,
      nothingWasMade: 'This is a preview: nothing was made or changed.',
      ...plan,
      next: 'Show this to the person in plain words, with the choices they can change, and ask if it is right. Only when they agree, call the same tool again with the same input and without preview.',
    },
    summary: `Looked at what ${what} would make`,
    record: false,
  };
}

/** A tool whose input is parsed here too, so `run` is typed and a direct call is checked as the SDK checks it */
export function setupTool<S extends z.ZodObject>(spec: Omit<SetupTool, 'run' | 'inputSchema'> & { inputSchema: S; run: (input: z.infer<S>, ctx: ToolContext) => Promise<SetupToolResult> }): SetupTool {
  return { ...spec, run: (args: Record<string, unknown>, ctx: ToolContext) => spec.run(spec.inputSchema.parse(args), ctx) };
}

export function readTool<S extends z.ZodObject>(spec: Omit<ReadTool, 'run' | 'inputSchema'> & { inputSchema: S; run: (input: z.infer<S>, ctx: ToolContext) => Promise<{ data: Record<string, unknown> }> }): ReadTool {
  return { ...spec, run: (args: Record<string, unknown>, ctx: ToolContext) => spec.run(spec.inputSchema.parse(args), ctx) };
}

/** An AI app often sends "" for an input it leaves out: read as left out, not as a value */
export const blankAsLeftOut = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), schema);
