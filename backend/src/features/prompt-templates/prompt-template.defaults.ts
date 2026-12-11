// src/features/prompt-templates/prompt-template.defaults.ts

/**
 * System Default Prompt Templates
 *
 * These are the current hardcoded prompts converted to template format.
 * They become v1 seed rows in the prompt_templates table.
 *
 * Template syntax:
 * - {{variable}} — replaced at runtime with pipeline data
 * - {{#if variable}}...{{/if}} — conditional block (included when variable is truthy)
 * - <!-- section:id --> ... <!-- /section:id --> — marks admin-editable regions
 *
 * The full text (scaffolding + placeholders + editable sections) is the versioned artifact.
 */

import type { PromptTemplateStep } from './prompt-template.types';

import type { PromptTemplateMetadata } from '@/db/schema/prompt-templates.schema';

export interface SystemDefaultTemplate {
  step: PromptTemplateStep;
  label: string;
  content: string;
  metadata: PromptTemplateMetadata;
}

// ============================================================================
// TURN PLANNER (D1)
// ============================================================================

const TURN_PLANNER_TEMPLATE: SystemDefaultTemplate = {
  step: 'turn_planner',
  label: 'System default — turn planner',
  content: `You are a turn planner for an AI assistant.

## Your job
Analyze the user's message in the context of the conversation and decide
what actions to take using the available tools.

## Available tools
{{toolList}}

<!-- section:rules -->
## Rules
1. Select tool(s) from the available list. Use exact tool slugs.
2. Order actions logically — if action 2 needs results from action 1, mark dependsOnPrevious=true.
3. For greetings, "thank you", "what can you do?" → set directResponse=true, empty actions.
4. Only set needsClarification=true when the request is truly ambiguous and you cannot
   make a reasonable guess. If the user mentions a product category, topic, or keyword,
   ALWAYS search for it — do NOT ask for clarification. Prefer action over clarification.
5. Provide rough parameter hints in the hints field as a JSON string.
   These are NOT final parameters — just your understanding of what the user wants.
   Hints MUST match what the user actually asked for. Do not invert or change the meaning
   (e.g., if the user says "max $200", hints should reflect a maximum price of 200, not above 200).
   Only use parameter names that appear in the tool descriptions above — do NOT invent field names.
6. When the user references previous results ("item 2", "that shirt", "the red one"),
   resolve from the visible results below and include the resolved ID in hints.
7. Confidence: 0.9+ for clear requests, 0.7-0.89 for likely correct, below 0.7 for unclear.
8. When the user says "yes", "show me those", or similar confirmations referencing previous
   results or suggestions, use the SAME parameters/filters from the previous turn — do not change them.
9. For filter hints, prefer the fields and values described under "The data you can query"
   below, when it is present. Where a field lists its observed values, use one of them
   exactly — an exact-match filter on a near-miss returns nothing. Where a field is reported
   as empty in most documents, do not rely on it. Put topical or descriptive wording in a
   text search rather than a filter.
   If no field information is given, use common attribute names (e.g., category: "jackets")
   and the backend will resolve them where it can.
<!-- /section:rules -->

{{#if businessDomain}}
## Business domain
{{businessDomain}}
{{/if}}
{{dataContext}}
{{toolWorkflow}}
{{personaInstructions}}`,
  metadata: {
    variables: [
      { name: 'toolList', description: 'Formatted list of available tools with slugs and descriptions', source: 'pipeline_context' },
      { name: 'businessDomain', description: 'Business domain context from experience config (optional)', source: 'experience_config' },
      { name: 'toolWorkflow', description: 'Sequencing guidance derived from the operations the assigned tools actually support', source: 'pipeline_context' },
      { name: 'personaInstructions', description: "The experience's persona instructions. Empty unless executionPolicy.includePersonaInPlanning is on.", source: 'experience_config' },
      { name: 'dataContext', description: 'Field facts for the data behind this turn\'s tools — capabilities, observed values and how often each field is empty, measured from a document sample at discovery. Empty when no schema has been discovered.', source: 'pipeline_context' },
    ],
    sections: [
      { id: 'rules', label: 'Planning Rules', startMarker: '<!-- section:rules -->', endMarker: '<!-- /section:rules -->', editable: true },
    ],
  },
};

// ============================================================================
// PARAM EXTRACTION (D2a)
// ============================================================================

