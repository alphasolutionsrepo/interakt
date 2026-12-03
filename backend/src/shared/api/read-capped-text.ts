// src/shared/api/read-capped-text.ts

/**
 * A request body as text, read in pieces and abandoned once it passes `maxBytes`, so a body sent
 * in chunks (no Content-Length) is never held whole. null when it is too large.
 */
export async function readCappedText(request: Pick<Request, 'headers' | 'body'>, maxBytes: number): Promise<string | null> {
  if (Number(request.headers.get('content-length') ?? 0) > maxBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
