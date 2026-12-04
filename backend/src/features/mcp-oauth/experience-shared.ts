// src/features/mcp-oauth/experience-shared.ts

/**
 * What the search and the chat experience tools share: the sources they are told to use (managed
 * indexes by id, external indexes by data source id), each checked to exist, with the fields a
 * result of each can show, so both read the sources and refuse a bad id in the same words; and
 * the address made from a name.
 */

import 'server-only';

import { requireIndex } from './tool-guards';
import { ToolRefusal } from './tool-types';

import { AccessDeniedError } from '@/features/access/access-policy';
import { assertMayUseSecretsAs } from '@/features/access/secret-references';
import type { UserAccess } from '@/features/access/user-access';
import { getDataSourceById } from '@/features/data-source/data-source.service';
import type { DisplayCandidate } from '@/features/search-experience/display-suggestions';
import { getFieldsBySearchIndexId } from '@/features/search-index/search-index-fields.service';
import { generateSlugFromName } from '@/shared/utils/slug';

type Sources = { indexes: Array<{ id: string; name: string }>; externals: Array<{ id: string; name: string }>; candidates: DisplayCandidate[]; fieldsOf: Array<{ name: string; fields: Set<string> }> };

/**
 * The sources named, each checked to exist, with the fields a result can show. An external index
 * that searches with a stored key is used only by a person who may use that key, by the same rule
 * as the Data sources pages (assertMayUseSecretsAs): a role that manages secrets, or one that uses
 * keys an Admin marked for demos. For search experiences and chat assistants alike.
 * `elsewhere` is added to that refusal: what the admin pages still let the role do with the source.
 */
export async function readSources(access: UserAccess, indexIds: string[], externalIds: string[], elsewhere?: string): Promise<Sources> {
  const sources: Sources = { indexes: [], externals: [], candidates: [], fieldsOf: [] };
  for (const id of new Set(indexIds)) {
    const index = await requireIndex(id);
    sources.indexes.push({ id, name: index.displayName });
    const fields = await getFieldsBySearchIndexId(id);
    const shown = fields.filter((f) => f.includeInResponse).map((f) => ({ name: f.fieldName }));
    sources.candidates.push(...shown);
    sources.fieldsOf.push({ name: index.displayName, fields: new Set(shown.map((f) => f.name)) });
  }
  for (const id of new Set(externalIds)) {
    const source = await getDataSourceById(id).catch(() => null);
    if (!source || source.type !== 'search_index_external') {
      throw new ToolRefusal(`"${id}" is not an external index. Use connect_external_index to connect one, or the overview tool to see the data sources you can use.`);
    }
    try {
      await assertMayUseSecretsAs(access, 'data-source', source);
    } catch (error) {
      if (error instanceof AccessDeniedError) throw new ToolRefusal(`"${source.name}" searches with a stored key your role may not use through an AI app. ${error.message}${elsewhere ? ` ${elsewhere}` : ''}`);
      throw error;
    }
    sources.externals.push({ id, name: source.name });
    const shown = (source.schema?.fields ?? []).filter((f) => f.isRetrievable !== false).map((f) => ({ name: f.name, role: f.role }));
    sources.candidates.push(...shown);
    sources.fieldsOf.push({ name: source.name, fields: new Set(shown.map((f) => f.name)) });
  }
  return sources;
}

/** An experience address from its name: starts with a letter, lowercase letters, digits and hyphens. Empty when the name has no letters or digits */
export function experienceSlug(name: string, prefix: 'search' | 'chat'): string {
  const slug = generateSlugFromName(name);
  if (!slug) return '';
  // A name that starts with a digit gets a prefix, within the length limit and not ending in a hyphen
  return (/^[a-z]/.test(slug) ? slug : `${prefix}-${slug}`).slice(0, 100).replace(/-+$/, '');
}
