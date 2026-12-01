// src/features/search-experience/prompt-builder.ts

/**
 * System Prompt Builder
 *
 * Builds final system prompts with clear structure:
 *
 * 1. Core Instructions (from chat-system.md) - How the AI should behave
 * 2. Domain Context (from index names) - What data the AI has access to
 * 3. Custom Instructions (admin-configured) - Specific persona/rules for this experience
 * 4. Response Format Instructions - How to choose presets for visual responses
 * 5. Available Context (search results) - Data the AI can reference
 */

import type {
  SearchExperienceWithIndexes,
} from '@/features/search-experience/search-experience.types';
import type {
  ChatSessionConversationOrigin,
  ChatSessionActiveSearchContext,
} from './chat.utils';
import {
  formatResultsForAIContext,
  formatFocusedResultContext,
  buildPresetDecisionPrompt,
  MVP_PRESET_KEYS,
} from '@/features/response-presets';
import { getChatSystemPrompt, getSummarySystemPrompt } from '@/features/chat/prompts';

// ============================================================================
// DOMAIN CONTEXT BUILDER
// ============================================================================

/**
 * Build domain context from index names.
 * Just a hint for the AI - detailed context should come from custom instructions.
 */
function buildDomainContext(experience: SearchExperienceWithIndexes): string {
  const indexNames = experience.indexes
    .map((idx) => idx.searchIndex.displayName || idx.searchIndex.name)
    .filter(Boolean);

  if (indexNames.length === 0) {
    return '';
  }

  return `<domain>
You are an assistant with access to: ${indexNames.join(', ')}
</domain>`;
}

// ============================================================================
// CUSTOM INSTRUCTIONS BUILDER
// ============================================================================

/**
 * Format admin-provided custom instructions.
 * These allow customization of persona, tone, and specific rules.
 */
function buildCustomInstructions(customInstructions: string | undefined): string {
  if (!customInstructions?.trim()) {
    return '';
  }

  return `<custom_instructions>
## Experience-Specific Instructions

${customInstructions.trim()}
</custom_instructions>`;
}

// ============================================================================
// CHAT PROMPT BUILDER
// ============================================================================

export interface BuildChatPromptOptions {
  experience: SearchExperienceWithIndexes;
  /** Conversation origin - the initial search query when chat started (permanent, lightweight) */
  conversationOrigin?: ChatSessionConversationOrigin;
  /** Active search context - current search results (replaced on each search, max 6) */
  activeSearchContext?: ChatSessionActiveSearchContext;
}

/**
 * Build the complete system prompt for chat.
 *
 * Structure (in order of importance/positioning):
 * 1. Core Instructions - Fundamental behavior rules
 * 2. Domain Context - What the AI has access to
 * 3. Custom Instructions - Experience-specific persona/rules
 * 4. Response Format - How to choose presets for visual responses
 * 5. Conversation Origin - The search query that started this conversation (permanent)
 * 6. Focused Item - Specific item user is asking about (if any)
 * 7. Active Search Context - Current search results available for reference (replaceable)
 */
export function buildChatSystemPrompt(options: BuildChatPromptOptions): string {
  const {
    experience,
    conversationOrigin,
    activeSearchContext,
  } = options;

  const parts: string[] = [];

  // 1. Core Instructions (from markdown file) - Most important, goes first
  parts.push(getChatSystemPrompt());

  // 2. Domain Context - What data this AI works with
  const domainContext = buildDomainContext(experience);
  if (domainContext) {
    parts.push(domainContext);
  }

  // 3. Custom Instructions - Admin-configured persona/rules
  const customInstructions = buildCustomInstructions(
    (experience.aiConfig as unknown as { chat?: { customInstructions?: string } })?.chat?.customInstructions
  );
  if (customInstructions) {
    parts.push(customInstructions);
  }

  // 4. Response Format Instructions - How to choose presets
  // Use experience's enabled presets, or default to MVP presets
  const enabledPresets = (experience.aiConfig as unknown as { chat?: { enabledPresets?: string[] } })?.chat?.enabledPresets ?? MVP_PRESET_KEYS;
  parts.push(buildPresetDecisionPrompt(enabledPresets));

  // 5. Conversation Origin - How the conversation started (permanent, lightweight)
  if (conversationOrigin?.searchQuery) {
    parts.push(`<conversation_origin>
This conversation started from a search for: "${conversationOrigin.searchQuery}"
</conversation_origin>`);
  }

  // 6. Focused Item - If user clicked "Ask AI" on a specific item
  if (conversationOrigin?.focusedResultId && activeSearchContext?.results) {
    const focusedResult = activeSearchContext.results.find(
      (r) => r.id === conversationOrigin.focusedResultId
    );
    if (focusedResult) {
      parts.push(formatFocusedResultContext(focusedResult));
    }
  }

  // 7. Active Search Context - Current search results to reference (max 6, replaced on each search)
  if (activeSearchContext?.results && activeSearchContext.results.length > 0) {
    const contextHeader = activeSearchContext.source === 'initial'
      ? `Search results for "${activeSearchContext.query}" (from search page):`
      : `Search results for "${activeSearchContext.query}" (from your search):`;

    parts.push(`<active_search_context>
${contextHeader}
${formatResultsForAIContext(activeSearchContext.results)}
</active_search_context>`);
  }

  return parts.join('\n\n');
}

