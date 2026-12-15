/**
 * The database client is built from postgres (postgres.js) wrapped by drizzle's postgres-js
 * driver. Drizzle changes the client's own parsers/serializers when it wraps it (dates stay
 * strings, JSON passes through); that only works if the client exposes them. No connection
 * is made: postgres.js connects on the first query.
 */
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';

describe('postgres client with the drizzle driver', () => {
  it('lets drizzle take over date and JSON handling', async () => {
    const client = postgres('postgres://user:pass@127.0.0.1:1/db', { max: 1, onnotice: () => {} });
    drizzle(client);

    const isoText = '2026-01-02T03:04:05.000Z';
    for (const oid of ['1184', '1082', '1114']) {
      expect(client.options.parsers[oid](isoText)).toBe(isoText);
      expect(client.options.serializers[oid](isoText)).toBe(isoText);
    }
    const json = '{"a":1}';
    expect(client.options.serializers['114'](json)).toBe(json);
    expect(client.options.serializers['3802'](json)).toBe(json);

    await client.end({ timeout: 0 });
  });

  it('keeps the options the app passes to the pool', async () => {
    const client = postgres('postgres://user:pass@127.0.0.1:1/db', { max: 3, idle_timeout: 20, connect_timeout: 10 });
    expect(client.options.max).toBe(3);
    expect(client.options.idle_timeout).toBe(20);
    expect(client.options.connect_timeout).toBe(10);
    await client.end({ timeout: 0 });
  });
});
