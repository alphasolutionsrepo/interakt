// src/features/data-source/address-policy.ts

/**
 * The address policy of something that calls an address a person set (an external index data
 * source, an HTTP tool, an MCP connection): which addresses its requests may connect
 * to (see shared/http/guarded-agent.ts). It is set by the server when the source is saved, never
 * taken from what a client sends (the configs' schemas drop it):
 *  - saved by a role that manages secrets: no limit beyond the addresses nobody may use (cleared);
 *  - saved by any other role: 'public-only' when the source uses a key or the role is limited to
 *    public addresses (limitedToPublicAddresses: the Demo builder, key or not), and a policy the
 *    source already has is kept, so an edit can't lift it.
 */

import 'server-only';

import { AccessDeniedError } from '@/features/access/access-policy';
import { limitedToPublicAddresses, usesSecrets } from '@/features/access/secret-references';
import { can, type UserAccess } from '@/features/access/user-access';
import { addressRefusal } from '@/shared/http/address-class';
import type { AddressPolicy } from '@/shared/http/guarded-agent';

/** The policy a source saved now by this person gets, given the config before the save (if any) */
export function addressPolicyFor(access: UserAccess, config: unknown, stored?: unknown): AddressPolicy | undefined {
  if (can(access, 'secrets:manage')) return undefined;
  const keptPolicy = (stored as { addressPolicy?: unknown } | null | undefined)?.addressPolicy === 'public-only';
  return keptPolicy || usesSecrets(config) || limitedToPublicAddresses(access) ? 'public-only' : undefined;
}

/** The config with the policy this person's save gives it (any policy the client sent is already gone) */
export function applyAddressPolicy<C extends object>(config: C, access: UserAccess, stored?: unknown): C {
  const { addressPolicy: _sent, ...rest } = config as C & { addressPolicy?: unknown };
  const policy = addressPolicyFor(access, rest, stored);
  return (policy ? { ...rest, addressPolicy: policy } : rest) as C;
}

/**
 * Refuses (403) saving something with the 'public-only' policy at an address inside a private network or one a
 * cloud service keeps for itself. With no policy nothing is checked here (the call itself still refuses the
 * addresses nobody may use), and an address that cannot be read as a URL is left to the save's own validation.
 */
export async function assertAddressWithinPolicy(url: string | null | undefined, policy: AddressPolicy | undefined): Promise<void> {
  if (!url || policy !== 'public-only' || !URL.canParse(url)) return;
  const refusal = await addressRefusal(url, false);
  if (refusal) throw new AccessDeniedError(refusal);
}