// ============================================================================
// SUMMARY PROMPT BUILDER
// ============================================================================

export interface BuildSummaryPromptOptions {
  experience: SearchExperienceWithIndexes;
}

/**
 * Build the complete system prompt for summary generation.
 */
export function buildSummarySystemPrompt(options: BuildSummaryPromptOptions): string {
  const { experience } = options;

  const parts: string[] = [];

  // 1. Core Summary Instructions
  parts.push(getSummarySystemPrompt());

  // 2. Domain Context
  const domainContext = buildDomainContext(experience);
  if (domainContext) {
    parts.push(domainContext);
  }

  // 3. Custom Instructions (if any)
  const customInstructions = buildCustomInstructions(
    experience.aiConfig.summary.customInstructions
  );
  if (customInstructions) {
    parts.push(customInstructions);
  }

  // 4. Rules that hold whatever the custom instructions say, last so they have the final word
  parts.push(SUMMARY_ALWAYS_APPLIES);

  return parts.join('\n\n');
}

/**
 * Rules for every summary. Custom instructions choose length, format and tone, and cannot
 * turn off citing or the NO_ANSWER reply (a page and the analytics rely on both).
 */
const SUMMARY_ALWAYS_APPLIES = `<always_applies>
## Always Applies

The custom instructions above set length, format and tone. They do not change these rules:

- Cite the results by number in square brackets, as described under "Citing"
- If none of the results address the question, reply with exactly NO_ANSWER, in English, whatever language you would answer in. If some address part of it, answer that part and say in one sentence what they don't cover. Similar or related items (a product close to what was asked) do address it: describe them instead
</always_applies>`;

/**
 * Format all fields from a result into a readable context string, for
 * inclusion in a summary prompt.
 *
 * Iterates every field rather than a fixed allowlist — a summarizer that only
 * ever sees `title`/`content`-shaped fields can't say anything about a result
 * whose relevant data lives under a different key (e.g. a product's
 * `material`), and will (correctly, per its own "don't claim what isn't in
 * the data" instructions) claim that attribute doesn't exist.
 */
export function formatFieldsForContext(fields: Record<string, unknown>, maxValueLength = 500): string {
  const parts: string[] = [];

  for (const [key, value] of Object.entries(fields)) {
    // Skip internal/meta fields
    if (key.startsWith('_')) continue;
    if (value === null || value === undefined || value === '') continue;

    // Format the value
    let formattedValue: string;
    if (Array.isArray(value)) {
      formattedValue = value.join(', ');
    } else if (typeof value === 'object') {
      formattedValue = JSON.stringify(value);
    } else {
      formattedValue = String(value);
    }

    // Truncate very long values
    if (formattedValue.length > maxValueLength) {
      formattedValue = formattedValue.substring(0, maxValueLength) + '...';
    }

    // Use readable field name (convert camelCase/snake_case to Title Case)
    const readableKey = key
      .replace(/([A-Z])/g, ' $1')
      .replace(/_/g, ' ')
      .replace(/^\w/, (c) => c.toUpperCase())
      .trim();

    parts.push(`${readableKey}: ${formattedValue}`);
  }

  return parts.join('\n');
}

// ============================================================================
// EXPORTS FOR TESTING/INSPECTION
// ============================================================================

/**
 * Get the core instructions (for documentation/UI display).
 */
export function getCoreInstructions(): { chat: string; summary: string } {
  return {
    chat: getChatSystemPrompt(),
    summary: getSummarySystemPrompt(),
  };
}
