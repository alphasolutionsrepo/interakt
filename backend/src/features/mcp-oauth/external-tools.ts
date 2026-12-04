// src/features/mcp-oauth/external-tools.ts

/**
 * The external index tool of the admin MCP endpoint, so an AI app can connect a search index
 * that lives somewhere else (Elasticsearch, Azure AI Search, Sitecore Search) as a data source:
 *  - connect_external_index (change): saves the data source, tags it as a demo, checks the
 *    connection, and keeps it only when the check finds the engine and the index and the key can
 *    search. The check also reads the index's fields, which the answer lists.
 *
 * As the index tools: it checks the person's role as the matching admin routes do (creating a
 * data source, running its connection check), then calls the services the admin screens call.
 * The key is never typed here: the data source names a key stored on the Secrets page, and a
 * key may be attached only by someone who manages secrets or, for a key an Admin marked for
 * demo use, by a role that holds secrets:use (assertMayUseSecretsAs). A summary written here goes
 * to the change record: the provider, the names the person gave and the status only, never the
 * address, the key's name or what the engine answered.
 */

import 'server-only';

import { tagDemo, untagDemo } from './demo-tag';
import { publicBaseUrl } from './oauth-config';
import { requireAll } from './tool-guards';
import { setupTool, ToolRefusal, type SetupTool, type SetupToolResult } from './tool-types';

import { assertMayUseSecretsAs } from '@/features/access/secret-references';
import { can, type UserAccess } from '@/features/access/user-access';
import { applyAddressPolicy } from '@/features/data-source/address-policy';
import { createDataSource, deleteDataSource, getDataSourceById, getDataSourceBySlug, performHealthCheck, type HealthCheckResult } from '@/features/data-source/data-source.service';
import { createDataSourceSchema } from '@/features/data-source/data-source.validation';
import { searchExternalSource } from '@/features/data-source/external-search/external-search.service';
import { ExternalSearchError } from '@/features/data-source/external-search/external-search.types';
import { secretDemoUse } from '@/features/secrets/secrets.service';
import { addressRefusal } from '@/shared/http/address-class';
import { createLogger } from '@/shared/logger/logger';
import { generateSlugFromName } from '@/shared/utils/slug';
import { z } from '@/shared/validation/zod';

const logger = createLogger('admin-mcp-external-tools');

const MAX_FIELDS = 100;
const MAX_MESSAGE = 300;
const cut = (text: string, max = MAX_MESSAGE) => (text.length > max ? `${text.slice(0, max)}…` : text);
/** What the connection check said, without anything the engine's answer said: from "HTTP <status>:" on, a message holds the engine's own words (a body, a reason), so only the status is kept */
const statusOnly = (message: string) => cut(message.replace(/(HTTP \d{3}\)?):[\s\S]*$/, '$1'));

const PROVIDER_LABELS = { elasticsearch: 'Elasticsearch', azure_ai_search: 'Azure AI Search', sitecore_search: 'Sitecore Search' } as const;

const connectSchema = z.object({
  name: z.string().min(2).max(100).describe('The data source name, such as "Store catalog". Must not be used by another data source'),
  demo: z.string().min(1).max(200).optional().describe('A label for the demo this data source belongs to. Default: the name. Use the same demo label on every item of one demo, so clean_up_demo removes them together'),
  provider: z.enum(['elasticsearch', 'azure_ai_search', 'sitecore_search']).describe('The engine the index lives on'),
  url: z.string().url().max(2000).describe('The address of the engine, without a user name or password in it. Sitecore Search: the discover address (https://discover.sitecorecloud.io/discover/v2/<domain id>)'),
  indexName: z.string().min(1).max(255).describe('The index name. Sitecore Search: the widget id (rfk_id)'),
  authType: z.enum(['api_key', 'basic', 'bearer', 'none']).default('api_key').describe('How the engine is asked for access. "none" for an engine that needs no key'),
  secretName: z.string().min(1).max(100).regex(/^[a-z][a-z0-9_]*$/, 'A key name uses lowercase letters, digits and underscores, and starts with a letter').optional()
    .describe('The name of the key stored on the Secrets page (never the key itself). Needed unless authType is "none"'),
  entity: z.string().min(1).max(100).optional().describe('Sitecore Search only: the entity to search. Default: content'),
  pageUri: z.string().min(1).max(500).optional().describe('Sitecore Search only: the page address the search is made for. Default: /search'),
  locale: z.object({ country: z.string().min(1).max(10), language: z.string().min(1).max(10) }).optional().describe('Sitecore Search only: the country and language to search in, such as {"country":"us","language":"en"}'),
});
type ConnectInput = z.infer<typeof connectSchema>;

/** What someone who can't manage secrets is told for a key that is missing or not marked: the same words, so names can't be probed */
function unusableKeyRefusal(secretName: string): string {
  return `No key marked for demo use is stored under "${secretName}". Ask someone who manages secrets to save it on the Secrets page (${publicBaseUrl()}/secrets) and mark it for demo use, then tell me when it's done.`;
}

