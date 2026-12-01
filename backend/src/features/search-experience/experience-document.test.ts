// src/features/search-experience/experience-document.test.ts

/**
 * getExperienceDocument over managed and external sources (both lookups mocked): which sources
 * it asks, and what it answers when some fail. Only the lookups are faked.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const lookups = vi.hoisted(() => ({ managed: vi.fn(), external: vi.fn() }));
vi.mock('@/features/search/search.service', () => ({ getDocumentByIdFromIndex: lookups.managed }));
vi.mock('@/features/data-source/external-search/external-search.service', () => ({ getExternalSourceDocument: lookups.external }));

import { failedIndexOf, getExperienceDocument } from './experience-document';
import { NoSourcesError } from './experience-search';
import type { SearchExperienceWithIndexes } from './search-experience.types';

import { currentVisitorInputs, visitorInputsFor } from '@/features/telemetry/redact-visitor-text';

const managedSource = (id: string, isActive = true) => ({ searchIndexId: id, searchIndex: { name: `Index ${id}`, isActive } });
const externalSource = (id: string, isActive = true) => ({ dataSourceId: id, dataSource: { name: `Source ${id}`, isActive } });
const experience = (managed: ReturnType<typeof managedSource>[], external: ReturnType<typeof externalSource>[]) =>
  ({ id: 'exp-1', indexes: managed, externalSources: external }) as unknown as SearchExperienceWithIndexes;

const managedDoc = { id: 'a1', fields: { title: 'M' }, indexId: 'm1', indexName: 'Index m1' };
const externalHit = { hit: { id: 'a1', score: 0, source: { title: 'E' } }, fields: [] };

beforeEach(() => {
  lookups.managed.mockReset().mockResolvedValue(null);
  lookups.external.mockReset().mockResolvedValue({ hit: null, fields: [] });
});

describe('which sources are asked', () => {
  it('leaves out an inactive external data source: no lookup, and nothing to ask is NoSourcesError', async () => {
    lookups.external.mockResolvedValue(externalHit);
    await expect(getExperienceDocument(experience([], [externalSource('e1', false)]), 'a1')).rejects.toBeInstanceOf(NoSourcesError);
    expect(lookups.external).not.toHaveBeenCalled();
  });

  it('asks only the active external source when another is inactive', async () => {
    lookups.external.mockImplementation(async (id: string) => (id === 'e2' ? externalHit : { hit: null, fields: [] }));
    const doc = await getExperienceDocument(experience([], [externalSource('e1', false), externalSource('e2')]), 'a1');
    expect(doc).toMatchObject({ indexId: 'e2', kind: 'external' });
    expect(lookups.external.mock.calls.map(([id]) => id)).toEqual(['e2']);
  });

  it('leaves out an inactive managed index', async () => {
    await expect(getExperienceDocument(experience([managedSource('m1', false)], []), 'a1')).rejects.toBeInstanceOf(NoSourcesError);
    expect(lookups.managed).not.toHaveBeenCalled();
  });
});

describe('when a lookup fails', () => {
  it('throws a managed failure although an external source answers "not found", and names the managed index', async () => {
    const failure = new Error('managed down');
    lookups.managed.mockRejectedValue(failure);
    const error = await getExperienceDocument(experience([managedSource('m1')], [externalSource('e1')]), 'a1').catch((e: unknown) => e);
    expect(error).toBe(failure);
    expect(failedIndexOf(error)).toBe('m1');
  });

  it('throws an external failure although a managed index answers "not found"', async () => {
    const failure = new Error('external down');
    lookups.external.mockRejectedValue(failure);
    const error = await getExperienceDocument(experience([managedSource('m1')], [externalSource('e1')]), 'a1').catch((e: unknown) => e);
    expect(error).toBe(failure);
    expect(failedIndexOf(error)).toBe('e1');
  });

  it('throws the first failure when several fail', async () => {
    const first = new Error('first');
    lookups.managed.mockRejectedValue(first);
    lookups.external.mockRejectedValue(new Error('second'));
    const error = await getExperienceDocument(experience([managedSource('m1')], [externalSource('e1')]), 'a1').catch((e: unknown) => e);
    expect(error).toBe(first);
    expect(failedIndexOf(error)).toBe('m1');
  });

  it('answers with the document when another source has it, whichever source failed', async () => {
    lookups.managed.mockRejectedValue(new Error('managed down'));
    lookups.external.mockResolvedValue(externalHit);
    expect(await getExperienceDocument(experience([managedSource('m1')], [externalSource('e1')]), 'a1')).toMatchObject({ indexId: 'e1', kind: 'external' });
    lookups.managed.mockResolvedValue(managedDoc);
    lookups.external.mockRejectedValue(new Error('external down'));
    expect(await getExperienceDocument(experience([managedSource('m1')], [externalSource('e1')]), 'a1')).toMatchObject({ indexId: 'm1', kind: 'index' });
  });

  it('cannot name the source of a failure thrown as a string, but still throws it', async () => {
    lookups.external.mockRejectedValue('boom');
    const error = await getExperienceDocument(experience([], [externalSource('e1')]), 'a1').catch((e: unknown) => e);
    expect(error).toBe('boom');
    expect(failedIndexOf(error)).toBeUndefined();
  });

  it('answers null when every source says "not found"', async () => {
    expect(await getExperienceDocument(experience([managedSource('m1')], [externalSource('e1')]), 'a1')).toBeNull();
  });
});

describe('the id is the caller\'s text', () => {
  it('is in the visitor-input scope while an external source is asked, so its logs redact it', async () => {
    let seen: unknown;
    lookups.external.mockImplementation(async () => { seen = currentVisitorInputs().query; return externalHit; });
    await getExperienceDocument(experience([], [externalSource('e1')]), 'secret-id-42');
    expect([seen].flat()).toContain('secret-id-42');
  });

  it('travels on the failure it throws, for whoever logs it later', async () => {
    lookups.external.mockRejectedValue(new Error('engine refused secret-id-42'));
    const error = await getExperienceDocument(experience([], [externalSource('e1')]), 'secret-id-42').catch((e: unknown) => e);
    expect([visitorInputsFor(error).query].flat()).toContain('secret-id-42');
  });
});
