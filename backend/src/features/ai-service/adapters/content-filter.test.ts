import { describe, expect, it } from 'vitest';

import { AdapterError, contentFilteredCompletion, errorFromResponse, isContentFilterRefusal } from './types';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe("the provider's content filter", () => {
  it("reads Azure OpenAI's refusal from the error body, and does not retry it", async () => {
    const error = await errorFromResponse(
      json(400, { error: { code: 'content_filter', message: 'The response was filtered', innererror: { code: 'ResponsibleAIPolicyViolation' } } }),
      'azure',
      (b) => (b as { error?: { message?: string } }).error?.message,
    );
    expect(error.contentFiltered).toBe(true);
    expect(error.retryable).toBe(false);
    expect(isContentFilterRefusal(error)).toBe(true);
  });

  it('leaves other 400s and 500s alone', async () => {
    const bad = await errorFromResponse(json(400, { error: { code: 'invalid_request_error', message: 'bad json' } }), 'openai', (b) => (b as { error?: { message?: string } }).error?.message);
    expect(bad.contentFiltered).toBe(false);
    expect(isContentFilterRefusal(bad)).toBe(false);
    const down = await errorFromResponse(json(503, { error: { message: 'overloaded' } }), 'openai', (b) => (b as { error?: { message?: string } }).error?.message);
    expect(down.retryable).toBe(true);
    expect(isContentFilterRefusal(down)).toBe(false);
  });

  it('sees the flag through a wrapping error, and a withheld completion', () => {
    const inner = contentFilteredCompletion('azure');
    expect(inner).toBeInstanceOf(AdapterError);
    expect(isContentFilterRefusal(inner)).toBe(true);
    const wrapped = Object.assign(new Error('AI call failed'), { cause: inner });
    expect(isContentFilterRefusal(wrapped)).toBe(true);
    expect(isContentFilterRefusal(Object.assign(new Error('x'), { code: 'CONTENT_FILTERED' }))).toBe(true);
    expect(isContentFilterRefusal(new Error('timeout'))).toBe(false);
  });
});
