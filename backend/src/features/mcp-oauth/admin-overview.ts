// src/features/mcp-oauth/admin-overview.ts

/**
 * What the admin MCP "overview" tool tells a person: the indexes, search experiences, data
 * sources and chat experiences their role may see, each row cut down the way the experience
 * editor's pickers cut them (picker-reads.ts): names and kinds, never connection settings, keys,
 * prompts or document samples. Also the demos the person made through AI apps (their own, never
 * anyone else's, so it works on a read-only connection and for any role). A kind the role may not see is said to be not allowed, and one
 * whose area an Admin switched off (Search, Chat, Managed indexes) is said to be turned off,
 * never left out silently.
 */

import 'server-only';

import { demosOf } from './demo-tag';

import { PICKER_READERS } from '@/features/access/permissions';
import { only, PICKER_FIELDS, type Row } from '@/features/access/picker-reads';
import { can, type UserAccess } from '@/features/access/user-access';
import { listAIExperiences } from '@/features/ai-experience/ai-experience.service';
import { listDataSources } from '@/features/data-source/data-source.service';
import { isAreaOn } from '@/features/feature-switches/feature-switches.service';
import { listSearchExperiences } from '@/features/search-experience/search-experience.service';
import { listSearchIndexes } from '@/features/search-index/search-index.service';

/** Most rows of one kind returned; `total` says how many there are */
export const OVERVIEW_LIMIT = 50;

type Kind = { total: number; items: Row[] } | 'not allowed' | 'turned off';

const EXPERIENCE_FIELDS = only(['id', 'name', 'slug', 'description', 'isActive']);
// The health status is safe to show (healthy, degraded, error); the health message is not, as it can quote the engine's own text
const DATA_SOURCE_FIELDS = (row: Row): Row => {
  const { schema: _schema, ...rest } = PICKER_FIELDS.dataSources(row);
  return { ...rest, status: row.status };
};

const readsAny = (access: UserAccess, rule: readonly Parameters<typeof can>[1][]) => rule.some((p) => can(access, p));

async function kind<T>(areaOn: boolean, allowed: boolean, read: () => Promise<{ total: number; rows: T[] }>, cut: (row: Row) => Row): Promise<Kind> {
  if (!areaOn) return 'turned off';
  if (!allowed) return 'not allowed';
  const { total, rows } = await read();
  return { total, items: rows.slice(0, OVERVIEW_LIMIT).map((r) => cut(r as Row)) };
}

export async function buildOverview(access: UserAccess): Promise<Record<string, unknown>> {
  const page = { page: 1, pageSize: OVERVIEW_LIMIT, sortBy: 'name', sortOrder: 'asc' } as const;
  const [searchOn, chatOn, managedOn] = await Promise.all([isAreaOn('search'), isAreaOn('chat'), isAreaOn('managed-indexes')]);
  const [searchIndexes, searchExperiences, dataSources, chatExperiences, demos] = await Promise.all([
    kind(managedOn, readsAny(access, PICKER_READERS.indexes), async () => {
      const list = await listSearchIndexes({ ...page });
      return { total: list.pagination.totalItems, rows: list.items };
    }, PICKER_FIELDS.indexes),
    kind(searchOn, can(access, 'search-experiences:view'), async () => {
      const list = await listSearchExperiences({ ...page }, access.userId);
      return { total: list.total, rows: list.items };
    }, EXPERIENCE_FIELDS),
    kind(true, readsAny(access, PICKER_READERS.dataSources), async () => {
      const list = await listDataSources({ ...page });
      return { total: list.total, rows: list.items };
    }, DATA_SOURCE_FIELDS),
    kind(chatOn, can(access, 'ai-experiences:view'), async () => {
      const list = await listAIExperiences({ ...page });
      return { total: list.pagination.totalItems, rows: list.experiences };
    }, EXPERIENCE_FIELDS),
    demosOf(access.userId),
  ]);
  return { you: { userId: access.userId, role: access.roleName }, searchIndexes, searchExperiences, dataSources, chatExperiences, demos };
}
