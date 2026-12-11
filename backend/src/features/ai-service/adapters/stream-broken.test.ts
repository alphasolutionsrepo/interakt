// src/features/ai-service/adapters/stream-broken.test.ts

/**
 * A provider that answers 200 and then closes the connection (an AI gateway whose key's quota is
 * used up does this when it checks the quota only after answering). Through a real HTTP server,
 * real fetch and the real adapters: the stream ends with a StreamBrokenError that names the
 * provider and carries the CONNECTION_CLOSED code, both before any text and partway. A stream
 * this side cancels stays a cancel.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { OllamaAdapter } from './ollama.adapter';
import { OpenAIAdapter } from './openai.adapter';
import { parseSSEStream, StreamBrokenError, StreamSilenceLimit } from './types';

let server: Server | undefined;
afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

/** A provider that answers 200, writes `before`, then drops the connection */
async function dropsAfter(before: string, contentType: string): Promise<string> {
  server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': contentType });
    res.flushHeaders();
    if (before) res.write(before);
    setTimeout(() => res.socket?.destroy(), 20);
  });
  await new Promise<void>((ready) => server!.listen(0, '127.0.0.1', ready));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

const request = { messages: [{ role: 'user' as const, content: 'hi' }] };
const config = (baseUrl: string) => ({ baseUrl, apiKey: 'k', modelKey: 'm', timeout: 10_000, settings: {}, capabilities: {}, providerKey: 'test-gateway' });

async function read(stream: AsyncIterable<{ content: string }>) {
  const text: string[] = [];
  try {
    for await (const chunk of stream) text.push(chunk.content);
  } catch (error) {
    return { text: text.join(''), error };
  }
  return { text: text.join(''), error: undefined };
}

const sse = (content: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;
const ndjson = (content: string) => `${JSON.stringify({ model: 'm', message: { role: 'assistant', content }, done: false })}\n`;

describe.each([
  { name: 'OpenAI-compatible', adapter: () => new OpenAIAdapter(), type: 'text/event-stream', chunk: sse },
  { name: 'Ollama', adapter: () => new OllamaAdapter(), type: 'application/x-ndjson', chunk: ndjson },
])('$name adapter, a provider that closes the connection', ({ adapter, type, chunk }) => {
  it('before any text: ends with a StreamBrokenError naming the provider', async () => {
    const baseUrl = await dropsAfter('', type);
    const { text, error } = await read(adapter().streamChat(request, config(baseUrl)));
    expect(text).toBe('');
    expect(error).toBeInstanceOf(StreamBrokenError);
    expect(error).toMatchObject({ providerKey: 'test-gateway', code: 'CONNECTION_CLOSED', message: 'The provider closed the connection before the answer finished' });
  });

  it('partway: keeps the text so far and ends the same way', async () => {
    const baseUrl = await dropsAfter(chunk('Linen shirts '), type);
    const { text, error } = await read(adapter().streamChat(request, config(baseUrl)));
    expect(text).toBe('Linen shirts ');
    expect(error).toBeInstanceOf(StreamBrokenError);
  });
});

describe('a stream this side cancels', () => {
  it('stays a cancel, not a provider that broke it off', async () => {
    server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse('Linen '));
      // Stays open: only the cancel ends it
    });
    await new Promise<void>((ready) => server!.listen(0, '127.0.0.1', ready));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const controller = new AbortController();
    const stream = new OpenAIAdapter().streamChat({ ...request, signal: controller.signal }, config(baseUrl));
    const { text, error } = await read((async function* () {
      for await (const c of stream) {
        yield c;
        controller.abort();
      }
    })());
    expect(text).toBe('Linen ');
    // The cancel ends it as a cancel, never as the provider's doing
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(error).not.toBeInstanceOf(StreamBrokenError);
    server.closeAllConnections();
  });
});

describe('a read that fails for another reason', () => {
  const failing = (reason: unknown) => new Response(new ReadableStream<Uint8Array>({ start: (c) => c.error(reason) }), { status: 200 });
  const drain = (stream: AsyncIterable<string>) => (async () => { for await (const _ of stream) { /* none */ } })();

  it('is passed on as it is: a cancel with its own reason, or any other error', async () => {
    for (const reason of [new Error('visitor left'), Object.assign(new Error('time is up'), { name: 'TimeoutError' })]) {
      await expect(drain(parseSSEStream(failing(reason), 'test-gateway', new StreamSilenceLimit(10_000)))).rejects.toBe(reason);
    }
  });

  it('stays a cancel when a cancel sits under a terminated read', async () => {
    const wrapped = Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error('aborted'), { name: 'AbortError' }) });
    await expect(drain(parseSSEStream(failing(wrapped), 'test-gateway', new StreamSilenceLimit(10_000)))).rejects.toBe(wrapped);
  });

  it('is the provider\'s doing when the socket was reset', async () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    await expect(drain(parseSSEStream(failing(reset), 'test-gateway', new StreamSilenceLimit(10_000)))).rejects.toBeInstanceOf(StreamBrokenError);
  });
});
