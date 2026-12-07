// src/shared/ui/custom/CopyButton.test.ts

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CopyButton, copyToClipboard } from './CopyButton';

describe('CopyButton', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is named for what it copies, for screen readers and on hover', () => {
    const html = renderToStaticMarkup(createElement(CopyButton, { text: 'https://i.example/x', label: 'Copy the address' }));
    expect(html).toContain('aria-label="Copy the address"');
    expect(html).toContain('title="Copy the address"');
  });

  it('puts the text on the clipboard', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await expect(copyToClipboard('https://i.example/x')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('https://i.example/x');
  });

  it('says it did not copy, without throwing, when the browser blocks the clipboard', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } });
    await expect(copyToClipboard('x')).resolves.toBe(false);
  });

  it('says it did not copy when the browser has no clipboard (an http page)', async () => {
    vi.stubGlobal('navigator', {});
    await expect(copyToClipboard('x')).resolves.toBe(false);
  });
});
