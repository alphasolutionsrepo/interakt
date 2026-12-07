// src/features/mcp-oauth/chat-tools.ts

/**
 * The chat experience tools of the admin MCP endpoint, so an AI app can put an AI assistant on
 * the data it loaded or connected:
 *  - create_chat_experience (change): the data sources and tools the assistant answers from
 *    (made only where they do not exist yet), the persona, an optional topic rule and the
 *    experience itself, all tagged as a demo. If the experience cannot be made, what this call
 *    made is taken away again.
 *  - tryChat (used by try_experience): one question to a chat experience as the playground asks
 *    it. Every try spends AI tokens, so it is limited per person.
 *  - shareChat (used by share_experience): the chat widget's embed snippet and the admin page.
 *
 * As the other tools: each checks the person's role and area as the matching admin routes do
 * (tool-guards.ts), then calls the services the admin screens call. A summary written here goes
 * to the change record: names, counts and on/off only, never the access token, the snippet, a
 * question or an answer.
 */

import 'server-only';

import { tagDemo, untagDemo, type DemoKind, type DemoMaker } from './demo-tag';
import { experienceSlug, readSources } from './experience-shared';
import { chatModelProblem, embeddingModelProblem, resolveNamedChatModel } from './model-check';
import { publicBaseUrl } from './oauth-config';
import { applyPreview, checkPreviewRequest, previewSummary } from './preview-answer';
import { requireAll, requireArea, requireChangeable } from './tool-guards';
import { previewInput, previewResult, setupTool, ToolRefusal, type SetupTool, type SetupToolResult } from './tool-types';

import type { UserAccess } from '@/features/access/user-access';
import { createAIExperience, deleteAIExperience, getAIExperienceById, getAIExperienceBySlug, isSlugAvailable as isChatSlugAvailable } from '@/features/ai-experience/ai-experience.service';
import { createAIExperienceSchema, TONES } from '@/features/ai-experience/ai-experience.validation';
import { DEFAULT_BLOCK_MESSAGE, DEFAULT_RESPONSE_FORMATS, generateSystemInstructions, toolDisplayFrom, topicGuardrail } from '@/features/ai-experience/chat-setup';
import { createDataSource, deleteDataSource, getDataSourceById, isSlugAvailable as isDataSourceSlugAvailable } from '@/features/data-source/data-source.service';
import { createDataSourceSchema } from '@/features/data-source/data-source.validation';
import { BUNDLE_PATH, buildEmbedSnippet, DEFAULT_CONTAINER_ID } from '@/features/embed/build-snippet';
import { chatEventStream } from '@/features/pipeline/chat-event-stream';
import type { PipelineStreamEvent } from '@/features/pipeline/pipeline.types';
import { suggestDisplay } from '@/features/search-experience/display-suggestions';
import { runWithTelemetryLevel } from '@/features/telemetry';
import { applyResultDisplay, ensureToolsForDataSource, indexDataSourceFor, plannedToolsFor } from '@/features/tools/data-source-tools';
import type { DataSourceType } from '@/features/tools/tools.registry';
import { deleteTool, getToolsByDataSourceId, splitReadyToAssign } from '@/features/tools/tools.service';
import type { Tool } from '@/features/tools/tools.types';
import { rateLimiter } from '@/shared/api/rate-limit';
import { streamEvents } from '@/shared/api/stream-events';
import { AppError } from '@/shared/errors/app-error';
import { createLogger } from '@/shared/logger/logger';
import { generateSlugFromName } from '@/shared/utils/slug';
import { z } from '@/shared/validation/zod';

const logger = createLogger('admin-mcp-chat-tools');

const MAX_SOURCES = 10;
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** What the chat's model problems are worded for */
const CHAT = { needs: 'A chat', providerJob: 'answers chats' };

// ── create_chat_experience ───────────────────────────────────────────────────

