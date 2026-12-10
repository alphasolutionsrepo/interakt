// src/features/mcp-oauth/experience-tools.ts

/**
 * The search experience tools of the admin MCP endpoint, so an AI app can put a search on the
 * data it loaded or connected, try it and hand it to the person:
 *  - create_search_experience (change): an experience over managed indexes and/or external
 *    sources, with the fields it shows chosen from their names, tagged as a demo. An AI summary
 *    is off unless asked for, and asked for only when it can run.
 *  - try_experience (read): a real search through the experience, as the playground runs it:
 *    the top hits and, only when asked for, an AI summary (which spends AI tokens).
 *  - share_experience (change): the embed snippet, the admin page and, when asked, the AI-app
 *    (MCP) address of the experience.
 * try_experience and share_experience also take a chat experience: the kind is found from the id
 * and chat-tools.ts does the rest.
 *
 * As the other tools: each checks the person's role and area as the matching admin route does
 * (tool-guards.ts) and then calls the services the admin screens call. A summary written here
 * goes to the change record: names, counts and on/off only, never the access token, the snippet,
 * a search phrase, a hit's title or what a summary says.
 */

import 'server-only';

import { tryChat, shareChat } from './chat-tools';
import { tagDemo } from './demo-tag';
import { experienceSlug, readSources } from './experience-shared';
import { chatModelProblem } from './model-check';
import { publicBaseUrl } from './oauth-config';
import { isPaired } from './pairing';
import { applyPreview, checkPreviewRequest, PREVIEW_LINK_DESCRIPTION, previewSummary } from './preview-answer';
import { requireAll, requireAnyExperience, requireAnyOf, requireArea, requireChangeable } from './tool-guards';
import { previewInput, previewResult, readTool, setupTool, ToolRefusal, type ReadTool, type SetupTool } from './tool-types';

import { withAnalyticsSource } from '@/features/analytics/analytics-source-context';
import { prepareSummary, type PreparedSummary } from '@/features/chat/summary-stream';
import { BUNDLE_PATH, buildEmbedSnippet, DEFAULT_CONTAINER_ID } from '@/features/embed/build-snippet';
import { isAreaOn } from '@/features/feature-switches/feature-switches.service';
import { mcpUnreachableReason } from '@/features/mcp/mcp-endpoint';
import { shapeHit } from '@/features/mcp/mcp-results';
import { mcpUrl } from '@/features/mcp/mcp-setup';
import { SearchError } from '@/features/search/search.types';
import { displayFieldsOf, suggestDisplay, type DisplayCandidate, type DisplayPicks } from '@/features/search-experience/display-suggestions';
import { executeExperienceSearch, NoSourcesError } from '@/features/search-experience/experience-search';
import { createSearchExperienceSchema, slugSchema, summarizeAPIRequestSchema } from '@/features/search-experience/search-experience.schemas';
import { createSearchExperience, isSlugAvailable, updateSearchExperience, ValidationError } from '@/features/search-experience/search-experience.service';
import type { SearchExperienceWithIndexes } from '@/features/search-experience/search-experience.types';
import { refuseOverDailyCap } from '@/features/search-experience/summary-daily-cap';
import { runWithTelemetryLevel } from '@/features/telemetry';
import { rateLimiter } from '@/shared/api/rate-limit';
import { streamEvents } from '@/shared/api/stream-events';
import { createLogger } from '@/shared/logger/logger';
import { z } from '@/shared/validation/zod';

const logger = createLogger('admin-mcp-experience-tools');

const MAX_SOURCES = 10;
const MAX_FIELD_NAMES_TOLD = 30;
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
/** What the AI summary's model problems are worded for */
const SUMMARY = { needs: 'An AI summary', providerJob: 'writes summaries' };

// ── create_search_experience ─────────────────────────────────────────────────

const fieldName = z.string().min(1).max(100);

