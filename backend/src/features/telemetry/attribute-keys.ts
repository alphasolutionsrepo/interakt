// src/features/telemetry/attribute-keys.ts

/**
 * Semantic attribute keys for Alpha Search spans.
 *
 * Naming convention follows OTel semantic conventions:
 * - Dot-separated, lowercase
 * - Prefixed with "alpha." for project-specific attributes
 */
export const ATTR = {
  // === Request Identity ===
  REQUEST_ID: 'alpha.request.id',
  SESSION_ID: 'alpha.session.id',
  CHAT_SESSION_ID: 'alpha.chat.session_id',

  // === Experience ===
  EXPERIENCE_ID: 'alpha.experience.id',
  EXPERIENCE_TYPE: 'alpha.experience.type', // 'search' | 'ai'
  EXPERIENCE_SLUG: 'alpha.experience.slug',
  ANALYTICS_SOURCE: 'alpha.analytics.source', // 'api' | 'mcp' | 'playground' | 'admin_test'

  /** The AI app calling through MCP, as it names itself (clientInfo.name); set on searches that come in over MCP */
  MCP_CLIENT_NAME: 'alpha.mcp.client_name',

  // === Pipeline ===
  PIPELINE_TYPE: 'alpha.pipeline.type', // 'agentic' | 'deterministic' | 'ai_experience'
  PIPELINE_PHASE: 'alpha.pipeline.phase', // 'intent' | 'validation' | 'execution' | 'synthesis' | 'state_update'

  // === AI Provider ===
  AI_PROVIDER_KEY: 'alpha.ai.provider_key', // 'openai' | 'ollama'
  AI_PROVIDER_ID: 'alpha.ai.provider_id',
  AI_MODEL_KEY: 'alpha.ai.model_key', // 'gpt-4o' | 'llama3.2'
  AI_MODEL_ID: 'alpha.ai.model_id',
  AI_OPERATION: 'alpha.ai.operation', // 'text' | 'chat' | 'embedding'
  AI_STREAMING: 'alpha.ai.streaming',
  AI_HAS_TOOLS: 'alpha.ai.has_tools',
  AI_CANCELLED: 'alpha.ai.cancelled', // the caller went away and the request was stopped (not an error)
  AI_EMBEDDING_FEATURE: 'alpha.ai.embedding_feature', // 'search_query' | 'session_message' | 'embedding_service'

  // === Token Usage ===
  AI_INPUT_TOKENS: 'alpha.ai.input_tokens',
  AI_OUTPUT_TOKENS: 'alpha.ai.output_tokens',
  AI_TOTAL_TOKENS: 'alpha.ai.total_tokens',
  AI_TIME_TO_FIRST_TOKEN: 'alpha.ai.time_to_first_token_ms',

  // === Search ===
  SEARCH_QUERY: 'alpha.search.query',
  SEARCH_TYPE: 'alpha.search.type', // 'lexical' | 'semantic' | 'hybrid'
  SEARCH_INDEX_ID: 'alpha.search.index_id',
  SEARCH_INDEX_NAME: 'alpha.search.index_name',
  SEARCH_PROVIDER: 'alpha.search.provider', // 'elasticsearch' | 'azure_ai_search'
  SEARCH_TOTAL_RESULTS: 'alpha.search.total_results',
  SEARCH_RETURNED: 'alpha.search.results_returned',
  SUMMARY_BUSY: 'alpha.summary.busy', // no place for the model call came free in time: nothing was generated
  SUMMARY_CANCELLED: 'alpha.summary.cancelled', // the client went away before the summary finished
  SUMMARY_REUSED: 'alpha.summary.reused', // shown from a stored or running identical summary: no model call
  SUMMARY_OUTCOME: 'alpha.summary.outcome', // 'answered' | 'no_answer' (the results did not answer the search)
  SEARCH_HAS_FILTERS: 'alpha.search.has_filters',
  SEARCH_TRIGGER: 'alpha.search.trigger_type', // 'user' | 'ai_tool' | 'ai_step'
  SEARCH_TRIGGER_STEP: 'alpha.search.trigger_step', // the tool or AI step that ran it
  SEARCH_ES_TOOK_MS: 'alpha.search.es_took_ms',
  SEARCH_SOURCE_COUNT: 'alpha.search.source_count', // indexes + external indexes searched
  SEARCH_FAILED_SOURCES: 'alpha.search.failed_sources', // sources that failed while others answered
  // Query understanding's rewrite of the visitor's words into search terms for external sources
  QUERY_REWRITE_OUTCOME: 'alpha.search.query_rewrite.outcome', // 'rewritten' | 'unchanged' | 'skipped' | 'failed' | 'timed_out'
  QUERY_REWRITE_DURATION_MS: 'alpha.search.query_rewrite.duration_ms',
  QUERY_REWRITE_ORIGINAL: 'alpha.search.query_rewrite.original',
  QUERY_REWRITE_REWRITTEN: 'alpha.search.query_rewrite.rewritten',
  // Query understanding's interpretation of the visitor's words into a query plus filters for Interakt's own indexes
  QUERY_INTERPRETATION_OUTCOME: 'alpha.search.query_interpretation.outcome', // 'interpreted' | 'skipped' | 'failed' | 'timed_out'
  QUERY_INTERPRETATION_DURATION_MS: 'alpha.search.query_interpretation.duration_ms',
  QUERY_INTERPRETATION_FILTERS_ADDED: 'alpha.search.query_interpretation.filters_added',
  QUERY_INTERPRETATION_QUERY: 'alpha.search.query_interpretation.query',
  DATA_SOURCE_ID: 'alpha.data_source.id',
  DATA_SOURCE_NAME: 'alpha.data_source.name',

  // === Tool Execution ===
  TOOL_ID: 'alpha.tool.id',
  TOOL_NAME: 'alpha.tool.name',
  TOOL_SLUG: 'alpha.tool.slug',
  TOOL_TYPE: 'alpha.tool.type', // 'search' | 'lookup' | 'http_api' | 'web_search' | 'ai_responder'
  TOOL_SUCCESS: 'alpha.tool.success',
  TOOL_CALL_COUNT: 'alpha.tool.call_count',
  TOOL_DURATION_MS: 'alpha.tool.duration_ms',
  TOOL_ATTEMPT: 'alpha.tool.attempt', // current retry attempt (1-based)
  TOOL_RETRIES: 'alpha.tool.retries_used', // total retries before success/failure
  TOOL_TIMED_OUT: 'alpha.tool.timed_out',
  TOOL_FALLBACK_USED: 'alpha.tool.fallback_used',
  TOOL_FALLBACK_TYPE: 'alpha.tool.fallback_type',
  TOOL_INPUT_VALID: 'alpha.tool.input_valid',
  TOOL_INPUT_PARAMS: 'alpha.tool.input_params',  // JSON string of extracted parameters
  TOOL_OUTPUT_VALID: 'alpha.tool.output_valid',
  TOOL_RESULT_COUNT: 'alpha.tool.result_count',  // results returned in this call
  TOOL_TOTAL_COUNT: 'alpha.tool.total_count',    // total matching documents
  TOOL_RESULT_SIZE_CHARS: 'alpha.tool.result_size_chars',  // chars of JSON-stringified result fed back to the LLM
  TOOL_RESULT_EST_TOKENS: 'alpha.tool.result_est_tokens',  // rough token estimate (chars/4); surfaces MCP/RAG bloat
  // The tool a chat's tool-call step ran (pipeline.v2.action.tool_execution): reports count a
  // call as a search only for executor 'data_source' with operation 'search'
  V2_STEP_TOOL_EXECUTOR: 'alpha.v2.step.tool_executor',
  V2_STEP_TOOL_OPERATION: 'alpha.v2.step.tool_operation',
  TOOL_LOOKUP_MISSING_FIELDS: 'alpha.tool.lookup.missing_fields', // Find Record's chosen fields the found record has no value in (comma-separated names)

  // === Chat Turn ===
  CHAT_USER_MESSAGE: 'alpha.chat.user_message',
  V2_PLAN_REASONING: 'alpha.v2.plan.reasoning',
  CHAT_AI_DECISION: 'alpha.chat.ai_decision_type', // 'direct_response' | 'tool_call' | 'error'
  CHAT_RESPONSE_PRESET: 'alpha.chat.response_preset', // 'item_grid' | 'single_card' | 'markdown_rich'
  CHAT_CONTEXT_SOURCE: 'alpha.chat.context_source',
  TURN_ABANDONED: 'alpha.chat.abandoned_before', // the visitor left, or the turn timed out (outcome timed_out): where it stopped (not an error)

  // === Prompt template ===
  // Which prompt a chat step used: the template row and version, and where it came from
  PROMPT_STEP: 'alpha.prompt.step', // 'turn_planner' | 'param_extraction' | 'response_synthesis' | ...
  PROMPT_TEMPLATE_ID: 'alpha.prompt.template_id', // empty for the shipped fallback
  PROMPT_TEMPLATE_VERSION: 'alpha.prompt.template_version', // 0 for the shipped fallback
  PROMPT_SOURCE: 'alpha.prompt.source', // 'override' | 'system_default' | 'inline_fallback'
  // An AI summary is built from two templates; the request part is recorded beside the system part (the keys above)
  PROMPT_REQUEST_TEMPLATE_ID: 'alpha.prompt.request_template_id',
  PROMPT_REQUEST_TEMPLATE_VERSION: 'alpha.prompt.request_template_version',
  PROMPT_REQUEST_SOURCE: 'alpha.prompt.request_source',

  // === Error ===
  ERROR_CODE: 'alpha.error.code',
  ERROR_MESSAGE: 'alpha.error.message',

  // === V2 Guardrail ===
  V2_GUARDRAIL_CLASSIFICATION: 'alpha.v2.guardrail.classification',
  V2_GUARDRAIL_GREETING_REGEX: 'alpha.v2.guardrail.greeting_regex_matched',
  V2_GUARDRAIL_DOMAIN_FILTER_ENABLED: 'alpha.v2.guardrail.domain_filter_enabled',
  V2_GUARDRAIL_DOMAIN_SIMILARITY: 'alpha.v2.guardrail.domain_similarity',
  V2_GUARDRAIL_GENERAL_SIMILARITY: 'alpha.v2.guardrail.general_similarity',
  V2_GUARDRAIL_CLOSEST_DOMAIN_TERM: 'alpha.v2.guardrail.closest_domain_term',
  V2_GUARDRAIL_CLOSEST_GENERAL_TERM: 'alpha.v2.guardrail.closest_general_term',
  V2_GUARDRAIL_SHORT_CIRCUITED: 'alpha.v2.guardrail.short_circuited',
  V2_GUARDRAIL_BLOCKLIST_MATCHED: 'alpha.v2.guardrail.blocklist_matched',
  // Which kind of rules the side ran: deterministic, model or both
  V2_GUARDRAIL_MODE: 'alpha.v2.guardrail.mode',
  // What blocked the message: blocklist (a deterministic rule) or model_check
  V2_GUARDRAIL_BLOCK_REASON: 'alpha.v2.guardrail.block_reason',
  // Output rules, on the output_guardrail span
  V2_GUARDRAIL_OUTPUT_OUTCOME: 'alpha.v2.guardrail.output_outcome',
  V2_GUARDRAIL_OUTPUT_FIRED_RULES: 'alpha.v2.guardrail.output_fired_rules',
  V2_GUARDRAIL_OUTPUT_MODEL_OUTCOME: 'alpha.v2.guardrail.output_model_outcome',
  // The input side's model checks as a whole, on the input_guardrail span
  V2_GUARDRAIL_INPUT_MODEL_OUTCOME: 'alpha.v2.guardrail.input_model_outcome',
  /** How many of the side's model checks failed (timed out, errored); the outcome says what fail-open/closed made of it */
  V2_GUARDRAIL_INPUT_MODEL_FAILED: 'alpha.v2.guardrail.input_model_failed',
  V2_GUARDRAIL_OUTPUT_MODEL_FAILED: 'alpha.v2.guardrail.output_model_failed',
  // One model check (a model_check rule), on its pipeline.v2.guardrail.model_check span
  V2_GUARDRAIL_MODEL_CHECK_STAGE: 'alpha.v2.guardrail.model_check.stage',
  V2_GUARDRAIL_MODEL_CHECK_RULE: 'alpha.v2.guardrail.model_check.rule',
  V2_GUARDRAIL_MODEL_CHECK_ADAPTER: 'alpha.v2.guardrail.model_check.adapter',
  V2_GUARDRAIL_MODEL_CHECK_PROMPT_FORMAT: 'alpha.v2.guardrail.model_check.prompt_format',
  V2_GUARDRAIL_MODEL_CHECK_MODEL: 'alpha.v2.guardrail.model_check.model',
  V2_GUARDRAIL_MODEL_CHECK_CATEGORIES: 'alpha.v2.guardrail.model_check.categories',
  V2_GUARDRAIL_MODEL_CHECK_OUTCOME: 'alpha.v2.guardrail.model_check.outcome', // passed | flagged | error
  V2_GUARDRAIL_MODEL_CHECK_ACTION: 'alpha.v2.guardrail.model_check.action', // none | warn | block
  V2_GUARDRAIL_MODEL_CHECK_FLAGGED: 'alpha.v2.guardrail.model_check.flagged',
  V2_GUARDRAIL_MODEL_CHECK_SCORES: 'alpha.v2.guardrail.model_check.scores',
  V2_GUARDRAIL_MODEL_CHECK_DURATION_MS: 'alpha.v2.guardrail.model_check.duration_ms',
  V2_GUARDRAIL_MODEL_CHECK_CHUNKS: 'alpha.v2.guardrail.model_check.chunks',
  V2_GUARDRAIL_MODEL_CHECK_ON_ERROR: 'alpha.v2.guardrail.model_check.on_error',
  V2_GUARDRAIL_MODEL_CHECK_ERROR: 'alpha.v2.guardrail.model_check.error',

  // === Content policy ===
  // Whether the trace may keep content (true only at 'full'); set when a span starts
  CONTENT_RECORDED: 'alpha.telemetry.content_recorded',
  // The visitor's words were taken out of this span's failure text (status message,
  // exception); true only when something was replaced. Not content itself.
  CONTENT_REDACTED: 'alpha.content_redacted',
} as const;

