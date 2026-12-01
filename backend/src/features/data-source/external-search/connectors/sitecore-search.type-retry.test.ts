// src/features/data-source/external-search/connectors/sitecore-search.type-retry.test.ts

/**
 * A search Sitecore refuses with "not of the expected type" is sent once more with the
 * value as the other type (text or number). The type that worked is reported on the
 * result so it can be saved; a type set by hand is never reported. Runs the real
 * connector; only the network is faked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExternalConnection } from '../external-search.types';
import { sitecoreSearchConnector } from './sitecore-search.connector';

const logged = vi.hoisted(() => ({ info: [] as string[], warn: [] as Array<{ message: string; context?: Record<string, unknown> }> }));
vi.mock('@/shared/logger/logger', async (original) => {
  const real = await original<typeof import('@/shared/logger/logger')>();
  return {
    ...real,
    createLogger: (name: string) => {
      const base = real.createLogger(name);
      return Object.assign(Object.create(base), {
        info: (message: string) => { logged.info.push(message); },
        warn: (message: string, context?: Record<string, unknown>) => { logged.warn.push({ message, context }); },
      });
    },
  };
});

import type { DataSourceField } from '@/db/schema/data-sources.schema';

function connection(fixedFilters: unknown[] = []): ExternalConnection {
  return {
    provider: 'sitecore-search',
    endpoint: 'https://discover.sitecorecloud.io/discover/v2/123',
    indexName: 'rfk_global_search',
    apiKey: '',
    authType: 'none',
    providerSettings: { fixedFilters },
  };
}

const field = (name: string, valueType?: 'text' | 'number', extra: Partial<DataSourceField> = {}): DataSourceField => ({
  name, displayName: name, type: 'text', providerType: 'string', ...(valueType && { valueType }),
  isSearchable: false, isFacetable: true, isFilterable: true, ...extra,
});

const ok = () => new Response(JSON.stringify({
  widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'a', year: '2024' }] }],
}));
const refused = (value: string) => new Response(`{"message":"filter value '${value}' not of the expected type"}`, { status: 400 });

/** Sitecore holding `year` as a number: a text value is refused, like the live engine */
const numberYearDefault = async (_url: string, init?: RequestInit) => {
  const sent = sentValue(init);
  return typeof sent === 'string' ? refused(sent) : ok();
};
const numberYear = vi.fn(numberYearDefault);
function sentValue(init?: RequestInit): unknown {
  return JSON.parse(String(init?.body)).widget.items[0].search.filter?.filters?.[0]?.value;
}
const sentValues = () => numberYear.mock.calls.map((c) => sentValue(c[1]));

const yearFilter = [{ field: 'year', operator: 'eq' as const, value: '2024' }];
const request = (filters = yearFilter) => ({ query: '*', offset: 0, limit: 5, filters });

beforeEach(() => {
  numberYear.mockReset();
  numberYear.mockImplementation(numberYearDefault);
  vi.stubGlobal('fetch', numberYear);
});
afterEach(() => vi.unstubAllGlobals());

