// src/features/guardrails/model-check/chunking.ts

/**
 * Guard models read a limited window, so long text is checked in pieces. A piece ends at a
 * paragraph or sentence end when one is near its limit, and pieces overlap so an attack
 * straddling a cut is still seen whole in one of them.
 */
export function chunkForGuard(text: string, maxChars: number, overlap: number = 200): string[] {
  if (maxChars <= 0 || text.length <= maxChars) return [text];
  const keep = Math.min(Math.max(0, overlap), Math.floor(maxChars / 2));
  const chunks: string[] = [];
  let start = 0;
  for (;;) {
    let end = Math.min(text.length, start + maxChars);
    if (end < text.length) {
      const from = start + Math.floor(maxChars * 0.6);
      const window = text.slice(from, end);
      const breakAt = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('. '));
      if (breakAt >= 0) end = from + breakAt + 1;
    }
    chunks.push(text.slice(start, end));
    if (end >= text.length) return chunks;
    start = end - keep;
  }
}
