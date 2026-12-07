// src/features/mcp-oauth/index-tools.ts

/**
 * The index tools of the admin MCP endpoint, so an AI app can build an index from a data file:
 *  - suggest_fields (read): which fields a sample suggests, with the reason for each. Saves nothing.
 *  - create_index (change): an index whose fields are linked to the data, tagged as a demo.
 *  - load_documents (change): documents into an index, and which fields came out empty.
 *  - check_index (read): how full each field is, a sample document, whether a reindex is due.
 *  - change_field (change): a field's type, search flags or the place its value is read from.
 *  - make_upload_link (change): a one-time link the person opens to send a file too big for a chat.
 *
 * Thin on purpose: every tool checks the person's role and area as the matching admin route does
 * (tool-guards.ts) and then calls the services the admin screens call, so the rules (names,
 * field types, built-in rows, how documents are indexed) live in one place. The pairing check and
 * the change record belong to the wrapper that registers them (admin-mcp-tools.ts). A summary
 * written here goes to the change record: counts and names only, never a document's words, an
 * error from the search engine or a file name.
 *
 * load_documents and change_field work on any index the person's role may change, not only ones
 * made here: the demo tag is written by create_index (for a later clean-up) and shown by check_index.
 */

import 'server-only';

import { demoInfo, tagDemo, untagDemo } from './demo-tag';
import { documentIdRefusal } from './document-id-check';
import { UPLOAD_LINK } from './oauth-config';
import { isPaired } from './pairing';
import { requireAll, requireArea, requireChangeable, requireIndex } from './tool-guards';
import { previewInput, previewResult, readTool, setupTool, ToolRefusal, type ReadTool, type SetupTool, type SetupToolResult } from './tool-types';
import { makeUploadLink } from './upload-link';

import { elasticsearchConfig } from '@/config';
import { selectedSearchProvider } from '@/config/search-provider.config';
import type { SearchIndexField } from '@/db/schema/search-index-fields.schema';
import { transformDocuments } from '@/features/document-indexing/document-transformer.service';
import { uploadDocuments } from '@/features/document-indexing/upload-documents';
import { getEnabledProviderTypes, getSearchEngineProvider, type SearchProviderType } from '@/features/search/providers';
import { AZURE_DOCUMENT_KEY } from '@/features/search/providers/azure-ai-search/azure-constants';
import { defaultIsSearchableForType, isReservedFieldName, suggestFields } from '@/features/search-index/field-suggestions';
import {
  applyFieldEntries,
  changeFieldType,
  getFieldById,
  getFieldsBySearchIndexId,
  updateField,
  updateFieldMapping,
  type MappingEntryInput,
} from '@/features/search-index/search-index-fields.service';
import { createSearchIndex, deleteSearchIndex, getIndexStats, getSearchIndexById, isNameAvailable, triggerReindex } from '@/features/search-index/search-index.service';
import type { SearchIndexComplete } from '@/features/search-index/search-index.types';
import { createSearchIndexSchema } from '@/features/search-index/search-index.validation';
import { FIELD_TYPES, isFullTextSearchableFieldType } from '@/shared/constants/field-types';
import { MAPPING_MODE_INFO, getFieldMappingConfig, type MappingMode } from '@/shared/constants/search-index.constants';
import { AppError, ConflictError } from '@/shared/errors/app-error';
import { createLogger } from '@/shared/logger/logger';
import { generateSlugFromName } from '@/shared/utils/slug';
import { z } from '@/shared/validation/zod';

const logger = createLogger('admin-mcp-index-tools');

const record = z.record(z.string(), z.unknown());
const indexId = z.string().uuid().describe('The id of the index (from the overview tool)');
const present = (v: unknown) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0);
const cut = (text: string, max = 200) => (text.length > max ? `${text.slice(0, max)}…` : text);

// ── suggest_fields ───────────────────────────────────────────────────────────

const MAX_SAMPLE = 50;
const MAX_FIELDS = 100;
const ENGINES = ['elasticsearch', 'azure-ai-search'] as const satisfies readonly SearchProviderType[];
const ENGINE_NAMES: Record<SearchProviderType, string> = { elasticsearch: 'Elasticsearch', 'azure-ai-search': 'Azure AI Search' };

