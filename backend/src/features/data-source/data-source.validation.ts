import { untranslatableReason } from './external-search/connectors/sitecore-search.request';

import type { FilterClause } from '@/features/search/search.types';
import { z } from '@/shared/validation/zod';



// ============================================================================
// DATA SOURCE TYPE CONSTANTS
// ============================================================================

export const DATA_SOURCE_TYPES = [
  'search_index',
  'search_index_external',
  'file_store',
  'database',
] as const;

export const DATA_SOURCE_STATUSES = [
  'healthy',
  'degraded',
  'error',
  'unknown',
] as const;

export const FIELD_ROLES = [
  'title',
  'description',
  'content',
  'price',
  'image',
  'category',
  'id',
  'url',
  'date',
] as const;

// ============================================================================
// CONFIG SCHEMAS (per type)
// ============================================================================

const searchIndexConfigSchema = z.object({
  searchIndexId: z.string().uuid(),
});

/**
 * A filter every query to a Sitecore source carries. Its shape only: whether
 * Sitecore can be sent it is checked against the connector's own translation
 * (see sitecoreFixedFilterIssues), so the two can't disagree.
 */
const fixedFilterSchema: z.ZodTypeAny = z.lazy(() =>
  z.object({
    field: z.string(),
    operator: z.string(),
    value: z.unknown().optional(),
    filters: z.array(fixedFilterSchema).optional(),
  }),
);

/**
 * A fixed filter Sitecore can't be sent fails every search on the source, so it
 * is refused when the data source is saved.
 */
function checkSitecoreFixedFilters(
  config: { provider?: string; providerSettings?: { fixedFilters?: unknown[] } },
  ctx: z.RefinementCtx,
): void {
  if (config.provider !== 'sitecore_search') return;
  (config.providerSettings?.fixedFilters ?? []).forEach((clause, i) => {
    const reason = untranslatableReason(clause as FilterClause);
    if (reason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['providerSettings', 'fixedFilters', i],
        message: `Fixed filter ${i + 1} can't be used: ${reason}`,
      });
    }
  });
}

/**
 * A Content Hub source authenticating with client credentials needs the client id next to
 * the secret, or every token request fails with a message blaming the secret.
 */
function checkContentHubClient(
  config: { provider?: string; connection?: { authType?: string }; providerSettings?: Record<string, unknown> },
  ctx: z.RefinementCtx,
): void {
  if (config.provider !== 'content_hub' || config.connection?.authType !== 'oauth_client_credentials') return;
  const given = (key: string) => {
    const value = config.providerSettings?.[key];
    return typeof value === 'string' && value.trim().length > 0;
  };
  if (!given('clientIdSecretRef') && !given('clientId')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['providerSettings', 'clientIdSecretRef'],
      message: 'Content Hub needs the OAuth client id (the name of a vault secret holding it) when authenticating with client credentials',
    });
  }
}

const externalSearchIndexConfigSchema = z.object({
  provider: z.enum(['elasticsearch', 'azure_ai_search', 'sitecore_search', 'content_hub']),
  connection: z.object({
    url: z.string().url(),
    authType: z.enum(['api_key', 'basic', 'bearer', 'none', 'oauth_client_credentials']),
    credentials: z.object({
      /**
       * Name of a secret in the vault — the bare name, not a `{{secret:...}}` template.
       *
       * Optional, because `authType: 'none'` is a real configuration: a self-hosted
       * Elasticsearch with security disabled is one of the commonest deployments there is, and
       * requiring a secret for it meant inventing a placeholder to get past validation.
       */
      secretRef: z.string().default(''),
    }).default({ secretRef: '' }),
    indexName: z.string().min(1).max(255),
  }).refine(
    (c) => c.authType === 'none' || (c.credentials?.secretRef ?? '').length > 0,
    { message: 'A secret name is required unless authType is "none"', path: ['credentials', 'secretRef'] },
  ),
  searchDefaults: z.object({
    searchType: z.enum(['lexical', 'semantic', 'hybrid', 'auto']),
    maxResults: z.number().int().min(1).max(1000).default(10),
    includeHighlights: z.boolean().default(true),
  }),
  // Reserved — no periodic runner consumes these yet; health checks are on demand. See the
  // note on ExternalSearchIndexConfig.healthCheck.
  healthCheck: z.object({
    enabled: z.boolean().default(true),
    intervalMs: z.number().int().min(5000).max(3_600_000).default(60_000),
  }),
  // Documents sampled when profiling fields at discovery. 0 disables profiling; omitted
  // means the default. Without this key here the create schema would strip it, leaving a
  // config option that only appears to be configurable.
  profileSampleSize: z.number().int().min(0).max(500).optional(),
  // Connector-specific settings (e.g. Sitecore entity and fixed filters).
  providerSettings: z.object({ fixedFilters: z.array(fixedFilterSchema).optional() }).passthrough().optional(),
}).superRefine(checkSitecoreFixedFilters).superRefine(checkContentHubClient);

