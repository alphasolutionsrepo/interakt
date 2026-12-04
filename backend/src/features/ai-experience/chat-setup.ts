// src/features/ai-experience/chat-setup.ts

/**
 * The starting settings of a chat experience that more than one place writes: the create wizard
 * in the admin and the chat tool of the admin MCP endpoint. Pure (no database, no server code),
 * so the wizard's browser code can use it too.
 */

import type { ToolDisplayConfig } from '@/db/schema/tools.schema';
import type { DisplayPicks } from '@/features/search-experience/display-suggestions';

/** What the instructions need to know of a tool */
type ToolOperation = { operation: string | null };

/**
 * A default system instruction from the experience's name, description and tools.
 * This is the user-editable "layer 1": the backend adds tone, tool awareness, etc. automatically.
 */
export function generateSystemInstructions(
  experienceName: string,
  experienceDescription: string,
  tools: ToolOperation[],
): string {
  const parts: string[] = [];

  // Identity
  if (experienceName) {
    parts.push(`You are the AI assistant for "${experienceName}".`);
  } else {
    parts.push('You are a helpful AI assistant.');
  }

  // Domain context from description
  if (experienceDescription.trim()) {
    parts.push(experienceDescription.trim());
  }

  // Tool-aware guidance
  if (tools.length > 0) {
    const hasSearch = tools.some((t) => t.operation === 'search');
    const hasLookup = tools.some((t) => t.operation === 'lookup');
    const hasInspect = tools.some((t) => t.operation === 'inspect');
    const hasEnumerate = tools.some((t) => t.operation === 'enumerate');

    const capabilities: string[] = [];
    if (hasSearch) capabilities.push('search for relevant results');
    if (hasLookup) capabilities.push('look up specific items');
    if (hasInspect) capabilities.push('inspect available data fields');
    if (hasEnumerate) capabilities.push('discover available filter values');

    if (capabilities.length > 0) {
      parts.push(`When users ask questions, use your tools to ${capabilities.join(', ')}. Always present real data from tool results — never make up information.`);
    }

    if (hasSearch && hasEnumerate) {
      parts.push('If the user\'s request is vague, ask a clarifying question. Use the enumerate tool to discover valid filter values before applying filters.');
    } else if (hasSearch) {
      parts.push('If the user\'s request is vague, ask a clarifying question about what they\'re looking for before searching.');
    }
  }

  return parts.join(' ');
}

/** The answers a chat may be shown as: text, and the card and grid layouts that tool results fill */
export const DEFAULT_RESPONSE_FORMATS = {
  enabledPresets: ['rich_text', 'single_card', 'item_grid', 'comparison_table', 'summary_with_sources'],
  defaultPreset: 'rich_text',
  enableCitations: false,
  citationStyle: 'none',
} as const;

/** The message a turned-away question is answered with when none is given */
export const DEFAULT_BLOCK_MESSAGE = 'Your message was blocked by content policy.';

/**
 * The topic rule of the guardrails page: only questions about these subjects are answered.
 * Written as that page writes it (same id, name and settings), so the page shows and edits it.
 * Its embeddings are made when the experience is saved.
 */
export function topicGuardrail(domains: string[]) {
  return {
    id: 'topic-gate-1',
    name: 'Domain Scope',
    type: 'topic_gate' as const,
    config: {
      allowedDomains: domains,
      domainFilterEnabled: true,
    },
    action: 'block' as const,
    enabled: true,
    priority: 0,
  };
}

/** The presets a search or a lookup result is shown in, in order of preference */
const RESULT_PRESETS: Array<'item_grid' | 'single_card'> = ['item_grid', 'single_card'];

/**
 * How a tool's results map onto cards and grids, from the fields chosen for each role
 * (see suggestDisplay): the title, a short description, the link, the image and the price.
 * Null when no field was found, so the tool keeps showing plain text.
 */
export function toolDisplayFrom(picks: DisplayPicks): ToolDisplayConfig | null {
  const fields: ToolDisplayConfig['fields'] = [];
  if (picks.title) fields.push({ source: picks.title, role: 'title', priority: 'primary' });
  if (picks.image) fields.push({ source: picks.image, role: 'image', format: 'image_url', priority: 'primary' });
  if (picks.price) fields.push({ source: picks.price, role: 'price', priority: 'primary' });
  if (picks.description) fields.push({ source: picks.description, role: 'description', priority: 'secondary' });
  if (picks.link) fields.push({ source: picks.link, role: 'link', format: 'link_url', priority: 'secondary' });
  return fields.length > 0 ? { fields, preferredPresets: RESULT_PRESETS } : null;
}
