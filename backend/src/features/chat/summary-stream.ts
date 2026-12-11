// src/features/chat/summary-stream.ts

/**
 * AI summary of search results, as a server-sent event stream.
 *
 * Shared by the public summarize API (/api/v1/summarize) and the admin playground
 * route, so both produce the same summary from the same prompt.
 */

import 'server-only';

import { v4 as uuidv4 } from 'uuid';
import { describeError } from '@/shared/api/response';
import { createLogger } from '@/shared/logger/logger';
import * as aiService from '@/features/ai-service/ai-service.service';
import type { ChatMessage } from '@/features/ai-service/ai-service.types';
import { ATTR, flushTelemetry, shouldLogContent, withSpan } from '@/features/telemetry';
import type {
  SearchExperienceWithIndexes,
  ChatStreamEvent,
  DocumentReference,
  SummarizeAPIRequest,
} from '@/features/search-experience/search-experience.types';
import { USAGE_METADATA } from '@/features/analytics/analytics.types';
import { AnswerGate, type GateEvent } from '@/features/chat/summary-answer-gate';
import { CitationMarkerStripper } from '@/features/chat/summary-citation-markers';
import { buildSummarySources, citedSources, type SummaryResultInput, type SummarySource } from '@/features/chat/summary-sources';
import { formatFieldsForContext, summarySystemVariables } from '@/features/chat/prompt-builder';
import { loadStepTemplateWithin, promptSourceAttributes, promptUse, renderLoadedTemplate, type PromptSource } from '@/features/prompt-templates/prompt-template.step-prompt';
import { SEARCH_SUMMARY_NO_ANSWER_RULE } from '@/features/prompt-templates/prompt-template.defaults';
import { resolveSummaryLanguage, summaryLanguageLine } from '@/features/chat/summary-language';
import { selectFieldPassages } from '@/features/chat/summary-context';
import { runningSummary, startSummaryRun, storedSummary, summaryKey, type SummaryRun } from '@/features/chat/summary-reuse';
import { acquireSummarySlot, summaryWaitForSlotMs, type SummarySlot } from '@/features/chat/summary-slots';
import { contentForLog } from '@/features/telemetry/log-content';
import { inputsOfRequest, runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';

const logger = createLogger('summary-stream');

const SUMMARY_TEMPERATURE = 0.3;
/** What a visitor is told when no place for a model call came free in time (the widget shows its "isn't available right now" note on any error) */
export const SUMMARY_BUSY_MESSAGE = "The AI summary isn't available right now.";
export const SUMMARY_BUSY_CODE = 'SUMMARY_BUSY';
/** How long the two summary prompt templates may take to read before the shipped text is used (the model call must not wait on the database) */
export const SUMMARY_PROMPT_LOAD_MS = 1500;
/** A shared run that failed, as joiners and replays see it: plain, and not mistaken for "busy" */
export const SUMMARY_FAILED_CODE = 'SUMMARY_FAILED';

// ============================================================================
// SUMMARY STREAM
// ============================================================================

/**
 * Stream an AI summary of caller-supplied search results as SSE events:
 * `sources` (each page with its number, title and link), `outcome` (`answered`), then
 * `content` chunks (`text`; plain, or with [n] markers when the request asks `citations: 'inline'`), `citations` (the pages the answer cites), `done` (usage and
 * outcome), then `[DONE]`; an `error` event on failure.
 *
 * When none of the results answer the search the model replies NO_ANSWER: the stream sends
 * `outcome` `no_answer` and no text, and `done` says so. A NO_ANSWER that comes after some
 * text sends `outcome` `no_answer` last, which takes that text back. Shared by the public
 * summarize API and the admin playground route, so both produce the same summary.
 */
export async function createSummaryStream(
  experience: SearchExperienceWithIndexes,
  validated: SummarizeAPIRequest,
  options: PrepareOptions = {}
): Promise<ReadableStream<Uint8Array>> {
  return (await prepareSummary(experience, validated, options)).stream();
}

export interface PrepareOptions {
  /** Always a new model call: no stored answer is used, no running summary joined, nothing stored (the admin playground) */
  fresh?: boolean;
}

/** A summary decided once: reused, joined or needing a new model call */
export interface PreparedSummary {
  /**
   * True when stream() makes a new model call, which is what the experience's daily cap counts. False when it
   * replays a finished answer or joins one being written. Decided here, once, so a caller that charges the cap
   * for exactly these cannot be wrong when an answer expires or finishes before the stream starts.
   */
  needsNewCall: boolean;
  /** The events. Starts the model call when needsNewCall; call it inside the caller's analytics source and telemetry scope */
  stream(): ReadableStream<Uint8Array>;
  /**
   * Set by the caller that counted this summary against the daily cap (refuseOverDailyCap). stream() calls it when
   * its new call never reached the model (no place came free in time, or every listener left while it waited), so
   * that summary does not use up one of the day's summaries. Not called for a reused or joined summary.
   */
  whenNoModelCall?: () => void;
}

/**
 * Works out the summary of these results and decides what serves it: a stored answer (kept 1 hour), a
 * running identical summary to join, or a new model call (see summary-reuse). Call stream() to get the events.
 */
export async function prepareSummary(
  experience: SearchExperienceWithIndexes,
  validated: SummarizeAPIRequest,
  { fresh = false }: PrepareOptions = {}
): Promise<PreparedSummary> {
  const summaryConfig = experience.aiConfig.summary;

  // Both live templates, read together and each within one short limit (the shipped text when slower)
  const [systemTemplate, requestTemplate] = await Promise.all([
    loadStepTemplateWithin('search_summary', SUMMARY_PROMPT_LOAD_MS),
    loadStepTemplateWithin('search_summary_request', SUMMARY_PROMPT_LOAD_MS),
  ]);
  // The system part: the live "AI summary" prompt template, filled in from the experience's settings
  const system = renderLoadedTemplate('search_summary', undefined, systemTemplate, summarySystemVariables(experience));

  // Build the user prompt with search results
  // Cast validated.results to the expected type - Zod ensures these are present
  // Only the first maxResultsForContext results go to the model (token budget)
  const resultsForPrompt = (validated.results as SummaryResultInput[]).slice(0, summaryConfig.maxResultsForContext ?? 10);
  // One title and link per result, for the [n] lines the model reads and for the client
  const sources = buildSummarySources(resultsForPrompt, experience.displayConfig);
  // The request part: the live "AI summary request" template. Both are part of the messages the
  // reuse key hashes, so a new live version of either gives fresh answers, never a stored old one.
  const request = renderLoadedTemplate('search_summary_request', undefined, requestTemplate, summaryRequestVariables(
    validated.query,
    // Only the fields the experience lets the summary read (the titles and language come from the whole result)
    withContextFields(resultsForPrompt, summaryConfig.contextFields),
    validated.totalResults,
    validated.instruction,
    summaryConfig.contextCharsPerResult,
    resolveSummaryLanguage({ requested: validated.language, results: resultsForPrompt, indexes: experience.indexes }),
    sources
  ));

  // Build messages for AI
  const messages: ChatMessage[] = [
    { role: 'system', content: system.prompt },
    { role: 'user', content: request.prompt },
  ];

  const maxTokens = summaryConfig.maxTokens ?? 500;
  const key = fresh ? null : summaryKey({
    experienceId: experience.id,
    providerId: experience.aiConfig.providerId,
    modelId: experience.aiConfig.modelId,
    maxTokens,
    temperature: SUMMARY_TEMPERATURE,
    citations: validated.citations === 'inline' ? 'inline' : 'plain',
    messages,
    // The links and ids the client gets are part of the answer, though the model never reads them
    sources: sources.map(toDocumentReference),
  });
  const shared = key ? storedSummary(key) ?? runningSummary(key) : undefined;

  const visitorInputs = () => ({ ...inputsOfRequest(validated), experienceId: experience.id });
  const spanAttributes = () => ({
    [ATTR.EXPERIENCE_ID]: experience.id,
    [ATTR.EXPERIENCE_TYPE]: 'search',
    [ATTR.EXPERIENCE_SLUG]: experience.slug,
    [ATTR.SEARCH_RETURNED]: resultsForPrompt.length,
    // Which template versions wrote the prompt: the request part beside the system part
    ...promptSourceAttributes('search_summary', system.source),
    ...requestSourceAttributes(request.source),
    ...(shouldLogContent(experience.id) && { [ATTR.SEARCH_QUERY]: validated.query }),
  });

  const prepared: PreparedSummary = {
    needsNewCall: !shared,
    stream: () => {
      // The answer or running summary found above: listened to even if it has since failed (this request then gets
      // the same error as its other listeners, and was not counted by the cap). Only when it was abandoned, or when
      // nothing was found (an identical one may have started meanwhile, from a request that prepared at the same
      // time), look again: a new call only when there is nothing to listen to. A shared run that was abandoned in
      // that instant can start one uncounted call; a request that decided "new call" was counted, so at the same
      // instant the cap can be one too many.
      const run = shared?.canBeListenedTo ? shared : key ? (runningSummary(key) ?? storedSummary(key)) : undefined;
      // Counted as a new call but joins or replays one that started meanwhile: no model call, the unit goes back
      if (run && prepared.needsNewCall) prepared.whenNoModelCall?.();
      return run ? listenToShared(run) : startNewCall();
    },
  };
  return prepared;

  /** A reused or joined summary: the same events, a light trace of its own (shown, outcome, reused) and no model call */
  function listenToShared(run: SummaryRun): ReadableStream<Uint8Array> {
    let leave!: () => void;
    const left = new Promise<boolean>((resolve) => { leave = () => resolve(true); });
    const stream = run.listen(leave);
    void runWithVisitorInputs(visitorInputs(), () => withSpan(
      { name: 'search_experience.summary', experienceId: experience.id, attributes: { ...spanAttributes(), [ATTR.SUMMARY_REUSED]: true }, errorFor: (failure: string | undefined) => failure },
      async (span): Promise<string | undefined> => {
        const cancelledFirst = await Promise.race([left, run.settled.then(() => false)]);
        if (cancelledFirst) {
          span.setAttribute(ATTR.SUMMARY_CANCELLED, true);
          return undefined;
        }
        if (run.outcome) span.setAttribute(ATTR.SUMMARY_OUTCOME, run.outcome);
        // The run this request listened to failed: its trace says so too
        if (run.busy) span.setAttribute(ATTR.SUMMARY_BUSY, true);
        return run.failed ? (run.busy ? busyFailure() : 'The shared AI summary failed') : undefined;
      },
    )).catch((error) => logger.warn('The trace of a reused summary failed', { experienceId: experience.id, message: (error as Error)?.message }));
    return stream;
  }

  /** A new model call, run for this caller and any identical request that joins it */
  function startNewCall(): ReadableStream<Uint8Array> {
    const run = startSummaryRun(key);
    const stream = run.listen(undefined, true);
    // One trace per summary (search_experience.summary), with the model call nested
    // in it, so summaries show on the Traces page next to searches and chat turns.
    // The query and filters the visitor sent are known to the model call and the span below
    void runWithVisitorInputs(visitorInputs(), () => withSpan(
      { name: 'search_experience.summary', experienceId: experience.id, attributes: spanAttributes(), errorFor: (failure: string | undefined) => failure },
      (span) => streamSummary(run, span),
    )).catch((error) => {
      // streamSummary answers its own failures; this only keeps a failure of the trace itself from leaving listeners waiting
      logger.error('A summary run failed', error as Error, { experienceId: experience.id });
      run.finish({ failed: true });
    });
    return stream;
  }

  /** What the trace says when no place came free in time */
  function busyFailure(): string {
    return `No place free for the AI summary within ${Math.round(summaryWaitForSlotMs() / 1000)} seconds`;
  }

  /** Returns why the summary failed, for its trace (the span ends in error), or nothing */
  async function streamSummary(
    run: SummaryRun,
    span: { setAttribute(key: string, value: boolean | string): unknown },
  ): Promise<string | undefined> {
    const encoder = new TextEncoder();
    // Set when every listener has gone away (a new search, Stop, a closed page). A cancel is
    // not a failure: the model request is aborted at once and nothing more is written.
    const isCancelled = () => run.abort.signal.aborted;
    // Tells an answer from NO_ANSWER as the text arrives; its outcome is what gets recorded
    const gate = new AnswerGate();
    let answer = '';
    let usage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined;
    let failed = false;
    let busy = false;
    const send = (event: ChatStreamEvent | '[DONE]') => {
      if (isCancelled()) return;
      run.write(encoder.encode(`data: ${event === '[DONE]' ? event : JSON.stringify(event)}\n\n`));
    };
    const finish = async () => {
      await flushTelemetry();
      if (!isCancelled()) run.finish({ outcome: gate.outcome, failed, busy });
    };
    // Plain text unless the caller asked for the [n] markers; `answer` (what the citations
    // are read from) always keeps the model's own text
    const markers = validated.citations === 'inline' ? null : new CitationMarkerStripper();
    const sendText = (text: string) => {
      if (text) send({ type: 'content', text, content: text });
    };
    const forward = (events: GateEvent[]) => {
      for (const event of events) {
        if (event.type === 'outcome') {
          send({ type: 'outcome', outcome: event.outcome });
        } else {
          answer += event.text;
          sendText(markers ? markers.push(event.text) : event.text);
        }
      }
    };
    // The model has finished: whatever the gate still holds is part of the reply, so the
    // outcome is decided and sent. Runs once, and before the model call's usage is written
    // (streamChat reads usageMetadata as its stream ends), so every record agrees.
    let replyEnded = false;
    const endReply = () => {
      if (replyEnded) return;
      replyEnded = true;
      forward(gate.end());
      // A piece held for a marker that never came; a reply taken back (NO_ANSWER) sends none
      if (markers && gate.outcome !== 'no_answer') sendText(markers.end());
    };
    // Only an outcome decided before a cancel or a failure is recorded on the trace
    const recordDecidedOutcome = () => {
      if (gate.outcome) span.setAttribute(ATTR.SUMMARY_OUTCOME, gate.outcome);
    };
    // A cancel is not a failure: mark the trace, note it, and end quietly
    const endCancelled = async (): Promise<undefined> => {
      recordDecidedOutcome();
      span.setAttribute(ATTR.SUMMARY_CANCELLED, true);
      logger.info('Summary cancelled by the client', { experienceId: experience.id });
      await finish();
      return undefined;
    };

    // A place for the model call, held until it ends (finish, error or abort)
    let slot: SummarySlot | null = null;
    try {
      slot = await acquireSummarySlot(run.abort.signal);
      if (!slot) {
        // Never reached the model: the day's count taken for it is given back
        prepared.whenNoModelCall?.();
        if (isCancelled()) return await endCancelled();
        // No place came free in time: the visitor sees the same note as for any summary that isn't available
        logger.warn('A summary gave up waiting for a free place', { experienceId: experience.id, waitedMs: summaryWaitForSlotMs() });
        failed = true;
        busy = true;
        span.setAttribute(ATTR.SUMMARY_BUSY, true);
        send({ type: 'error', error: SUMMARY_BUSY_MESSAGE, code: SUMMARY_BUSY_CODE });
        await finish();
        return busyFailure();
      }

      logger.info('Starting summary generation', {
        experienceId: experience.id,
        providerId: experience.aiConfig.providerId,
        modelId: experience.aiConfig.modelId,
        configuredMaxTokens: summaryConfig.maxTokens,
        effectiveMaxTokens: maxTokens,
      });

      const generator = aiService.streamChat(messages, {
        providerId: experience.aiConfig.providerId ?? undefined,
        modelId: experience.aiConfig.modelId ?? undefined,
        maxTokens,
        temperature: SUMMARY_TEMPERATURE, // Lower temperature for summaries
        feature: 'search_experience_summary',
        // The system and request templates that wrote the prompt: one call, two versions
        prompts: [promptUse('search_summary', system.source), promptUse('search_summary_request', request.source)],
        // Links the model call to the experience and applies its trace level
        experienceId: experience.id,
        signal: run.abort.signal,
        // Recorded with the model call's usage, read as the model's stream ends. A reply that
        // ended normally is decided first; after a cancel nothing is decided that was not.
        // An empty reply has no outcome and records none.
        usageMetadata: () => {
          if (!isCancelled()) endReply();
          return gate.outcome ? { [USAGE_METADATA.summaryOutcome]: gate.outcome } : {};
        },
      });

      // Sources first, so a client can draw titled links as soon as the text arrives
      send({ type: 'sources', sources: sources.map(toDocumentReference) });

      for await (const chunk of generator) {
        // A cancel aborts the model request; this catches one already in hand
        if (isCancelled()) break;

        // After NO_ANSWER the rest of the reply is read and dropped, not aborted: an abort
        // would be recorded as a cancelled summary
        if (chunk.content) forward(gate.push(chunk.content));
        if (chunk.done && chunk.usage) {
          usage = {
            promptTokens: chunk.usage.inputTokens,
            completionTokens: chunk.usage.outputTokens,
            totalTokens: chunk.usage.totalTokens,
          };
        }
      }
      // The model call is over: its place goes to the next summary
      slot.release();

      if (isCancelled()) return await endCancelled();

      endReply();
      // None for an empty reply: nothing is shown, so nothing is counted
      const outcome = gate.outcome;
      recordDecidedOutcome();
      if (outcome === 'answered') {
        send({ type: 'citations', citations: citedSources(answer, sources) });
      }
      if (usage) send({ type: 'done', usage, messageId: uuidv4(), ...(outcome && { outcome }) });

      send('[DONE]');
      await finish();

      logger.info('Summary generated', {
        experienceId: experience.id,
        ...contentForLog({ query: validated.query }, experience.id, { maxChars: 50 }),
        resultCount: validated.results.length,
      });
      return undefined;
    } catch (error) {
      // The model call ended because the client went away
      if (isCancelled()) return await endCancelled();
      recordDecidedOutcome();

      // The same body an error response has: a plain message for visitors on a server
      // failure, the explanation for admins, and a request id. describeError logs it.
      failed = true;
      // Joiners and replays get the plain error, whoever started the run (an admin or MCP caller may be told more)
      if (!isCancelled()) {
        const own: ChatStreamEvent = { type: 'error', ...describeError(error, 500, { operation: 'summaryStream', experienceId: experience.id }).body };
        const shared: ChatStreamEvent = { type: 'error', error: SUMMARY_BUSY_MESSAGE, code: SUMMARY_FAILED_CODE };
        run.writeError(encoder.encode(`data: ${JSON.stringify(own)}\n\n`), encoder.encode(`data: ${JSON.stringify(shared)}\n\n`));
      }
      await finish();
      return error instanceof Error && error.message ? error.message : 'The AI summary failed';
    } finally {
      slot?.release();
    }
  }
}

function toDocumentReference(source: SummarySource): DocumentReference {
  return {
    id: source.id,
    indexId: source.indexId,
    indexName: source.indexName,
    title: source.title,
    n: source.n,
    ...(source.url && { url: source.url }),
  };
}

// ============================================================================
// PROMPT
// ============================================================================

function requestSourceAttributes(source: PromptSource) {
  return {
    [ATTR.PROMPT_REQUEST_TEMPLATE_ID]: source.templateId ?? '',
    [ATTR.PROMPT_REQUEST_TEMPLATE_VERSION]: source.version ?? 0,
    [ATTR.PROMPT_REQUEST_SOURCE]: source.source,
  };
}

/**
 * Each result with only the named fields, in the order the result has them. No names (unset or
 * empty) keeps every field. A name a result does not have is skipped. A dotted name (specs.sku)
 * matches a flat key of that name, or the part of a nested object it names ({ specs: { sku } },
 * also inside a list of objects): the object keeps only its ticked parts. A ticked parent (specs)
 * keeps the whole object and its flat dotted keys (specs.sku).
 */
export function withContextFields(results: SummaryResultInput[], names?: string[]): SummaryResultInput[] {
  if (!names?.length) return results;
  return results.map((r) => ({ ...r, fields: pickPaths(r.fields, names) as Record<string, unknown> }));
}

/** The parts of `value` the paths name; a path that ends at this value keeps it whole */
function pickPaths(value: unknown, paths: string[]): unknown {
  // A path into a list names parts of its objects: a plain value (tags.x on ["a"]) has none, so it goes
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === 'object').map((item) => pickPaths(item, paths));
  if (!value || typeof value !== 'object') return value;
  const kept: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (paths.some((p) => p === key || key.startsWith(`${p}.`))) {
      kept[key] = child;
      continue;
    }
    const below = paths.filter((p) => p.startsWith(`${key}.`)).map((p) => p.slice(key.length + 1));
    if (below.length === 0 || !child || typeof child !== 'object') continue;
    const picked = pickPaths(child, below);
    // An object with none of its parts here, or a list of them, says nothing: leave it out
    if (!isEmptyPick(picked)) kept[key] = picked;
  }
  return kept;
}

