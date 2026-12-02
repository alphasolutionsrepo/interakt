// src/shared/http/address-class.ts

/**
 * Which kind of place an address (a URL a person typed) points to, read from what its host
 * resolves to: every resolved address counts, not only a literal one. Used to keep an address
 * entered by a role that may not manage secrets away from private networks and from the
 * addresses cloud services keep for themselves.
 */

import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

export type AddressKind = 'link-local' | 'private' | 'public';

const LINK_LOCAL = new BlockList();
LINK_LOCAL.addSubnet('169.254.0.0', 16, 'ipv4');
LINK_LOCAL.addSubnet('fe80::', 10, 'ipv6');
LINK_LOCAL.addAddress('fd00:ec2::254', 'ipv6');

const PRIVATE = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['0.0.0.0', 8]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addAddress('::', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

/** Names cloud services answer to, whatever they resolve to */
const METADATA_NAMES = new Set(['metadata.google.internal', 'metadata', 'instance-data']);

/** The address a literal names, with an IPv4-mapped IPv6 address read as the IPv4 it holds */
function classifyLiteral(address: string): AddressKind {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const ip = mapped ? mapped[1] : address;
  const family = isIP(ip) === 6 ? 'ipv6' : 'ipv4';
  if (LINK_LOCAL.check(ip, family)) return 'link-local';
  if (PRIVATE.check(ip, family)) return 'private';
  return 'public';
}

/**
 * The kind of place the URL's host is: the most restricted kind of any address it resolves to.
 * A host that does not resolve counts as public (nothing can be reached there; the connection
 * check says so).
 */
export async function classifyUrlHost(url: string): Promise<AddressKind> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (METADATA_NAMES.has(host)) return 'link-local';
  const addresses = isIP(host) ? [host] : await lookup(host, { all: true }).then((all) => all.map((a) => a.address), () => []);
  const kinds = addresses.map(classifyLiteral);
  if (kinds.includes('link-local')) return 'link-local';
  if (kinds.includes('private')) return 'private';
  return 'public';
}

/**
 * Why a person may not use this address, in words, or null. An address of the kind cloud
 * services keep for themselves is refused to everyone; one inside a private network (or this
 * machine) only to a person who may not use private addresses.
 */
export async function addressRefusal(url: string, mayUsePrivate: boolean): Promise<string | null> {
  const kind = await classifyUrlHost(url);
  if (kind === 'link-local') return "That address can't be used.";
  if (kind === 'private' && !mayUsePrivate) return 'That address is inside a private network. Ask someone who manages secrets to connect it.';
  return null;
}