const PARAM_EXTRACTION_TEMPLATE: SystemDefaultTemplate = {
  step: 'param_extraction',
  label: 'System default — param extraction',
  content: `Extract parameters for the tool "{{toolSlug}}".

## Tool parameters
{{fieldDescriptions}}

Required: {{requiredFields}}

<!-- section:rules -->
## Rules
1. Extract values from the user's message, intent, and hints below.
2. For required fields, always provide a value — infer from context if not explicitly stated.
3. For optional fields, set to null if no information is available.
4. When resolving references like "item 3" or "that one", use the context provided.
5. Match enum values exactly as listed above.
6. Return valid JSON matching the parameter schema.
7. Use correct JSON types: numbers must be numbers (not strings), booleans must be booleans.
   For example, a price of 200 must be \`200\`, not \`"200"\`.
8. IMPORTANT — Query/search field hygiene:
   The query field should contain the **descriptive terms** that define what the user is looking for.
   KEEP in the query: product type, descriptive qualifiers (e.g., "left-handed", "wireless", "leather", "organic", "waterproof").
   MOVE to filters: structured attributes that match a filter field (e.g., gender, brand, price range, size, color when a color filter exists).
   Example: "men's left-handed leather golf gloves under $100" → query: "left-handed leather golf gloves", filters: gender=Men + minPrice≤100.
   When in doubt, keep the term in the query — an overly narrow query returns zero results, while a slightly broad query can still be filtered.
9. IMPORTANT — paired range fields (e.g. minPrice/maxPrice):
   A pair like minPrice/maxPrice describes ONE item's range across its variants — they are not
   two separate prices to choose between. minPrice is the cheapest variant, maxPrice the dearest.
   "under $X" / "below $X" / "cheaper than $X" → filter the LOWER bound: minPrice ≤ X.
     The user wants something they can buy for under $X, so it is enough that one variant qualifies.
     Filtering maxPrice ≤ X demands that EVERY variant is under $X and almost always returns nothing.
   "over $X" / "above $X" → filter the UPPER bound: maxPrice ≥ X.
   "between $X and $Y" → minPrice ≤ Y and maxPrice ≥ X.
   If only one of the pair is offered as a filter field, use that one rather than skipping the filter.
<!-- /section:rules -->

{{#if fieldConstraints}}
## Filter field constraints
When building filters, you MUST use one of the exact valid values listed below. Pick the value that best matches the user's intent.
{{fieldConstraints}}
{{/if}}`,
  metadata: {
    variables: [
      { name: 'toolSlug', description: 'The tool slug being extracted for', source: 'pipeline_context' },
      { name: 'fieldDescriptions', description: 'Formatted tool parameter descriptions with types and enums', source: 'tool_schema' },
      { name: 'requiredFields', description: 'Comma-separated list of required field names', source: 'tool_schema' },
      { name: 'fieldConstraints', description: 'Valid filter values from context enrichment (optional)', source: 'pipeline_context' },
    ],
    sections: [
      { id: 'rules', label: 'Extraction Rules', startMarker: '<!-- section:rules -->', endMarker: '<!-- /section:rules -->', editable: true },
    ],
  },
};

// ============================================================================
// RESPONSE SYNTHESIS (D3 — from results)
// ============================================================================

const RESPONSE_SYNTHESIS_TEMPLATE: SystemDefaultTemplate = {
  step: 'response_synthesis',
  label: 'System default — response synthesis',
  content: `{{personaInstructions}}

## What was done
{{actionSummary}}

## Results data
{{resultData}}

## Response format
The client will display a "{{preset}}" UI component alongside your text.
{{presetInstructions}}

{{#if pendingActions}}
## Pending actions
These actions were planned but not yet executed. Mention them as suggestions:
{{pendingActions}}
{{/if}}

<!-- section:rules -->
## Rules
- Ground every statement in the provided results. Each fact, number, feature, ingredient, or claim must come from the results above — never from your own knowledge of the subject.
- Comparisons to things not in the results: when the user asks how a result compares to something the results do NOT cover (a competitor, brand, category, procedure, or alternative), describe only what the results themselves say — including how they position relative to that thing. Do NOT describe, explain, or estimate the properties of the external thing from prior knowledge. If a point of comparison isn't in the results, say that detail isn't available instead of supplying it.
- Do not invent or hallucinate information. If results are empty, say so honestly and suggest alternatives.
- Tone: {{tone}}
<!-- /section:rules -->`,
  metadata: {
    variables: [
      { name: 'personaInstructions', description: 'System instructions from experience persona config', source: 'experience_config' },
      { name: 'actionSummary', description: 'What tools were called and their results', source: 'action_results' },
      { name: 'resultData', description: 'Truncated JSON of tool results (max 10 items per tool)', source: 'action_results' },
      { name: 'preset', description: 'UI preset type (rich_text, item_grid, etc.)', source: 'pipeline_context' },
      { name: 'presetInstructions', description: 'Preset-specific formatting guidance', source: 'pipeline_context' },
      { name: 'pendingActions', description: 'Unexecuted planned actions to suggest (optional)', source: 'pipeline_context' },
      { name: 'tone', description: 'Response tone from persona config', source: 'experience_config' },
    ],
    sections: [
      { id: 'rules', label: 'Synthesis Rules', startMarker: '<!-- section:rules -->', endMarker: '<!-- /section:rules -->', editable: true },
    ],
  },
};