const suggestFieldsTool = readTool({
  name: 'suggest_fields',
  title: 'Suggest fields',
  areas: ['managed-indexes'],
  description:
    'Suggests the fields an index should have for some sample documents, with a type, whether to search it, whether it works as a filter and whether to show it, and the reason for each choice. '
    + 'Saves nothing: look at the suggestions, change what you disagree with, then call create_index. Send 1 to 50 documents that stand for the whole file (not all of them).',
  inputSchema: z.object({
    sample: z.union([record, z.array(record).min(1).max(MAX_SAMPLE)]).describe('One document, or an array of 1 to 50 documents'),
    engine: z.enum(ENGINES).optional().describe('The engine the index will be made on, if not the default (the same value you will pass to create_index)'),
  }),
  async run({ sample, engine }, { access }) {
    requireAll(access, 'search-indexes:view');
    await requireArea('managed-indexes');
    const docs = Array.isArray(sample) ? sample : [sample];
    // The id rule of the engine create_index would use, so an idPath that load_documents would refuse is not proposed
    const idRule = engineChoice(engine).engine === 'azure-ai-search' ? { pattern: AZURE_DOCUMENT_KEY, allowed: 'letters, digits, _, - and =', engine: 'Azure AI Search' } : undefined;
    const suggestions = suggestFields(docs, 2, idRule);
    const fields = suggestions.fields.slice(0, MAX_FIELDS);
    return {
      data: {
        fields,
        ...(suggestions.idPath && { idPath: suggestions.idPath }),
        ...(suggestions.idReason && { idReason: suggestions.idReason }),
        skipped: suggestions.skipped,
        note: [
          'Nothing was saved.',
          suggestions.fields.length > MAX_FIELDS ? `Only the first ${MAX_FIELDS} fields are shown, the most an index made here can have.` : '',
          'Each "path" is where the value is read from in your documents (a dot goes into an object, "metadata.sku"); each "name" is the safe field name in the index.',
          suggestions.idPath ? `idPath "${suggestions.idPath}" is a suggestion, only if it is really unique in the whole file (${suggestions.idReason}). Pass it as idPath to create_index so loading the file again replaces documents instead of adding copies; create_index will replace documents that have the same value.` : `${suggestions.idReason ? `${suggestions.idReason}. ` : ''}No field is shown to be a unique id in this sample; pass idPath to create_index if you know one is.`,
        ].filter(Boolean).join(' '),
      },
    };
  },
});

// ── create_index ─────────────────────────────────────────────────────────────

const fieldSpec = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/, 'A field name uses lowercase letters, digits and underscores, and starts with a letter').max(60).describe('The field name in the index, such as "price" or "metadata_sku"'),
  path: z.string().min(1).max(200).describe('Where the value is read from in each document; a dot goes into an object ("metadata.sku")'),
  type: z.enum(FIELD_TYPES).describe('text (long, searched by words), keyword (short exact values), number, boolean, date, datetime, url, email, json, array, image_url'),
  searchable: z.boolean().optional().describe('Search by this field. Default: on for text and keyword'),
  filter: z.boolean().optional().describe('Allow filtering by this field. Default: on for keyword, number and boolean'),
  shown: z.boolean().optional().describe('Show this field with each result. Default: on'),
  displayName: z.string().max(100).optional(),
});

/** An index name from the name a person gave: lowercase letters, digits, hyphens and underscores, starting with a letter */
function indexNameFrom(name: string): string {
  const slug = generateSlugFromName(name);
  if (!slug) return '';
  return /^[a-z]/.test(slug) ? slug : `i-${slug}`.slice(0, 100);
}

/** What a field entry says before it is made: names that cannot be made and paths read twice, told all at once */
function checkFieldSpecs(fields: Array<z.infer<typeof fieldSpec>>): void {
  const problems: string[] = [];
  const names = new Set<string>();
  const paths = new Set<string>();
  for (const f of fields) {
    if (isReservedFieldName(f.name)) problems.push(`"${f.name}" is a name Interakt keeps for itself and cannot be used for a field`);
    else if (names.has(f.name)) problems.push(`"${f.name}" is used for more than one field`);
    names.add(f.name);
    if (paths.has(f.path)) problems.push(`"${f.path}" is read by more than one field`);
    paths.add(f.path);
  }
  if (problems.length > 0) throw new ToolRefusal(`The fields cannot be made: ${problems.join('; ')}. Nothing was created.`);
}

