// src/features/mcp-oauth/prompt-tools.ts

/**
 * The prompt tools of the admin MCP endpoint, so an AI app can help a person review and improve
 * the prompts Interakt's AI steps use. They never change which version is live: an Admin does
 * that on the Prompts page.
 *  - list_prompts (read): every step, grouped as the Prompts page groups them, with its live
 *    version and how many versions it has.
 *  - get_prompt (read): one version's text, its variables (which are required), its editable
 *    sections and the version history.
 *  - compare_prompt_versions (read): how each version performed (the Results by version card).
 *  - save_prompt_version (change): a new version from edited text, checked by the server as the
 *    editor's Save is. It never makes the version live.
 *
 * Each tool checks the person's role as the matching admin route does: prompts:view to read,
 * prompts:edit to save. The services are
 * the ones the routes call. The change record gets the step's name and the version number only,
 * never the prompt text.
 */

import 'server-only';

import { requireAll } from './tool-guards';
import { blankAsLeftOut, readTool, setupTool, ToolRefusal, type ReadTool, type SetupTool } from './tool-types';

import { REQUIRED_VARIABLES } from '@/features/prompt-templates/prompt-template.defaults';
import * as repo from '@/features/prompt-templates/prompt-template.repository';
import { RESULT_PERIOD_DAYS, DEFAULT_RESULT_DAYS } from '@/features/prompt-templates/prompt-template.results.constants';
import { getPromptResults } from '@/features/prompt-templates/prompt-template.results.service';
import { SUMMARY_PROMPT_STEPS } from '@/features/prompt-templates/prompt-template.results.types';
import { createVersion } from '@/features/prompt-templates/prompt-template.service';
import { STEP_GROUPS, STEP_LABELS } from '@/features/prompt-templates/prompt-template.step-labels';
import type { PromptTemplate, PromptTemplateStep } from '@/features/prompt-templates/prompt-template.types';
import { MAX_TEMPLATE_LENGTH } from '@/features/prompt-templates/prompt-template.syntax';
import { PROMPT_TEMPLATE_STEPS } from '@/features/prompt-templates/prompt-template.validation';
import { NotFoundError, ValidationError } from '@/shared/errors/app-error';
import { isUuidShape } from '@/shared/utils/uuid';
import { z } from '@/shared/validation/zod';

const NOT_FOUND = 'That prompt version was not found. Use list_prompts to see the steps, and get_prompt for the versions of one.';

const labelOf = (step: string) => STEP_LABELS[step as PromptTemplateStep]?.label ?? step;

/** One version as the AI app is told it: no text, and who saved it as "you", "someone else" or the shipped text, never a name or an email */
function versionInfo(row: PromptTemplate, userId: string) {
  return {
    id: row.id,
    version: row.version,
    label: row.label,
    status: row.status,
    isLive: row.isSystemDefault,
    savedBy: row.createdBy ? (row.createdBy === userId ? 'you' : 'someone else') : 'shipped with Interakt',
    savedAt: row.createdAt.toISOString(),
    ...(row.promotedAt && { madeLiveAt: row.promotedAt.toISOString() }),
  };
}

const stepSchema = z.enum(PROMPT_TEMPLATE_STEPS);

/** The ways a version is named: by its id, or by its step (and a version number) */
const idInput = blankAsLeftOut(z.string().max(60).optional());
const stepInput = blankAsLeftOut(stepSchema.optional());
const versionNumber = blankAsLeftOut(z.coerce.number().int().min(1).optional());

/** The version meant by the input, or a refusal in plain words. Without a version number, a step means its live version. */
async function findVersion(input: { templateId?: string; step?: z.infer<typeof stepSchema>; version?: number }): Promise<PromptTemplate> {
  let found: PromptTemplate | undefined;
  if (input.templateId !== undefined) {
    found = isUuidShape(input.templateId) ? await repo.getById(input.templateId) : undefined;
  } else if (input.step !== undefined) {
    if (input.version !== undefined) found = (await repo.listByStep(input.step)).find((v) => v.version === input.version);
    else {
      found = await repo.getSystemDefault(input.step);
      if (!found) throw new ToolRefusal(`${labelOf(input.step)} has no live version to show. Use list_prompts to see the steps.`);
    }
  } else {
    throw new ToolRefusal('Say which prompt: pass its templateId, or its step (and optionally a version number).');
  }
  if (!found) throw new ToolRefusal(NOT_FOUND);
  return found;
}

