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
import { assertMayChangeAs } from '@/features/access/built-in';
import type { Permission } from '@/features/access/permissions';
import { can, type UserAccess } from '@/features/access/user-access';
import type { Area } from '@/features/feature-switches/areas';
import { isAreaOn } from '@/features/feature-switches/feature-switches.service';
import { getSearchIndexById } from '@/features/search-index/search-index.service';
import { isUuidShape } from '@/shared/utils/uuid';


const AREA_NAMES: Partial<Record<Area, string>> = { 'managed-indexes': 'Managed indexes' };

/** Throws unless the person's role holds every one of these permissions */
export function requireAll(access: UserAccess, ...permissions: Permission[]): void {
  const missing = permissions.filter((p) => !can(access, p));
  if (missing.length > 0) throw new AccessDeniedError(`Your role does not hold ${missing.join(', ')}`);
}

/** Throws a refusal unless an Admin has this area switched on (the admin routes of an area off answer the same) */
export async function requireArea(area: Area): Promise<void> {
  if (await isAreaOn(area)) return;
  throw new ToolRefusal(`${AREA_NAMES[area] ?? area} are turned off. An admin can turn them on in Settings → Features.`);
}

/** The index, or a refusal that says it was not found (an id that names no index reads the same as one the person may not see) */
export async function requireIndex(indexId: string) {
  const index = isUuidShape(indexId) ? await getSearchIndexById(indexId) : null;
  if (!index) throw new ToolRefusal('That index was not found. Use the overview tool to see the indexes you can use.');
  return index;
}

/** Throws unless the person may change this index: Admins any, anyone else not the built-in help's */
export async function requireChangeable(access: UserAccess, indexId: string): Promise<void> {
  await assertMayChangeAs(access, 'search-index', indexId);
}