const createIndexSchema = z.object({
  name: z.string().min(2).max(100).describe('The index name, such as "Fashion demo". Must not be used by another index'),
  description: z.string().max(1000).optional(),
  demo: z.string().min(1).max(200).optional().describe('A label for the demo this index belongs to. Default: the index name. Use the same demo label on every item of one demo, so clean_up_demo removes them together'),
  idPath: z.string().min(1).max(200).optional().describe('Where each document\'s own id is read from, if it has one. Loading the file again then replaces documents instead of adding copies. A field that reads this path is kept as the id field'),
  fields: z.array(fieldSpec).min(1).max(MAX_FIELDS),
  engine: z.enum(ENGINES).optional().describe('The search engine the index is made on. Left out: the default of this Interakt. A preview lists the engines this Interakt has; ask the person when there is more than one'),
  preview: previewInput,
});
type CreateIndexInput = z.infer<typeof createIndexSchema>;

/** The engines this Interakt has, the default first, and the one a new index would use */
function engineChoice(wanted: SearchProviderType | undefined): { engine: SearchProviderType; available: SearchProviderType[] } {
  const enabled = getEnabledProviderTypes().filter((t): t is SearchProviderType => (ENGINES as readonly string[]).includes(t));
  const available = [...new Set([selectedSearchProvider, ...enabled])];
  if (wanted && !available.includes(wanted)) {
    throw new ToolRefusal(`This Interakt has no ${ENGINE_NAMES[wanted]} to make an index on. It has: ${available.map((t) => ENGINE_NAMES[t]).join(' and ')}. To search an index that already exists on another server, use connect_external_index.`);
  }
  return { engine: wanted ?? selectedSearchProvider, available };
}

/**
 * A field as it will be made on that engine, with the defaults the tool fills in said out loud.
 * Searching is off for a type the engine cannot full-text search (json on Elasticsearch), as the
 * field service would turn it off anyway.
 */
const fieldAsMade = (f: z.infer<typeof fieldSpec>, engine: string) => ({
  name: f.name,
  path: f.path,
  type: f.type,
  searchable: (f.searchable ?? defaultIsSearchableForType(f.type)) && isFullTextSearchableFieldType(f.type, engine),
  filter: f.filter ?? ['keyword', 'number', 'boolean'].includes(f.type),
  shown: f.shown ?? true,
});

const createIndexTool = setupTool({
  name: 'create_index',
  title: 'Create index',
  areas: ['managed-indexes'],
  description:
    'Creates a search index with the fields you chose, each linked to the place its value is read from in your documents, so loading documents fills them. '
    + 'The index is a plain keyword index (no AI embeddings) made on the default engine of this Interakt unless you name another it has in engine, and is marked as a demo made by this app so it can be found and cleaned up later. '
    + 'Use suggest_fields first. Call this with preview: true to see what would be made (the engine, the engines to choose from, each field with its defaults) and show that to the person before making it. Then call load_documents with the id this returns.',
  inputSchema: createIndexSchema,
  async run(input, { access, clientId, grantId }) {
    requireAll(access, 'search-indexes:edit');
    await requireArea('managed-indexes');
    checkFieldSpecs(input.fields);

    const name = indexNameFrom(input.name);
    if (name.length < 2) throw new ToolRefusal('That name has no letters or digits to make an index name from. Choose another name.');
    if (!(await isNameAvailable(name))) throw new ToolRefusal(`An index named "${name}" already exists. Choose another name, or use load_documents to add to it.`);
    const { engine, available } = engineChoice(input.engine);

    if (input.preview) {
      return previewResult('create_index', {
        willMake: {
          index: { name: input.name, indexName: name },
          engine: ENGINE_NAMES[engine],
          searchType: 'keyword search (no AI embeddings)',
          ...(input.idPath && { documentId: `read from "${input.idPath}", so loading the file again replaces documents` }),
          // The field that reads the document id is kept as the id field itself, as the real call makes it
          fields: input.fields.map((f) => ({ ...fieldAsMade(f, engine), ...(f.path === input.idPath && { note: 'This is the id of each document; it is stored in the field "uniqueId"' }) })),
          demo: input.demo ?? input.name,
        },
        choices: {
          engine: available.length > 1
            ? `This Interakt has ${available.map((t) => ENGINE_NAMES[t]).join(' and ')}; the default is ${ENGINE_NAMES[selectedSearchProvider]}. Ask the person which to use and pass it as engine (${available.join(' or ')}).`
            : `This Interakt has one engine, ${ENGINE_NAMES[engine]}. To search an index that lives on another server, use connect_external_index.`,
          fields: 'For each field the person can change the type, whether it is searched (searchable), offered as a filter (filter) and shown with results (shown).',
          ...(!input.idPath && { documentId: 'No idPath: each load adds new documents. Pass idPath if the documents have a unique id, so loading again replaces them.' }),
        },
      });
    }

    const created = await createSearchIndex(
      createSearchIndexSchema.parse({ name, displayName: input.name, description: input.description, searchType: 'lexical', searchProvider: engine, providerSettings: {} }),
      access.userId,
    );
    // Tagged before anything else is done to it, so what follows can fail and the index is still found by the clean-up
    const tagged = await tagDemo('search-index', created.id, { userId: access.userId, clientId, grantId }, input.demo ?? input.name);

    try {
      return await finishIndex(created, input, access.userId, tagged);
    } catch (error) {
      return await undoIndex(created, access.userId, error);
    }
  },
});

