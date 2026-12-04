// src/shared/http/guarded-agent.ts

/**
 * The HTTP agents external-index requests are sent through. The address a request connects to is
 * checked where the connection is made: the host is resolved there and every address it
 * resolves to must be allowed, so the address checked is the address connected to (a name that
 * answers differently the second time can't get past a check made earlier). An address written
 * as a number has no lookup, so it is checked before the request.
 *
 *  - Link-local and cloud-service addresses are refused on every agent.
 *  - The public-only agent also refuses private addresses and this machine. A name that does
 *    not resolve fails on either agent, as it would anyway.
 *
 * One agent of each, kept for the life of the process, so connections are reused.
 *
 * Behind a proxy (Node's NODE_USE_ENV_PROXY with HTTP_PROXY / HTTPS_PROXY, as plain fetch honours
 * it) requests go through the proxy as they would without this module: the proxy, not this
 * process, connects to the address. Its host is then resolved and checked here just before the
 * request instead, by the same rule; a name that changes its answer between that check and the
 * proxy's own lookup is the one case this can't catch.
 */

import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';

import { Agent, EnvHttpProxyAgent, type Dispatcher } from 'undici';

import { classifyAddress } from './address-class';

/** Which addresses a source may reach: 'public-only' adds private networks to what is refused */
export type AddressPolicy = 'public-only';

/** The address was refused by the rule above; its message is plain words for the person */
export class AddressNotAllowedError extends Error {
  constructor(why: 'link-local' | 'private') {
    super(why === 'private' ? "That address is not allowed: it is inside a private network, or can't be reached from here." : "That address can't be used.");
    this.name = 'AddressNotAllowedError';
  }
}

/** Why this address is refused under the policy, or null when it is allowed */
const refusalOf = (address: string, publicOnly: boolean): 'link-local' | 'private' | null => {
  const kind = classifyAddress(address);
  return kind === 'link-local' ? 'link-local' : publicOnly && kind === 'private' ? 'private' : null;
};

/** Checked before a request to an address written as a number (no lookup happens for it) */
export function assertLiteralAllowed(url: string, policy: AddressPolicy | undefined): void {
  // An address that can't be read as a URL is left to fetch, which refuses it
  const host = URL.canParse(url) ? new URL(url).hostname.replace(/^\[|\]$/g, '') : '';
  const why = isIP(host) ? refusalOf(host, policy === 'public-only') : null;
  if (why) throw new AddressNotAllowedError(why);
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

function guardedLookup(publicOnly: boolean) {
  return (hostname: string, options: { all?: boolean; family?: number | string; hints?: number }, callback: LookupCallback): void => {
    dnsLookup(hostname, { ...options, all: true } as never, (error, addresses) => {
      const found = (addresses as unknown as LookupAddress[] | undefined) ?? [];
      if (error) return callback(error, '', 0);
      const reasons = found.map((a) => refusalOf(a.address, publicOnly));
      if (found.length === 0 || reasons.some(Boolean)) return callback(new AddressNotAllowedError(reasons.includes('link-local') ? 'link-local' : 'private'), '', 0);
      return options.all ? callback(null, found) : callback(null, found[0].address, found[0].family);
    });
  };
}

const agents: Partial<Record<'default' | 'public-only', Agent>> = {};
let proxyAgent: EnvHttpProxyAgent | undefined;

/** Whether outgoing requests go through a proxy set in the environment, as Node's own fetch would send them */
export function usesEnvProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  const on = /^(1|true)$/i.test(env.NODE_USE_ENV_PROXY ?? '');
  return on && !!(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy);
}

/** Lookup errors that mean "this machine can't resolve that name", which behind a proxy is often so: only the proxy can */
const UNRESOLVABLE_HERE = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENODATA', 'ESERVFAIL']);

/**
 * Resolves the URL's host and refuses it when any address it resolves to is not allowed (the check
 * made before a request that a proxy will send). A name this machine can't resolve is left to the
 * proxy, as plain fetch would; under public-only (a source limited to public addresses) it is refused.
 */
async function assertResolvedAllowed(url: string, policy: AddressPolicy | undefined): Promise<void> {
  const host = URL.canParse(url) ? new URL(url).hostname.replace(/^\[|\]$/g, '') : '';
  if (!host || isIP(host)) return; // an address written as a number is checked by assertLiteralAllowed
  await new Promise<void>((resolve, reject) => {
    guardedLookup(policy === 'public-only')(host, { all: true }, (error) => {
      if (!error) return resolve();
      const unresolvable = !(error instanceof AddressNotAllowedError) && UNRESOLVABLE_HERE.has(String((error as NodeJS.ErrnoException).code));
      return unresolvable && policy !== 'public-only' ? resolve() : reject(error);
    });
  });
}

/** What a request to this URL is sent through: the checked agent for this policy, or the environment's proxy once the host has passed the same check */
export async function dispatcherFor(url: string, policy: AddressPolicy | undefined): Promise<Dispatcher> {
  if (usesEnvProxy()) {
    await assertResolvedAllowed(url, policy);
    return (proxyAgent ??= new EnvHttpProxyAgent());
  }
  const key = policy ?? 'default';
  return (agents[key] ??= new Agent({ connect: { lookup: guardedLookup(policy === 'public-only') as never } }));
}