/**
 * Attributes that hold what a visitor wrote, what the model wrote, or values taken
 * from them (queries, filters, tool input). Only 'full' telemetry keeps them: below
 * 'full' the exporter drops them from spans and span events. A new attribute that
 * carries content belongs here.
 */
export const CONTENT_ATTRIBUTES: ReadonlySet<string> = new Set([
  ATTR.CHAT_USER_MESSAGE,
  ATTR.SEARCH_QUERY,
  ATTR.QUERY_REWRITE_ORIGINAL,
  ATTR.QUERY_REWRITE_REWRITTEN,
  ATTR.QUERY_INTERPRETATION_QUERY,
  ATTR.TOOL_INPUT_PARAMS,
  ATTR.V2_PLAN_REASONING,
  'alpha.v2.plan.actions',
  'alpha.v2.plan.clarification',
  'alpha.v2.action_summaries',
  'alpha.v2.action_steps',
  'alpha.v2.action_step.summary',
  'alpha.v2.action_step.detail',
  'alpha.v2.round.reason',
  'alpha.v2.response_text',
  'alpha.v2.guardrail.response_text',
  'alpha.v2.step.query',
  'alpha.v2.step.final_query',
  'alpha.v2.step.original_query',
  'alpha.v2.step.extracted_params',
  'alpha.v2.step.input_params',
  'alpha.v2.step.filters',
  'alpha.v2.step.original_filters',
  'alpha.v2.step.final_filters',
  'alpha.v2.step.dropped_filters',
  'alpha.v2.step.sort',
  'alpha.v2.step.sanitized_hints',
  'alpha.v2.step.removed_hints',
  'alpha.v2.step.hint_annotations',
  'alpha.v2.step.retry_log',
  'alpha.v2.step.error',
]);

/** Span events that are all content: prompts, history, answers, tool input and output. */
export const CONTENT_EVENTS: ReadonlySet<string> = new Set([
  'ai.messages_sent',
  'ai.response',
  'context.system_prompt',
  'context.history',
  'tool.input',
  'tool.output',
]);
