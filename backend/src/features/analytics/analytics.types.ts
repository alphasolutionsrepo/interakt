// src/features/analytics/analytics.types.ts

/**
 * Analytics Types
 *
 * Type definitions for analytics events and tracking data.
 * These types define the structure of data collected for analytics.
 */

// ============================================================================
// ENUMS & CONSTANTS
// ============================================================================

/**
 * What started a search: a visitor ('user'), the AI choosing one of its tools ('ai_tool'), or a
 * fixed step of an AI feature ('ai_step', such as a search experience's query understanding)
 */
export type TriggerType = 'user' | 'ai_tool' | 'ai_step';

/**
 * Which tool or AI step ran a search, saved as is so a new tool needs no change here. Only a
 * visitor's own search and the Search tool's ('search') count as searches in reports.
 */
export type TriggerStep =
  | 'search' // the Search tool
  | 'lookup' // Find Record
  | 'enumerate' // List Values
  | 'parameter_context' // a chat loading a field's values before the AI fills in a Search tool's filters
  | 'query_interpretation' // a search experience's query understanding
  | 'field_values_legacy' // a field's values loaded before the step was recorded
  | (string & {});

/**
 * Search algorithm type
 */
export type SearchType = 'lexical' | 'semantic' | 'hybrid';

/**
 * AI operation type
 */
export type AIOperation = 'text' | 'chat' | 'embedding';

/**
 * Which prompt template a model call used: stored on the call's usage row so results can be
 * compared per prompt version. templateId and version are null for the shipped fallback text.
 */
export interface AIPromptUse {
  step: string; // a PromptTemplateStep, e.g. 'turn_planner' or 'search_summary'
  templateId: string | null;
  version: number | null;
  source: 'override' | 'system_default' | 'inline_fallback';
}

/**
 * Keys of a usage row's request metadata that the results by prompt version read. One name, used by
 * the code that writes them and the query that reads them.
 */
export const USAGE_METADATA = {
  /** true when the visitor left before the answer finished */
  cancelled: 'cancelled',
  /** true when the caller's time limit stopped the call: query understanding's own (it falls back to the visitor's words) or the whole chat turn's */
  timedOut: 'timedOut',
  /** 'answered' or 'no_answer': how an AI summary ended */
  summaryOutcome: 'summaryOutcome',
} as const;

/**
 * What an AI call was made for, stored on its AI usage row and its trace span as is (the trace
 * view matches some of these names, so existing ones keep their spelling). Every embedding call
 * names one.
 */
export type AIFeature =
  // Search
  | 'search_query' // a search query's embedding
  | 'search_query_understanding' // a search experience's query understanding
  | 'search_experience_summary' // a search experience's AI summary
  | 'document_indexing' // embedding documents while indexing
  | 'custom_instructions_generation'
  // Knowledge base (file stores)
  | 'knowledge_base' // embedding uploaded files
  | 'knowledge_search' // a file-store search's embedding
  // Chat
  | 'ai-experience-chat'
  | 'turn-planner'
  | 'param-extraction'
  | 'response-synthesis'
  | 'lightweight-synthesis'
  | 'ai_responder_tool'
  | 'conversation_summary'
  | 'topic_gate' // the topic guardrail
  | 'guardrail_model_check' // a model_check guardrail rule asking a guard model
  | 'topic-gate-expansion'
  | 'topic-gate-general-expansion'
  | 'session_message' // saving chat messages for recall (the trace view matches this name)
  | 'episodic_memory' // recalling earlier conversations
  | 'memory_extraction'
  | 'memory_retrieval' // the memory retrieval tool
  // Analytics
  | 'intent-clustering'
  | 'intent-cluster-labeling'
  // Admin
  | 'playground'; // the AI Provider playground

/**
 * Tool category for AI tool executions
 */
export type ToolCategory = 'retrieval' | 'action' | 'navigation';

/**
 * Click/interaction type
 */
export type InteractionType = 'click' | 'preview' | 'add_to_context';

/**
 * Session type classification
 */
export type SessionType = 'search_only' | 'chat' | 'mixed';

/**
 * Source of the analytics event — where the request originated
 */
export const ANALYTICS_SOURCES = ['api', 'mcp', 'playground', 'admin_test'] as const;
export type AnalyticsSource = (typeof ANALYTICS_SOURCES)[number];

/** The sources that are real usage: a visitor through the API, or an AI app through MCP. Reports count these and leave test traffic out. */
export const LIVE_SOURCES = ['api', 'mcp'] as const satisfies readonly AnalyticsSource[];

// ============================================================================
// SEARCH EVENT DATA
// ============================================================================

/**
 * Data for tracking a search event
 */
export interface SearchEventData {
  // Request identification
  requestId: string;

  // Session linking (optional - frontend provides)
  sessionId?: string;

  // Source context — where the request originated
  source?: AnalyticsSource;

  // Trigger context
  triggerType: TriggerType;
  triggerStep?: TriggerStep; // empty for a visitor's own search
  triggerSourceId?: string; // e.g., chat message ID if AI-triggered
  aiRequestId?: string; // Link to AI request if triggered by AI

  // Search configuration
  searchType: SearchType;
  indexIds: string[];
  experienceId?: string;
  experienceSlug?: string;

