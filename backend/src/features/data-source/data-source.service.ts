import * as repository from './data-source.repository';
import type {
  CreateDataSourceDTO,
  UpdateDataSourceDTO,
  UpdateHealthDTO,
  ListDataSourcesQuery,
} from './data-source.validation';

// The cache module itself, not the search-experience barrel, which imports this service back
import { countContentHub, discoverContentHubFields, probeContentHub, sampleContentHub } from './external-search/connectors/content-hub.connector';
import { resolveConnectionSecret, resolveExternalConnection } from './external-search/external-connection';
import type { ExternalConnection } from './external-search/external-search.types';
import { discoverSitecoreFields, sampleSitecore } from './external-search/connectors/sitecore-search.connector';
import { FixedFilterError, sitecoreFixedFilters } from './external-search/connectors/sitecore-search.request';
import { ExternalSearchError } from './external-search/external-search.types';
import { bodyExcerpt, readResponseBody } from './external-search/engines/response-body';
import { profileFields, resolveSampleSize } from './field-profiler';
import type { ExternalSearchIndexConfig, DataSourceField, DataSourceSchema, DataSourceCapabilities } from '@/db/schema/data-sources.schema';
import type { SearchIndexField } from '@/db/schema/search-index-fields.schema';
import { invalidateByDataSource as invalidateSearchExperiencesByDataSource } from '@/features/search-experience/search-experience.cache';
import * as searchIndexRepository from '@/features/search-index/search-index.repository';
import * as toolsService from '@/features/tools/tools.service';
import { fetchOnSameServer, RedirectedElsewhereError } from '@/shared/http/same-server-fetch';
import { createLogger } from '@/shared/logger/logger';
import { inferFieldRole } from '@/shared/utils/field-roles';

const logger = createLogger('data-source-service');

// ============================================================================
// CRUD OPERATIONS
// ============================================================================

/** `builtIn` is for the docs setup only: the row is part of the built-in help from its first write. */
export async function createDataSource(input: CreateDataSourceDTO, userId: string, options: { builtIn?: boolean } = {}) {
  const slugAvailable = await repository.isSlugAvailable(input.slug);
  if (!slugAvailable) {
    throw new Error(`Data source with slug "${input.slug}" already exists`);
  }

  const created = await repository.createDataSource({
    name: input.name,
    slug: input.slug,
    description: input.description,
    type: input.type,
    config: input.config as any,
    schema: input.schema as any,
    searchIndexId: input.type === 'search_index' ? input.config.searchIndexId : null,
    createdBy: userId,
    ...(options.builtIn && { isBuiltIn: true }),
  });

  logger.info('Created data source', { dataSourceId: created.id, slug: created.slug, type: created.type, userId });

  return created;
}

export async function getDataSourceById(id: string) {
  return repository.getDataSourceById(id);
}

export async function getDataSourceBySlug(slug: string) {
  return repository.getDataSourceBySlug(slug);
}

export async function listDataSources(query: ListDataSourcesQuery) {
  return repository.listDataSources(query);
}

export async function updateDataSource(id: string, input: UpdateDataSourceDTO, userId: string) {
  const existing = await repository.getDataSourceById(id);
  if (!existing) {
    throw new Error(`Data source with ID "${id}" not found`);
  }

  const updated = await repository.updateDataSource(id, {
    ...(input.name !== undefined && { name: input.name }),
    ...(input.description !== undefined && { description: input.description }),
    ...(input.config !== undefined && { config: input.config as any }),
    ...(input.schema !== undefined && { schema: input.schema as any }),
    ...(input.isActive !== undefined && { isActive: input.isActive }),
    updatedBy: userId,
  });

  // Search experiences cache the data source's name and on/off state
  await invalidateSearchExperiencesByDataSource(id);

  logger.info('Updated data source', { dataSourceId: id, slug: existing.slug, userId });

  return updated;
}

export async function deleteDataSource(id: string, userId: string) {
  const existing = await repository.getDataSourceById(id);
  if (!existing) {
    throw new Error(`Data source with ID "${id}" not found`);
  }

  await repository.deleteDataSource(id);
  await invalidateSearchExperiencesByDataSource(id);

  logger.info('Deleted data source', { dataSourceId: id, slug: existing.slug, userId });
}

// ============================================================================
// HEALTH (manual update)
// ============================================================================

export async function updateHealth(id: string, input: UpdateHealthDTO) {
  const existing = await repository.getDataSourceById(id);
  if (!existing) {
    throw new Error(`Data source with ID "${id}" not found`);
  }

  return repository.updateDataSource(id, {
    status: input.status,
    lastHealthMessage: input.message,
    lastHealthCheckAt: new Date(),
    ...(input.documentCount !== undefined && { documentCount: input.documentCount }),
    ...(input.storageSizeBytes !== undefined && { storageSizeBytes: input.storageSizeBytes }),
  });
}

// ============================================================================
// PERFORM HEALTH CHECK + SCHEMA DISCOVERY
// ============================================================================

export interface HealthCheckResult {
  status: 'healthy' | 'degraded' | 'error' | 'unknown';
  message: string;
  documentCount?: number;
  storageSizeBytes?: number;
  schema?: DataSourceSchema;
  checkedAt: string;
}

