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
// Addresses cloud services keep for themselves (Azure's wire server, Alibaba, Oracle), and the broadcast address (no host at all)
LINK_LOCAL.addAddress('168.63.129.16', 'ipv4');
LINK_LOCAL.addAddress('100.100.100.200', 'ipv4');
LINK_LOCAL.addAddress('192.0.0.192', 'ipv4');
LINK_LOCAL.addAddress('255.255.255.255', 'ipv4');

const PRIVATE = new BlockList();
// 0.0.0.0/8 too: connecting to it reaches this machine, like 127.0.0.1 (a local AI provider is often set up as http://0.0.0.0:11434)
for (const [net, bits] of [['0.0.0.0', 8], ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['192.0.0.0', 24], ['198.18.0.0', 15]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addAddress('::', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

/** Names cloud services answer to, whatever they resolve to */
const METADATA_NAMES = new Set(['metadata.google.internal', 'metadata', 'instance-data', 'instance-data.ec2.internal', 'metadata.tencentyun.com']);

/** The 16 bytes of an IPv6 address, or null when it is not one */
function ipv6Bytes(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  const toGroups = (part: string): number[] => {
    if (!part) return [];
    return part.split(':').flatMap((g) => {
      const dotted = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(g);
      return dotted ? [(+dotted[1] << 8) | +dotted[2], (+dotted[3] << 8) | +dotted[4]] : [parseInt(g, 16)];
    });
  };
  const [head, tail] = address.split('::');
  const first = toGroups(head);
  const last = tail === undefined ? [] : toGroups(tail);
  const groups = tail === undefined ? first : [...first, ...Array<number>(8 - first.length - last.length).fill(0), ...last];
  return groups.flatMap((g) => [g >> 8, g & 255]);
}

/** The IPv4 address an IPv6 one carries (IPv4-mapped ::ffff:a.b.c.d, IPv4-compatible, NAT64 64:ff9b::/96, 6to4 2002::/16), or null */
function embeddedIpv4(address: string): string | null {
  const b = ipv6Bytes(address);
  if (!b) return null;
  const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const mapped = zeros(0, 10) && b[10] === 255 && b[11] === 255;
  const compatible = zeros(0, 12) && b.slice(12).some((x) => x !== 0) && !(zeros(12, 15) && b[15] === 1);
  const nat64 = b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12);
  if (mapped || compatible || nat64) return b.slice(12).join('.');
  // 6to4 (2002::/16) carries its IPv4 address right after the prefix
  return b[0] === 0x20 && b[1] === 0x02 ? b.slice(2, 6).join('.') : null;
}

/** The address a literal names, with one carried inside an IPv6 address read as the IPv4 it holds */
export function classifyAddress(address: string): AddressKind {
  const ip = embeddedIpv4(address) ?? address;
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
  const kinds = addresses.map(classifyAddress);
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
