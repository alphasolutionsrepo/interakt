// src/features/access/secret-references.ts

/**
 * Configs that send a vault secret somewhere (a tool, an MCP connection, an external data
 * source, an AI provider) can only be created or changed by a role that holds secrets:manage.
 * The one exception: a role that holds secrets:use may set up a data source with keys an Admin
 * marked "Demo builders may use this" (and no others), and only for an external index. A data source sends its key to the
 * address it names when the connection is checked, so attaching a key is limited to those.
 *
 * A config uses secrets when it holds a {{secret:name}} template anywhere, or a non-empty
 * field named in SECRET_REFERENCE_FIELDS (the same list the secret delete check uses).
 */

import 'server-only';

import { AccessDeniedError } from './access-policy';
import { checkAccess, SIGNED_IN } from './route-guard';
import { can, type UserAccess } from './user-access';

import { SECRET_REFERENCE_FIELDS, SECRET_TEMPLATE_PATTERN } from '@/features/secrets/secret-template';
import { addressRefusal } from '@/shared/http/address-class';
import { secretDemoUse } from '@/features/secrets/secrets.service';

const SECRET_FIELDS: ReadonlySet<string> = new Set(SECRET_REFERENCE_FIELDS);

/** Deeper than any real config; a deeper one is treated as using a secret (fail closed). */
const MAX_DEPTH = 64;

/** The secret names a config refers to, and whether it nests deeper than any real config (so names beyond may be missed) */
function referencedSecrets(value: unknown, found: { names: Set<string>; tooDeep: boolean }, depth = 0): void {
  if (depth > MAX_DEPTH) {
    found.tooDeep = true;
    return;
  }
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    for (const match of value.matchAll(SECRET_TEMPLATE_PATTERN)) found.names.add(match[1]);
  } else if (Array.isArray(value)) {
    for (const v of value) referencedSecrets(v, found, depth + 1);
  } else if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELDS.has(k) && typeof v === 'string' && v.trim() !== '') found.names.add(v.trim());
      referencedSecrets(v, found, depth + 1);
    }
  }
}

export function usesSecrets(value: unknown): boolean {
  const found = { names: new Set<string>(), tooDeep: false };
  referencedSecrets(value, found);
  return found.tooDeep || found.names.size > 0;
}

/** What a config's secret use is limited by: the kind of config it is */
type SecretUseKind = 'data-source' | 'tool' | 'mcp-connection' | 'ai-provider';

const DEMO_KEY_REFUSAL = (name: string) =>
  `The key "${name}" is not marked for demo use. Ask someone who manages secrets to mark it on the Secrets page.`;

/**
 * Throws AccessDeniedError (403) when any of the given configs (the stored one and the new
 * one) uses a secret and this person may not: they hold secrets:manage, or hold secrets:use
 * and the configs are a data source's whose every key is marked for demo use.
 */
export async function assertMayUseSecretsAs(access: UserAccess, kind: SecretUseKind, ...configs: unknown[]): Promise<void> {
  const found = { names: new Set<string>(), tooDeep: false };
  for (const c of configs) referencedSecrets(c, found);
  if (!found.tooDeep && found.names.size === 0) return;
  if (can(access, 'secrets:manage')) return;
  if (kind === 'data-source' && can(access, 'secrets:use') && !found.tooDeep && onlyExternalIndexes(configs)) {
    for (const name of found.names) {
      if (!(await secretDemoUse(name)).usableForDemos) throw new AccessDeniedError(DEMO_KEY_REFUSAL(name));
    }
    // A marked key is sent to the address the data source names: for this role that is never one inside a private network
    await assertPublicAddresses(configs);
    return;
  }
  throw new AccessDeniedError('This uses a secret from the vault. Only a role that can manage secrets can set it up or change it.');
}

/**
 * Whether the data source is an external index and nothing else: its type is read from the
 * configs given (the stored row, the new one). The address rule below covers an external
 * index's connection address, so other types with a key stay with secrets:manage; one with no
 * type in sight does too.
 */
function onlyExternalIndexes(configs: unknown[]): boolean {
  const types = configs.map((c) => (c as { type?: unknown } | null)?.type).filter((t) => t !== undefined && t !== null);
  return types.length > 0 && types.every((t) => t === 'search_index_external');
}

/** The address of a data source's connection, in the data source as stored or as sent (its config alone, or with it) */
function addressOf(config: unknown): string | null {
  const c = config as { connection?: { url?: unknown }; config?: { connection?: { url?: unknown } } } | null;
  const url = c?.config?.connection?.url ?? c?.connection?.url;
  return typeof url === 'string' ? url : null;
}

/**
 * A role that may use keys an Admin marked for demos but not manage keys (the Demo builder): its
 * external indexes never reach an address inside a private network, with a key or without, on
 * the admin pages as through the AI-app tool. Other roles that can change data sources are trusted
 * with them as before (an internal cluster with no key is a normal setup for an Editor).
 */
export const limitedToPublicAddresses = (access: UserAccess): boolean => can(access, 'secrets:use') && !can(access, 'secrets:manage');

/** Refuses (403) when any config's connection address is inside a private network or kept by a cloud service */
async function assertPublicAddresses(configs: unknown[]): Promise<void> {
  for (const config of configs) {
    const url = addressOf(config);
    const refusal = url ? await addressRefusal(url, false) : null;
    if (refusal) throw new AccessDeniedError(refusal);
  }
}

/** assertMayUseSecretsAs for the signed-in person of the current request (the API handlers); for a data source with no key, the address rule of a role limited to public addresses */
export async function assertMayWriteSecretConfig(kind: SecretUseKind, ...configs: unknown[]): Promise<void> {
  const keyed = configs.some((c) => usesSecrets(c));
  if (!keyed && kind !== 'data-source') return;
  const { access, response } = await checkAccess(SIGNED_IN);
  if (response) {
    if (!keyed) return; // the route itself answers a caller who is not signed in
    throw new AccessDeniedError('This uses a secret from the vault. Only a role that can manage secrets can set it up or change it.');
  }
  if (keyed) return assertMayUseSecretsAs(access, kind, ...configs);
  if (limitedToPublicAddresses(access) && onlyExternalIndexes(configs)) await assertPublicAddresses(configs);
}