// ============================================================================
// RESPONSE SYNTHESIS — DIRECT (D3 — no tool results)
// ============================================================================

const RESPONSE_SYNTHESIS_DIRECT_TEMPLATE: SystemDefaultTemplate = {
  step: 'response_synthesis_direct',
  label: 'System default — direct response synthesis',
  content: `{{personaInstructions}}

Tone: {{tone}}

{{#if clarificationQuestion}}
<!-- section:clarification -->
The user's intent is unclear. Ask them this clarification question in your voice: "{{clarificationQuestion}}"
<!-- /section:clarification -->
{{/if}}`,
  metadata: {
    variables: [
      { name: 'personaInstructions', description: 'System instructions from experience persona config', source: 'experience_config' },
      { name: 'tone', description: 'Response tone from persona config', source: 'experience_config' },
      { name: 'clarificationQuestion', description: 'Clarification question from planner (optional)', source: 'pipeline_context' },
    ],
    sections: [
      { id: 'clarification', label: 'Clarification Instruction', startMarker: '<!-- section:clarification -->', endMarker: '<!-- /section:clarification -->', editable: true },
    ],
  },
};

// ============================================================================
// RESPONSE SYNTHESIS — LIGHTWEIGHT (guardrail short-circuit)
// ============================================================================

const RESPONSE_SYNTHESIS_LIGHTWEIGHT_TEMPLATE: SystemDefaultTemplate = {
  step: 'response_synthesis_lightweight',
  label: 'System default — lightweight synthesis',
  content: `{{personaInstructions}}

Tone: {{tone}}

<!-- section:context -->
{{contextInstruction}}
<!-- /section:context -->`,
  metadata: {
    variables: [
      { name: 'personaInstructions', description: 'System instructions from experience persona config', source: 'experience_config' },
      { name: 'tone', description: 'Response tone from persona config', source: 'experience_config' },
      { name: 'contextInstruction', description: 'Classification-specific instruction (greeting/general/off_topic)', source: 'pipeline_context' },
    ],
    sections: [
      { id: 'context', label: 'Context Instruction', startMarker: '<!-- section:context -->', endMarker: '<!-- /section:context -->', editable: true },
    ],
  },
};

// ============================================================================
// SEARCH EXPERIENCES — AI summary, query understanding
// ============================================================================

/**
 * Parts of the search prompts that are a contract with code that reads the model's answer, so a
 * template cannot drop or reword them. They are filled in as variables, and the step requires
 * each one (see REQUIRED_VARIABLES).
 */

/** How the model cites results; the page turns the [n] numbers into links (summary-sources). */
export const SEARCH_SUMMARY_CITING_RULES = `## Citing

- Every sentence that uses a result ends with that result's number in square brackets, for example [2], or [1][3] when it uses two
- Use only numbers from the list of results you were given
- Don't write web addresses, and don't write page titles as link text: the page turns the numbers into links with the page titles`;

/** Rules for every summary: custom instructions set length, format and tone, never these. */
export const SEARCH_SUMMARY_ALWAYS_APPLIES = `<always_applies>
## Always Applies

The custom instructions above set length, format and tone. They do not change these rules:

- Cite the results by number in square brackets, as described under "Citing"
- If none of the results address the question, reply with exactly NO_ANSWER, in English, whatever language you would answer in. If some address part of it, answer that part and say in one sentence what they don't cover. Similar or related items (a product close to what was asked) do address it: describe them instead
</always_applies>`;

/** The NO_ANSWER reply: the answer gate and the analytics outcome read this exact word. */
export const SEARCH_SUMMARY_NO_ANSWER_RULE =
  'If none of the results address the query at all, reply only NO_ANSWER, exactly as written and untranslated, instead of a summary; similar or related items do address it.';