  // Query details
  /** The query searched */
  queryText: string;
  /**
   * What the visitor typed, when query understanding changed the query searched. The event is
   * then stored with the visitor's words as its query and the query searched beside it.
   */
  visitorQuery?: string;
  queryLanguage?: string;

  // Filters & facets
  hasFilters?: boolean;
  filterFields?: string[];
  filterCount?: number;
  facetsRequested?: string[];

  // Results
  totalResults: number;
  resultsReturned: number;
  pageNumber?: number;
  topResultScore?: number;

  // Performance
  durationMs: number;
  esTookMs?: number;
  embeddingDurationMs?: number;

  // Status
  success: boolean;
  errorCode?: string;
  errorMessage?: string;

  // Additional metadata
  metadata?: Record<string, unknown>;
}

// ============================================================================
// AI EVENT DATA
// ============================================================================

/**
 * Data for tracking an AI operation
 */
export interface AIEventData {
  // Request identification
  requestId: string;

  // Session linking
  sessionId?: string;
  chatSessionId?: string;

  // Source context — where the request originated
  source?: AnalyticsSource;

  // Operation details
  operation: AIOperation;
  feature?: AIFeature;

  // Provider & model
  providerId: string;
  providerKey: string;
  modelId?: number;
  modelKey: string;

  // Token usage
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;

  // Performance
  durationMs: number;
  timeToFirstToken?: number; // For streaming: ms from the request start to the first text

  // Prompt templates the call used (one per template; the AI summary uses two)
  prompts?: AIPromptUse[];

  // Status
  success: boolean;
  errorCode?: string;
  errorMessage?: string;

  // Context (for chat/summarization)
  messageCount?: number;
  contextDocumentsCount?: number;
  hasCustomInstructions?: boolean;

  // Tool usage
  toolsAvailable?: string[];
  toolsCalled?: string[];
  toolCallsCount?: number;

  // Embedding specific
  embeddingDimensions?: number;
  batchSize?: number;

  // Additional metadata
  metadata?: Record<string, unknown>;
}

// ============================================================================
// TOOL EXECUTION DATA
// ============================================================================

/**
 * Data for tracking AI tool execution
 */
export interface ToolExecutionData {
  // Request identification
  id?: string;

  // Links
  aiRequestId: string;
  sessionId?: string;

  // Tool identification
  toolName: string;
  toolCategory: ToolCategory;
  toolVersion?: string;

  /** Where the run came from; defaults to 'api' (live traffic) */
  source?: AnalyticsSource;

  // Execution details
  inputSummary?: Record<string, unknown>;
  outputSummary?: Record<string, unknown>;

  // Performance
  durationMs: number;

  // Status
  success: boolean;
  errorCode?: string;
  errorMessage?: string;

  // Linked events
  searchEventId?: string; // If tool was search
  actionEventId?: string; // Future: for cart/checkout actions

  // Additional metadata
  metadata?: Record<string, unknown>;
}

// ============================================================================
// CLICK EVENT DATA
// ============================================================================

/**
 * Data for tracking search result clicks
 */
export interface ClickEventData {
  // Links
  searchEventId: string;
  sessionId?: string;

  // Click details
  resultPosition: number; // 1-indexed
  documentId: string;
  interactionType: InteractionType;

  // Engagement
  dwellTimeMs?: number;

  // Additional metadata
  metadata?: Record<string, unknown>;
}

// ============================================================================
// SESSION DATA
// ============================================================================

/**
 * Data for analytics session
 */
export interface SessionData {
  // External linking
  externalSessionId: string;

  // Context
  experienceId?: string;
  experienceSlug?: string;

  // Session classification
  sessionType: SessionType;

  // Client info
  originDomain?: string;
  userAgent?: string;
}

// ============================================================================
// INTERNAL QUEUE TYPES
// ============================================================================

/**
 * Internal type for queued search events
 */
export interface QueuedSearchEvent extends Omit<SearchEventData, 'visitorQuery'> {
  id: string;
  timestamp: Date;
  /** The query searched, when it differs from queryText (the visitor's words) */
  searchedQuery?: string;
  queryNormalized: string;
  queryLength: number;
  queryWordCount: number;
  isZeroResult: boolean;
}

/**
 * Internal type for queued AI events
 */
export interface QueuedAIEvent extends AIEventData {
  id: string;
  timestamp: Date;
  estimatedCostUsd: number | null;
}

/**
 * Internal type for queued tool events
 */
export interface QueuedToolEvent extends ToolExecutionData {
  id: string;
  timestamp: Date;
}

/**
 * Internal type for queued click events
 */
export interface QueuedClickEvent extends ClickEventData {
  id: string;
  timestamp: Date;
}

// ============================================================================
// COLLECTOR CONFIGURATION
// ============================================================================

/**
 * Configuration for the analytics collector
 */
export interface AnalyticsCollectorConfig {
  /** Batch size before auto-flush */
  batchSize: number;
  /** Flush interval in milliseconds */
  flushIntervalMs: number;
  /** Whether analytics is enabled */
  enabled: boolean;
  /** Whether to log queue stats */
  logStats: boolean;
}

/**
 * Queue statistics for monitoring
 */
export interface QueueStats {
  searchEvents: number;
  aiEvents: number;
  toolEvents: number;
  clickEvents: number;
  totalPending: number;
  lastFlushAt: Date | null;
  flushCount: number;
  failedFlushCount: number;
}