const fileStoreConfigSchema = z.object({
  chunkingStrategy: z.enum(['page', 'paragraph', 'token_count', 'semantic']),
  chunkSize: z.number().int().min(50).max(8000).default(500),
  chunkOverlap: z.number().int().min(0).max(1000).default(50),
  embeddingProviderId: z.string().uuid(),
  embeddingModelId: z.number().int(),
  maxFileSizeMb: z.number().min(1).max(500).default(50),
  maxTotalStorageMb: z.number().min(1).max(50_000).default(1000),
  allowedFileTypes: z.array(z.string()).min(1),
  extractMetadata: z.boolean().default(true),
  extractTables: z.boolean().default(false),
});

const databaseConfigSchema = z.object({
  provider: z.enum(['postgresql', 'mysql', 'mongodb', 'sqlserver']),
  connection: z.object({
    secretRef: z.string().min(1),
  }),
  allowedTables: z.array(z.string().min(1)).min(1),
  allowedOperations: z.tuple([z.literal('SELECT')]),
  maxRowsPerQuery: z.number().int().min(1).max(10_000).default(100),
  queryTimeout: z.number().int().min(1000).max(60_000).default(10_000),
  queryMode: z.enum(['template_only', 'ai_generated']),
  queryTemplates: z.array(z.object({
    name: z.string().min(1),
    description: z.string(),
    sql: z.string().min(1),
    parameters: z.array(z.object({
      name: z.string().min(1),
      type: z.string().min(1),
      required: z.boolean(),
    })),
  })).optional(),
});

// ============================================================================
// FIELD SCHEMA
// ============================================================================

const dataSourceFieldProfileSchema = z.object({
  sampleSize: z.number().int().min(0),
  nullRate: z.number().min(0).max(1),
  distinctInSample: z.number().int().min(0),
  sampleValues: z.array(z.string()).optional(),
  profiledAt: z.string(),
});

/**
 * Every property of DataSourceField has to appear here.
 *
 * Zod strips unknown keys, and this schema validates the `schema` field on data-source
 * update — so anything missing is silently deleted the first time a client saves. That is
 * how discovery-derived metadata gets destroyed by an unrelated edit: an operator changes a
 * field description and the provider types, sub-field mappings and profiles vanish with it,
 * leaving filters and sort quietly wrong until the next health check.
 */
const dataSourceFieldSchema = z.object({
  name: z.string().min(1).max(255),
  displayName: z.string().min(1).max(255),
  type: z.string().min(1),
  role: z.enum(FIELD_ROLES).nullable().optional(),
  isSearchable: z.boolean().default(false),
  isFacetable: z.boolean().default(false),
  isFilterable: z.boolean().default(false),
  isRetrievable: z.boolean().optional(),
  isKey: z.boolean().optional(),
  isSortable: z.boolean().optional(),
  description: z.string().max(500).optional(),
  providerType: z.string().optional(),
  valueType: z.enum(['text', 'number', 'boolean']).optional(),
  valueTypeLocked: z.boolean().optional(),
  /** Set when a search learned the value type from Sitecore refusing the other one; rediscovery keeps it */
  valueTypeLearned: z.boolean().optional(),
  filterField: z.string().optional(),
  profile: dataSourceFieldProfileSchema.optional(),
});