const createSchema = z.object({
  name: z.string().min(2).max(100).describe('The experience name, such as "Store search". Must not be used by another experience'),
  description: z.string().max(1000).optional(),
  demo: z.string().min(1).max(200).optional().describe('A label for the demo this experience belongs to. Default: the experience name. Use the same demo label on every item of one demo, so clean_up_demo removes them together'),
  indexIds: z.array(z.string().uuid()).max(MAX_SOURCES).default([]).describe('Managed indexes to search (indexId from create_index or the overview tool)'),
  externalSourceIds: z.array(z.string().uuid()).max(MAX_SOURCES).default([]).describe('External indexes to search (dataSourceId from connect_external_index or the overview tool)'),
  aiSummary: z.boolean().default(false).describe('Write an AI summary above the results. Off by default: it spends AI tokens on every search. Needs a default chat model'),
  display: z.object({
    title: fieldName.optional(),
    description: fieldName.optional(),
    link: fieldName.optional(),
    image: fieldName.optional(),
    price: fieldName.optional(),
  }).optional().describe('Field names to show for each result. Left out, they are chosen from the field names (title, description, url, image, price)'),
  preview: previewInput,
});

/** The fields the person named must be fields a result can show; refused with the ones that can be */
function checkChosen(chosen: DisplayPicks, candidates: DisplayCandidate[]): void {
  const names = new Set(candidates.map((c) => c.name));
  const unknown = Object.entries(chosen).filter(([, name]) => !names.has(name!)).map(([role, name]) => `display.${role} "${name}"`);
  if (unknown.length === 0) return;
  const shown = [...names].slice(0, MAX_FIELD_NAMES_TOLD).join(', ');
  throw new ToolRefusal(`${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not a field these sources can show. The fields are: ${shown || 'none'}${names.size > MAX_FIELD_NAMES_TOLD ? ', …' : ''}.`);
}

const createSearchExperienceTool = setupTool({
  name: 'create_search_experience',
  title: 'Create search experience',
  areas: ['search'],
  description:
    'Creates a search experience over the managed indexes (indexIds) and/or external indexes (externalSourceIds) you made, and marks it as a demo made by this app. '
    + 'The fields it shows for each result (title, description, link, image, price) are chosen from the field names unless you name them in display; the answer says what was chosen and what was not found. '
    + 'An AI summary is off unless aiSummary is true, and then needs a default chat model and AI summaries switched on (it spends AI tokens on every search). '
    + 'Call this with preview: true to see what would be made (the sources, the fields shown, the AI summary) and show that to the person before making it. '
    + 'Then call try_experience to see results, and share_experience to get the embed code.',
  inputSchema: createSchema,
  async run(input, { access, clientId, grantId }) {
    requireAll(access, 'search-experiences:edit');
    await requireArea('search');
    if (input.indexIds.length + input.externalSourceIds.length === 0) {
      throw new ToolRefusal('Say what to search: indexIds (from create_index) and/or externalSourceIds (from connect_external_index).');
    }
    const slug = experienceSlug(input.name, 'search');
    if (!slugSchema.safeParse(slug).success) throw new ToolRefusal('That name has too few letters or digits to make an address from. Choose another name.');
    if (!(await isSlugAvailable(slug))) throw new ToolRefusal(`A search experience with the address "${slug}" already exists. Choose another name.`);
    if (input.aiSummary) {
      await requireArea('ai-summaries');
      const problem = await chatModelProblem({}, SUMMARY, 'Call again with aiSummary false, or ask an admin to set one.');
      if (problem) throw new ToolRefusal(problem);
    }

    const sources = await readSources(access, input.indexIds, input.externalSourceIds, 'On the Search experiences page in Interakt, your role can still add this data source to a search experience.');
    checkChosen(input.display ?? {}, sources.candidates);
    const { picks, notes } = suggestDisplay(sources.candidates, input.display);
    // An experience shows one field per role for every source, so a source without the picked field shows nothing there: say which
    for (const [role, field] of Object.entries(picks)) {
      for (const source of sources.fieldsOf) {
        if (!source.fields.has(field!)) notes.push(`"${source.name}" has no field "${field}" for the ${role}, so its results show without a ${role}. Name a field every source has in display.${role}, or give the sources the same field names.`);
      }
    }
    const displayFields = displayFieldsOf(picks);
    const sourceList = [...sources.indexes.map((s) => ({ kind: 'index', name: s.name })), ...sources.externals.map((s) => ({ kind: 'external index', name: s.name }))];

    if (input.preview) {
      const fieldNames = [...new Set(sources.candidates.map((c) => c.name))];
      return previewResult('create_search_experience', {
        willMake: {
          searchExperience: { name: input.name, address: slug },
          searches: sourceList,
          aiSummary: input.aiSummary ? 'on (spends AI tokens on every search)' : 'off',
          shownForEachResult: picks,
          demo: input.demo ?? input.name,
        },
        ...(notes.length > 0 && { notes }),
        choices: {
          aiSummary: input.aiSummary ? 'Pass aiSummary false for no AI summary.' : 'Pass aiSummary true to add an AI summary above the results; it spends AI tokens on every search.',
          display: `Name other fields in display (title, description, link, image, price). Fields the sources can show: ${fieldNames.slice(0, MAX_FIELD_NAMES_TOLD).join(', ') || 'none'}${fieldNames.length > MAX_FIELD_NAMES_TOLD ? ', …' : ''}.`,
        },
      });
    }

    let created: SearchExperienceWithIndexes;
    try {
      created = await createSearchExperience(createSearchExperienceSchema.parse({
        name: input.name,
        slug,
        description: input.description,
        indexes: sources.indexes.map(({ id }, sortOrder) => ({ searchIndexId: id, sortOrder })),
        externalSources: sources.externals.map(({ id }, sortOrder) => ({ dataSourceId: id, sortOrder })),
        aiConfig: { enabled: input.aiSummary, summary: { enabled: input.aiSummary } },
        ...(displayFields.length > 0 && { displayConfig: { displayFields } }),
      }), access.userId);
    } catch (error) {
      // The service's own validation errors are written as plain sentences; anything else is told as a failure
      if (error instanceof ValidationError) throw new ToolRefusal(`${error.message}.`);
      throw error;
    }
    const tagged = await tagDemo('search-experience', created.id, { userId: access.userId, clientId, grantId }, input.demo ?? input.name);

    const count = sources.indexes.length + sources.externals.length;
    return {
      data: {
        experienceId: created.id,
        slug: created.slug,
        name: created.name,
        sources: sourceList,
        aiSummary: input.aiSummary,
        display: picks,
        notes,
        demo: tagged,
        next: 'Call try_experience with this experienceId to see results, then share_experience to get the embed code.',
      },
      summary: `Created search experience "${created.name}" on ${count} ${count === 1 ? 'source' : 'sources'} (AI summary ${input.aiSummary ? 'on' : 'off'})`,
      target: { type: 'search-experience', id: created.id, name: created.name },
    };
  },
});

