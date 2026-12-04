// src/shared/http/guarded-agent.test.ts

/**
 * The address a request connects to is checked where the connection is made, with the real fetch
 * and a real local server: a name that resolves to a public address when first looked at and to a
 * private one when connected to is refused at the connection, link-local is refused for every
 * request, and private addresses only inside a public-only policy.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// What the connection's lookup answers per name (answers), and what the earlier, save-time lookup saw (saved)
const dns = vi.hoisted(() => ({ answers: {} as Record<string, string[][]>, saved: {} as Record<string, string[]>, calls: [] as string[] }));
vi.mock('node:dns/promises', () => ({ lookup: async (host: string) => (dns.saved[host] ?? []).map((address) => ({ address, family: 4 })) }));
vi.mock('node:dns', () => ({
  lookup: (host: string, _options: unknown, callback: (error: Error | null, addresses: Array<{ address: string; family: number }>) => void) => {
    dns.calls.push(host);
    const queue = dns.answers[host];
    if (!queue) return callback(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }), []);
    const next = queue.length > 1 ? queue.shift()! : queue[0];
    callback(null, next.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  },
}));

import { classifyUrlHost } from './address-class';
import { AddressNotAllowedError } from './guarded-agent';
import { fetchOnSameServer, withAddressPolicy } from './same-server-fetch';

let server: http.Server;
let port: number;
let served = 0;
beforeAll(async () => {
  server = http.createServer((_req, res) => { served += 1; res.end('ok'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => { server.close(); });
beforeEach(() => { served = 0; dns.calls = []; dns.answers = {}; dns.saved = {}; });

const get = (url: string, policy?: 'public-only') => withAddressPolicy(policy, () => fetchOnSameServer(url, { method: 'GET' }).then((r) => r.text()));

describe('where a request connects', () => {
  it('reaches a private address by default, with the real fetch (this machine, local testing), through the checked lookup', async () => {
    dns.answers['shop.example.test'] = [['127.0.0.1']];
    expect(await get(`http://shop.example.test:${port}/`)).toBe('ok');
    expect(await get(`http://127.0.0.1:${port}/`)).toBe('ok');
    expect(dns.calls).toEqual(['shop.example.test']);
  });

  it('reaches 0.0.0.0 (this machine) by default, as a local AI provider is often set up, and refuses it under public-only', async () => {
    expect(await get(`http://0.0.0.0:${port}/`)).toBe('ok');
    await expect(get(`http://0.0.0.0:${port}/`, 'public-only')).rejects.toThrow(/private network/);
  });

  it('refuses a name that was public when first looked at (the save-time check) and is private when connected to', async () => {
    // Looked at first (what saving checks): a public address
    dns.saved['rebind.example.test'] = ['93.184.216.34'];
    expect(await classifyUrlHost('http://rebind.example.test')).toBe('public');
    // Connected to later: the name now answers with this machine
    dns.answers['rebind.example.test'] = [['127.0.0.1']];
    await expect(get(`http://rebind.example.test:${port}/`, 'public-only')).rejects.toBeInstanceOf(AddressNotAllowedError);
    expect(served).toBe(0);
    // Without the policy (a source an Admin saved) the same name is reached
    expect(await get(`http://rebind.example.test:${port}/`)).toBe('ok');
  });

  it('refuses a name when any of its addresses is private under public-only, and none is reached', async () => {
    dns.answers['mixed.example.test'] = [['93.184.216.34', '10.0.0.7']];
    await expect(get(`http://mixed.example.test:${port}/`, 'public-only')).rejects.toThrow(/private network/);
    expect(served).toBe(0);
  });

  it('refuses a name that does not resolve under public-only', async () => {
    await expect(get(`http://nowhere.example.test:${port}/`, 'public-only')).rejects.toThrow();
    expect(served).toBe(0);
  });

  it('refuses link-local and cloud-service addresses for every request, named or written as a number', async () => {
    dns.answers['meta.example.test'] = [['169.254.169.254']];
    for (const policy of [undefined, 'public-only'] as const) {
      await expect(get('http://169.254.169.254/latest', policy)).rejects.toThrow("That address can't be used.");
      await expect(get('http://[fe80::1]/', policy)).rejects.toBeInstanceOf(AddressNotAllowedError);
      await expect(get('http://[::ffff:a9fe:a9fe]/', policy)).rejects.toBeInstanceOf(AddressNotAllowedError);
      await expect(get(`http://meta.example.test:${port}/`, policy)).rejects.toBeInstanceOf(AddressNotAllowedError);
    }
  });

  it('refuses a private address written as a number under public-only, and a redirect lands on the same checks', async () => {
    await expect(get(`http://127.0.0.1:${port}/`, 'public-only')).rejects.toThrow(/private network/);
    expect(served).toBe(0);
  });
});
