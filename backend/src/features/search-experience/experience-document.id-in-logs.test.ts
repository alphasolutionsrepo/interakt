// src/features/search-experience/experience-document.id-in-logs.test.ts

/**
 * The id a caller asks for is their text, like a query: the document lookup and the documents
 * route log it only where the experience keeps content ('full' telemetry), and its length
 * otherwise. The lookups, the access check and the feature gate are faked; the logger records.
 */

import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
const lookups = vi.hoisted(() => ({ managed: vi.fn(), external: vi.fn() }));
vi.mock('@/features/search/search.service', () => ({ getDocumentByIdFromIndex: lookups.managed }));
vi.mock('@/features/data-source/external-search/external-search.service', () => ({ getExternalSourceDocument: lookups.external }));
const access = vi.hoisted(() => ({ experience: undefined as unknown }));
vi.mock('@/features/search-experience/access-token.middleware', () => ({
  authenticateAccessToken: async () => ({ success: true, experience: access.experience }),
  withCors: (response: Response) => response,
  handleCorsPreflight: vi.fn(),
}));
vi.mock('@/features/feature-switches/gate', () => ({ publicApiRoute: <T>(handler: T) => handler }));

import { getExperienceDocument } from './experience-document';
import type { SearchExperienceWithIndexes } from './search-experience.types';

import { GET } from '@/app/api/v1/documents/[documentId]/route';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

const ID = 'jane.doe-48213';
const externalSource = (id: string) => ({ dataSourceId: id, dataSource: { name: `Source ${id}`, isActive: true } });
const experience = (id: string) =>
  ({ id, indexes: [], externalSources: [externalSource('e1'), externalSource('e2')] }) as unknown as SearchExperienceWithIndexes;
const logged = () => JSON.stringify(logs.map((l) => ({ message: l.message, context: l.context })), (_k, v) => (v instanceof Error ? { message: '(error)' } : v));
const fetchThroughRoute = (exp: SearchExperienceWithIndexes) => {
  access.experience = exp;
  return GET(new NextRequest(`http://localhost/api/v1/documents/${ID}`), { params: Promise.resolve({ documentId: ID }) });
};

beforeAll(() => { initializeTelemetryConfig().enabled = true; });
afterAll(() => { initializeTelemetryConfig().enabled = false; });
beforeEach(() => {
  logs.length = 0;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
  lookups.external.mockReset();
});
afterEach(() => clearAllTelemetryOverrides());

describe('a source that fails while another answers', () => {
  beforeEach(() => {
    lookups.external.mockImplementation(async (id: string) => {
      if (id === 'e1') throw new Error('source down');
      return { hit: { id: ID, score: 0, source: { title: 'T' } }, fields: [] };
    });
  });

  it('is logged with the id\'s length only, below full telemetry', async () => {
    await getExperienceDocument(experience('exp-metadata'), ID);
    const line = logs.find((l) => l.message.startsWith('A document lookup failed'));
    expect(line?.context).toMatchObject({ documentIdLength: ID.length, indexId: 'e1' });
    expect(logged()).not.toContain(ID);
  });

  it('control: is logged with the id at full telemetry', async () => {
    await getExperienceDocument(experience('exp-full'), ID);
    expect(logs.find((l) => l.message.startsWith('A document lookup failed'))?.context).toMatchObject({ documentId: ID });
  });
});

describe('the documents route', () => {
  it('logs a fetched document with the id\'s length only, below full telemetry', async () => {
    lookups.external.mockResolvedValue({ hit: { id: ID, score: 0, source: { title: 'T' } }, fields: [] });
    expect((await fetchThroughRoute(experience('exp-metadata'))).status).toBe(200);
    expect(logs.find((l) => l.message === 'Document fetched')?.context).toMatchObject({ documentIdLength: ID.length });
    expect(logged()).not.toContain(ID);
  });

  it('logs a failed lookup without the id, below full telemetry', async () => {
    lookups.external.mockRejectedValue(new Error('source down'));
    expect((await fetchThroughRoute(experience('exp-metadata'))).status).toBeGreaterThanOrEqual(500);
    expect(logs.length).toBeGreaterThan(0);
    expect(logged()).not.toContain(ID);
  });

  it('control: keeps the id at full telemetry', async () => {
    lookups.external.mockResolvedValue({ hit: { id: ID, score: 0, source: { title: 'T' } }, fields: [] });
    await fetchThroughRoute(experience('exp-full'));
    expect(logs.find((l) => l.message === 'Document fetched')?.context).toMatchObject({ documentId: ID });
  });
});