const which = {
  templateId: idInput.describe('The id of a version (from list_prompts or get_prompt)'),
  step: stepInput.describe('Instead of templateId: the step, such as search_summary. Without version it means the live version'),
  version: versionNumber.describe('With step: the version number'),
};

// ── list_prompts ─────────────────────────────────────────────────────────────

const listPromptsTool = readTool({
  name: 'list_prompts',
  title: 'List prompts',
  description:
    'Lists the prompts Interakt\'s AI steps use, grouped as Chat experiences and Search experiences: each step with what it does, its live version (the one in use now) and how many versions it has. '
    + 'Start here to find a prompt, then use get_prompt to read one.',
  inputSchema: z.object({}),
  async run(_input, { access }) {
    requireAll(access, 'prompts:view');
    const rows = await repo.listAll();
    const groups = STEP_GROUPS.map(({ title, steps }) => ({
      title,
      steps: steps.map((step) => {
        const mine = rows.filter((r) => r.step === step);
        const live = mine.find((r) => r.isSystemDefault && r.status === 'active');
        return {
          step,
          label: STEP_LABELS[step].label,
          description: STEP_LABELS[step].description,
          live: live ? versionInfo(live, access.userId) : null,
          versions: mine.length,
        };
      }),
    }));
    return { data: { groups } };
  },
});

// ── get_prompt ───────────────────────────────────────────────────────────────

const getPromptTool = readTool({
  name: 'get_prompt',
  title: 'Get prompt',
  description:
    'Reads one version of a prompt: its text, the variables it can use (and which must stay in it), the sections meant to be edited and the version history with the live one marked. '
    + 'Give a templateId, or a step (its live version, or a version number). Read it before suggesting a change; save a change with save_prompt_version.',
  inputSchema: z.object(which),
  async run(input, { access }) {
    requireAll(access, 'prompts:view');
    const template = await findVersion(input);
    const required = new Set(REQUIRED_VARIABLES[template.step] ?? []);
    const history = await repo.getVersionHistory(template.id);
    const step = template.step as PromptTemplateStep;
    return {
      data: {
        step: template.step,
        stepLabel: STEP_LABELS[step]?.label ?? template.step,
        description: STEP_LABELS[step]?.description,
        ...versionInfo(template, access.userId),
        content: template.content,
        variables: template.metadata.variables.map((v) => ({ name: v.name, description: v.description, required: required.has(v.name), placeholder: `{{${v.name}}}` })),
        editableSections: template.metadata.sections.filter((s) => s.editable).map((s) => ({ id: s.id, label: s.label })),
        history: history.map((h) => versionInfo(h, access.userId)),
        howToChange: `Write the whole new text and call save_prompt_version with parentId ${template.id}. Keep every required variable, and use only the variables listed here.`,
      },
    };
  },
});

// ── compare_prompt_versions ──────────────────────────────────────────────────

const NO_ANALYTICS = 'This Interakt has no analytics database set up, so how each version performed is not recorded and cannot be compared. That does not mean nobody used the prompt.';
/** For the AI summary's prompts: what the number of calls leaves out */
const REUSED_NOT_COUNTED = ' For the AI summary, calls are the summaries the model wrote: a summary shown again for the same search, or shared with an identical request, makes no model call and is not counted.';