/** Links the document id and makes the fields of a new index, then says what was made */
async function finishIndex(created: SearchIndexComplete, input: CreateIndexInput, userId: string, tagged: boolean): Promise<SetupToolResult> {
  const entries: MappingEntryInput[] = input.fields.map((f) => ({ f, made: fieldAsMade(f, created.searchProvider) })).map(({ f, made }) => ({
    // A field that reads the document id is the id field itself ("uniqueId"): the id path can be read by one field only, so it takes this field's search flags and display
    fieldName: f.path === input.idPath ? 'uniqueId' : f.name,
    fieldType: f.type,
    displayName: f.displayName ?? null,
    mapping: { mode: 'source', sourceField: f.path, transform: 'none' },
    attributes: {
      isSearchable: made.searchable,
      isFacetable: made.filter,
      includeInResponse: made.shown,
      boostValue: 1,
      isVectorSource: false,
    },
  }));
  // The document id first, so no field made after it can be refused for reading the same place
  if (input.idPath) await linkUniqueId(created.id, input.idPath, userId);
  const { created: made, updated, errors } = await applyFieldEntries(created.id, entries, userId);
  if (errors.length > 0) logger.warn('Some fields of an AI app index could not be created', { indexId: created.id, failed: errors.length });
  const idField = input.idPath ? input.fields.find((f) => f.path === input.idPath) : undefined;
  const count = made.length + (idField && updated > 0 ? 1 : 0);

  return {
    data: {
      indexId: created.id,
      indexName: created.name,
      engine: created.searchProvider,
      searchType: created.searchType,
      fields: [
        ...(idField ? [{ name: idField.name, path: idField.path, type: idField.type, note: 'This is the id of each document; it is stored in the field "uniqueId"' }] : []),
        ...made.map((f) => ({ name: f.fieldName, path: f.sourceFieldPath, type: f.fieldType })),
      ],
      fieldErrors: errors.map((e) => ({ name: e.fieldName, error: cut(e.error) })),
      demo: tagged,
      next: errors.length > 0
        ? 'Some fields could not be made (see fieldErrors). The index exists: fix them with change_field, or load documents without them.'
        : 'Call load_documents with this indexId and your documents (up to 500 per call) to fill it.',
    },
    summary: `Created index "${created.displayName}" with ${count} fields${errors.length > 0 ? ` (${errors.length} could not be made)` : ''}`,
    target: { type: 'search-index', id: created.id, name: created.displayName },
    ...(count === 0 && { outcome: 'failed' as const }),
  };
}

/** A step after the index was made failed: remove the half-made index, and say plainly what is left */
async function undoIndex(created: SearchIndexComplete, userId: string, error: unknown): Promise<SetupToolResult> {
  const reason = error instanceof ToolRefusal || (error instanceof AppError && error.status < 500) ? cut(error.message) : 'an unexpected error';
  logger.error('Finishing an AI app index failed', error instanceof Error ? error : new Error(String(error)), { indexId: created.id, userId });
  const target = { type: 'search-index' as const, id: created.id, name: created.displayName };
  try {
    await deleteSearchIndex(created.id, userId);
  } catch (removeError) {
    logger.error('Removing a half-made AI app index failed', removeError instanceof Error ? removeError : new Error(String(removeError)), { indexId: created.id, userId });
    return {
      data: { indexId: created.id, indexName: created.name, note: `The index "${created.name}" exists but is incomplete (${reason}), and it could not be removed. Its id is ${created.id}: use change_field or load_documents on it, or ask an admin to delete it.` },
      summary: `Created index "${created.displayName}" but could not finish it, and could not remove it`,
      target,
      outcome: 'failed',
    };
  }
  // The index is gone; a demo tag left behind for it is only a stale row, so it is logged and the answer stays "removed"
  try {
    await untagDemo('search-index', created.id);
  } catch (tagError) {
    logger.error('Removing the demo tag of a removed AI app index failed', tagError instanceof Error ? tagError : new Error(String(tagError)), { indexId: created.id, userId });
  }
  return {
    data: { note: `The index could not be finished and was removed: ${reason}. Try again.` },
    summary: `Could not finish index "${created.displayName}"; it was removed`,
    target,
    outcome: 'failed',
  };
}