const createSchema = z.object({
  name: z.string().min(2).max(100).describe('The chat experience name, such as "Store assistant". Must not be used by another chat experience'),
  description: z.string().max(1000).optional(),
  demo: z.string().min(1).max(200).optional().describe('A label for the demo this belongs to. Default: the experience name'),
  indexIds: z.array(z.string().uuid()).max(MAX_SOURCES).default([]).describe('Managed indexes the assistant answers from (indexId from create_index or the overview tool)'),
  externalSourceIds: z.array(z.string().uuid()).max(MAX_SOURCES).default([]).describe('External indexes the assistant answers from (dataSourceId from connect_external_index or the overview tool)'),
  persona: z.object({
    assistantName: z.string().min(1).max(100).optional().describe('The name the assistant goes by'),
    tone: z.enum(TONES).default('friendly'),
    instructions: z.string().min(10).max(10_000).optional().describe('What the assistant is and how it answers. Left out, it is written from the name, the description and the tools'),
    focus: z.array(z.string().min(1).max(100)).max(20).optional().describe('What the assistant is best at, such as ["jackets", "sizing"]'),
  }).default({ tone: 'friendly' }),
  topics: z.array(z.string().min(1).max(100)).max(10).optional().describe('Only questions about these subjects are answered; others are politely turned away, naming these subjects. Spends a few AI tokens once, now, to learn the subjects. Needs a default embedding model'),
  model: z.string().min(1).max(200).optional().describe('The chat model key to answer with, such as "gpt-5-mini". Left out, the system default chat model is used'),
  provider: z.string().min(1).max(100).optional().describe('The AI provider key, only to tell apart a model key that two providers offer'),
  preview: previewInput,
});
type CreateInput = z.infer<typeof createSchema>;

/** What this call made, recorded as soon as each item exists so a failure at any point can take it all away */
type Made = {
  experience?: { id: string; name: string };
  /** Set once the experience is being saved: the address and name it was to have, for a note if it fails without giving back an id */
  saving?: { slug: string; name: string };
  /** Data sources this call made (all their tools are this call's) */
  sources: Array<{ id: string; name: string }>;
  /** Tools this call made */
  tools: Array<{ id: string; name: string }>;
  /** A data source that already existed and is being given tools: the tools it had before, so those made after are found even when the making failed midway */
  before: Map<string, Set<string>>;
};

/** What the person must hold, and the data sources they may change, before anything is made */
async function checkBeforeCreating(access: UserAccess, input: CreateInput, slug: string) {
  requireAll(access, 'ai-experiences:edit', 'tools:edit');
  // Checking an external source's connection is what the health route does for playground:use
  if (input.externalSourceIds.length > 0) requireAll(access, 'playground:use');
  await requireArea('chat');
  if (input.indexIds.length + input.externalSourceIds.length === 0) {
    throw new ToolRefusal('Say what the assistant answers from: indexIds (from create_index) and/or externalSourceIds (from connect_external_index).');
  }
  if (slug.length < 3) throw new ToolRefusal('That name has too few letters or digits to make an address from. Choose another name.');
  if (!(await isChatSlugAvailable(slug))) throw new ToolRefusal(`A chat experience with the address "${slug}" already exists. Choose another name.`);

  let model: { providerId: string; modelId: number } | undefined;
  if (input.model) {
    model = await resolveNamedChatModel(input.model, input.provider);
  } else {
    const problem = await chatModelProblem({}, CHAT, 'Name a chat model in model, or ask an admin to set a default.');
    if (problem) throw new ToolRefusal(problem);
  }
  if (input.topics?.length) {
    const problem = await embeddingModelProblem('Call again without topics, or ask an admin to set one.');
    if (problem) throw new ToolRefusal(problem);
  }

  const sources = await readSources(access, input.indexIds, input.externalSourceIds);
  // An index with a data source already uses it; one without needs a new one made
  const reused = new Map<string, { id: string; name: string; type: DataSourceType }>();
  const toMake: Array<{ indexId: string; name: string; slug: string }> = [];
  for (const index of sources.indexes) {
    const existing = await indexDataSourceFor(index.id);
    if (existing) {
      reused.set(index.id, { id: existing.id, name: existing.name, type: existing.type as DataSourceType });
      continue;
    }
    requireAll(access, 'data-sources:edit');
    const dataSourceSlug = generateSlugFromName(index.name);
    if (!dataSourceSlug) throw new ToolRefusal(`The index "${index.name}" has no letters or digits to make a data source name from. Rename the index first.`);
    if (!(await isDataSourceSlugAvailable(dataSourceSlug))) {
      throw new ToolRefusal(`A data source with the address "${dataSourceSlug}" already exists, so one cannot be made for the index "${index.name}". Rename the index, or ask an admin to rename that data source.`);
    }
    toMake.push({ indexId: index.id, name: index.name, slug: dataSourceSlug });
  }
  // The data sources that will get tools: the person must be allowed to change each, as the admin's scaffold route requires
  for (const { id } of reused.values()) await requireChangeable(access, id, 'data-source');
  for (const { id } of sources.externals) await requireChangeable(access, id, 'data-source');
  return { sources, reused, toMake, model };
}

