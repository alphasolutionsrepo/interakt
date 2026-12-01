// src/lib/safe-link.ts (same as the search widget's backend/widgets/src/shared/safe-link.ts)

/**
 * A link the widget may put in an `href`: an absolute http(s) address or a relative path.
 * javascript:, data:, mailto: and the like are left out, and so is anything with a control
 * character or a backslash (browsers drop the one and read the other as a slash, which can turn
 * a harmless-looking value into another scheme or host). The same rule as the server's safeUrl
 * in features/chat/summary-sources.ts.
 */
export function safeLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = value.trim();
  if (!url || /\s/.test(url) || url.includes('\\') || hasControlCharacter(url)) return undefined;
  if (url.startsWith('//')) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return /^https?:\/\//i.test(url) ? url : undefined;
  return url;
}

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
