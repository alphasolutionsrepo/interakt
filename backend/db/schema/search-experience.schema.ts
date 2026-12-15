// db/schema/search-experience.schema.ts

/**
 * Search Experience Schema
 *
 * Unified configuration for search and AI summary capabilities.
 * Each experience can connect to one or more search indexes.
 */

import {
  pgTable,
  uuid,
  varchar,
  text,
  boolean,
  json,
  integer,
  real,
  timestamp,
  index,
  unique,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { searchIndex } from './search-index.schema';
import { dataSources } from './data-sources.schema';
import type { McpAccess } from '@/shared/constants/mcp-access';

// ============================================================================
// TYPE DEFINITIONS FOR JSON COLUMNS
// ============================================================================

/**
 * Hybrid search tuning configuration
 * Controls how lexical and semantic search results are combined
 */
export interface SearchExperienceHybridConfig {
  /**
   * Weight for lexical (keyword/term) search results.
   * Higher values favor exact text matches.
   * Default: 1.0, Range: 0.1 - 3.0
   */
  lexicalWeight?: number;
  /**
   * Weight for semantic (vector/embedding) search results.
   * Higher values favor conceptually similar results.
   * Default: 1.0, Range: 0.1 - 3.0
   */
  semanticWeight?: number;
  /**
   * RRF rank constant (k parameter).
   * Higher values reduce the impact of high-ranked documents.
   * Default: 60, Range: 1 - 1000
   */
  rrfRankConstant?: number;
  /**
   * Window size - how many results to consider from each search type.
   * Default: 100, Range: 10 - 500
   */
  rrfWindowSize?: number;
}

/**
 * Search configuration settings
 */
export interface SearchExperienceSearchConfig {
  /** Default number of results per page */
  defaultPageSize: number;
  /** Maximum allowed page size */
  maxPageSize: number;
  /** Enable search result highlighting (highlights all searchable fields) */
  enableHighlighting: boolean;
  /** Enable faceted search (facets are determined by fields with isFacetable=true in the search index) */
  enableFacets: boolean;
  /** Multi-index search strategy */
  multiIndexStrategy: 'auto' | 'all' | 'primary_only';
  /** How to merge results from multiple indexes */
  resultMergeStrategy: 'interleave' | 'grouped' | 'scored';
  /** Maximum indexes to search in parallel */
  maxIndexesPerQuery: number;
  /** Autocomplete/suggestions configuration */
  autocomplete: SearchExperienceAutocompleteConfig;
  /**
   * Hybrid search tuning configuration.
   * Allows fine-tuning of lexical vs semantic balance without reindexing.
   * If not set, uses index-level defaults.
   */
  hybridConfig?: SearchExperienceHybridConfig;
  /**
   * Override the search type for this experience.
   * Must be compatible with the index's capabilities:
   * - 'lexical': Always available - keyword matching only
   * - 'semantic': Requires index with embeddings - vector similarity only
   * - 'hybrid': Requires index with embeddings - combines lexical + semantic
   * - 'auto': Use index's configured search type (default)
   */
  defaultSearchType?: 'lexical' | 'semantic' | 'hybrid' | 'auto';
}

/**
 * Autocomplete/suggestions configuration
 */
export interface SearchExperienceAutocompleteConfig {
  /** Enable autocomplete suggestions */
  enabled: boolean;
  /** Minimum characters before showing suggestions (2-5) */
  minLength: number;
  /** Maximum number of suggestions to show (3-15) */
  maxSuggestions: number;
  /** Debounce delay in milliseconds (50-500) */
  debounceMs: number;
}

/**
 * AI summary configuration
 */
export interface SearchExperienceAISummaryConfig {
  /** Enable summary generation */
  enabled: boolean;
  /** Max search results to include when generating summary. Lower = faster/cheaper, higher = more comprehensive. */
  maxResultsForContext: number;
  /**
   * Custom instructions for summary generation (tone, focus areas).
   * These are ADDED to the core summary instructions, not replacing them.
   *
   * Example: "Focus on pricing and availability. Be concise."
   */
  customInstructions?: string;
  /** Max tokens for summary response */
  maxTokens?: number;
  /**
   * Characters of each result's long text fields (page body, excerpts) the summary
   * reads, chosen by relevance to the query: the opening plus matching passages.
   * Unset: each field is cut at 500 characters.
   */
  contextCharsPerResult?: number;
  /**
   * The result fields the summary reads, by name. Unset or empty: every field the result has.
   * The title is always read (it is on each result's [n] line). Fewer fields, sooner first words.
   */
  contextFields?: string[];
}

/**
 * Natural-language query understanding settings.
 *
 * When enabled, a search query is parsed into a cleaned query plus structured
 * filters before searching — "men's t-shirts below $110" becomes
 * `t-shirts` + `gender=Men` + `minPrice<=110`.
 *
 * Off by default. It adds an LLM call to the search path, which costs latency and
 * money on every query, so it is a deliberate choice per experience rather than
 * something existing search boxes silently inherit.
 */
export interface SearchExperienceQueryUnderstandingConfig {
  /** Enable natural-language filter extraction */
  enabled: boolean;
  /**
   * Skip interpretation for queries shorter than this many words. A one- or
   * two-word lookup like "sweatshirt" has no filters to find and should not pay
   * for an LLM round trip.
   */
  minWords: number;
  /** Extra guidance appended to the interpreter instructions */
  customInstructions?: string;
  /**
   * Time limit for the model call, in ms. When it runs out, search uses the
   * visitor's own words. Absent means DEFAULT_QUERY_UNDERSTANDING_TIMEOUT_MS.
   */
  timeoutMs?: number;
}

/**
 * AI configuration settings
 */
export interface SearchExperienceAIConfig {
  /** Enable AI features */
  enabled: boolean;
  /** AI provider ID (null = system default) */
  providerId: string | null;
  /** AI model ID (null = system default) */
  modelId: number | null;
  /** Summary generation settings */
  summary: SearchExperienceAISummaryConfig;
  /**
   * Natural-language query understanding. Optional so experiences created before
   * this feature existed keep working — treat a missing value as disabled.
   */
  queryUnderstanding?: SearchExperienceQueryUnderstandingConfig;
}

/**
 * Tools configuration
 */
export interface SearchExperienceToolsConfig {
  /** Enabled tool names */
  enabled: string[];
  /** Tool-specific settings */
  settings: Record<string, unknown>;
}

/**
 * Rate limiting configuration
 */
export interface SearchExperienceRateLimitConfig {
  /** Max search requests per minute for each client (searches, autocomplete, document reads) */
  searchPerMinute: number;
  /** Max AI summaries per minute for each client, counted apart from searches (default 30) */
  summaryPerMinute?: number;
  /** Max requests per day (optional) */
  requestsPerDay?: number;
  /** Max AI-app (MCP) tool calls per minute for each caller (default 60) */
  mcpPerMinute?: number;
  /** Max AI-app (MCP) tool calls per minute for the whole experience, all callers together (default 300) */
  mcpPerExperiencePerMinute?: number;
}

export type { McpAccess };

/**
 * Display field configuration for search results
 */
export interface SearchExperienceDisplayField {
  /** Field name from the index */
  fieldName: string;
  /** Role determines how the field is displayed in the UI */
  role: 'title' | 'subtitle' | 'description' | 'image' | 'price' | 'badge' | 'secondary' | 'link';
  /** Optional label override (defaults to field's displayName) */
  label?: string;
  /** Display order (lower = first) */
  order: number;
}

/**
 * Display configuration for search results presentation
 * Controls how search results are rendered in the frontend
 */
export interface SearchExperienceDisplayConfig {
  /** Fields to display in search results, with their roles */
  displayFields: SearchExperienceDisplayField[];
  /** Layout preferences */
  layout?: {
    /** Show relevance score in results */
    showScore?: boolean;
    /** Show highlighted matches */
    showHighlights?: boolean;
  };
}

// ============================================================================
// SEARCH EXPERIENCES TABLE
// ============================================================================

export const searchExperiences = pgTable('search_experiences', {
  // ═══════════════════════════════════════════════════════════════════════════
  // IDENTITY
  // ═══════════════════════════════════════════════════════════════════════════
  id: uuid('id').primaryKey().defaultRandom(),

  /** Human-friendly name */
  name: varchar('name', { length: 255 }).notNull(),

  /** URL-friendly identifier, unique */
  slug: varchar('slug', { length: 100 }).notNull().unique(),

  /** Optional description */
  description: text('description'),

  // ═══════════════════════════════════════════════════════════════════════════
  // SEARCH CONFIGURATION
  // ═══════════════════════════════════════════════════════════════════════════
  searchConfig: json('search_config').$type<SearchExperienceSearchConfig>().notNull(),

  // ═══════════════════════════════════════════════════════════════════════════
  // AI CONFIGURATION
  // ═══════════════════════════════════════════════════════════════════════════
  aiConfig: json('ai_config').$type<SearchExperienceAIConfig>().notNull(),

  // ═══════════════════════════════════════════════════════════════════════════
  // TOOLS CONFIGURATION
  // ═══════════════════════════════════════════════════════════════════════════
  toolsConfig: json('tools_config').$type<SearchExperienceToolsConfig>().notNull(),

  // ═══════════════════════════════════════════════════════════════════════════
  // ACCESS CONTROL
  // ═══════════════════════════════════════════════════════════════════════════
  /** Access token for public API authentication */
  accessToken: uuid('access_token').defaultRandom().unique().notNull(),

  /** Allowed CORS origins (empty array = allow all) */
  allowedOrigins: json('allowed_origins').$type<string[]>().default([]),

  /** Rate limiting settings */
  rateLimitConfig: json('rate_limit_config').$type<SearchExperienceRateLimitConfig>(),

  /** Who may use this experience from AI apps (MCP): 'off' (default) or 'open' (anyone with the link) */
  mcpAccess: text('mcp_access').$type<McpAccess>().default('off').notNull(),

  /** The random part of this experience's hosted preview page address (/preview/<token>); null while the preview page is off */
  previewToken: text('preview_token').unique(),

  /** When the preview page address stops working (30 days after it was turned on); null while off */
  previewExpiresAt: timestamp('preview_expires_at', { withTimezone: true }),

  // ═══════════════════════════════════════════════════════════════════════════
  // DISPLAY CONFIGURATION
  // ═══════════════════════════════════════════════════════════════════════════
  /** Display configuration for search results presentation */
  displayConfig: json('display_config').$type<SearchExperienceDisplayConfig>(),

  // ═══════════════════════════════════════════════════════════════════════════
  // STATUS
  // ═══════════════════════════════════════════════════════════════════════════
  isActive: boolean('is_active').default(true).notNull(),
  /** The built-in help (Help Assistant, docs search), set by the docs setup: every signed-in user may use it, only an Admin may change it */
  isBuiltIn: boolean('is_built_in').default(false).notNull(),

  /** Telemetry detail level: 'off' | 'metadata' | 'full' */
  telemetryDetailLevel: text('telemetry_detail_level').$type<'off' | 'metadata' | 'full'>().default('metadata').notNull(),

  // ═══════════════════════════════════════════════════════════════════════════
  // AUDIT
  // ═══════════════════════════════════════════════════════════════════════════
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  updatedBy: uuid('updated_by'),

}, (table) => ({
  slugIdx: index('search_experiences_slug_idx').on(table.slug),
  accessTokenIdx: index('search_experiences_access_token_idx').on(table.accessToken),
  isActiveIdx: index('search_experiences_is_active_idx').on(table.isActive),
  telemetryDetailLevelIdx: index('search_experiences_telemetry_detail_level_idx').on(table.telemetryDetailLevel),
  createdByIdx: index('search_experiences_created_by_idx').on(table.createdBy),
}));

// ============================================================================
// SEARCH EXPERIENCE INDEXES (JUNCTION TABLE)
// ============================================================================

export const searchExperienceIndexes = pgTable('search_experience_indexes', {
  id: uuid('id').primaryKey().defaultRandom(),

  /** Reference to the search experience */
  searchExperienceId: uuid('search_experience_id')
    .notNull()
    .references(() => searchExperiences.id, { onDelete: 'cascade' }),

  /** Reference to the search index */
  searchIndexId: uuid('search_index_id')
    .notNull()
    .references(() => searchIndex.id, { onDelete: 'cascade' }),

  // ═══════════════════════════════════════════════════════════════════════════
  // CONFIGURATION
  // ═══════════════════════════════════════════════════════════════════════════

  /** Role of this index in the experience */
  role: varchar('role', { length: 20 }).notNull().default('primary'),

  /** Weight for result scoring (1.0 = normal) */
  weight: real('weight').default(1.0).notNull(),

  /** Display/priority order */
  sortOrder: integer('sort_order').default(0).notNull(),

  /** Optional: AI-specific description override for this index */
  aiDescription: text('ai_description'),

  // ═══════════════════════════════════════════════════════════════════════════
  // AUDIT
  // ═══════════════════════════════════════════════════════════════════════════
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),

}, (table) => ({
  experienceIdx: index('se_indexes_experience_idx').on(table.searchExperienceId),
  searchIndexIdx: index('se_indexes_search_index_idx').on(table.searchIndexId),
  uniqueCombo: unique('se_indexes_unique').on(table.searchExperienceId, table.searchIndexId),
}));