describe('Sitecore search retried with the other value type', () => {
  it('resends a refused text value as a number once, and reports the type that worked', async () => {
    const result = await sitecoreSearchConnector.search(connection(), request(), [field('year', 'text')]);

    expect(result.total).toBe(1);
    expect(sentValues()).toEqual(['2024', 2024]);
    expect(result.learnedValueTypes).toEqual({ year: 'number' });
  });

  it('retries a field with no known type too', async () => {
    const result = await sitecoreSearchConnector.search(connection(), request(), []);

    expect(sentValues()).toEqual(['2024', 2024]);
    expect(result.learnedValueTypes).toEqual({ year: 'number' });
  });

  it('retries a refused number as text', async () => {
    numberYear.mockImplementation(async (_url, init) => (typeof sentValue(init) === 'number' ? refused('2024') : ok()));

    const result = await sitecoreSearchConnector.search(connection(), request(), [field('year', 'number')]);

    expect(sentValues()).toEqual([2024, '2024']);
    expect(result.learnedValueTypes).toEqual({ year: 'text' });
  });

  it('retries a refused fixed filter too', async () => {
    const result = await sitecoreSearchConnector.search(
      connection([{ field: 'year', operator: 'eq', value: '2024' }]), { query: '*', offset: 0, limit: 5 }, [field('year', 'text')],
    );

    expect(sentValues()).toEqual(['2024', 2024]);
    expect(result.learnedValueTypes).toEqual({ year: 'number' });
  });

  it('sends only once when nothing is refused, and reports nothing', async () => {
    const result = await sitecoreSearchConnector.search(connection(), request(), [field('year', 'number')]);

    expect(sentValues()).toEqual([2024]);
    expect(result.learnedValueTypes).toBeUndefined();
  });

  it('retries at most once: a second refusal answers with the first error', async () => {
    numberYear.mockImplementation(async (_url, init) => refused(String(sentValue(init))));

    await expect(sitecoreSearchConnector.search(connection(), request(), [field('year', 'text')]))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining("filter value '2024' not of the expected type") });
    expect(numberYear).toHaveBeenCalledTimes(2);
  });

  it("doesn't retry as a number a value that can't be a number", async () => {
    numberYear.mockImplementation(async (_url, init) => refused(String(sentValue(init))));

    await expect(sitecoreSearchConnector.search(connection(), request([{ field: 'year', operator: 'eq', value: 'recent' }]), [field('year', 'text')]))
      .rejects.toMatchObject({ status: 400 });
    expect(numberYear).toHaveBeenCalledTimes(1);
  });

  it("doesn't retry other refusals", async () => {
    numberYear.mockImplementation(async () => new Response('{"message":"year is not filterable"}', { status: 400 }));
    await expect(sitecoreSearchConnector.search(connection(), request(), [field('year', 'text')])).rejects.toMatchObject({ status: 400 });

    numberYear.mockReset();
  numberYear.mockImplementation(numberYearDefault);
    numberYear.mockImplementation(async () => new Response('{"message":"busy"}', { status: 503 }));
    await expect(sitecoreSearchConnector.search(connection(), request(), [field('year', 'text')])).rejects.toMatchObject({ status: 503 });
    expect(numberYear).toHaveBeenCalledTimes(1);
  });

  it("leaves another field's type alone when the refusal names a different value", async () => {
    numberYear.mockImplementation(async (_url, init) => {
      const filters = JSON.parse(String(init?.body)).widget.items[0].search.filter.filters as Array<{ name: string; value: unknown }>;
      return typeof filters.find((f) => f.name === 'year')?.value === 'string' ? refused('2024') : ok();
    });

    const result = await sitecoreSearchConnector.search(
      connection(),
      request([...yearFilter, { field: 'site', operator: 'eq', value: 'www' }]),
      [field('year', 'text'), field('site', 'text')],
    );

    expect(result.learnedValueTypes).toEqual({ year: 'number' });
  });

  it("doesn't guess when the refused value is on more than one field: one request, the original error", async () => {
    numberYear.mockImplementation(async (_url, init) => {
      const filters = JSON.parse(String(init?.body)).widget.items[0].search.filter.filters as Array<{ value: unknown }>;
      return filters.some((f) => typeof f.value === 'string') ? refused('2024') : ok();
    });

    await expect(sitecoreSearchConnector.search(
      connection(),
      request([...yearFilter, { field: 'site', operator: 'eq', value: '2024' }]),
      [field('year', 'text'), field('site', 'text')],
    )).rejects.toThrow(/not of the expected type/);
    expect(numberYear).toHaveBeenCalledTimes(1);
  });

  it("doesn't guess when the value is on a field set by hand and another field", async () => {
    await expect(sitecoreSearchConnector.search(
      connection(),
      request([...yearFilter, { field: 'site', operator: 'eq', value: '2024' }]),
      [field('year', 'text'), field('site', 'text', { valueTypeLocked: true })],
    )).rejects.toThrow(/not of the expected type/);
    expect(numberYear).toHaveBeenCalledTimes(1);
  });

  it('retries a type set by hand, but never reports it', async () => {
    const result = await sitecoreSearchConnector.search(connection(), request(), [field('year', 'text', { valueTypeLocked: true })]);

    expect(sentValues()).toEqual(['2024', 2024]);
    expect(result.learnedValueTypes).toBeUndefined();
  });

  it('warns that a type set by hand was refused, naming the field, and does not log it as learned', async () => {
    logged.info.length = 0;
    logged.warn.length = 0;
    await sitecoreSearchConnector.search(connection(), request(), [field('year', 'text', { valueTypeLocked: true })]);

    expect(logged.warn).toEqual([expect.objectContaining({ message: expect.stringMatching(/set by hand/), context: expect.objectContaining({ fields: ['year'] }) })]);
    expect(logged.info.filter((m) => /learned/.test(m))).toEqual([]);
  });
});