/** Everything about the key that is checked before anything is saved */
async function checkKey(access: UserAccess, input: ConnectInput): Promise<void> {
  if (input.authType === 'none') return;
  if (!input.secretName) throw new ToolRefusal('Say which stored key to use (secretName), or set authType to "none" for an engine that needs no key.');
  const config = { type: 'search_index_external', connection: { credentials: { secretRef: input.secretName } } };
  if (can(access, 'secrets:manage')) {
    if (!(await secretDemoUse(input.secretName)).exists) throw new ToolRefusal(`Save the key at ${publicBaseUrl()}/secrets under the name "${input.secretName}", then tell me when it's saved.`);
  } else if (can(access, 'secrets:use')) {
    const use = await secretDemoUse(input.secretName);
    if (!use.exists || !use.usableForDemos) throw new ToolRefusal(unusableKeyRefusal(input.secretName));
  }
  // A role that may neither manage nor use keys is refused here, before anything says whether a key by that name exists
  await assertMayUseSecretsAs(access, 'data-source', config);
}

/** The data source as the admin screens save it (the create wizard's settings), or a refusal in words */
function dataSourceFrom(input: ConnectInput, slug: string) {
  const sitecore = input.provider === 'sitecore_search';
  if (!sitecore && (input.entity || input.pageUri || input.locale)) throw new ToolRefusal('entity, pageUri and locale are for Sitecore Search only. Leave them out for this engine.');
  if (new URL(input.url).username || new URL(input.url).password) throw new ToolRefusal('The address must not hold a user name or password. Store the key on the Secrets page and pass its name as secretName.');
  const parsed = createDataSourceSchema.safeParse({
    name: input.name,
    slug,
    type: 'search_index_external',
    config: {
      provider: input.provider,
      connection: {
        url: input.url,
        authType: input.authType,
        credentials: { secretRef: input.authType === 'none' ? '' : input.secretName },
        indexName: input.indexName,
      },
      searchDefaults: { searchType: 'auto', maxResults: 10, includeHighlights: true },
      healthCheck: { enabled: true, intervalMs: 60000 },
      ...(sitecore && { providerSettings: { entity: input.entity ?? 'content', ...(input.pageUri && { pageUri: input.pageUri }), ...(input.locale && { locale: input.locale }) } }),
    },
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ToolRefusal(`The connection settings were not accepted: ${issue.path.join('.') || 'settings'}: ${issue.message}.`);
  }
  return parsed.data;
}

const connectExternalIndexTool = setupTool({
  name: 'connect_external_index',
  title: 'Connect external index',
  description:
    'Connects a search index that lives on Elasticsearch, Azure AI Search or Sitecore Search as a data source, marks it as a demo made by this app, checks the connection and reads its fields. '
    + 'The key is never sent here: store it on the Secrets page first and pass its name as secretName (authType "none" for an engine that needs no key). A person who manages secrets can use any stored key; a Demo builder can use only keys marked for demo use. '
    + 'If the connection check fails, nothing is kept and the answer says why. Use the returned fields to see what the index holds.',
  inputSchema: connectSchema,
  async run(input, { access, clientId, grantId }) {
    requireAll(access, 'data-sources:edit', 'playground:use');
    const slug = generateSlugFromName(input.name);
    if (!slug) throw new ToolRefusal('That name has no letters or digits to make a data source name from. Choose another name.');
    await checkKey(access, input);
    const data = dataSourceFrom(input, slug);
    // Link-local addresses are refused to everyone; private ones to a role that does not manage secrets
    const addressProblem = await addressRefusal(input.url, can(access, 'secrets:manage'));
    if (addressProblem) throw new ToolRefusal(addressProblem);
    if (await getDataSourceBySlug(slug)) throw new ToolRefusal(`A data source with the name "${input.name}" already exists. Choose another name.`);

    // The server limits where the source may connect, by who saves it (applied again at every request)
    const created = await createDataSource({ ...data, config: applyAddressPolicy(data.config, access) } as typeof data, access.userId);
    // Tagged before the check, so a failure after this still leaves it found by the clean-up
    const tagged = await tagDemo('data-source', created.id, { userId: access.userId, clientId, grantId }, input.demo ?? input.name);
    let verdict: Verdict;
    try {
      verdict = await checkConnection(created.id, input);
    } catch (error) {
      return await undoConnection(created.id, input, access.userId, 'The connection did not work and nothing was kept: an unexpected error', error);
    }
    if (verdict.failure) return await undoConnection(created.id, input, access.userId, verdict.failure);
    // Past the check the source is kept, whatever happens while the answer is made
    return await describeConnection(created.id, input, verdict.health, tagged, verdict.note);
  },
});

type Verdict = { failure: string; health?: undefined; note?: undefined } | { failure?: undefined; health: HealthCheckResult; note?: string };

const KEY_CANNOT_READ_FIELDS = "The key can search but can't read the index's fields, so no fields were found; that's normal for a query key. Fields can be set by hand on the data source page.";

/** Checks the connection: what makes it a failure (nothing is kept), or the health to report, with a note when the answer needs one */
async function checkConnection(id: string, input: ConnectInput): Promise<Verdict> {
  const provider = PROVIDER_LABELS[input.provider];
  // 403 is also what a key limited to certain indexes gets for an index name that does not exist, so that answer says to check the name too
  const refused = (status: number) => `The index refused the key (${provider} answered ${status}). Check the key saved as "${input.secretName}"${status === 403 ? ` and the index name "${input.indexName}"` : ''} and try again.`;
  const health = await performHealthCheck(id);
  // Sitecore's check is itself a search with the key: a refusal there is a refusal
  if (health.keyRefusedStatus && input.provider === 'sitecore_search') return { failure: refused(health.keyRefusedStatus) };
  if (health.status === 'error') return { failure: `The connection did not work and nothing was kept: ${statusOnly(health.message)}` };
  let note: string | undefined;
  if (input.provider !== 'sitecore_search') {
    // A key may be allowed to search but not to read an index's fields or statistics (a query key), so a refusal
    // there counts only when a minimal search with the same key is refused too; the same search tells a missing index
    try {
      await searchExternalSource(id, { query: '', offset: 0, limit: 1 });
      if (health.keyRefusedStatus && !health.schema?.fields?.length) note = KEY_CANNOT_READ_FIELDS;
    } catch (error) {
      if (error instanceof ExternalSearchError && (error.status === 401 || error.status === 403)) return { failure: refused(error.status) };
      if (error instanceof ExternalSearchError && error.status === 404) return { failure: `No index named "${input.indexName}" was found at that address.` };
      // Any other failure of the search: kept and reported by the check; the log has the status only, never the key or what the engine said
      logger.warn('The test search of an AI app data source failed', { dataSourceId: id, provider: input.provider, status: error instanceof ExternalSearchError ? error.status : undefined });
    }
  }
  if (!note && health.status !== 'healthy') note = `Saved, but the check did not come back healthy (${health.status}): ${statusOnly(health.message)}`;
  return { health, note };
}

/** What was connected: the status, the figures and the fields the check found */
async function describeConnection(id: string, input: ConnectInput, health: HealthCheckResult, tagged: boolean, note?: string): Promise<SetupToolResult> {
  const saved = await getDataSourceById(id);
  const fields = (saved?.schema?.fields ?? []).slice(0, MAX_FIELDS).map((f) => ({ name: f.name, type: f.type, role: f.role ?? null, searchable: f.isSearchable, filterable: f.isFilterable }));
  return {
    data: {
      ...(note && { note }),
      dataSourceId: id,
      name: input.name,
      provider: input.provider,
      status: health.status,
      message: statusOnly(health.message),
      documentCount: health.documentCount ?? saved?.documentCount ?? null,
      fields,
      demo: tagged,
      next: 'Call create_search_experience with this dataSourceId in externalSourceIds to make a search experience on it.',
    },
    summary: `Connected ${PROVIDER_LABELS[input.provider]} index "${input.indexName}" as "${input.name}" (${health.status})`,
    target: { type: 'data-source', id, name: input.name },
  };
}

/** Takes a data source that did not connect away again (and its demo tag), and says what the check found */
async function undoConnection(id: string, input: ConnectInput, userId: string, note: string, error?: unknown): Promise<SetupToolResult> {
  if (error) logger.error('Checking an AI app data source failed', error instanceof Error ? error : new Error(String(error)), { dataSourceId: id, userId });
  const target = { type: 'data-source' as const, id, name: input.name };
  try {
    await deleteDataSource(id, userId);
  } catch (removeError) {
    logger.error('Removing an AI app data source that did not connect failed', removeError instanceof Error ? removeError : new Error(String(removeError)), { dataSourceId: id, userId });
    return {
      data: { dataSourceId: id, note: `The data source "${input.name}" exists but did not connect (${note}), and it could not be removed. Its id is ${id}: ask an admin to delete it.` },
      summary: `Connected "${input.name}" but the check failed, and could not remove it`,
      target,
      outcome: 'failed',
    };
  }
  // The data source is gone; a demo tag left behind is only a stale row, so it is logged and the answer stays "removed"
  try {
    await untagDemo('data-source', id);
  } catch (tagError) {
    logger.error('Removing the demo tag of a removed AI app data source failed', tagError instanceof Error ? tagError : new Error(String(tagError)), { dataSourceId: id, userId });
  }
  return {
    data: { note },
    summary: `Could not connect "${input.name}" (${PROVIDER_LABELS[input.provider]}); it was removed`,
    target,
    outcome: 'failed',
  };
}

export const EXTERNAL_SETUP_TOOLS: SetupTool[] = [connectExternalIndexTool];