/** Makes the document id (uniqueId) read from a path, so a document loaded again replaces itself */
async function linkUniqueId(indexId: string, idPath: string, userId: string): Promise<void> {
  const uniqueId = (await getFieldsBySearchIndexId(indexId)).find((f) => f.fieldName === 'uniqueId');
  if (!uniqueId) return;
  await updateField(
    uniqueId.id,
    { mappingConfig: { mode: 'source', transform: 'none' }, sourceFieldName: idPath, sourceFieldPath: idPath } as Parameters<typeof updateField>[1],
    userId,
  );
}

// ── load_documents ───────────────────────────────────────────────────────────

const MAX_DOCUMENTS = 500;

/** Fields of the index that no document gave a value to: where each reads from, and how many documents lacked it */
function emptyFieldsOf(fields: SearchIndexField[], documents: Record<string, unknown>[], transformed: ReturnType<typeof transformDocuments>) {
  return fields
    .filter((f) => !f.isSystemField)
    .map((f) => ({
      field: f.fieldName,
      path: f.sourceFieldPath ?? f.sourceFieldName,
      emptyIn: transformed.filter((t) => !present(t.document[f.fieldName])).length,
      of: documents.length,
    }))
    .filter((f) => f.emptyIn > 0);
}

const loadDocumentsTool = setupTool({
  name: 'load_documents',
  title: 'Load documents',
  areas: ['managed-indexes'],
  description:
    'Loads documents into an index and says how many were indexed and which fields came out empty (a field whose path is wrong stays empty in every document: fix it with change_field and load again). '
    + `Send up to ${MAX_DOCUMENTS} documents per call and stay under about 80 KB of data per call; call again for more (or, for a big file, make_upload_link). A document with the same id as one already there replaces it, if the index has an idPath. Works on any index you may change.`,
  inputSchema: z.object({
    indexId,
    documents: z.array(record).min(1).max(MAX_DOCUMENTS),
    sourceName: z.string().max(200).optional().describe('Where the documents came from, such as the file name'),
  }),
  async run({ indexId: id, documents, sourceName }, { access, clientId }) {
    requireAll(access, 'documents:edit');
    await requireArea('managed-indexes');
    const index = await requireIndex(id);
    await requireChangeable(access, id);

    const fields = await getFieldsBySearchIndexId(id);
    const transformed = transformDocuments(documents, fields, { provider: index.searchProvider as SearchProviderType });
    const idRefusal = documentIdRefusal(index.searchProvider, transformed);
    if (idRefusal) throw new ToolRefusal(idRefusal);
    const emptyFields = emptyFieldsOf(fields, documents, transformed);
    const { result, outcome } = await uploadDocuments({
      searchIndexId: id,
      documents,
      sourceFileName: sourceName,
      audit: { createdBy: access.userId },
      log: { actor: 'ai-app', userId: access.userId, clientId },
    });
    const after = await getSearchIndexById(id);

    const failed = result.indexedDocuments === 0 && result.totalDocuments > 0;
    return {
      data: {
        total: result.totalDocuments,
        indexed: result.indexedDocuments,
        failed: result.failedDocuments,
        outcome: { status: outcome.status, summary: outcome.status === 'failed' ? outcome.error?.message : outcome.summary },
        emptyFields,
        errors: result.errors.slice(0, 20).map((e) => ({ documentIndex: e.documentIndex, ...(e.field && { field: e.field }), error: cut(e.error, 300) })),
        warnings: result.warnings.slice(0, 10),
        reindexDue: after?.requiresReindex ?? false,
      },
      summary: `Loaded ${result.indexedDocuments} of ${result.totalDocuments} documents into "${index.displayName}"${result.failedDocuments > 0 ? ` (${result.failedDocuments} failed)` : ''}`,
      target: { type: 'search-index', id, name: index.displayName },
      ...(failed && { outcome: 'failed' as const }),
    };
  },
});

// ── check_index ──────────────────────────────────────────────────────────────

const SAMPLE_SIZE = 200;
const SAMPLE_DOCUMENT_BYTES = 4000;

