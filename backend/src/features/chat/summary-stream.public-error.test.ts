// src/features/chat/summary-stream.public-error.test.ts

/**
 * A summary whose model fails part way, through the real stream: the route has already
 * answered 200, so the failure goes out as an error event. A visitor gets the plain
 * message; an admin testing in the playground gets the explanation. Logged once.
 */

import { describe, expect, it, vi } from 'vitest';

import { reported, type LogLine } from '@/shared/test/log-recorder';

vi.mock('server-only', () => ({}));
const logs = vi.hoisted(() => [] as LogLine[]);
const model = vi.hoisted(() => ({ failure: undefined as (() => Error) | undefined }));
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
vi.mock('@/features/ai-service/ai-service.service', () => ({
  async *streamChat() {
    yield { content: 'Linen shirts are ' };
    // What the Ollama adapter throws when Ollama stops answering, unless a test says otherwise
    throw model.failure?.() ?? Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { name: 'AdapterError', providerKey: 'ollama', code: 'ECONNREFUSED' });
  },
}));
vi.mock('@/features/telemetry', () => ({
  ATTR: new Proxy({}, { get: (_t, k) => String(k) }),
  flushTelemetry: vi.fn(),
  shouldLogContent: () => false,
  withSpan: (_opts: unknown, fn: (s: unknown) => Promise<unknown>) => fn({ setAttribute: vi.fn() }),
}));
vi.mock('@/features/prompt-templates/prompt-template.resolver', () => ({ resolveTemplate: vi.fn().mockResolvedValue(null) }));
vi.mock('@/features/chat/prompt-builder', () => ({ summarySystemVariables: () => ({}), formatFieldsForContext: () => '' }));

import { createSummaryStream } from './summary-stream';

import { StreamBrokenError, StreamStalledError } from '@/features/ai-service/adapters/types';

import { markAdminCaller, publicRoute } from '@/shared/api/public-route';
import { PUBLIC_FAILURE_MESSAGE } from '@/shared/api/response';

const experience = { id: 'exp-1', slug: 'shop', indexes: [], aiConfig: { providerId: null, modelId: null, summary: { enabled: true, maxTokens: 500 } } } as never;
const request = { query: 'linen', results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Linen shirt' } }] } as never;

/** The error event the stream sends, read as the widget reads it */
async function errorEvent(admin: boolean): Promise<Record<string, unknown>> {
  const route = publicRoute(async () => {
    if (admin) markAdminCaller();
    return new Response((await createSummaryStream(experience, request)));
  });
  const text = await (await route()).text();
  const line = text.split('\n').find((l) => l.startsWith('data: {') && l.includes('"error"'))!;
  return JSON.parse(line.slice(6));
}

describe('a summary whose model fails part way', () => {
  it('sends a visitor the plain message, logged once as an error', async () => {
    logs.length = 0;
    const event = await errorEvent(false);

    expect(event).toMatchObject({ type: 'error', message: PUBLIC_FAILURE_MESSAGE });
    expect(JSON.stringify(event)).not.toMatch(/ollama|11434/i);
    expect(reported(logs)).toEqual([expect.objectContaining({ level: 'error', context: expect.objectContaining({ requestId: event.requestId }) })]);
  });

  it('sends an admin the explanation', async () => {
    logs.length = 0;
    const event = await errorEvent(true);

    expect(event.message).toMatch(/Ollama/);
    expect(reported(logs)).toHaveLength(1);
  });
});

describe('a summary whose AI setup is broken (a disabled provider)', () => {
  const disabled = () => Object.assign(new Error('Provider is disabled: openai'), { name: 'AIServiceError', code: 'PROVIDER_DISABLED' });

  it('sends a visitor the plain message, as the service being unavailable', async () => {
    model.failure = disabled;
    const event = await errorEvent(false);
    model.failure = undefined;

    // Not PROVIDER_DISABLED either: the code would say what's misconfigured
    expect(event).toMatchObject({ type: 'error', code: 'INTERNAL_ERROR', message: PUBLIC_FAILURE_MESSAGE });
    expect(JSON.stringify(event)).not.toContain('openai');
  });

  it('tells an admin what to fix', async () => {
    model.failure = disabled;
    const event = await errorEvent(true);
    model.failure = undefined;

    expect(event.message).toBe('Provider is disabled: openai');
  });
});

describe('a summary whose provider key can\'t be read', () => {
  const unreadable = () => Object.assign(new Error('The API key for "Campus gateway" (Secrets Vault secret "campus_key") can\'t be decrypted with this server\'s encryption key. Restore the previous SECRETS_ENCRYPTION_KEY, or enter the key again on the AI Providers page.'), { name: 'AIServiceError', code: 'PROVIDER_KEY_UNAVAILABLE' });

  it('sends a visitor the plain message, naming nothing', async () => {
    model.failure = unreadable;
    const event = await errorEvent(false);
    model.failure = undefined;

    expect(event).toMatchObject({ type: 'error', code: 'INTERNAL_ERROR', message: PUBLIC_FAILURE_MESSAGE });
    expect(JSON.stringify(event)).not.toMatch(/SECRETS_ENCRYPTION_KEY|Campus gateway|campus_key|decrypt/);
  });

  it('tells an admin what to fix', async () => {
    model.failure = unreadable;
    const event = await errorEvent(true);
    model.failure = undefined;

    expect(event.message).toContain('SECRETS_ENCRYPTION_KEY');
  });
});

describe('a summary whose model goes quiet partway', () => {
  const stalled = () => new StreamStalledError('ollama', 15_000);

  it('sends a visitor the plain message', async () => {
    model.failure = stalled;
    const event = await errorEvent(false);
    model.failure = undefined;

    expect(event).toMatchObject({ type: 'error', message: PUBLIC_FAILURE_MESSAGE });
    expect(JSON.stringify(event)).not.toContain('ollama');
  });

  it('tells an admin the model didn\'t answer in time', async () => {
    model.failure = stalled;
    const event = await errorEvent(true);
    model.failure = undefined;

    expect(event.message).toBe("Ollama didn't respond in time.");
  });
});

describe('a summary whose provider closes the connection (a gateway whose key is out of quota)', () => {
  const broken = () => new StreamBrokenError('ollama', Object.assign(new TypeError('terminated'), { cause: new Error('other side closed') }));

  it('sends a visitor the plain message with the code, naming nothing', async () => {
    model.failure = broken;
    const event = await errorEvent(false);
    model.failure = undefined;

    // A provider failure keeps its code (as UPSTREAM_QUOTA does for a 429), with the plain message
    expect(event).toMatchObject({ type: 'error', code: 'UPSTREAM_CONNECTION_CLOSED', message: PUBLIC_FAILURE_MESSAGE });
    expect(JSON.stringify(event)).not.toMatch(/ollama|quota/i);
  });

  it('tells an admin the provider closed the connection, and that a used-up quota or limit is a possible cause', async () => {
    model.failure = broken;
    const event = await errorEvent(true);
    model.failure = undefined;

    expect(event.message).toBe('Ollama closed the connection before answering.');
    expect(JSON.stringify(event)).toContain("token quota or request limit may be used up");
  });

  it('does not take a provider\'s own words for a closed connection', async () => {
    // A provider answer whose text happens to say it, with a status: an ordinary provider error
    model.failure = () => Object.assign(new Error('The provider closed the connection before the answer finished'), { name: 'AdapterError', providerKey: 'ollama', statusCode: 500 });
    const event = await errorEvent(true);
    model.failure = undefined;

    expect(event.code).not.toBe('UPSTREAM_CONNECTION_CLOSED');
  });
});
