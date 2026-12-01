// src/features/mcp-oauth/device-label.test.ts

import { describe, expect, it } from 'vitest';

import { deviceLabel, UNKNOWN_BROWSER } from './device-label';

const UAS: Array<[string, string, string]> = [
  ['Chrome on macOS', 'Chrome on macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'],
  ['Safari on macOS', 'Safari on macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15'],
  ['Safari on iOS', 'Safari on iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1'],
  ['Safari on iPadOS', 'Safari on iOS', 'Mozilla/5.0 (iPad; CPU OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1'],
  ['Chrome on iOS', 'Chrome on iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1'],
  ['Edge on Windows', 'Edge on Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'],
  ['Firefox on Windows', 'Firefox on Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0'],
  ['Firefox on Linux', 'Firefox on Linux', 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'],
  ['Chrome on Android', 'Chrome on Android', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'],
  ['Chrome on Linux', 'Chrome on Linux', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'],
  ['Opera on Windows', 'Opera on Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/115.0.0.0'],
];

describe('deviceLabel', () => {
  it.each(UAS)('%s', (_name, label, ua) => {
    expect(deviceLabel(ua)).toBe(label);
  });

  it('never returns the User-Agent, its versions or device model', () => {
    for (const [, , ua] of UAS) {
      const label = deviceLabel(ua);
      expect(label).not.toMatch(/\d/);
      expect(label).not.toContain('Mozilla');
      expect(label.length).toBeLessThan(40);
    }
  });

  it.each([null, undefined, '', '   ', 'curl/8.4.0', 'garbage \u0000 <script>alert(1)</script>', 'Mozilla/5.0'])('is "Unknown browser" for %j', (ua) => {
    expect(deviceLabel(ua as string | null | undefined)).toBe(UNKNOWN_BROWSER);
  });

  it('leaves the system out when it is not recognised, and stays short for a huge header', () => {
    expect(deviceLabel('Mozilla/5.0 (Plan9) Firefox/133.0')).toBe('Firefox');
    expect(deviceLabel(`${'x'.repeat(100_000)} Chrome/1`).length).toBeLessThanOrEqual(64);
    expect(deviceLabel(`Chrome/1 (Macintosh) ${'x'.repeat(100_000)}`)).toBe('Chrome on macOS');
  });
});