/** A document for the AI app to look at: long text cut, and as many fields as fit in a few KB */
function lookableDocument(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let size = 2;
  for (const [key, value] of Object.entries(fields)) {
    const shown = typeof value === 'string' ? cut(value) : value;
    size += JSON.stringify(shown ?? null).length + key.length + 4;
    if (size > SAMPLE_DOCUMENT_BYTES) {
      out._cut = 'More fields than fit here were left out.';
      break;
    }
    out[key] = shown;
  }
  return out;
}

const checkIndexTool = readTool({
  name: 'check_index',
  title: 'Check index',
  areas: ['managed-indexes'],
  description:
    'Looks at an index: how many documents it holds, how full each field is in a sample of up to 200 documents (a field that is empty in all of them is not reading from the right place), whether a reindex is due, the last upload or reindex, and whether it is a demo made by an AI app. With write access it also shows one sample document.',
  inputSchema: z.object({ indexId }),
  async run({ indexId: id }, { access, grantId }) {
    requireAll(access, 'search-indexes:view');
    await requireArea('managed-indexes');
    const index = await requireIndex(id);
    // A document's own words go only to a connection its person granted write access: a read-only one sees the setup, not the contents
    const showsDocuments = await isPaired(grantId);

    const [stats, fields, tags] = await Promise.all([getIndexStats(id), getFieldsBySearchIndexId(id), demoInfo('search-index', [id])]);
    const provider = getSearchEngineProvider(index.searchProvider);
    // An index nothing was ever loaded into is not in the search engine yet: it has no documents, which is not a failure
    const inEngine = await provider.indexExists(index.name);
    const listed = inEngine ? await provider.listDocuments(index.name, { limit: SAMPLE_SIZE }) : { success: true as const, documents: [] };
    const sample = listed.success ? listed.documents : [];
    const tag = tags.get(id);

    const fill = sample.length === 0 ? [] : fields.filter((f) => !f.isSystemField).map((f) => ({
      field: f.fieldName,
      path: f.sourceFieldPath ?? f.sourceFieldName,
      type: f.fieldType,
      filledPct: Math.round((sample.filter((d) => present(d.fields[f.fieldName])).length / sample.length) * 100),
    }));

    return {
      data: {
        name: index.displayName,
        indexName: index.name,
        engine: index.searchProvider,
        searchType: index.searchType,
        status: index.status,
        documentCount: stats.documentCount,
        ...(sample.length === 0
          ? { note: listed.success ? 'There are no documents in this index yet. Use load_documents.' : 'The documents could not be read just now. Try again shortly.' }
          : {
            sampled: sample.length,
            fill,
            ...(showsDocuments
              ? { sampleDocument: lookableDocument(sample[0].fields) }
              : { sampleDocumentNote: 'A sample document is shown once this connection has write access (request_write_access).' }),
          }),
        reindexDue: index.requiresReindex,
        lastJob: index.lastJob ? { kind: index.lastJob.kind, status: index.lastJob.status, finishedAt: index.lastJob.finishedAt, summary: index.lastJob.summary } : null,
        isDemo: tag !== undefined,
        ...(tag && { demo: { name: tag.demoName, by: tag.by, at: tag.at } }),
      },
    };
  },
});

// ── change_field ─────────────────────────────────────────────────────────────