/** A message without its closing full stop, so a sentence added after it does not double it */
const plain = (message: string) => message.replace(/[.\s]+$/, '');

/** The refusal when no tool the assistant would answer with can be set up: the same for the preview and the real call */
const nothingToAnswerWith = (notReady: string[]) =>
  new ToolRefusal(`None of the tools could be set up, so there is nothing for the assistant to answer with${notReady.length ? `: ${plain(notReady.join('; '))}` : ''}.`);

/**
 * The tools of each data source the chat answers from, as create_chat_experience makes them: the
 * ones it adds (a new data source gets all of them) and the ones already there that it uses, and
 * those left out because they aren't set up. Refused as the real call would be when no data source
 * has a tool to add or one ready to use.
 */
async function previewTools(reused: Map<string, { id: string; name: string; type: DataSourceType }>, toMake: Array<{ name: string }>, externals: Array<{ id: string; name: string }>) {
  const sources = [
    ...[...reused.values()].map((s) => ({ dataSource: s.name, of: s })),
    ...toMake.map((s) => ({ dataSource: s.name, of: { name: s.name, type: 'search_index' as const } })),
    ...externals.map((s) => ({ dataSource: s.name, of: { id: s.id, name: s.name, type: 'search_index_external' as const } })),
  ];
  const plans = await Promise.all(sources.map(async ({ dataSource, of }) => ({ dataSource, ...(await plannedToolsFor(of)) })));
  if (plans.every((p) => p.adds.length === 0 && p.uses.length === 0)) throw nothingToAnswerWith(plans.flatMap((p) => p.notReady));
  return plans.map(({ dataSource, adds, uses, notReady }) => ({
    dataSource,
    ...(adds.length > 0 && { adds }),
    ...(uses.length > 0 && { uses }),
    ...(notReady.length > 0 && { leftOut: notReady }),
  }));
}

/** Runs one removal; a failure is logged and the item's name goes to `left` */
async function tryRemove(left: string[], describe: string, remove: () => Promise<unknown>, context: Record<string, string>): Promise<boolean> {
  try {
    await remove();
    return true;
  } catch (error) {
    logger.error('Removing something of a chat that could not be made failed', error instanceof Error ? error : new Error(String(error)), context);
    left.push(describe);
    return false;
  }
}

/**
 * Takes away what this call made, in an order that frees each item before what it depends on: the
 * experience, the tools (including any a failed tool-making left behind), the data sources, and
 * a tag after its item. Returns what could not be removed, by name.
 */
