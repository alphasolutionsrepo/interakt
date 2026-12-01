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
import { AnswerGate, type GateEvent } from '@/features/chat/summary-answer-gate';
import { CitationMarkerStripper } from '@/features/chat/summary-citation-markers';
import { buildSummarySources, citedSources, type SummaryResultInput, type SummarySource } from '@/features/chat/summary-sources';
import { buildSummarySystemPrompt, formatFieldsForContext } from '@/features/chat/prompt-builder';
import { resolveSummaryLanguage, summaryLanguageLine } from '@/features/chat/summary-language';
import { selectFieldPassages } from '@/features/chat/summary-context';
import { contentForLog } from '@/features/telemetry/log-content';
import { inputsOfRequest, runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';

const logger = createLogger('summary-stream');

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
export function createSummaryStream(
  experience: SearchExperienceWithIndexes,
  validated: SummarizeAPIRequest
): ReadableStream<Uint8Array> {
  const summaryConfig = experience.aiConfig.summary;

  // Build the system prompt using prompt builder (Core + Domain + Custom)
  const systemPrompt = buildSummarySystemPrompt({ experience });

  // Build the user prompt with search results
  // Cast validated.results to the expected type - Zod ensures these are present
  // Only the first maxResultsForContext results go to the model (token budget)
  const resultsForPrompt = (validated.results as SummaryResultInput[]).slice(0, summaryConfig.maxResultsForContext ?? 10);
  // One title and link per result, for the [n] lines the model reads and for the client
  const sources = buildSummarySources(resultsForPrompt, experience.displayConfig);
  const userPrompt = buildSummaryUserPrompt(
    validated.query,
    resultsForPrompt,
    validated.totalResults,
    validated.instruction,
    summaryConfig.contextCharsPerResult,
    resolveSummaryLanguage({ requested: validated.language, results: resultsForPrompt, indexes: experience.indexes }),
    sources
  );

  // Build messages for AI
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];

  // Create streaming response
  const encoder = new TextEncoder();
  // Set when the client goes away (a new search, Stop, a closed page). A cancel is
  // not a failure: the model request is aborted at once and nothing more is
  // written to the stream.
  let cancelled = false;
  const modelRequest = new AbortController();
  return new ReadableStream({
    // One trace per summary (search_experience.summary), with the model call nested
    // in it, so summaries show on the Traces page next to searches and chat turns.
    // The query and filters the visitor sent are known to the model call and the span below
    start: (controller) => runWithVisitorInputs({ ...inputsOfRequest(validated), experienceId: experience.id }, () => withSpan(
      {
        name: 'search_experience.summary',
        experienceId: experience.id,
        attributes: {
          [ATTR.EXPERIENCE_ID]: experience.id,
          [ATTR.EXPERIENCE_TYPE]: 'search',
          [ATTR.EXPERIENCE_SLUG]: experience.slug,
          [ATTR.SEARCH_RETURNED]: resultsForPrompt.length,
          ...(shouldLogContent(experience.id) && { [ATTR.SEARCH_QUERY]: validated.query }),
        },
      },
      (span) => streamSummary(controller, span),
    )),
    cancel: () => {
      cancelled = true;
      modelRequest.abort();
    },
  });

  async function streamSummary(
    controller: ReadableStreamDefaultController<Uint8Array>,
    span: { setAttribute(key: string, value: boolean | string): unknown },
  ) {
    // Tells an answer from NO_ANSWER as the text arrives; its outcome is what gets recorded
    const gate = new AnswerGate();
    let answer = '';
    let usage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined;
    const send = (event: ChatStreamEvent | '[DONE]') => {
      if (cancelled) return;
      controller.enqueue(encoder.encode(`data: ${event === '[DONE]' ? event : JSON.stringify(event)}\n\n`));
    };
    const finish = async () => {
      await flushTelemetry();
      if (!cancelled) controller.close();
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
    const endCancelled = async () => {
      recordDecidedOutcome();
      span.setAttribute(ATTR.SUMMARY_CANCELLED, true);
      logger.info('Summary cancelled by the client', { experienceId: experience.id });
      await finish();
    };

    try {
      const maxTokens = summaryConfig.maxTokens ?? 500;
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
        temperature: 0.3, // Lower temperature for summaries
        feature: 'search_experience_summary',
        // Links the model call to the experience and applies its trace level
        experienceId: experience.id,
        signal: modelRequest.signal,
        // Recorded with the model call's usage, read as the model's stream ends. A reply that
        // ended normally is decided first; after a cancel nothing is decided that was not.
        // An empty reply has no outcome and records none.
        usageMetadata: () => {
          if (!cancelled) endReply();
          return gate.outcome ? { summaryOutcome: gate.outcome } : {};
        },
      });

      // Sources first, so a client can draw titled links as soon as the text arrives
      send({ type: 'sources', sources: sources.map(toDocumentReference) });

      for await (const chunk of generator) {
        // A cancel aborts the model request; this catches one already in hand
        if (cancelled) break;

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

      if (cancelled) return await endCancelled();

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
    } catch (error) {
      // The model call ended because the client went away
      if (cancelled) return await endCancelled();
      recordDecidedOutcome();

      // The same body an error response has: a plain message for visitors on a server
      // failure, the explanation for admins, and a request id. describeError logs it.
      send({ type: 'error', ...describeError(error, 500, { operation: 'summaryStream', experienceId: experience.id }).body });
      await finish();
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

/**
 * Build user prompt for summary generation
 */
export function buildSummaryUserPrompt(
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
): string {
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

  let prompt = `Search query: "${query}"

${totalResults ? `Total results found: ${totalResults}` : ''}
Showing top ${results.length} results:

${resultsText}`;

  if (instruction) {
    prompt += `\n\nAdditional instruction: ${instruction}`;
  }

  // Last, beside the request itself: the system prompt is shared by every summary, and
  // the language is per request
  prompt += `\n\nAnswer the search query from these results, citing them by number. ${summaryLanguageLine(language)} If none of the results address the query at all, reply only NO_ANSWER, exactly as written and untranslated, instead of a summary; similar or related items do address it.`;

  return prompt;
}