// ============================================================================
// SEARCH EXPERIENCE EXTERNAL SOURCES (JUNCTION TABLE)
// ============================================================================

/**
 * External indexes (data sources of type `search_index_external`) searched by an
 * experience. Kept apart from search_experience_indexes so every consumer of
 * managed indexes keeps its non-null `searchIndexId`; an experience can use
 * managed indexes, external indexes, or both.
 */
export const searchExperienceExternalSources = pgTable('search_experience_external_sources', {
  id: uuid('id').primaryKey().defaultRandom(),

  /** Reference to the search experience */
  searchExperienceId: uuid('search_experience_id')
    .notNull()
    .references(() => searchExperiences.id, { onDelete: 'cascade' }),

  /** Reference to the external index data source */
  dataSourceId: uuid('data_source_id')
    .notNull()
    .references(() => dataSources.id, { onDelete: 'cascade' }),

  /** Weight for result scoring (1.0 = normal) */
  weight: real('weight').default(1.0).notNull(),

  /** Display/priority order */
  sortOrder: integer('sort_order').default(0).notNull(),

  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  experienceIdx: index('se_external_sources_experience_idx').on(table.searchExperienceId),
  dataSourceIdx: index('se_external_sources_data_source_idx').on(table.dataSourceId),
  uniqueCombo: unique('se_external_sources_unique').on(table.searchExperienceId, table.dataSourceId),
}));