const changeFieldTool = setupTool({
  name: 'change_field',
  title: 'Change field',
  areas: ['managed-indexes'],
  destructive: true,
  description:
    'Changes one field of an index: its type, whether it is searched, whether it works as a filter, whether it is shown, or the path its value is read from. '
    + 'Changing the type or a search flag rebuilds the whole index (every document is written again), which takes longer for a big index. '
    + 'Changing the path rebuilds nothing: load the documents again with load_documents afterwards, since a rebuild only copies the values already stored. The one exception is a field that was not read from anywhere before: giving it a path adds it to the search engine, so the index is marked as due for a rebuild (an admin can reindex it). System fields cannot be changed. Works on any index you may change.',
  inputSchema: z.object({
    indexId,
    field: z.string().min(1).max(100).describe('The field name, as check_index or create_index lists it'),
    type: z.enum(FIELD_TYPES).optional(),
    searchable: z.boolean().optional(),
    filter: z.boolean().optional(),
    shown: z.boolean().optional(),
    path: z.string().min(1).max(200).optional(),
  }),
  async run({ indexId: id, field: fieldName, type, searchable, filter, shown, path }, { access }) {
    requireAll(access, 'search-indexes:edit', 'documents:edit');
    await requireArea('managed-indexes');
    const index = await requireIndex(id);
    await requireChangeable(access, id);

    if (type === undefined && searchable === undefined && filter === undefined && shown === undefined && path === undefined) {
      throw new ToolRefusal('Nothing to change: give a new type, searchable, filter, shown or path.');
    }
    const fields = await getFieldsBySearchIndexId(id);
    const field = fields.find((f) => f.fieldName === fieldName);
    if (!field) throw new ToolRefusal(`This index has no field named "${fieldName}". The fields are: ${fields.filter((f) => !f.isSystemField).map((f) => f.fieldName).join(', ') || 'none yet'}.`);
    if (field.isSystemField) throw new ToolRefusal(`"${fieldName}" is a system field. Interakt manages it, so it cannot be changed here.`);
    if (path !== undefined && fields.some((f) => f.id !== field.id && (f.sourceFieldName === path || f.sourceFieldPath === path))) {
      throw new ToolRefusal(`Another field already reads "${path}". Change or leave that one first.`);
    }

    // Only a field read from a source path has a path to change (the admin mappings page switches the mode first, which is not done here)
    const mode = getFieldMappingConfig(field.transformConfig).mode;
    if (path !== undefined && !MODES_WITH_PATH.includes(mode)) {
      throw new ToolRefusal(`"${fieldName}" does not read from a source path: its mapping mode is "${MAPPING_MODE_INFO[mode].label}". Its path cannot be changed here; an admin can change its mapping on the index's mappings page.`);
    }

    const before = fieldState(field);
    const typeChanges = type !== undefined && type !== field.fieldType;
    const pathChanges = path !== undefined && path !== (field.sourceFieldPath ?? field.sourceFieldName);
    // The type goes first: the new type decides which flags a field can have, so a flag asked for is judged against it
    const newType = type ?? field.fieldType;
    const cannotSearch = searchable === true && !isFullTextSearchableFieldType(newType, index.searchProvider);
    const flagsFor = (f: SearchIndexField) => ({
      ...(searchable !== undefined && !cannotSearch && searchable !== f.isSearchable && { isSearchable: searchable }),
      ...(filter !== undefined && filter !== f.isFacetable && { isFacetable: filter }),
      ...(shown !== undefined && shown !== f.includeInResponse && { includeInResponse: shown }),
    });
    if (Object.keys(flagsFor(field)).length === 0 && !typeChanges && !pathChanges) {
      throw new ToolRefusal(cannotSearch
        ? `Nothing changed: ${searchNotPossible(fieldName, newType)}`
        : `Nothing to change: "${fieldName}" already has these settings.`);
    }

    // Applied one after the other; if one fails, what was already applied is said precisely
    const changed: string[] = [];
    try {
      let current = field;
      if (typeChanges) {
        current = await changeFieldType(id, field.id, type, access.userId);
        changed.push('type');
      }
      const flags = flagsFor(current);
      if (Object.keys(flags).length > 0) {
        await updateField(field.id, flags, access.userId);
        changed.push(...[flags.isSearchable !== undefined && 'searchable', flags.isFacetable !== undefined && 'filter', flags.includeInResponse !== undefined && 'shown'].filter((c): c is string => !!c));
      }
      if (pathChanges) {
        await updateFieldMapping(field.id, path, path, access.userId);
        changed.push('path');
      }
    } catch (error) {
      if (changed.length === 0) throw error;
      logger.error('Changing a field stopped part way', error instanceof Error ? error : new Error(String(error)), { indexId: id, userId: access.userId, changed });
      return {
        data: { field: fieldName, applied: changed, note: `Only part of the change was made: ${changed.join(', ')} changed, the rest did not. The index was not rebuilt, so a search flag or type change is not in the search engine yet: an admin can reindex it from the index page. Check the field with check_index.` },
        summary: `Changed field "${fieldName}" only in part (${changed.join(', ')}) on "${index.displayName}"; the change stopped`,
        target: { type: 'search-index', id, name: index.displayName },
        outcome: 'failed' as const,
      };
    }
    const after = fieldState((await getFieldById(field.id)) ?? field);

    // A path is read when documents are loaded, so only a type or a search flag rebuilds the index
    const rebuild = changed.some((c) => c !== 'path');
    const becomesMapped = changed.includes('path') && (!field.isMapped || !field.isIndexed);
    let reindex: Record<string, unknown> | 'due' = { ran: false };
    let failed = false;
    let rebuildError: unknown;
    if (rebuild) {
      try {
        const done = await triggerReindex(id, access.userId);
        reindex = { ran: true, documents: done.documentCount, status: done.outcome.status };
      } catch (error) {
        if (error instanceof ConflictError) {
          reindex = 'due';
        } else {
          failed = true;
          rebuildError = error;
          reindex = { ran: false, failed: true };
          logger.error('Rebuilding an index after a field change failed', error instanceof Error ? error : new Error(String(error)), { indexId: id, userId: access.userId });
        }
      }
    }

    const unsearchable = cannotSearch ? searchNotPossible(fieldName, newType) : undefined;
    const note = [unsearchable, failed
      ? rebuildFailedNote(rebuildError)
      : reindex === 'due'
        ? 'The field was changed. Another rebuild of this index is running, so reindex again when it finishes to apply this change.'
        : changed.includes('path')
          ? `The path was changed. Call load_documents again so documents are read from it.${becomesMapped && !rebuild ? ' This field was not read from anywhere before, so the index is also marked as due for a rebuild: an admin can reindex it from the index page.' : ''}`
          : undefined].filter(Boolean).join(' ') || undefined;

    return {
      data: { field: fieldName, before, after, reindex, ...(note && { note }) },
      summary: `Changed field "${fieldName}" (${changed.join(', ')}) on "${index.displayName}"${failed ? '; rebuilding the index failed' : ''}`,
      target: { type: 'search-index', id, name: index.displayName },
      ...(failed && { outcome: 'failed' as const }),
    };
  },
});