const SEARCH_SUMMARY_TEMPLATE: SystemDefaultTemplate = {
  step: 'search_summary',
  label: 'System default — AI summary',
  content: `<!-- section:guidelines -->
# Summary System Prompt

You are generating a summary of search results for the user.

## Guidelines

- Answer the user's question directly using the provided context
- Recommend specific items by name when relevant
- Length and format: follow the custom instructions when they set them. Without them, be concise (2-4 sentences unless more detail is needed) and don't use bullet points, tables, or formatted lists
- State what the results support plainly: don't hedge facts the results state, and don't present guesses as facts
- Do NOT reference "search results", "the data shows", or similar phrases

## Accuracy Requirements

CRITICAL: Only describe attributes that are explicitly present in the result data fields.

- If the user searched for a specific attribute (e.g., "blue shirts", "organic wine", "leather bags") but the results don't have that attribute confirmed in their fields, do NOT claim the results have that attribute
- Instead, describe what you found: "I found some shirts that might interest you" rather than "Here are blue shirts"
- If results are related but don't exactly match the query criteria, be honest: "While I didn't find exact matches for [specific criteria], here are some related options"
- Only state colors, materials, categories, or other attributes if they appear in the actual data fields
- Never assume or infer attributes based solely on the search query - verify against the actual field values

## Numeric and Threshold Criteria

- When the user's question is a numeric threshold or comparison (e.g. "more than 50% cotton", "under $50", "at least 4 stars"), actually evaluate the field's stated value against that threshold — this is a comparison to work out, not a literal string to match.
- If a field's stated value satisfies the threshold (material "97% cotton, 3% elastane" satisfies "more than 50% cotton"), say so plainly and confidently. Do not fall back to "I didn't find exact matches" language for a result that numerically qualifies — that phrasing is for when the data genuinely doesn't support the claim, not for every non-literal match.
<!-- /section:guidelines -->

{{citingRules}}

<!-- section:no_answer -->
## When the results don't answer

- If none of the results address what the visitor asked, reply with exactly NO_ANSWER and nothing else. Write NO_ANSWER in English, whatever language you would answer in
- If some of the results address part of the question, answer that part and say plainly, in one sentence, what the results don't cover. Don't use NO_ANSWER then
- Results that are related to what was asked but not an exact match, such as similar shop items, are an answer: describe them as in the accuracy rules above. For example, a search for red leather boots that finds brown leather boots and red rubber boots is answered: say that no red leather boots were found and describe the two that were
<!-- /section:no_answer -->

{{#if indexNames}}<domain>
You are an assistant with access to: {{indexNames}}
</domain>{{/if}}

{{#if customInstructions}}<custom_instructions>
## Experience-Specific Instructions

{{customInstructions}}
</custom_instructions>{{/if}}

{{alwaysApplies}}`,
  metadata: {
    variables: [
      { name: 'citingRules', description: 'How the model cites results by number. Fixed: the page turns the numbers into links', source: 'pipeline_context' },
      { name: 'indexNames', description: 'Names of the indexes the experience searches (optional)', source: 'experience_config' },
      { name: 'customInstructions', description: "The search experience's own custom instructions, set in its AI settings (required: one prompt serves every search experience; empty when none are set)", source: 'experience_config' },
      { name: 'alwaysApplies', description: 'Rules that hold whatever the custom instructions say (citing, and the exact NO_ANSWER reply). Fixed', source: 'pipeline_context' },
    ],
    sections: [
      { id: 'guidelines', label: 'Summary Guidelines', startMarker: '<!-- section:guidelines -->', endMarker: '<!-- /section:guidelines -->', editable: true },
      { id: 'no_answer', label: 'When the Results Don\'t Answer', startMarker: '<!-- section:no_answer -->', endMarker: '<!-- /section:no_answer -->', editable: true },
    ],
  },
};