async function undo(made: Made, userId: string): Promise<string[]> {
  const left: string[] = [];
  let experienceLeft = false;
  // An experience is removed only by the id the service gave back: a row found by its address cannot be told from another call's
  // (the service removes its own row when it fails after saving it). If it failed without an id and a row is at the address, it is named, not touched.
  let unsure: string | undefined;
  if (!made.experience && made.saving) {
    const row = await getAIExperienceBySlug(made.saving.slug).catch(() => null);
    if (row) unsure = `a chat experience named "${row.name}" may have been saved at the address "${made.saving.slug}" (it cannot be told from one saved by someone else, so it was not removed; check it in Interakt)`;
  }
  if (made.experience) {
    const { id, name } = made.experience;
    if (await tryRemove(left, `the chat experience "${name}"`, () => deleteAIExperience(id, userId), { experienceId: id, userId })) await untagQuietly('ai-experience', id);
    else experienceLeft = true;
  }

  // The tools: those recorded, and any a failed tool-making left behind. Those are found on the data sources this call
  // touched as tools this person made that were not there before; a tool someone else added in the meantime is theirs and stays.
  const toolsToRemove = new Map(made.tools.map((t) => [t.id, t.name]));
  const looked = [...made.sources.map((s) => [s.id, new Set<string>()] as const), ...made.before];
  for (const [dataSourceId, had] of looked) {
    for (const tool of await getToolsByDataSourceId(dataSourceId).catch(() => [])) {
      if (!had.has(tool.id) && tool.createdBy === userId) toolsToRemove.set(tool.id, tool.name);
    }
  }
  let toolLeft = false;
  for (const [id, name] of toolsToRemove) {
    // A chat experience that could not be removed still uses its tools
    if (experienceLeft) { left.push(`the tool "${name}"`); toolLeft = true; continue; }
    if (await tryRemove(left, `the tool "${name}"`, () => deleteTool(id, userId), { toolId: id, userId })) await untagQuietly('tool', id);
    else toolLeft = true;
  }

  for (const { id, name } of made.sources) {
    // A data source whose tools are still there cannot go
    if (toolLeft) { left.push(`the data source "${name}"`); continue; }
    if (await tryRemove(left, `the data source "${name}"`, () => deleteDataSource(id, userId), { dataSourceId: id, userId })) await untagQuietly('data-source', id);
  }
  if (unsure) left.push(unsure);
  return left;
}

/** A tag left behind is a stale row the hourly sweep removes, so it is only logged */
async function untagQuietly(kind: DemoKind, id: string): Promise<void> {
  try {
    await untagDemo(kind, id);
  } catch (error) {
    logger.error('Removing the demo tag of a removed item failed', error instanceof Error ? error : new Error(String(error)), { kind, itemId: id });
  }
}