// ── try_experience ───────────────────────────────────────────────────────────

const TOP_HITS = 5;
const SUMMARY_TEXT_CHARS = 600;
const SUMMARIES_PER_MINUTE = 10;
const SUMMARY_FAILED_CHARS = 200;
const MAX_SEARCH_PHRASE = 200;
const MAX_CHAT_QUESTION = 1000;
const summaryKey = (userId: string) => `admin-mcp-summary:${userId}`;
const limitMessage = (retryAfter?: number) => `That is more than ${SUMMARIES_PER_MINUTE} AI summaries in a minute. Try again in ${retryAfter ?? 60} seconds, or search without summary.`;

const trySchema = z.object({
  experienceId: z.string().uuid().describe('The id of the search or chat experience (from create_search_experience, create_chat_experience or the overview tool)'),
  query: z.string().min(1).max(MAX_CHAT_QUESTION).describe('What to search for (at most 200 characters), or the question to ask a chat experience (at most 1000)'),
  summary: z.boolean().default(false).describe('Also write the AI summary. Spends AI tokens: leave it out unless the person wants to see the summary. Only when the experience has an AI summary on'),
});

type Hit = { title: string; url: string | null };
type Summary = { text: string; noAnswer: boolean; tokens?: number } | { empty: true };

/** Decides how the AI summary of these hits is served (stored, joined or a new model call); the caller charges the daily cap for a new call only */
function prepareHitsSummary(experience: SearchExperienceWithIndexes, query: string, results: Array<{ id: string; index: { id: string; name: string }; fields: Record<string, unknown> }>, total: number): Promise<PreparedSummary> {
  return prepareSummary(experience, summarizeAPIRequestSchema.parse({ query, results, totalResults: total }));
}