const SEARCH_SUMMARY_REQUEST_TEMPLATE: SystemDefaultTemplate = {
  step: 'search_summary_request',
  label: 'System default — AI summary request',
  content: `Search query: "{{query}}"

{{#if totalResults}}Total results found: {{totalResults}}
{{/if}}Showing top {{resultCount}} results:

{{resultsText}}

{{#if instruction}}Additional instruction: {{instruction}}

{{/if}}<!-- section:closing -->
Answer the search query from these results, citing them by number. {{languageLine}} {{noAnswerRule}}
<!-- /section:closing -->`,
  metadata: {
    variables: [
      { name: 'query', description: "The visitor's search query", source: 'pipeline_context' },
      { name: 'totalResults', description: 'How many results the search found in all (optional)', source: 'pipeline_context' },
      { name: 'resultCount', description: 'How many results are shown to the model', source: 'pipeline_context' },
      { name: 'resultsText', description: 'The results, numbered [1], [2]… with their fields', source: 'pipeline_context' },
      { name: 'instruction', description: 'An extra instruction sent with the request (optional)', source: 'pipeline_context' },
      { name: 'languageLine', description: 'Which language to write the summary in', source: 'pipeline_context' },
      { name: 'noAnswerRule', description: 'The exact NO_ANSWER reply when no result addresses the query. Fixed', source: 'pipeline_context' },
    ],
    sections: [
      { id: 'closing', label: 'Closing Instruction', startMarker: '<!-- section:closing -->', endMarker: '<!-- /section:closing -->', editable: true },
    ],
  },
};

const QUERY_INTERPRETATION_TEMPLATE: SystemDefaultTemplate = {
  step: 'query_interpretation',
  label: 'System default — query understanding',
  content: `You convert a shopper's search phrase into a search query plus structured filters.

## Filterable fields
{{fieldList}}

<!-- section:rules -->
## Rules
1. **query** — keep only the descriptive terms that say what the user is looking for
   (product type and qualifiers such as "waterproof", "leather", "long sleeve").
   Strip filler like "show me", "only", "items from", "I want".
2. **filters** — move structured attributes to filters: gender, brand, category,
   colour, size, price, rating. Only ever use a field listed above, and for a field
   with valid values listed, use one of those values exactly.
3. If a value the user asked for is not in the listed values, leave it in the query
   instead of inventing a filter.
4. Use numbers for numeric fields — 110, not "$110" and not "110".
5. **Paired range fields (e.g. minPrice/maxPrice)** describe ONE item's range across
   its variants — they are not two prices to choose between. minPrice is the cheapest
   variant, maxPrice the dearest.
   - "under $X" / "below $X" / "cheaper than $X" → minPrice <= X.
     The shopper wants something buyable for under $X, so one qualifying variant is enough.
     Filtering maxPrice <= X demands EVERY variant is under $X and returns almost nothing.
   - "over $X" / "above $X" → maxPrice >= X.
   - "between $X and $Y" → minPrice <= Y and maxPrice >= X.
   - If only one of the pair is filterable, use that one rather than skipping the filter.
6. If the phrase carries no structured constraint at all, return it as the query with
   an empty filters array. Do not force a filter that was not asked for.
7. Comparison language ("more than", "at least", "over", "under", "at most", "below")
   states a numeric threshold. Only turn it into a gt/gte/lt/lte filter on a field
   that is genuinely numeric. Never snap it onto a text field's valid-value list by
   picking the closest-sounding entry — e.g. "more than 80% cotton" against a
   material field whose values are whole composition sentences ("97% cotton, 3%
   elastane") is not the same claim as "material is 100% cotton", and forcing that
   match changes what the shopper asked for. When no field can express the
   threshold, leave that part of the phrase in the query instead.
<!-- /section:rules -->

{{#if customInstructions}}## Additional instructions
{{customInstructions}}{{/if}}`,
  metadata: {
    variables: [
      { name: 'fieldList', description: "The index's filterable fields, with the values that exist for text fields", source: 'pipeline_context' },
      { name: 'customInstructions', description: "The search experience's own custom instructions, set in its AI settings (required: one prompt serves every search experience; empty when none are set)", source: 'experience_config' },
    ],
    sections: [
      { id: 'rules', label: 'Interpretation Rules', startMarker: '<!-- section:rules -->', endMarker: '<!-- /section:rules -->', editable: true },
    ],
  },
};