const createChatExperienceTool = setupTool({
  name: 'create_chat_experience',
  title: 'Create chat experience',
  areas: ['chat'],
  description:
    'Creates an AI chat assistant that answers from the managed indexes (indexIds) and/or external indexes (externalSourceIds) you made, and marks everything it makes as a demo made by this app. '
    + 'It makes the data source for an index that has none, and the four tools the assistant uses (search, inspect, enumerate, find record) where they are missing; tools that already exist are reused as they are. Search and find-record results are shown as cards with the title, image, price and link fields found in the data. '
    + 'The assistant answers with the system default chat model unless you name a model; it spends AI tokens only when someone chats with it. topics (optional) limits it to those subjects and spends a few tokens once, now. '
    + 'Call this with preview: true to see what would be made (the data sources and tools, the model, the persona, the topics) and show that to the person before making it. '
    + 'If the experience cannot be made, what this call made is removed again. Then call try_experience to ask it a question (spends tokens), and share_experience to get the embed code.',
  inputSchema: createSchema,
  async run(input, { access, clientId, grantId }) {
    const slug = experienceSlug(input.name, 'chat');
    const { sources, reused, toMake, model } = await checkBeforeCreating(access, input, slug);

    if (input.preview) {
      return previewResult('create_chat_experience', {
        willMake: {
          chatExperience: { name: input.name, address: slug },
          answersFrom: [...sources.indexes.map((s) => ({ kind: 'index', name: s.name })), ...sources.externals.map((s) => ({ kind: 'external index', name: s.name }))],
          ...(toMake.length > 0 && { dataSourcesMade: toMake.map((t) => t.name) }),
          tools: await previewTools(reused, toMake, sources.externals),
          toolsNote: 'A tool made now that cannot be set up yet (for example Find Record when no name or code fields are found) is left out of the assistant, and the answer says why.',
          model: input.model ?? 'the system default chat model',
          persona: { ...(input.persona.assistantName && { name: input.persona.assistantName }), tone: input.persona.tone, instructions: input.persona.instructions ? 'yours' : 'written from the name, the description and the tools', ...(input.persona.focus?.length && { focus: input.persona.focus }) },
          topics: input.topics?.length ? input.topics : 'any question (no topic limit)',
          demo: input.demo ?? input.name,
        },
        choices: {
          model: 'Pass model (and provider) to answer with another chat model. A chat spends AI tokens only when someone asks it something.',
          persona: `Pass persona.assistantName, persona.tone (${TONES.join(', ')}), persona.instructions and persona.focus.`,
          topics: 'Pass topics to answer only questions about those subjects; setting them up spends a few AI tokens once.',
        },
      });
    }
    const who: DemoMaker = { userId: access.userId, clientId, grantId };
    const label = input.demo ?? input.name;
    const made: Made = { sources: [], tools: [], before: new Map() };

    try {
      // New data sources, one for each index that had none
      const dataSourceIds = new Map<string, string>([...reused].map(([indexId, { id }]) => [indexId, id]));
      for (const item of toMake) {
        const created = await createDataSource(createDataSourceSchema.parse({ type: 'search_index', name: item.name, slug: item.slug, config: { searchIndexId: item.indexId } }), access.userId);
        // Tagged right away, so a failure after this still leaves it found by the clean-up
        made.sources.push({ id: created.id, name: created.name });
        await tagDemo('data-source', created.id, who, label);
        dataSourceIds.set(item.indexId, created.id);
      }
      const allIds = [...new Set([...dataSourceIds.values(), ...sources.externals.map((s) => s.id)])];

      // The tools of each data source; those made now are tagged and given their display
      const usable: Tool[] = [];
      const madeNow = new Set<string>();
      for (const dataSourceId of allIds) {
        // What a reused data source has now, so tools made before a failure are found; a data source made here has only this call's tools
        if (!made.sources.some((m) => m.id === dataSourceId)) made.before.set(dataSourceId, new Set((await getToolsByDataSourceId(dataSourceId)).map((t) => t.id)));
        const { created, all } = await ensureToolsForDataSource(dataSourceId, access.userId);
        for (const tool of created) {
          made.tools.push({ id: tool.id, name: tool.name });
          madeNow.add(tool.id);
          await tagDemo('tool', tool.id, who, label);
        }
        const saved = await getDataSourceById(dataSourceId);
        const candidates = (saved?.schema?.fields ?? []).filter((f) => f.isRetrievable !== false).map((f) => ({ name: f.name, role: f.role }));
        const display = toolDisplayFrom(suggestDisplay(candidates).picks);
        // Only the tools made now are given a display: a tool that was already there keeps its own
        if (display && created.length > 0) await applyResultDisplay(dataSourceId, created, display, access.userId);
        usable.push(...all.filter((t) => t.isActive));
      }

      const { ready, notReady } = await splitReadyToAssign(usable);
      if (ready.length === 0) {
        throw nothingToAnswerWith(notReady);
      }

      const guardrail = { enabled: false, rules: [] as unknown[], onBlock: { message: DEFAULT_BLOCK_MESSAGE } };
      made.saving = { slug, name: input.name };
      const created = await createAIExperience(createAIExperienceSchema.parse({
        name: input.name,
        slug,
        description: input.description,
        pipelineMode: 'deterministic',
        personaConfig: {
          ...(input.persona.assistantName && { name: input.persona.assistantName }),
          tone: input.persona.tone,
          systemInstructions: input.persona.instructions ?? generateSystemInstructions(input.name, input.description ?? '', ready),
          ...(input.persona.focus?.length && { focusAreas: input.persona.focus }),
          // The polite reply to a question outside the topics names them
          ...(input.topics?.length && { businessDomains: input.topics }),
          responseFormats: DEFAULT_RESPONSE_FORMATS,
        },
        guardrailConfig: {
          inputGuardrail: input.topics?.length
            ? { ...guardrail, enabled: true, rules: [topicGuardrail(input.topics)] }
            : guardrail,
          outputGuardrail: guardrail,
        },
        sessionConfig: {},
        accessConfig: { rateLimits: {} },
        observabilityConfig: {},
        ...model,
        toolIds: ready.map((t) => t.id),
      }), access.userId);
      made.experience = { id: created.id, name: created.name };
      const tagged = await tagDemo('ai-experience', created.id, who, label);

      const rule = (created.guardrailConfig?.inputGuardrail?.rules ?? []).find((r) => r.type === 'topic_gate');
      const learned = ((rule?.config as { termEmbeddings?: unknown[] } | undefined)?.termEmbeddings ?? []).length > 0;
      const notes = [
        ...notReady.map((reason) => `Left out of the assistant: ${reason}`),
        ...(input.topics?.length && !learned ? ['The topics could not be set up: the rule was saved without the terms it matches on (the embedding model did not answer), so every question is let through. Open the experience in Interakt, go to its guardrails and save the topics again once the model works.'] : []),
      ];
      const sourceList = [
        ...sources.indexes.map((s) => ({ kind: 'index', name: s.name })),
        ...sources.externals.map((s) => ({ kind: 'external index', name: s.name })),
      ];
      return {
        data: {
          experienceId: created.id,
          slug: created.slug,
          name: created.name,
          model: input.model ?? 'default',
          sources: sourceList,
          tools: usable.map((t) => ({ name: t.name, operation: t.operation, made: madeNow.has(t.id), inExperience: ready.some((r) => r.id === t.id) })),
          notes,
          topics: !input.topics?.length ? 'off' : learned ? 'on' : 'could not be set up',
          demo: tagged,
          next: 'Call try_experience with this experienceId to ask it a question (spends AI tokens), then share_experience to get the embed code.',
        },
        summary: `Created chat experience "${created.name}" with ${ready.length} ${ready.length === 1 ? 'tool' : 'tools'} on ${sourceList.length} ${sourceList.length === 1 ? 'source' : 'sources'} (topics ${!input.topics?.length ? 'off' : learned ? 'on' : 'not set up'})`,
        target: { type: 'ai-experience', id: created.id, name: created.name },
      };
    } catch (error) {
      // Whatever was made, at whatever point it failed, is taken away; what could not be is named
      const left = await undo(made, access.userId);
      // What went wrong, in plain words only: what the person can fix is told as it is, anything else (an engine's or a model's own text) is not
      const expected = error instanceof ToolRefusal || (error instanceof AppError && error.status < 500);
      const reason = expected ? plain((error as Error).message) : 'an unexpected error (it is in the server log)';
      if (!expected) logger.error('Creating a chat experience failed', error instanceof Error ? error : new Error(String(error)), { userId: access.userId });
      if (left.length > 0) {
        const note = `The chat experience could not be created: ${reason}. These could not be removed: ${left.join(', ')}. Remove them in Interakt, or run clean_up_demo for this demo.`;
        return { data: { note, left }, summary: `Could not create chat experience "${input.name}"; ${left.length} ${left.length === 1 ? 'item' : 'items'} could not be removed`, target: { type: 'ai-experience', name: input.name }, outcome: 'failed' };
      }
      if (expected) throw new ToolRefusal(`${plain((error as Error).message)}.`);
      throw error;
    }
  },
});