/** Writes the AI summary as the playground does, reading its stream here; a failure is told in words */
async function summarize(prepared: PreparedSummary): Promise<Summary | { failed: string }> {
  const stream = prepared.stream();
  let text = '';
  let noAnswer = false;
  let tokens: number | undefined;
  for await (const event of streamEvents<{ type: string; text?: string; outcome?: string; message?: string; error?: string; usage?: { totalTokens?: number } }>(new Response(stream))) {
    if (event.type === 'content') text += event.text ?? '';
    else if (event.type === 'outcome') {
      noAnswer = event.outcome === 'no_answer';
      // A reply taken back (the model found no answer after some text) is no text
      if (noAnswer) text = '';
    } else if (event.type === 'done') tokens = event.usage?.totalTokens;
    else if (event.type === 'error') return { failed: cut(event.message ?? event.error ?? 'an unexpected error', SUMMARY_FAILED_CHARS) };
  }
  // Neither text nor an outcome: the model sent nothing, and nothing is counted
  if (!text.trim() && !noAnswer) return { empty: true };
  return { text: cut(text.trim(), SUMMARY_TEXT_CHARS), noAnswer, ...(tokens !== undefined && { tokens }) };
}

const NEEDS_WRITE_ACCESS = 'Trying an experience shows what its documents say, so it needs write access for this connection. Call request_write_access, then try again.';

const tryExperienceTool = readTool({
  name: 'try_experience',
  title: 'Try search experience',
  areas: ['playground'],
  description:
    'Tries a search experience or a chat experience (found from its id), as the Test page does. Nothing is changed, and it is not counted as real traffic. It shows what the documents say, so it needs write access for this connection (see request_write_access). '
    + 'A search experience: searches for a phrase and returns the number of results and the top 5 (title and link). Set summary to true to also write the AI summary: that spends AI tokens (at most 10 summaries a minute), so do it only when the person wants to see it. '
    + 'A chat experience: asks it one question (up to 1000 characters) in a new conversation and returns its answer, the tools it used and the card layout it chose. Every chat try spends AI tokens (at most 10 a minute), and summary does not apply. '
    + 'If the results look wrong (no title, no link), check the fields with check_index or the notes from create_search_experience.',
  inputSchema: trySchema,
  async run({ experienceId, query, summary: wantSummary }, { access, grantId }) {
    requireAll(access, 'playground:use');
    // What a try returns is the documents' own words (titles, links, a summary written from them), and a summary spends tokens:
    // like check_index's sample document, that goes only to a connection its person granted write access
    if (!(await isPaired(grantId))) throw new ToolRefusal(NEEDS_WRITE_ACCESS);
    await requireArea('playground');
    const kindFound = await requireAnyExperience(experienceId);
    if (kindFound.kind === 'chat') return tryChat(kindFound.experience, query, wantSummary, access);
    await requireArea('search');
    if (query.length > MAX_SEARCH_PHRASE) throw new ToolRefusal(`A search phrase can be at most ${MAX_SEARCH_PHRASE} characters; this one has ${query.length}. Shorten it and try again.`);
    if (wantSummary) await requireArea('ai-summaries');
    const { experience } = kindFound;
    if (!experience.isActive) throw new ToolRefusal('That search experience is deactivated, so it cannot be searched. Activate it in its settings in Interakt, then try again.');
    if (wantSummary) {
      if (!experience.aiConfig.enabled || !experience.aiConfig.summary.enabled) {
        throw new ToolRefusal('This experience has no AI summary, so none was made. Turn it on in its settings in Interakt, or call again without summary.');
      }
      const problem = await chatModelProblem(experience.aiConfig, SUMMARY, 'Call again without summary, or ask an admin to set one.');
      if (problem) throw new ToolRefusal(problem);
      // Looked at here so a person over the cap is refused before any search; counted when a summary is asked of the model (below), also if it then fails or comes back empty
      const { remaining, retryAfter } = rateLimiter.peek(summaryKey(access.userId), SUMMARIES_PER_MINUTE, 60_000);
      if (remaining === 0) throw new ToolRefusal(limitMessage(retryAfter));
    }

    // As the playground route runs it: counted as an admin test, not traced, query understanding as configured
    const run = () => withAnalyticsSource('admin_test', async () => {
      const { results, hitOrigins, failedSources } = await executeExperienceSearch(experience, { query, page: 1, pageSize: TOP_HITS }, { source: 'admin_test', signedInAdmin: false });
      const hits = results.hits.flatMap((hit) => {
        const origin = hitOrigins.get(hit);
        return origin ? [{ hit, origin }] : [];
      });
      const top: Hit[] = hits.map(({ hit, origin }) => {
        const shaped = shapeHit(hit, origin, experience.displayConfig);
        return { title: shaped.title, url: shaped.url };
      });
      // The limits are charged now: the search worked and a summary is about to spend tokens. The
      // experience's daily cap first: once it is reached the search still answers, without a summary,
      // and the person's per-minute limit is not charged for a summary that is not made
      const wantsOne = wantSummary && hits.length > 0;
      // (a stored or running identical summary is not a new model call and is not counted)
      const prepared = wantsOne ? await prepareHitsSummary(experience, query, hits.map(({ hit, origin }) => ({ id: hit.id, index: { id: origin.id, name: origin.name }, fields: hit.source })), results.total.value) : null;
      const overCap = prepared ? await refuseOverDailyCap(experience, prepared) : null;
      const charge = wantsOne && !overCap ? rateLimiter.check(summaryKey(access.userId), SUMMARIES_PER_MINUTE, 60_000) : undefined;
      if (charge && !charge.allowed) {
        prepared?.whenNoModelCall?.(); // the day's count taken above is given back
        throw new ToolRefusal(limitMessage(charge.retryAfter));
      }
      const summarized = overCap
        ? { failed: overCap.message }
        : charge && prepared
          ? await summarize(prepared)
          : undefined;
      return { total: results.total.value, partial: failedSources.length > 0, top, summarized };
    });
    let found: Awaited<ReturnType<typeof run>>;
    try {
      found = await runWithTelemetryLevel('off', run);
    } catch (error) {
      if (error instanceof NoSourcesError) throw new ToolRefusal('That search experience has no active index to search. Check its sources in Interakt.');
      if (error instanceof SearchError) {
        // The code only: the engine's own words may repeat the phrase
        logger.warn('A search tried through an AI app failed', { experienceId, userId: access.userId, code: (error as { code?: string }).code });
        throw new ToolRefusal('The search did not work: none of its sources answered. Check the sources in Interakt (their health), then try again.');
      }
      throw error;
    }

    const { summarized } = found;
    const spent = summarized && 'text' in summarized;
    const empty = summarized && 'empty' in summarized;
    return {
      data: {
        total: found.total,
        ...(found.partial && { partial: true }),
        // Both notes when both apply: the summary's does not replace the one about incomplete results
        ...((found.partial || spent) && { note: [found.partial && 'One of the sources did not answer, so these results are incomplete.', spent && 'The summary spent AI tokens.'].filter(Boolean).join(' ') }),
        top: found.top,
        ...(summarized && ('failed' in summarized ? { summaryFailed: `The summary failed: ${summarized.failed}` } : empty ? { summaryNote: 'No summary came back.' } : { summary: summarized })),
        ...(wantSummary && !summarized && { summaryNote: 'There were no results, so no summary was made.' }),
      },
    };
  },
});

