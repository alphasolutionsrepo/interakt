// src/features/mcp-oauth/device-label.ts

/**
 * A coarse "Chrome on macOS" label from a User-Agent, for telling one connection of an AI app
 * from another. Only the browser family and the operating system family come out: the User-Agent
 * itself (which can carry versions and device models) is never kept. Pure, no dependencies.
 */

export const UNKNOWN_BROWSER = 'Unknown browser';
const MAX_LABEL = 64;
/** A header longer than this is not a real browser's: only its start is read */
const MAX_UA_READ = 512;

// Order matters: browsers that also say "Chrome" or "Safari" come first, and iOS (which says "Mac OS X") before macOS
const BROWSERS: Array<[RegExp, string]> = [
  [/\b(?:Edg|EdgA|EdgiOS|Edge)\//, 'Edge'],
  [/\b(?:OPR|Opera)\//, 'Opera'],
  [/\b(?:FxiOS|Firefox)\//, 'Firefox'],
  [/\b(?:CriOS|Chrome|Chromium)\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
];
const SYSTEMS: Array<[RegExp, string]> = [
  [/\b(?:iPhone|iPad|iPod)\b/, 'iOS'],
  [/\bAndroid\b/, 'Android'],
  [/\bWindows\b/, 'Windows'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bMac OS X\b|\bMacintosh\b/, 'macOS'],
  [/\bLinux\b|\bX11\b/, 'Linux'],
];

/** "Chrome on macOS", "Safari on iOS", or "Unknown browser" (the system part is left out when it is not recognised) */
export function deviceLabel(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? '').slice(0, MAX_UA_READ);
  const browser = BROWSERS.find(([pattern]) => pattern.test(ua))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(ua))?.[1];
  if (!browser) return UNKNOWN_BROWSER;
  return (system ? `${browser} on ${system}` : browser).slice(0, MAX_LABEL);
}