/**
 * What the AI app is told when the rebuild after a field change failed. A rebuild can fail before
 * or after the engine index was deleted, so it never claims the old settings or documents are still
 * there: an explained failure (AppError) passes on its own words, which say what is left and what to do.
 */
function rebuildFailedNote(error: unknown): string {
  const head = 'The field was changed but the index could not be rebuilt.';
  if (error instanceof AppError) return [head, error.message, error.hint].filter(Boolean).join(' ');
  return `${head} Check it with check_index; an admin can reindex it from the index page.`;
}

// ── make_upload_link ─────────────────────────────────────────────────────────

const makeUploadLinkTool = setupTool({
  name: 'make_upload_link',
  title: 'Make upload link',
  areas: ['managed-indexes'],
  description:
    'Makes a one-time link for a file too big to send in a chat (more than about 80 KB). Give the link to the person: they open it signed in to Interakt, choose the file, and its documents are loaded into this index. '
    + `The link works for ${UPLOAD_LINK.minutes} minutes, once, and only for the person you act as. It takes a .json file (a list of documents, up to ${Math.round(elasticsearchConfig.indexing.maxFileSizeBytes / 1024 / 1024)} MB). Afterwards use check_index to see how the fields filled. Works on any index you may change.`,
  inputSchema: z.object({ indexId }),
  async run({ indexId: id }, { access, clientId, grantId }) {
    requireAll(access, 'documents:edit');
    await requireArea('managed-indexes');
    const index = await requireIndex(id);
    await requireChangeable(access, id);

    const { url, minutes } = await makeUploadLink({ userId: access.userId, clientId, grantId, searchIndexId: id });
    return {
      data: {
        url,
        validMinutes: minutes,
        indexName: index.displayName,
        next: 'Give this link to the person and ask them to open it and choose the file. It works once; ask for a new one if it expires. Do not open it yourself.',
      },
      // The link is a credential: never in the change record
      summary: `Made an upload link for "${index.displayName}"`,
      target: { type: 'search-index', id, name: index.displayName },
    };
  },
});

/** Said when searchable was asked for on a type the engine cannot search by words */
const searchNotPossible = (fieldName: string, type: string) => `"${fieldName}" was not made searchable: ${type} fields cannot be searched by words.`;

/** Mapping modes that read a value from a source path */
const MODES_WITH_PATH: readonly MappingMode[] = ['source', 'default'];

const fieldState = (f: SearchIndexField) => ({ type: f.fieldType, searchable: f.isSearchable, filter: f.isFacetable, shown: f.includeInResponse, path: f.sourceFieldPath ?? f.sourceFieldName });

export const INDEX_SETUP_TOOLS: SetupTool[] = [createIndexTool, loadDocumentsTool, changeFieldTool, makeUploadLinkTool];
export const INDEX_READ_TOOLS: ReadTool[] = [suggestFieldsTool, checkIndexTool];