// ── share_experience ─────────────────────────────────────────────────────────

const shareSchema = z.object({
  experienceId: z.string().uuid().describe('The id of the search or chat experience'),
  aiAppLink: z.boolean().optional().describe('true: let AI apps such as Claude and ChatGPT search this experience at its own address (anyone with the address can search what it shows). false: stop that. Left out: unchanged'),
  previewLink: z.boolean().optional().describe(PREVIEW_LINK_DESCRIPTION),
});

/** What the AI-app address is, and whether it answers now (the endpoint's own checks, plus the AI apps switch), with what to do when it does not */
async function aiAppAnswer(experience: SearchExperienceWithIndexes, on: boolean, base: string) {
  if (!on) return { on: false };
  const reason = mcpUnreachableReason({ mcpAccess: 'open', isActive: experience.isActive, isBuiltIn: experience.isBuiltIn });
  const problems = [
    ...(reason === 'inactive' ? ['The experience is deactivated, so the address will not answer: activate it on its page in Interakt.'] : []),
    ...(reason === 'built-in' ? ['This is a built-in experience, which AI apps cannot reach.'] : []),
    ...((await isAreaOn('ai-apps')) ? [] : ["AI apps are switched off in Settings, so the address won't answer until they're on: an admin turns them on in Settings → Features."]),
  ];
  return {
    on: true,
    url: mcpUrl(base, experience.slug),
    note: 'Anyone with this address can search what the experience shows.',
    answersNow: problems.length === 0,
    ...(problems.length > 0 && { problems }),
  };
}