const compareTool = readTool({
  name: 'compare_prompt_versions',
  title: 'Compare prompt versions',
  description:
    'Shows how each version of a step\'s prompt performed over 7, 30 or 90 days: answers, time to first words (median and 90th percentile), tokens, how many failed, how many were stopped by a time limit (query understanding\'s own or the whole chat turn\'s; not counted as failed) and, for the AI summary, how often it could not answer. '
    + 'Use it before making a version live, and to check that a new live version did better. Admin test chats are left out unless includeTests is true. A version with few answers says little.',
  inputSchema: z.object({
    ...which,
    days: z.coerce.number().int().refine((d) => (RESULT_PERIOD_DAYS as readonly number[]).includes(d), 'days must be 7, 30 or 90').default(DEFAULT_RESULT_DAYS).describe('The period: 7, 30 or 90 days. Default 30'),
    includeTests: z.boolean().default(false).describe('true: also count admin test chats and the playground'),
  }),
  async run(input, { access }) {
    requireAll(access, 'prompts:view');
    const template = await findVersion(input);
    const results = await getPromptResults(template.id, { days: input.days, includeTests: input.includeTests });
    if (!results) throw new ToolRefusal(NOT_FOUND);
    return {
      data: {
        ...results,
        stepLabel: labelOf(results.step),
        ...(results.analyticsAvailable ? { reading: `One row per version and way it was used: "live" (the live version), "experience prompt" (a prompt an experience chose for itself) or "shipped text". Rates are 0 to 1. failureRate counts errors; timedOutRate counts calls stopped by a time limit (query understanding\'s own, or the whole chat turn\'s), which may point to a slow prompt rather than a broken one. Time to first words is only recorded for the AI summary.${SUMMARY_PROMPT_STEPS.includes(results.step) ? REUSED_NOT_COUNTED : ''}` } : { explanation: NO_ANALYTICS }),
      },
    };
  },
});

// ── save_prompt_version ──────────────────────────────────────────────────────

const saveSchema = z.object({
  parentId: idInput.describe('The version the new text is based on (its id, from get_prompt). Left out: the live version of step'),
  step: stepInput.describe('With no parentId: the step whose live version the new text is based on'),
  content: z.string().min(1).describe(`The whole new prompt text, up to ${MAX_TEMPLATE_LENGTH} characters, with its {{variables}}`),
  label: blankAsLeftOut(z.string().max(255).optional()).describe('A short note on what changed, such as "Shorter, always cite sources"'),
});

const savePromptTool = setupTool({
  name: 'save_prompt_version',
  title: 'Save prompt version',
  description:
    'Saves new prompt text as a new version of a step, based on a version you name (or the live one). The server checks the text as the Prompts page does and says in plain words what to fix; nothing is saved then. '
    + 'The new version is saved only: it is not used until an Admin makes it live on the Prompts page in Interakt; no tool can. Read the prompt with get_prompt first, and keep its required variables.',
  inputSchema: saveSchema,
  async run(input, { access }) {
    requireAll(access, 'prompts:edit');
    const parent = await findVersion({ templateId: input.parentId, step: input.step });
    try {
      const saved = await createVersion({ parentId: parent.id, content: input.content, label: input.label, createdBy: access.userId, makeDefault: false, isAdmin: access.isAdmin });
      const label = labelOf(saved.step);
      return {
        data: {
          saved: true,
          id: saved.id,
          step: saved.step,
          stepLabel: label,
          version: saved.version,
          isLive: false,
          note: `Saved as version ${saved.version} of ${label}. It is not live: Interakt keeps using the live version until an Admin makes this one live on the Prompts page in Interakt. compare_prompt_versions shows how versions performed.`,
        },
        summary: `Saved version ${saved.version} of the ${label} prompt`,
        target: { type: 'prompt', id: saved.id, name: label },
      };
    } catch (error) {
      // The server's own words about the text, told as a refusal: nothing was saved
      if (error instanceof ValidationError || error instanceof NotFoundError) throw new ToolRefusal(error.message);
      throw error;
    }
  },
});

export const PROMPT_READ_TOOLS: ReadTool[] = [listPromptsTool, getPromptTool, compareTool];
export const PROMPT_SETUP_TOOLS: SetupTool[] = [savePromptTool];