// ── try a chat experience ────────────────────────────────────────────────────

const CHATS_PER_MINUTE = 10;
const ANSWER_CHARS = 600;
const FAILED_CHARS = 200;

type ChatExperience = NonNullable<Awaited<ReturnType<typeof getAIExperienceById>>>;

/** One question to a chat experience, as the playground asks it: a new conversation each time, counted as the admin testing and not traced. Always spends AI tokens. */
export async function tryChat(experience: ChatExperience, rawQuestion: string, wantSummary: boolean, access: UserAccess): Promise<{ data: Record<string, unknown> }> {
  await requireArea('chat');
  const question = rawQuestion.trim();
  if (!question) throw new ToolRefusal('The question is blank. Say what to ask the chat experience.');
  if (wantSummary) throw new ToolRefusal('A chat experience has no AI summary. Call again without summary.');
  if (!experience.isActive) throw new ToolRefusal('That chat experience is deactivated, so it cannot be asked. Activate it in its settings in Interakt, then try again.');
  const problem = await chatModelProblem(experience, CHAT, 'Set a model on the experience, or ask an admin to set a default.');
  if (problem) throw new ToolRefusal(problem);
  const { allowed, retryAfter } = rateLimiter.check(`admin-mcp-chat:${access.userId}`, CHATS_PER_MINUTE, 60_000);
  if (!allowed) throw new ToolRefusal(`That is more than ${CHATS_PER_MINUTE} chat questions in a minute (each spends AI tokens). Try again in ${retryAfter ?? 60} seconds.`);

  const run = async () => {
    let text = '';
    let shownAs: string | undefined;
    let turnedAway: string | undefined;
    let tokens: number | undefined;
    let failed: string | undefined;
    const calls = new Map<string, { name: string; ok?: boolean; results?: number }>();
    for await (const event of streamEvents<PipelineStreamEvent>(chatEventStream({ experience, message: question, analyticsSource: 'admin_test' }))) {
      if (event.type === 'content') text += event.text;
      else if (event.type === 'tool_call') calls.set(event.id, { name: event.name });
      else if (event.type === 'tool_result') {
        const call = calls.get(event.id);
        if (call) Object.assign(call, { ok: event.success, ...(event.resultCount !== undefined && { results: event.resultCount }) });
      } else if (event.type === 'preset') shownAs = event.preset;
      else if (event.type === 'classification' && (event.classification === 'blocked' || event.classification === 'off_topic')) turnedAway = event.classification;
      else if (event.type === 'done') tokens = event.usage?.totalTokens;
      else if (event.type === 'error') failed = cut(event.message, FAILED_CHARS);
    }
    return { text, shownAs, turnedAway, tokens, failed, toolsUsed: [...calls.values()] };
  };
  const result = await runWithTelemetryLevel('off', run);
  // A turn that failed, or answered with nothing, is a failed try (it may still have spent tokens)
  if (result.failed) throw new ToolRefusal(`The chat failed: ${plain(result.failed)}. The question may have spent AI tokens.`);
  if (!result.text.trim()) throw new ToolRefusal('The chat experience answered with nothing. The question may have spent AI tokens; check its model and tools in Interakt.');
  return {
    data: {
      answer: cut(result.text.trim(), ANSWER_CHARS),
      toolsUsed: result.toolsUsed,
      ...(result.shownAs && { shownAs: result.shownAs }),
      ...(result.turnedAway && { turnedAway: result.turnedAway === 'off_topic' ? 'The question was outside the topics, so it was turned away.' : 'The question was blocked by the experience\'s guardrails.' }),
      ...(result.tokens !== undefined && { tokens: result.tokens }),
      note: 'This question spent AI tokens.',
    },
  };
}