const dataSourceCapabilitiesSchema = z.object({
  semanticConfigName: z.string().optional(),
  vectorField: z.object({
    name: z.string(),
    dimensions: z.number().int(),
  }).optional(),
});

const dataSourceSchemaSchema = z.object({
  fields: z.array(dataSourceFieldSchema),
  lastDiscoveredAt: z.string().optional(),
  capabilities: dataSourceCapabilitiesSchema.optional(),
  discoveredFrom: z.enum(['mapping', 'sample']).optional(),
  latestSampleFields: z.array(z.string()).optional(),
});

// ============================================================================
// CREATE DATA SOURCE
// ============================================================================

const baseCreateSchema = z.object({
  name: z.string()
    .min(1, 'Name is required')
    .max(255, 'Name must be 255 characters or less'),
  slug: z.string()
    .min(1, 'Slug is required')
    .max(100, 'Slug must be 100 characters or less')
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      'Slug must be lowercase with hyphens only',
    ),
  description: z.string().max(1000).nullish().transform(v => v ?? undefined),
  schema: dataSourceSchemaSchema.optional(),
});

export const createDataSourceSchema = z.discriminatedUnion('type', [
  baseCreateSchema.extend({
    type: z.literal('search_index'),
    config: searchIndexConfigSchema,
  }),
  baseCreateSchema.extend({
    type: z.literal('search_index_external'),
    config: externalSearchIndexConfigSchema,
  }),
  baseCreateSchema.extend({
    type: z.literal('file_store'),
    config: fileStoreConfigSchema,
  }),
  baseCreateSchema.extend({
    type: z.literal('database'),
    config: databaseConfigSchema,
  }),
]);

export type CreateDataSourceDTO = z.infer<typeof createDataSourceSchema>;

// ============================================================================
// UPDATE DATA SOURCE
// ============================================================================

/**
 * Config schema for a data source type, so an update is held to the same shape as
 * a create. Undefined for types whose config is not validated yet.
 */
export function configSchemaForType(type: string): z.ZodTypeAny | undefined {
  switch (type) {
    case 'search_index':
      return searchIndexConfigSchema;
    case 'search_index_external':
      return externalSearchIndexConfigSchema;
    default:
      return undefined;
  }
}

export const updateDataSourceSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  description: z.string().max(1000).nullish().transform(v => v ?? undefined),
  config: z.record(z.string(), z.unknown()).optional(),
  schema: dataSourceSchemaSchema.optional(),
  isActive: z.boolean().optional(),
}).refine(
  (data) => Object.keys(data).some(k => data[k as keyof typeof data] !== undefined),
  { message: 'At least one field must be provided' },
);

export type UpdateDataSourceDTO = z.infer<typeof updateDataSourceSchema>;

// ============================================================================
// LIST QUERY
// ============================================================================

export const listDataSourcesQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(25),
  search: z.string().max(255).nullish().transform(v => v ?? undefined),
  type: z.enum(DATA_SOURCE_TYPES).optional(),
  status: z.enum(DATA_SOURCE_STATUSES).optional(),
  isActive: z.enum(['true', 'false']).optional().transform(v => v === 'true' ? true : v === 'false' ? false : undefined),
  sortBy: z.enum(['name', 'createdAt', 'type']).default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});

export type ListDataSourcesQuery = z.infer<typeof listDataSourcesQuerySchema>;

// ============================================================================
// HEALTH UPDATE
// ============================================================================

export const updateHealthSchema = z.object({
  status: z.enum(DATA_SOURCE_STATUSES),
  message: z.string().max(1000).optional(),
  documentCount: z.number().int().min(0).optional(),
  storageSizeBytes: z.number().int().min(0).optional(),
});

export type UpdateHealthDTO = z.infer<typeof updateHealthSchema>;
