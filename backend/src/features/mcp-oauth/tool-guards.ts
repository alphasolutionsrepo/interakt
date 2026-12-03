// src/features/mcp-oauth/tool-guards.ts

/**
 * The checks a tool makes for the person it runs as, the same ones the matching admin routes
 * make (role, area switch, built-in rows), so a tool can never do what the admin could not. Each
 * throws: AccessDeniedError for the role (the wrapper tells the person their role does not allow
 * it), ToolRefusal for the rest, with a message in plain words.
 */

import 'server-only';

import { ToolRefusal } from './tool-types';

import { AccessDeniedError } from '@/features/access/access-policy';
import { assertMayChangeAs, type BuiltInKind } from '@/features/access/built-in';
import type { Permission } from '@/features/access/permissions';
import { can, type UserAccess } from '@/features/access/user-access';
import { getAIExperienceById } from '@/features/ai-experience/ai-experience.service';
import type { Area } from '@/features/feature-switches/areas';
import { isAreaOn } from '@/features/feature-switches/feature-switches.service';
import { getSearchExperienceWithIndexes } from '@/features/search-experience/search-experience.service';
import type { SearchExperienceWithIndexes } from '@/features/search-experience/search-experience.types';
import { getSearchIndexById } from '@/features/search-index/search-index.service';
import { isUuidShape } from '@/shared/utils/uuid';


/** Each area as the first words of "... turned off", so the verb agrees with it */
const AREA_NAMES: Partial<Record<Area, string>> = {
  'managed-indexes': 'Managed indexes are',
  search: 'Search is',
  'ai-summaries': 'AI summaries are',
  'ai-apps': 'AI apps (MCP) are',
  playground: 'The playground is',
  chat: 'Chat is',
};

/** Throws unless the person's role holds every one of these permissions */
export function requireAll(access: UserAccess, ...permissions: Permission[]): void {
  const missing = permissions.filter((p) => !can(access, p));
  if (missing.length > 0) throw new AccessDeniedError(`Your role does not hold ${missing.join(', ')}`);
}

/** Throws unless the person's role holds at least one of these permissions */
export function requireAnyOf(access: UserAccess, ...permissions: Permission[]): void {
  if (!permissions.some((p) => can(access, p))) throw new AccessDeniedError(`Your role does not hold ${permissions.join(' or ')}`);
}

/** Throws a refusal unless an Admin has this area switched on (the admin routes of an area off answer the same) */
export async function requireArea(area: Area): Promise<void> {
  if (await isAreaOn(area)) return;
  throw new ToolRefusal(`${AREA_NAMES[area] ?? `${area} is`} turned off. An admin can turn them on in Settings → Features.`);
}

/** The index, or a refusal that says it was not found (an id that names no index reads the same as one the person may not see) */
export async function requireIndex(indexId: string) {
  const index = isUuidShape(indexId) ? await getSearchIndexById(indexId) : null;
  if (!index) throw new ToolRefusal('That index was not found. Use the overview tool to see the indexes you can use.');
  return index;
}

/** An experience of either kind, found from its id */
export type FoundExperience =
  | { kind: 'search'; experience: SearchExperienceWithIndexes }
  | { kind: 'chat'; experience: NonNullable<Awaited<ReturnType<typeof getAIExperienceById>>> };

const EXPERIENCE_NOT_FOUND = 'That experience was not found. Use the overview tool to see the experiences you can use.';

/**
 * The experience, search or chat, or a refusal that says it was not found (an id that names none
 * reads the same as one the person may not see). With `needs`, an experience of a kind whose
 * permission the person lacks reads as not found too, so the answer never says what kind an id is.
 */
export async function requireAnyExperience(experienceId: string, needs?: Record<'search' | 'chat', Permission>, access?: UserAccess): Promise<FoundExperience> {
  if (isUuidShape(experienceId)) {
    const search = await getSearchExperienceWithIndexes(experienceId).catch(() => null);
    if (search) {
      if (needs && access && !can(access, needs.search)) throw new ToolRefusal(EXPERIENCE_NOT_FOUND);
      return { kind: 'search', experience: search };
    }
    const chat = await getAIExperienceById(experienceId).catch(() => null);
    if (chat) {
      if (needs && access && !can(access, needs.chat)) throw new ToolRefusal(EXPERIENCE_NOT_FOUND);
      return { kind: 'chat', experience: chat };
    }
  }
  throw new ToolRefusal(EXPERIENCE_NOT_FOUND);
}

/** Throws unless the person may change this row (an index by default): Admins any, anyone else not a built-in one */
export async function requireChangeable(access: UserAccess, id: string, kind: BuiltInKind = 'search-index'): Promise<void> {
  await assertMayChangeAs(access, kind, id);
}