export async function performHealthCheck(id: string): Promise<HealthCheckResult> {
  const ds = await repository.getDataSourceById(id);
  if (!ds) {
    throw new Error(`Data source with ID "${id}" not found`);
  }

  let result: HealthCheckResult;

  try {
    switch (ds.type) {
      case 'search_index': {
        result = await checkSearchIndexHealth(ds.config as { searchIndexId?: string });
        break;
      }
      case 'search_index_external': {
        result = await checkExternalIndexHealth(ds.config as ExternalSearchIndexConfig, (ds.schema as DataSourceSchema | null)?.fields);
        break;
      }
      default: {
        result = {
          status: 'unknown',
          message: `Health checks not yet supported for type: ${ds.type}`,
          checkedAt: new Date().toISOString(),
        };
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Health check failed';
    logger.error('Health check failed', err as Error, { dataSourceId: id });
    result = {
      status: 'error',
      message,
      checkedAt: new Date().toISOString(),
    };
  }

  // Persist health result + discovered schema.
  //
  // The discovered schema is merged over the stored one rather than replacing it. Discovery
  // reads the index, and the index cannot know what an operator wrote about a field — so a
  // wholesale write silently destroyed every field description on every health check. That
  // is a quiet failure of the worst kind: the save succeeds, the text is gone, and the only
  // symptom is a description box that empties itself.
  await repository.updateDataSource(id, {
    status: result.status,
    lastHealthMessage: result.message,
    lastHealthCheckAt: new Date(),
    ...(result.documentCount !== undefined && { documentCount: result.documentCount }),
    ...(result.storageSizeBytes !== undefined && { storageSizeBytes: result.storageSizeBytes }),
  });

  // The schema is merged under the row lock, over what is stored NOW rather than what the check
  // read when it started: a value type a search learned, or an edit an operator saved, while the
  // check ran is kept.
  const discovered = result.schema;
  if (discovered) {
    await repository.updateSchemaLocked(id, (current) => mergeOperatorFieldEdits(current, discovered));
  }

  return result;
}

/**
 * Save the value types a Sitecore search learned by resending a refused filter value as the
 * other type, so later searches send it right the first time. A type set by hand
 * (`valueTypeLocked`) is never changed. Best-effort: the search it came from already has its
 * answer, so a failure is logged and not thrown.
 *
 * @param types - field name → 'text' | 'number'
 */
const VALUE_TYPES = new Set(['text', 'number', 'boolean']);
const isValueType = (value: unknown): value is NonNullable<DataSourceField['valueType']> => typeof value === 'string' && VALUE_TYPES.has(value);

export async function saveLearnedValueTypes(id: string, types: Record<string, string>): Promise<void> {
  try {
    // Under a row lock, so a concurrent save or an admin edit of the schema can't be lost
    const saved = await repository.updateSchemaLocked(id, (schema) => {
      if (!schema?.fields) return null;
      let changed = false;
      const fields = schema.fields.map((f) => {
        // Own keys and known types only: a field named "constructor" must not pick up Object's
        const learned = Object.hasOwn(types, f.name) ? types[f.name] : undefined;
        if (!isValueType(learned) || f.valueTypeLocked || f.valueType === learned) return f;
        changed = true;
        return { ...f, valueType: learned, valueTypeLearned: true };
      });
      return changed ? { ...schema, fields } : null;
    });
    if (saved) logger.info('Saved filter value types learned from a search', { dataSourceId: id, fields: Object.keys(types) });
  } catch (err) {
    logger.warn('Could not save learned filter value types (non-fatal)', {
      dataSourceId: id,
      error: err instanceof Error ? err.message : 'Unknown error',
    });
  }
}

/**
 * Carry operator-authored field metadata across a schema rediscovery.
 *
 * Everything discovery produces is derived from the index and is safe to overwrite — types,
 * capabilities, profiles. `description` is the exception: it exists only because a person
 * typed it, it is rendered into the planning prompt, and nothing can regenerate it. It is
 * matched by field name, which is the only stable identity a field has across two reads.
 *
 * A capability an operator switched off is the other exception. An index may offer a
 * hundred facetable fields of which seven are worth offering the planner; that choice is
 * curation, and a health check must not undo it. So a flag false in the stored schema stays
 * false: an operator narrows what the index offers, and never widens it. The stored order
 * of the fields is kept for the same reason.
 *
 * A field that disappeared from the index does not come back: its description goes with it,
 * because advertising a field the index no longer has is how the planner ends up filtering
 * on something that cannot match.
 */
export function mergeOperatorFieldEdits(
  stored: DataSourceSchema | null | undefined,
  discovered: DataSourceSchema,
): DataSourceSchema {
  const previous = stored?.fields;
  if (!previous?.length || !discovered.fields?.length) return discovered;

  if (discovered.discoveredFrom === 'sample') return mergeSampledSchema(previous, discovered);

  const byName = new Map(previous.map((f) => [f.name, f]));
  const position = new Map(previous.map((f, i) => [f.name, i]));
  // The operator's order is curation too: the facets a widget shows first are the first
  // facetable fields. Fields the index added since go last, in its order.
  const ordered = discovered.fields
    .map((field, i) => ({ field, rank: position.get(field.name) ?? previous.length + i }))
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => entry.field);

  return {
    ...discovered,
    fields: ordered.map((field) => {
      const before = byName.get(field.name);
      if (!before) return field;
      const merged = { ...field };
      // A description rediscovery somehow supplied wins — it is fresher by definition.
      const description = before.description?.trim();
      if (!field.description && description) merged.description = before.description;
      for (const flag of NARROWABLE_FLAGS) {
        if (before[flag] === false && field[flag] !== false) merged[flag] = false;
      }
      return merged;
    }),
  };
}

/** Capabilities an operator may switch off on a field the index offers them on. */
const NARROWABLE_FLAGS = ['isSearchable', 'isFacetable', 'isFilterable', 'isSortable', 'isRetrievable'] as const;

/**
 * Merge a rediscovery that was inferred from sampled results.
 *
 * Inference is a guess (is this prose? is that a facet?), so for a field the operator
 * already has, their curation wins: label, role, description and every capability flag.
 * Only what was measured — type, value type and profile — is refreshed. A value type set
 * by hand (`valueTypeLocked`: Sitecore may return a number attribute as text) is kept, and so
 * is one a search learned from Sitecore refusing the other type (`valueTypeLearned`). A
 * field missing from this
 * sample is kept, since a sample can simply not contain it; new fields are added.
 */
function mergeSampledSchema(previous: DataSourceField[], discovered: DataSourceSchema): DataSourceSchema {
  const fresh = new Map(discovered.fields.map((f) => [f.name, f]));
  const known = new Set(previous.map((f) => f.name));

  const fields = previous.map((curated) => {
    const measured = fresh.get(curated.name);
    if (!measured) return curated;
    return {
      ...curated,
      type: measured.type,
      ...(measured.providerType && { providerType: measured.providerType }),
      ...(measured.valueType && !curated.valueTypeLocked && !curated.valueTypeLearned && { valueType: measured.valueType }),
      ...(measured.profile && { profile: measured.profile }),
    };
  });

  return {
    ...discovered,
    fields: [...fields, ...discovered.fields.filter((f) => !known.has(f.name))],
    latestSampleFields: discovered.fields.map((f) => f.name),
  };
}

/**
 * Re-derive the field snapshot for every data source backed by a search index.
 *
 * `data_sources.schema.fields` is a denormalized copy of the index's fields, and
 * it is what the tool description generator tells the model the index contains.
 * It is otherwise only refreshed as a side effect of a health check, so without
 * this an index field that was just deleted keeps being advertised to the LLM.
 *
 * Best-effort: a failure here must not fail the field change that triggered it.
 */
export async function refreshSchemaForSearchIndex(searchIndexId: string): Promise<void> {
  try {
    const sources = await repository.getDataSourcesBySearchIndexId(searchIndexId);

    await Promise.all(
      sources.map(source =>
        performHealthCheck(source.id)
          .then(async () => {
            // The data source snapshot is only half of it. A tool's inputSchema —
            // including the filters[].field enum, the only list of filterable
            // fields the model ever sees — is generated at scaffold time and never
            // again. Without this, making a field filterable has no visible
            // effect: the model still cannot name it in a filter.
            const refreshed = await repository.getDataSourceById(source.id);
            if (refreshed) {
              await toolsService.regenerateSchemasForDataSource(
                refreshed.id,
                refreshed.name,
                refreshed.type,
                refreshed.schema as DataSourceSchema | null,
              );
            }
          })
          .catch(err => {
            logger.warn('Failed to refresh data source schema', {
              dataSourceId: source.id,
              searchIndexId,
              error: err instanceof Error ? err.message : 'Unknown error',
            });
          })
      )
    );
  } catch (err) {
    logger.warn('Failed to refresh data source schemas for search index', {
      searchIndexId,
      error: err instanceof Error ? err.message : 'Unknown error',
    });
  }
}

// ============================================================================
// SEARCH INDEX HEALTH (internal)
// ============================================================================

async function checkSearchIndexHealth(
  config: { searchIndexId?: string },
): Promise<HealthCheckResult> {
  const now = new Date().toISOString();

  if (!config.searchIndexId) {
    return { status: 'error', message: 'No search index ID configured', checkedAt: now };
  }

  const index = await searchIndexRepository.getSearchIndexById(config.searchIndexId);
  if (!index) {
    return { status: 'error', message: 'Referenced search index not found', checkedAt: now };
  }

  // Map search_index_fields → DataSourceField[]
  const fields = mapSearchIndexFieldsToSchema(index.fields);

  return {
    status: 'healthy',
    message: `Index "${index.name}" is available (${index.fields.length} fields)`,
    documentCount: index.documentCount ?? undefined,
    storageSizeBytes: index.indexSizeBytes ?? undefined,
    schema: { fields, lastDiscoveredAt: now },
    checkedAt: now,
  };
}

function mapSearchIndexFieldsToSchema(fields: SearchIndexField[]): DataSourceField[] {
  return fields
    .filter((f) => !f.isSystemField)
    .map((f) => ({
      name: f.fieldName,
      displayName: f.displayName || f.fieldName,
      type: f.fieldType,
      role: inferFieldRole(f.fieldName) ?? null,
      isSearchable: f.isSearchable,
      isFacetable: f.isFacetable,
      isFilterable: f.isFacetable, // facetable fields are also filterable
    }));
}

// ============================================================================
// EXTERNAL INDEX HEALTH + SCHEMA DISCOVERY
// ============================================================================

/**
 * @param storedFields - the source's stored fields: with what discovery finds, they give
 *   the types Sitecore fixed filter values are sent as
 */
async function checkExternalIndexHealth(
  config: ExternalSearchIndexConfig,
  storedFields?: DataSourceField[],
): Promise<HealthCheckResult> {
  const now = new Date().toISOString();

  if (!config.connection?.url) {
    return { status: 'error', message: 'No connection URL configured', checkedAt: now };
  }

  // Step 1: Connectivity check. Sitecore's discover endpoint only answers a real
  // query, so it is probed with one instead of a bare HEAD/GET. Its connection (and so its
  // key) is looked up once here and used by every later step.
  let sitecore: ExternalConnection | undefined;
  let connectivityResult: HealthCheckResult;
  if (config.provider === 'sitecore_search') {
    try {
      sitecore = await resolveExternalConnection('Sitecore Search', config);
    } catch (err) {
      return { status: 'error', message: `Cannot query Sitecore Search: ${err instanceof Error ? err.message : 'Unknown error'}`, checkedAt: now };
    }
    connectivityResult = await probeSitecore(sitecore, now);
  } else if (config.provider === 'content_hub') {
    connectivityResult = await probeContentHubSource(config, now);
  } else {
    connectivityResult = await probeExternalConnection(config, now);
  }
  if (connectivityResult.status !== 'healthy') {
    return connectivityResult;
  }

  // The probe above sends no credentials. Stats and discovery do, so a secret the vault
  // can't give makes the source unhealthy now (Sitecore resolved it with its connection).
  if (!sitecore) {
    try {
      await resolveConnectionSecret(config.connection);
    } catch (err) {
      return { status: 'error', message: err instanceof Error ? err.message : 'Unknown error', checkedAt: now };
    }
  }

  // Step 2: Fetch index statistics (best-effort)
  let documentCount: number | undefined;
  let storageSizeBytes: number | undefined;
  let statsNote = '';
  try {
    const stats = await fetchExternalIndexStats(config, storedFields);
    if (stats) {
      documentCount = stats.documentCount;
      storageSizeBytes = stats.storageSizeBytes;
      statsNote = ` — ${stats.documentCount.toLocaleString()} docs`;
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Unknown error';
    logger.warn('Index stats fetch failed (non-fatal)', { provider: config.provider, error: errMsg });
  }

  // Step 3: Try to discover schema (best-effort, doesn't affect health status)
  let schema: DataSourceSchema | undefined;
  let schemaNote = '';
  // Sitecore: the total profiling's sample reported, sent with the same fixed filters as the count below
  let profiledTotal: number | undefined;
  try {
    logger.info('Attempting schema discovery', { provider: config.provider, indexName: config.connection.indexName });
    const discovered = await discoverExternalSchema(config, storedFields, sitecore);
    profiledTotal = discovered.sampleTotal;
    if (discovered.fields.length > 0) {
      schema = {
        fields: discovered.fields,
        lastDiscoveredAt: now,
        capabilities: discovered.capabilities,
        ...(discovered.discoveredFrom && { discoveredFrom: discovered.discoveredFrom }),
      };
      schemaNote = ` — ${discovered.fields.length} fields discovered`;
      logger.info('Schema discovery succeeded', { provider: config.provider, fieldCount: discovered.fields.length });
    } else {
      logger.warn('Schema discovery returned no fields', { provider: config.provider });
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Unknown error';
    schemaNote = ` — schema discovery failed: ${errMsg}`;
    logger.warn('Schema discovery failed (non-fatal)', {
      provider: config.provider,
      error: errMsg,
    });
  }

  // Step 4 (Sitecore): the count. Profiling's sample was sent with the fixed filters, as the
  // types searches will use, so its total is the count; only when profiling didn't run or
  // failed is the count its own request, sent the same way: the schema as it's about to be
  // saved (stored types this sample didn't see are kept).
  // Every search makes this request, so its fixed filters being refused, by Sitecore (HTTP
  // 400) or by Interakt (one it can't translate), makes the source unhealthy. Any other
  // failure (no fixed filters, a 503, a timeout) only loses the count: the probe already
  // showed the connection works.
  if (sitecore && profiledTotal !== undefined) {
    documentCount = profiledTotal;
    statsNote = ` — ${profiledTotal.toLocaleString()} docs`;
  } else if (sitecore) {
    try {
      const sample = await sampleSitecore(sitecore, 1, { fields: typesForSearches(storedFields, schema) });
      documentCount = sample.total;
      statsNote = ` — ${sample.total.toLocaleString()} docs`;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unknown error';
      const refused = (err instanceof ExternalSearchError && err.status === 400) || err instanceof FixedFilterError;
      if (refused && sitecoreFixedFilters(config.providerSettings).length > 0) {
        return { status: 'error', message: `Searches with this source's fixed filters fail: ${errMsg}`, checkedAt: now, schema };
      }
      logger.warn('Index stats fetch failed (non-fatal)', { provider: config.provider, error: errMsg });
    }
  }

  return {
    ...connectivityResult,
    message: connectivityResult.message + statsNote + schemaNote,
    documentCount,
    storageSizeBytes,
    schema,
  };
}

async function probeExternalConnection(
  config: ExternalSearchIndexConfig,
  now: string,
): Promise<HealthCheckResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const baseUrl = config.connection.url;

  try {
    // Try HEAD first, fallback to GET (some providers like Azure don't support HEAD on base URL)
    let response: Response;
    try {
      response = await fetchOnSameServer(baseUrl, {
        method: 'HEAD',
        signal: controller.signal,
        headers: { 'User-Agent': 'Interakt-HealthCheck/1.0' },
      });
    } catch (error) {
      // A redirect to another server answers the same to a GET
      if (error instanceof RedirectedElsewhereError) throw error;
      // HEAD might fail on some providers, try GET
      response = await fetchOnSameServer(baseUrl, {
        method: 'GET',
        signal: controller.signal,
        headers: { 'User-Agent': 'Interakt-HealthCheck/1.0' },
      });
    }

    // 2xx, 401, 403, 404 all indicate the server is reachable
    // (404 is common for Azure AI Search base URL without a path)
    if (response.ok || response.status === 401 || response.status === 403 || response.status === 404) {
      return {
        status: 'healthy',
        // The probe is unauthenticated, so 401/403/404 mean "a server answered" — not a
        // problem. Printing the raw code alongside a successful discovery produced messages
        // like "is reachable (HTTP 403) — 200 docs — 36 fields discovered", which reads as a
        // failure that somehow worked.
        message: `${config.provider} at ${baseUrl} is reachable`,
        checkedAt: now,
      };
    }

    return {
      status: 'degraded',
      message: `${config.provider} returned HTTP ${response.status}`,
      checkedAt: now,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Connection failed';
    return {
      status: 'error',
      message: `Cannot reach ${config.provider} at ${baseUrl}: ${message}`,
      checkedAt: now,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Run a one-item Sitecore query: proves the endpoint, widget and key together. Without
 * the fixed filters, so one written with the wrong type can't stop discovery from running.
 */
async function probeSitecore(connection: ExternalConnection, now: string): Promise<HealthCheckResult> {
  try {
    await sampleSitecore(connection, 1, { withoutFixedFilters: true });
    return {
      status: 'healthy',
      message: `Sitecore Search widget '${connection.indexName}' is reachable`,
      checkedAt: now,
    };
  } catch (err) {
    return {
      status: 'error',
      message: `Cannot query Sitecore Search: ${err instanceof Error ? err.message : 'Unknown error'}`,
      checkedAt: now,
    };
  }
}

/**
 * Read the entity definition: proves the host, the OAuth client, its user and the
 * definition name together, and does not depend on any entity being visible.
 */
async function probeContentHubSource(config: ExternalSearchIndexConfig, now: string): Promise<HealthCheckResult> {
  try {
    const connection = await resolveExternalConnection('Content Hub', config);
    const probed = await probeContentHub(connection);
    return {
      status: 'healthy',
      message: `Content Hub definition '${probed.definition}'${probed.label ? ` (${probed.label})` : ''} is readable`,
      checkedAt: now,
    };
  } catch (err) {
    return {
      status: 'error',
      message: `Cannot read Content Hub: ${err instanceof Error ? err.message : 'Unknown error'}`,
      checkedAt: now,
    };
  }
}

// ============================================================================
// SHARED HELPERS
// ============================================================================

async function buildAuthHeaders(config: ExternalSearchIndexConfig): Promise<Record<string, string>> {
  const headers: Record<string, string> = { 'User-Agent': 'Interakt/1.0' };
  const apiKey = await resolveConnectionSecret(config.connection);
  if (!apiKey) return headers;

  switch (config.provider) {
    case 'azure_ai_search':
      headers['api-key'] = apiKey;
      break;
    case 'elasticsearch':
      if (config.connection.authType === 'api_key') headers['Authorization'] = `ApiKey ${apiKey}`;
      else if (config.connection.authType === 'bearer') headers['Authorization'] = `Bearer ${apiKey}`;
      break;
    default:
      headers['Authorization'] = `Bearer ${apiKey}`;
  }
  return headers;
}

// ============================================================================
// INDEX STATISTICS — PROVIDER-SPECIFIC
// ============================================================================

interface IndexStats {
  documentCount: number;
  storageSizeBytes: number;
}

/** Sitecore is counted after discovery, with its fixed filters (checkExternalIndexHealth). */
/** @param storedFields - the source's fields, so Content Hub's fixed filters translate by field kind */
async function fetchExternalIndexStats(config: ExternalSearchIndexConfig, storedFields?: DataSourceField[]): Promise<IndexStats | null> {
  switch (config.provider) {
    case 'elasticsearch':
      return fetchElasticsearchStats(config);
    case 'azure_ai_search':
      return fetchAzureAISearchStats(config);
    case 'content_hub': {
      const connection = await resolveExternalConnection('Content Hub', config);
      return { documentCount: await countContentHub(connection, storedFields), storageSizeBytes: 0 };
    }
    default:
      return null;
  }
}

/**
 * Elasticsearch: GET /{indexName}/_stats/docs,store
 * Returns { _all: { primaries: { docs: { count }, store: { size_in_bytes } } } }
 */
async function fetchElasticsearchStats(config: ExternalSearchIndexConfig): Promise<IndexStats | null> {
  const baseUrl = config.connection.url.replace(/\/$/, '');
  const indexName = config.connection.indexName;
  if (!indexName) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const headers = await buildAuthHeaders(config);
    const response = await fetchOnSameServer(`${baseUrl}/${indexName}/_stats/docs,store`, {
      signal: controller.signal,
      headers,
    });

    if (!response.ok) return null;

    const data = await readJsonAnswer<{
      _all?: { primaries?: { docs?: { count?: number }; store?: { size_in_bytes?: number } } };
    }>(response, 'Elasticsearch');
    const primaries = data._all?.primaries;

    return {
      documentCount: primaries?.docs?.count ?? 0,
      storageSizeBytes: primaries?.store?.size_in_bytes ?? 0,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Azure AI Search: GET /indexes/{indexName}/stats?api-version=2024-07-01
 * Returns { documentCount: number, storageSize: number }
 */
async function fetchAzureAISearchStats(config: ExternalSearchIndexConfig): Promise<IndexStats | null> {
  const baseUrl = config.connection.url.replace(/\/$/, '');
  const indexName = config.connection.indexName;
  if (!indexName) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const headers = await buildAuthHeaders(config);
    headers['Content-Type'] = 'application/json';

    const url = `${baseUrl}/indexes/${indexName}/stats?api-version=2024-07-01`;
    const response = await fetchOnSameServer(url, { signal: controller.signal, headers });

    if (!response.ok) return null;

    const data = await readJsonAnswer<{ documentCount?: number; storageSize?: number }>(response, 'Azure AI Search');

    return {
      documentCount: data.documentCount ?? 0,
      storageSizeBytes: data.storageSize ?? 0,
    };
  } finally {
    clearTimeout(timeout);
  }
}

// ============================================================================
// SCHEMA DISCOVERY — PROVIDER-SPECIFIC
// ============================================================================

interface DiscoveredSchema {
  fields: DataSourceField[];
  capabilities?: DataSourceCapabilities;
  discoveredFrom?: DataSourceSchema['discoveredFrom'];
  /** Sitecore: the total its profiling sample reported (absent when profiling didn't run or failed) */
  sampleTotal?: number;
}

/**
 * The fields searches will use once a discovery is saved: the stored schema merged with
 * what discovery found, so a type an earlier sample saw is kept.
 */
function typesForSearches(
  storedFields: DataSourceField[] | undefined,
  discovered: { fields: DataSourceField[]; discoveredFrom?: DataSourceSchema['discoveredFrom'] } | undefined,
): DataSourceField[] | undefined {
  if (!discovered) return storedFields;
  return mergeOperatorFieldEdits(storedFields ? { fields: storedFields } : null, discovered as DataSourceSchema).fields;
}

async function discoverExternalSchema(
  config: ExternalSearchIndexConfig,
  storedFields?: DataSourceField[],
  sitecore?: ExternalConnection,
): Promise<DiscoveredSchema> {
  const discovered = await discoverExternalFields(config, storedFields, sitecore);
  if (discovered.fields.length === 0) return discovered;

  // Profiling is a second read against the index, so it is strictly best-effort: a field
  // list with no profile is still useful, and a sampling failure must not turn a healthy
  // schema discovery into a failed one.
  const sampleSize = resolveSampleSize(config.profileSampleSize);
  if (sampleSize === 0) return discovered;

  try {
    const { documents, total } = await fetchDocumentSample(config, sampleSize, typesForSearches(storedFields, discovered) ?? [], sitecore);
    if (documents.length === 0) {
      logger.warn('Field profiling skipped — no documents sampled', { provider: config.provider });
      return { ...discovered, sampleTotal: total };
    }
    return {
      ...discovered,
      sampleTotal: total,
      fields: profileFields(discovered.fields, documents, new Date().toISOString()),
    };
  } catch (err) {
    logger.warn('Field profiling failed (non-fatal)', {
      provider: config.provider,
      error: err instanceof Error ? err.message : 'Unknown error',
    });
    return discovered;
  }
}

async function discoverExternalFields(
  config: ExternalSearchIndexConfig,
  storedFields?: DataSourceField[],
  sitecore?: ExternalConnection,
): Promise<DiscoveredSchema> {
  switch (config.provider) {
    case 'elasticsearch':
      return { fields: await discoverElasticsearchSchema(config) };
    case 'azure_ai_search':
      return discoverAzureAISearchSchema(config);
    case 'sitecore_search': {
      const connection = sitecore ?? await resolveExternalConnection('Sitecore Search', config);
      return { fields: await discoverSitecoreFields(connection, storedFields), discoveredFrom: 'sample' };
    }
    case 'content_hub': {
      const connection = await resolveExternalConnection('Content Hub', config);
      return { fields: await discoverContentHubFields(connection), discoveredFrom: 'mapping' };
    }
    default:
      return { fields: [] };
  }
}

// ============================================================================
// DOCUMENT SAMPLING (for field profiling)
// ============================================================================

/**
 * Fetch a sample of documents for profiling.
 *
 * Unsorted and unfiltered on purpose — any ordering would bias the sample toward whatever
 * the sort field favours, and a null rate measured on a biased sample is worse than no
 * null rate at all.
 */
/**
 * @param fields - the fields just discovered, so Sitecore fixed filter values are sent as their type
 * @param sitecore - the Sitecore connection the health check already resolved
 * @returns the documents, and for Sitecore the total the sample reported (it matches the
 *   source's fixed filters, so it is the source's document count)
 */
async function fetchDocumentSample(
  config: ExternalSearchIndexConfig,
  sampleSize: number,
  fields: DataSourceField[],
  sitecore?: ExternalConnection,
): Promise<{ documents: Record<string, unknown>[]; total?: number }> {
  switch (config.provider) {
    case 'elasticsearch':
      return { documents: await sampleElasticsearchDocuments(config, sampleSize) };
    case 'azure_ai_search':
      return { documents: await sampleAzureAISearchDocuments(config, sampleSize) };
    case 'sitecore_search': {
      const connection = sitecore ?? await resolveExternalConnection('Sitecore Search', config);
      const sample = await sampleSitecore(connection, sampleSize, { fields });
      return { documents: sample.items, total: sample.total };
    }
    case 'content_hub': {
      const connection = await resolveExternalConnection('Content Hub', config);
      return { documents: await sampleContentHub(connection, sampleSize, fields) };
    }
    default:
      return { documents: [] };
  }
}

async function sampleElasticsearchDocuments(
  config: ExternalSearchIndexConfig,
  sampleSize: number,
): Promise<Record<string, unknown>[]> {
  const baseUrl = config.connection.url.replace(/\/$/, '');
  const indexName = config.connection.indexName;
  if (!indexName) return [];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const headers = await buildAuthHeaders(config);
    headers['Content-Type'] = 'application/json';

    const response = await fetchOnSameServer(`${baseUrl}/${indexName}/_search`, {
      method: 'POST',
      signal: controller.signal,
      headers,
      body: JSON.stringify({ size: sampleSize, query: { match_all: {} }, track_total_hits: false }),
    });

    if (!response.ok) return [];

    const data = await readJsonAnswer<{
      hits?: { hits?: Array<{ _source?: Record<string, unknown> }> };
    }>(response, 'Elasticsearch');
    return (data.hits?.hits ?? [])
      .map((hit) => hit._source)
      .filter((source): source is Record<string, unknown> => !!source);
  } finally {
    clearTimeout(timeout);
  }
}

async function sampleAzureAISearchDocuments(
  config: ExternalSearchIndexConfig,
  sampleSize: number,
): Promise<Record<string, unknown>[]> {
  const baseUrl = config.connection.url.replace(/\/$/, '');
  const indexName = config.connection.indexName;
  if (!indexName) return [];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const headers = await buildAuthHeaders(config);
    headers['Content-Type'] = 'application/json';

    const url = `${baseUrl}/indexes/${indexName}/docs/search?api-version=2024-07-01`;
    const response = await fetchOnSameServer(url, {
      method: 'POST',
      signal: controller.signal,
      headers,
      // Azure caps `top` at 1000 per page; the profiler never asks for that many.
      body: JSON.stringify({ search: '*', top: sampleSize, count: false }),
    });

    if (!response.ok) return [];

    const data = await readJsonAnswer<{ value?: Record<string, unknown>[] }>(response, 'Azure AI Search');
    // Strip Azure's response annotations so the profiler sees document fields only.
    return (data.value ?? []).map((doc) => {
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(doc)) {
        if (!key.startsWith('@search.')) clean[key] = value;
      }
      return clean;
    });
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Elasticsearch: GET /{indexName}/_mapping
 * Returns { [indexName]: { mappings: { properties: { fieldName: { type, ... } } } } }
 */
async function discoverElasticsearchSchema(
  config: ExternalSearchIndexConfig,
): Promise<DataSourceField[]> {
  const baseUrl = config.connection.url.replace(/\/$/, '');
  const indexName = config.connection.indexName;
  if (!indexName) return [];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const headers = await buildAuthHeaders(config);

    const response = await fetchOnSameServer(`${baseUrl}/${indexName}/_mapping`, {
      signal: controller.signal,
      headers,
    });

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new Error('Authentication failed — check that the API key is correct');
      }
      return [];
    }

    const data = await readJsonAnswer<Record<string, { mappings?: { properties?: Record<string, ESFieldMapping> } }>>(response, 'Elasticsearch');
    const indexData = data[indexName] || Object.values(data)[0];
    const properties = indexData?.mappings?.properties;

    if (!properties) return [];

    return parseElasticsearchProperties(properties);
  } finally {
    clearTimeout(timeout);
  }
}

interface ESFieldMapping {
  type?: string;
  properties?: Record<string, ESFieldMapping>;
  fields?: Record<string, ESFieldMapping>;
}

function parseElasticsearchProperties(
  properties: Record<string, ESFieldMapping>,
  prefix = '',
): DataSourceField[] {
  const fields: DataSourceField[] = [];

  for (const [name, mapping] of Object.entries(properties)) {
    const fullName = prefix ? `${prefix}.${name}` : name;

    // Skip internal/vector fields
    if (name.startsWith('_') || mapping.type === 'dense_vector') continue;

    if (mapping.properties) {
      // Nested object — recurse
      fields.push(...parseElasticsearchProperties(mapping.properties, fullName));
    } else {
      // A `text` field can't be term-matched, but usually carries a `keyword` sub-field
      // that can. Record it so filters target something exact-matchable instead of
      // being dropped or silently matching nothing.
      const keywordSubfield = findKeywordSubfield(mapping.fields);
      fields.push({
        name: fullName,
        displayName: name,
        type: mapESType(mapping.type),
        providerType: mapping.type,
        ...(keywordSubfield ? { filterField: `${fullName}.${keywordSubfield}` } : {}),
        role: inferFieldRole(name) ?? null,
        isSearchable: mapping.type === 'text' || mapping.type === 'search_as_you_type',
        isFacetable: mapping.type === 'keyword' || mapping.type === 'integer' || mapping.type === 'long',
        isFilterable: mapping.type !== 'text' || !!keywordSubfield,
        // Elasticsearch permits sorting any non-analyzed field; `text` is sortable only
        // through a keyword sub-field.
        isSortable: mapping.type !== 'text' || !!keywordSubfield,
      });
    }
  }

  return fields;
}

/** Name of the first `keyword` sub-field in an ES multi-field mapping, if any. */
function findKeywordSubfield(subfields?: Record<string, ESFieldMapping>): string | undefined {
  if (!subfields) return undefined;
  for (const [name, mapping] of Object.entries(subfields)) {
    if (mapping.type === 'keyword') return name;
  }
  return undefined;
}

function mapESType(esType?: string): string {
  switch (esType) {
    case 'text':
    case 'keyword':
    case 'search_as_you_type':
      return 'text';
    case 'integer':
    case 'long':
    case 'short':
    case 'byte':
      return 'number';
    case 'float':
    case 'double':
    case 'half_float':
    case 'scaled_float':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'date':
    case 'date_nanos':
      return 'date';
    case 'geo_point':
    case 'geo_shape':
      return 'geo';
    default:
      return esType || 'unknown';
  }
}

/**
 * Azure AI Search: GET /indexes/{indexName}?api-version=2024-07-01
 * Returns { fields: [{ name, type, searchable, filterable, facetable, ... }] }
 */
async function discoverAzureAISearchSchema(
  config: ExternalSearchIndexConfig,
): Promise<DiscoveredSchema> {
  const baseUrl = config.connection.url.replace(/\/$/, '');
  const indexName = config.connection.indexName;
  if (!indexName) return { fields: [] };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const headers = await buildAuthHeaders(config);
    headers['Content-Type'] = 'application/json';

    const url = `${baseUrl}/indexes/${indexName}?api-version=2024-07-01`;
    logger.info('Azure AI Search schema discovery', { url: url.replace(/api-key=[^&]+/, 'api-key=***') });

    const response = await fetchOnSameServer(url, { signal: controller.signal, headers });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      logger.warn('Azure AI Search schema fetch failed', { status: response.status, body: body.slice(0, 200) });
      if (response.status === 401 || response.status === 403) {
        throw new Error('Authentication failed — verify the secret in the vault contains a valid API key');
      }
      return { fields: [] };
    }

    const data = await readJsonAnswer<AzureIndexDefinition>(response, 'Azure AI Search');
    if (!data.fields) {
      logger.warn('Azure AI Search response has no fields property');
      return { fields: [] };
    }

    // Discover capabilities: semantic config and vector field
    const capabilities: DataSourceCapabilities = {};

    // Semantic configuration (Azure uses semanticSearch or semantic depending on API version)
    const semanticSection = data.semanticSearch ?? data.semantic;
    if (semanticSection?.configurations?.length) {
      capabilities.semanticConfigName =
        semanticSection.defaultConfiguration ?? semanticSection.configurations[0].name;
    }

    // Vector field — find first Collection(Edm.Single) field with dimensions
    const vectorField = data.fields.find(
      (f) => f.type === 'Collection(Edm.Single)' && f.vectorSearchDimensions,
    );
    if (vectorField?.vectorSearchDimensions) {
      capabilities.vectorField = {
        name: vectorField.name,
        dimensions: vectorField.vectorSearchDimensions,
      };
    }

    logger.info('Azure capabilities discovered', {
      indexName,
      semanticConfig: capabilities.semanticConfigName ?? 'none',
      vectorField: capabilities.vectorField?.name ?? 'none',
      vectorDimensions: capabilities.vectorField?.dimensions,
    });

    const fields = data.fields
      .filter((f) => !f.name.startsWith('_') && f.type !== 'Collection(Edm.Single)')
      .filter((f) => f.retrievable !== false)
      .map((f) => ({
        name: f.name,
        displayName: f.name,
        type: mapAzureType(f.type),
        providerType: f.type,
        role: inferFieldRole(f.name) ?? null,
        isSearchable: f.searchable ?? false,
        isFacetable: f.facetable ?? false,
        isFilterable: f.filterable ?? false,
        isRetrievable: f.retrievable !== false,
        ...(f.key === true && { isKey: true }),
        // Azure rejects the entire request when asked to order by an unsortable field,
        // so this has to be carried through rather than assumed.
        isSortable: f.sortable ?? false,
      }));

    return {
      fields,
      capabilities: Object.keys(capabilities).length > 0 ? capabilities : undefined,
    };
  } finally {
    clearTimeout(timeout);
  }
}

interface AzureField {
  name: string;
  type: string;
  searchable?: boolean;
  filterable?: boolean;
  sortable?: boolean;
  facetable?: boolean;
  retrievable?: boolean;
  key?: boolean;
  vectorSearchDimensions?: number;
  vectorSearchProfileName?: string;
}

interface AzureSemanticConfig {
  name: string;
}

interface AzureIndexDefinition {
  fields?: AzureField[];
  semanticSearch?: {
    configurations?: AzureSemanticConfig[];
    defaultConfiguration?: string;
  };
  // Older API format
  semantic?: {
    configurations?: AzureSemanticConfig[];
    defaultConfiguration?: string;
  };
}

function mapAzureType(azureType: string): string {
  switch (azureType) {
    case 'Edm.String':
      return 'text';
    case 'Edm.Int32':
    case 'Edm.Int64':
    case 'Edm.Double':
      return 'number';
    case 'Edm.Boolean':
      return 'boolean';
    case 'Edm.DateTimeOffset':
      return 'date';
    case 'Edm.GeographyPoint':
      return 'geo';
    case 'Collection(Edm.String)':
      return 'text';
    default:
      return azureType;
  }
}

// ============================================================================
// SLUG AVAILABILITY
// ============================================================================

export async function isSlugAvailable(slug: string, excludeId?: string) {
  return repository.isSlugAvailable(slug, excludeId);
}

/**
 * A 2xx answer from an external engine, read as JSON. Something other than JSON (a
 * proxy's error page) throws, explained with what it sent, not "Unexpected token <".
 */
async function readJsonAnswer<T>(response: Response, engine: string): Promise<T> {
  const { text, json } = await readResponseBody(response);
  if (json === undefined) throw new Error(`${engine} returned a non-JSON response (HTTP ${response.status})${bodyExcerpt(text)}`);
  return json as T;
}