const isEmptyPick = (value: unknown): boolean =>
  Array.isArray(value) ? value.every(isEmptyPick) : !!value && typeof value === 'object' && Object.keys(value).length === 0;

/** What the "AI summary request" template is filled in with: the search, and the results the model reads */
export function summaryRequestVariables(
  query: string,
  results: SummaryResultInput[],
  totalResults?: number,
  instruction?: string,
  /** Characters of each long text field to read, chosen by relevance; unset keeps a 500-character cut */
  contextChars?: number,
  /** English name of the language to answer in (see resolveSummaryLanguage); unset matches the results */
  language: string | null = null,
  /** The titles the client gets (see buildSummarySources); unset works them out from the fields */
  sources: SummarySource[] = buildSummarySources(results)
): Record<string, string> {
  const resultsText = results
    .map((r, i) => {
      const { title, titleField: titleKey } = sources[i];
      // The title is already on the [n] line and the id means nothing to the model:
      // every token here is read before the first word appears
      const fields = Object.fromEntries(Object.entries(r.fields).filter(([key]) => key !== titleKey && key !== 'id'));
      const details = contextChars
        ? formatFieldsForContext(selectFieldPassages(fields, query, contextChars), contextChars + 50)
        : formatFieldsForContext(fields);
      return `[${i + 1}] ${title}${details ? `\n${details}` : ''}`;
    })
    .join('\n\n---\n\n');

  return {
    query,
    totalResults: totalResults ? String(totalResults) : '',
    resultCount: String(results.length),
    resultsText,
    instruction: instruction ?? '',
    // Last in the request, beside the request itself: the system part is shared by every summary, and
    // the language is per request
    languageLine: summaryLanguageLine(language),
    noAnswerRule: SEARCH_SUMMARY_NO_ANSWER_RULE,
  };
}
