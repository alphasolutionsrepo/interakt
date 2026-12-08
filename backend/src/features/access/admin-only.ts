// src/features/access/admin-only.ts

/**
 * A route that needs a permission and also an Admin: for a change that goes live for everyone
 * (making a prompt version the default), where the permission alone lets a role prepare the
 * change but not publish it. The route snapshot records it as "+admin-only".
 */

import 'server-only';

import { checkAccess, SIGNED_IN, withPermission, type AccessRule } from './route-guard';

import { apiResponse } from '@/shared/api/response';

export const REQUIRES_ADMIN = Symbol.for('interakt.requiresAdmin');

/** The permission gate first (401/403 as usual), then Admin: anyone else gets 403 with `refusal`. */
export function forAdminOnly<A extends unknown[]>(
  rule: AccessRule,
  refusal: string,
  handler: (...args: A) => Response | Promise<Response>,
) {
  const route = withPermission(rule, async (...args: A): Promise<Response> => {
    // Reuses the gate's lookup for this request
    const { access } = await checkAccess(SIGNED_IN);
    if (!access?.isAdmin) return apiResponse.forbidden(refusal);
    return handler(...args);
  });
  Object.defineProperty(route, REQUIRES_ADMIN, { value: true });
  return route;
}
