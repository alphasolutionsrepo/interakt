// src/shared/http/address-class.test.ts

import { beforeEach, describe, expect, it, vi } from 'vitest';

const dns = vi.hoisted(() => ({ answers: {} as Record<string, string[]> }));
vi.mock('node:dns/promises', () => ({
  lookup: async (host: string) => {
    if (!dns.answers[host]) throw new Error('ENOTFOUND');
    return dns.answers[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  },
}));

import { addressRefusal, classifyUrlHost } from './address-class';

beforeEach(() => { dns.answers = {}; });

describe('the kind of place an address is', () => {
  it.each([
    ['http://127.0.0.1:9200', 'private'], ['http://localhost:9200', 'private'], ['http://10.1.2.3', 'private'], ['http://172.20.0.1', 'private'],
    ['http://192.168.1.5', 'private'], ['http://[::1]:9200', 'private'], ['http://[fc00::1]', 'private'],
    ['http://[::ffff:10.0.0.1]', 'private'], ['http://2130706433', 'private'],
    ['http://169.254.169.254/latest', 'link-local'], ['http://[fe80::1]', 'link-local'], ['http://[fd00:ec2::254]', 'link-local'], ['http://metadata.google.internal', 'link-local'],
    ['http://[::ffff:169.254.169.254]', 'link-local'], ['http://[::ffff:127.0.0.1]', 'private'], ['http://[::ffff:a9fe:a9fe]', 'link-local'], ['http://[::ffff:7f00:1]', 'private'],
    ['http://[64:ff9b::7f00:1]', 'private'], ['http://[64:ff9b::a9fe:a9fe]', 'link-local'], ['http://[64:ff9b::808:808]', 'public'], ['http://[::ffff:808:808]', 'public'], ['http://[::127.0.0.1]', 'private'],
    ['http://168.63.129.16', 'link-local'], ['http://100.100.100.200', 'link-local'], ['http://192.0.0.192', 'link-local'], ['http://0.0.0.0', 'link-local'], ['http://0.1.2.3', 'link-local'], ['http://255.255.255.255', 'link-local'],
    ['http://[2002:7f00:1::]', 'private'], ['http://[2002:a9fe:a9fe::1]', 'link-local'], ['http://[2002:808:808::]', 'public'], ['http://192.0.0.8', 'private'], ['http://198.19.0.1', 'private'], ['http://100.64.0.1', 'private'], ['http://instance-data.ec2.internal', 'link-local'], ['http://8.8.8.8', 'public'], ['http://172.32.0.1', 'public'],
  ])('%s is %s', async (url, kind) => {
    dns.answers.localhost = ['127.0.0.1'];
    expect(await classifyUrlHost(url)).toBe(kind);
  });

  it('reads every address a name resolves to, and the most restricted counts', async () => {
    dns.answers['shop.example.test'] = ['8.8.8.8', '10.0.0.7'];
    dns.answers['mixed.example.test'] = ['8.8.8.8', '169.254.169.254'];
    dns.answers['open.example.test'] = ['8.8.8.8'];
    expect(await classifyUrlHost('https://shop.example.test')).toBe('private');
    expect(await classifyUrlHost('https://mixed.example.test')).toBe('link-local');
    expect(await classifyUrlHost('https://open.example.test')).toBe('public');
    expect(await classifyUrlHost('https://nowhere.example.test')).toBe('public');
  });

  it('refuses link-local to everyone and private to those who may not use private addresses', async () => {
    expect(await addressRefusal('http://169.254.169.254', true)).toBe("That address can't be used.");
    expect(await addressRefusal('http://10.0.0.1', false)).toBe('That address is inside a private network. Ask someone who manages secrets to connect it.');
    expect(await addressRefusal('http://10.0.0.1', true)).toBeNull();
    expect(await addressRefusal('https://8.8.8.8', false)).toBeNull();
  });
});