const shareExperienceTool = setupTool({
  name: 'share_experience',
  title: 'Share search experience',
  description:
    'Returns what the person needs to use a search or chat experience (found from its id): the code to paste into a web page (the search or chat widget), and the page in Interakt where they manage it. '
    + 'With previewLink true it also makes a preview page, a link to a page of Interakt that shows the experience working (search or chat), so you can end with "here is the demo" and the link (previewPage.url); anyone with the link can use the experience for 30 days (previewPage.expiresAt), a new link replaces the old one, and false turns it off at once. Left out, the answer includes the link now in force, if any. A built-in experience has no preview page. '
    + 'With aiAppLink true on a search experience it also turns on its own AI-app (MCP) address, which anyone who has it can use to search what the experience shows; false turns it off again. A chat experience has no AI-app address, and aiAppLink is refused for it. '
    + 'The embed code holds the experience\'s public access token: give it to the person only. Works on any experience you may change.',
  inputSchema: shareSchema,
  async run({ experienceId, aiAppLink, previewLink }, { access }) {
    requireAnyOf(access, 'search-experiences:edit', 'ai-experiences:edit');
    // A kind the role may not edit reads as not found, so the answer does not say what kind an id is
    const found = await requireAnyExperience(experienceId, { search: 'search-experiences:edit', chat: 'ai-experiences:edit' }, access);
    if (found.kind === 'chat') return shareChat(found.experience, aiAppLink, access, previewLink);
    requireAll(access, 'search-experiences:edit');
    await requireArea('search');
    const { experience } = found;
    await requireChangeable(access, experienceId, 'search-experience');
    checkPreviewRequest(experience, previewLink);

    const base = publicBaseUrl();
    const snippet = buildEmbedSnippet({
      widget: 'search',
      scriptUrl: `${base}${BUNDLE_PATH}`,
      containerId: DEFAULT_CONTAINER_ID.search,
      accessToken: experience.accessToken,
      experienceName: experience.name,
      embedConfig: {},
    });
    const aiApp = aiAppLink === undefined ? undefined : await aiAppAnswer(experience, aiAppLink, base);
    // The one change is made last, after everything that can fail, so a failure before it leaves the experience as it was
    if (aiAppLink !== undefined && (experience.mcpAccess === 'open') !== aiAppLink) {
      await updateSearchExperience(experienceId, { mcpAccess: aiAppLink ? 'open' : 'off' }, access.userId);
    }
    // The AI-app change is already made: a failed preview change is told in the answer rather than thrown, so the app knows what changed
    let previewChanged = true;
    const previewPage = await applyPreview('search', experience, previewLink, base, access.userId).catch((error: unknown) => {
      if (aiAppLink === undefined) throw error;
      previewChanged = false;
      logger.error('Sharing a search experience: the preview page could not be changed', error instanceof Error ? error : new Error(String(error)), { experienceId });
      return { on: false as const, problem: `The AI-app link was ${aiAppLink ? 'turned on' : 'turned off'}, but the preview page could not be changed. Call again with previewLink to try again.` };
    });
    return {
      data: {
        snippet,
        ...(!experience.isActive && { deactivated: 'This experience is deactivated, so the widget shows no results until it is activated: activate it on its page in Interakt.' }),
        ...(experience.allowedOrigins.length === 0 && { note: 'Any website may use this code. To restrict it, set allowed origins for the experience in Interakt.' }),
        adminPage: `${base}/search-experiences/${experienceId}`,
        ...(aiApp && { aiApp }),
        ...(previewPage && { previewPage }),
      },
      summary: `Shared search experience "${experience.name}"${aiAppLink === undefined ? '' : `; AI-app link ${aiAppLink ? 'on' : 'off'}`}${previewSummary(previewLink, previewChanged)}`,
      target: { type: 'search-experience', id: experienceId, name: experience.name },
    };
  },
});

export const EXPERIENCE_SETUP_TOOLS: SetupTool[] = [createSearchExperienceTool, shareExperienceTool];
export const EXPERIENCE_READ_TOOLS: ReadTool[] = [tryExperienceTool];