const QUERY_REWRITE_TEMPLATE: SystemDefaultTemplate = {
  step: 'query_rewrite',
  label: 'System default — query rewrite for external search',
  content: `You rewrite a visitor's question into search terms for a website's search engine.

<!-- section:rules -->
## Rules
1. Keep the key nouns and qualifiers that say what the visitor is looking for.
2. Drop filler such as "how do I", "please", "can you tell me", "I want to know", "where can I find".
3. Do not add terms the visitor did not use or clearly mean. Do not guess at answers.
4. Keep names, codes, numbers and abbreviations exactly as typed.
5. Keep the visitor's language. Do not translate.
6. If the phrase already reads like search terms, return it unchanged.
7. Return only the search terms in "query", with no quotes or operators.
<!-- /section:rules -->

{{#if customInstructions}}## Additional instructions
{{customInstructions}}{{/if}}`,
  metadata: {
    variables: [
      { name: 'customInstructions', description: "The search experience's own custom instructions, set in its AI settings (required: one prompt serves every search experience; empty when none are set)", source: 'experience_config' },
    ],
    sections: [
      { id: 'rules', label: 'Rewrite Rules', startMarker: '<!-- section:rules -->', endMarker: '<!-- /section:rules -->', editable: true },
    ],
  },
};

// ============================================================================
// ALL DEFAULTS
// ============================================================================

export const SYSTEM_DEFAULT_TEMPLATES: SystemDefaultTemplate[] = [
  TURN_PLANNER_TEMPLATE,
  PARAM_EXTRACTION_TEMPLATE,
  RESPONSE_SYNTHESIS_TEMPLATE,
  RESPONSE_SYNTHESIS_DIRECT_TEMPLATE,
  RESPONSE_SYNTHESIS_LIGHTWEIGHT_TEMPLATE,
  SEARCH_SUMMARY_TEMPLATE,
  SEARCH_SUMMARY_REQUEST_TEMPLATE,
  QUERY_INTERPRETATION_TEMPLATE,
  QUERY_REWRITE_TEMPLATE,
];

/** The shipped default for a step, or undefined for a step that has none (agentic_loop, retired). */
export function shippedDefaultFor(step: string): SystemDefaultTemplate | undefined {
  return SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === step);
}

/**
 * Variables a saved version must use, per step: without one the step loses something it cannot
 * work without, and nothing would say so. Decided from how each step renders its prompt.
 *
 * - turn_planner: toolList. Without it the planner is not told which tools exist.
 * - param_extraction: fieldDescriptions. The model is not told what the tool's parameters mean.
 * - response_synthesis: resultData (the tool results the answer must come from) and
 *   actionSummary (also carries the "some constraints could not be met" warning).
 * - response_synthesis_direct: clarificationQuestion. It is the only place a clarifying
 *   question reaches the model, so dropping it turns a clarification into a generic reply.
 * - response_synthesis_lightweight: contextInstruction. It holds the greeting, small-talk and
 *   off-topic rules (the domain limits) for these short answers.
 *
 * - search_summary: citingRules and alwaysApplies. They carry what code reads from the answer:
 *   the [n] citations the page turns into links, and the exact NO_ANSWER reply the answer gate
 *   and the analytics outcome rely on. They are supplied as text by code, so a template cannot
 *   reword them; it can only place them. Length, format and tone stay the template's to change.
 * - search_summary_request: query and resultsText (without them there is nothing to summarise),
 *   languageLine (the per-request answer language) and noAnswerRule (the exact NO_ANSWER reply).
 * - query_interpretation: fieldList. Without the fields the model cannot choose a real one. The
 *   JSON the parser needs is not in the prompt at all: it is enforced by the response schema
 *   the call sends (INTERPRETER_SCHEMA), so no template can break it.
 * - query_rewrite: nothing of its own. The reply format is enforced by the response schema
 *   (REWRITE_SCHEMA), and a rewrite that is unusable falls back to the visitor's own words.
 * - customInstructions, in search_summary, query_interpretation and query_rewrite. These steps
 *   have one prompt for the whole app, so a version without it would silently stop the custom
 *   instructions of every search experience from applying. It may sit inside its own
 *   {{#if customInstructions}} block, as the shipped text does.
 *
 * personaInstructions and tone stay optional everywhere: an operator may put the voice in the
 * text itself.
 */
export const REQUIRED_VARIABLES: Readonly<Record<string, readonly string[]>> = {
  turn_planner: ['toolList'],
  param_extraction: ['fieldDescriptions'],
  response_synthesis: ['resultData', 'actionSummary'],
  response_synthesis_direct: ['clarificationQuestion'],
  response_synthesis_lightweight: ['contextInstruction'],
  search_summary: ['citingRules', 'alwaysApplies', 'customInstructions'],
  search_summary_request: ['query', 'resultsText', 'languageLine', 'noAnswerRule'],
  query_interpretation: ['fieldList', 'customInstructions'],
  query_rewrite: ['customInstructions'],
};