// ============================================================================
// RELATIONS
// ============================================================================

export const searchExperiencesRelations = relations(searchExperiences, ({ many }) => ({
  indexes: many(searchExperienceIndexes),
  externalSources: many(searchExperienceExternalSources),
}));

export const searchExperienceExternalSourcesRelations = relations(searchExperienceExternalSources, ({ one }) => ({
  searchExperience: one(searchExperiences, {
    fields: [searchExperienceExternalSources.searchExperienceId],
    references: [searchExperiences.id],
  }),
  dataSource: one(dataSources, {
    fields: [searchExperienceExternalSources.dataSourceId],
    references: [dataSources.id],
  }),
}));

export const searchExperienceIndexesRelations = relations(searchExperienceIndexes, ({ one }) => ({
  searchExperience: one(searchExperiences, {
    fields: [searchExperienceIndexes.searchExperienceId],
    references: [searchExperiences.id],
  }),
  searchIndex: one(searchIndex, {
    fields: [searchExperienceIndexes.searchIndexId],
    references: [searchIndex.id],
  }),
}));

// ============================================================================
// TYPE EXPORTS
// ============================================================================

export type SearchExperience = typeof searchExperiences.$inferSelect;
export type NewSearchExperience = typeof searchExperiences.$inferInsert;

export type SearchExperienceIndex = typeof searchExperienceIndexes.$inferSelect;
export type NewSearchExperienceIndex = typeof searchExperienceIndexes.$inferInsert;

export type SearchExperienceExternalSource = typeof searchExperienceExternalSources.$inferSelect;
export type NewSearchExperienceExternalSource = typeof searchExperienceExternalSources.$inferInsert;
