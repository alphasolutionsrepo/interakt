// src/features/access/access-tokens.ts

/**
 * An experience's access token lets anyone call its public routes (and spend AI tokens), so
 * the admin API gives it only to roles that may edit that kind of experience or use the
 * playgrounds (which call those routes with it, and may spend AI tokens anyway). Others get the
 * experience without it. The preview link (previewToken) is a second way in, so it goes only to
 * roles that may edit: a playground user gets the access token but not the link.
 */

import 'server-only';

import type { Permission } from './permissions';
import { withoutFields } from './redact';
import { checkAccess, SIGNED_IN } from './route-guard';
import { can } from './user-access';

const TOKEN_FIELDS: ReadonlySet<string> = new Set(['accessToken', 'previewToken']);
const PREVIEW_LINK_FIELDS: ReadonlySet<string> = new Set(['previewToken']);

/** The experience(s) as the caller may see them: without access tokens unless they hold `editPermission` or `playground:use`. */
export async function tokensFor<T>(value: T, editPermission: Permission): Promise<T> {
  const { access } = await checkAccess(SIGNED_IN);
  if (access && can(access, editPermission)) return value;
  if (access && can(access, 'playground:use')) return withoutFields(value, PREVIEW_LINK_FIELDS);
  return withoutFields(value, TOKEN_FIELDS);
}