// ── share a chat experience ──────────────────────────────────────────────────

/** The embed snippet and the admin page of a chat experience, as the admin page and the embed route build them */
export async function shareChat(experience: ChatExperience, aiAppLink: boolean | undefined, access: UserAccess, previewLink?: boolean): Promise<SetupToolResult> {
  requireAll(access, 'ai-experiences:edit');
  await requireArea('chat');
  if (aiAppLink !== undefined) throw new ToolRefusal('A chat experience has no AI-app address, so aiAppLink does not apply. Call again without it.');
  await requireChangeable(access, experience.id, 'ai-experience');
  checkPreviewRequest(experience, previewLink);
  const base = publicBaseUrl();
  const snippet = buildEmbedSnippet({
    widget: 'chat',
    scriptUrl: `${base}${BUNDLE_PATH}`,
    containerId: DEFAULT_CONTAINER_ID.chat,
    accessToken: experience.accessToken,
    experienceName: experience.name,
    embedConfig: experience.accessConfig?.embedConfig ?? {},
  });
  // The one change, made last
  const previewPage = await applyPreview('chat', experience, previewLink, base, access.userId);
  return {
    data: {
      snippet,
      ...((experience.accessConfig?.allowedOrigins ?? []).length === 0 && { note: 'Any website may use this code. To restrict it, set allowed origins for the experience in Interakt.' }),
      adminPage: `${base}/ai-experiences/${experience.id}`,
      ...(previewPage && { previewPage }),
    },
    summary: `Shared chat experience "${experience.name}"${previewSummary(previewLink)}`,
    target: { type: 'ai-experience', id: experience.id, name: experience.name },
  };
}

export const CHAT_SETUP_TOOLS: SetupTool[] = [createChatExperienceTool];
