// src/features/data-source/external-search/engines/response-body.ts

import { EXTERNAL_REQUEST_TIMEOUT_MS } from '../external-search.types';

import { connectFailure, fetchOnSameServer } from '@/shared/http/same-server-fetch';

/**
 * An external engine's answer, read as text first and then as JSON. A body can be read
 * only once, so reading it as JSON first loses the words of a proxy's HTML page.
 * Reading fails as fetch does (a timeout covers the body too), so callers decide.
 */
export async function readResponseBody(response: Response): Promise<{ text: string; json?: unknown }> {
    const text = await response.text();
    try {
        return { text, json: JSON.parse(text) };
    } catch {
        return { text };
    }
}

/** The start of a body that isn't JSON, for a message: ": <html>…", or nothing */
export function bodyExcerpt(text: string): string {
    const trimmed = text.trim();
    return trimmed ? `: ${trimmed.slice(0, 300)}` : '';
}

/** Outcome of one engine call: the answer's JSON, or a readable error (with the HTTP status when the engine answered). */
type EngineAnswer<T> = { json: T; error?: undefined } | { json?: undefined; error: { success: false; error: string; status?: number } };

/**
 * One HTTP call to an external search engine, with the error handling every engine shares: a
 * connection failure, a refused redirect, a non-2xx status (explained by the engine's own
 * words, `reasonOf` reading them from its JSON error), a body that stalls, a body that isn't JSON.
 * The timeout covers reading the body too.
 */
export async function callEngine<T>(
  engine: string,
  url: string,
  init: RequestInit,
  reasonOf: (json: unknown) => string | undefined,
): Promise<EngineAnswer<T>> {
  const failed = (error: string, status?: number): EngineAnswer<T> => ({ error: { success: false, error, ...(status !== undefined && { status }) } });

  let response: Response;
  try {
    response = await fetchOnSameServer(url, { ...init, signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT_MS) });
  } catch (err) {
    return failed(connectFailure(engine, err));
  }

  if (!response.ok) {
    const { text, json } = await readResponseBody(response).catch(() => ({ text: '', json: undefined }));
    const reason = reasonOf(json);
    return failed(`${engine} returned HTTP ${response.status}${reason ? `: ${reason}` : bodyExcerpt(text)}`, response.status);
  }

  let answer: Awaited<ReturnType<typeof readResponseBody>>;
  try {
    answer = await readResponseBody(response);
  } catch (err) {
    // The timeout covers the body too: one that stalls is explained like one that never came
    return failed(`Network error reading the ${engine} answer: ${(err as Error).message}`);
  }
  if (answer.json === undefined) {
    return failed(`${engine} returned a non-JSON response (HTTP ${response.status})${bodyExcerpt(answer.text)}`);
  }
  return { json: answer.json as T };
}
