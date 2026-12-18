/**
 * Search result highlights are HTML from the index. The widget keeps only the emphasis tags
 * (mark, b, strong, em, i) and drops every other tag and attribute, in the source and in the
 * bundle sites load from `/embed/v1/widgets.js`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { SearchDropinUI as SourceSearchDropinUI } from '../src/search/SearchWidget';

type SearchApi = typeof SourceSearchDropinUI;

const SERVED_BUNDLE = path.resolve(__dirname, '../../public/embed/v1/widgets.js');

/** Runs the served bundle as a page's script tag would, and returns its search widget. */
function loadServedBundle(): SearchApi {
  const w = window as unknown as { SearchDropinUI?: SearchApi };
  const previous = w.SearchDropinUI;
  // Indirect eval runs it at global scope, as a classic script
  (0, eval)(readFileSync(SERVED_BUNDLE, 'utf8'));
  const served = w.SearchDropinUI as SearchApi;
  w.SearchDropinUI = previous;
  return served;
}

const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const root = () => document.querySelector('[data-interakt-widget]')?.shadowRoot as ShadowRoot;

const HOSTILE =
  '<img src=x onerror="window.__ikXss=1"><mark class="m" onclick="window.__ikXss=2">Jack</mark>et ' +
  '<script>window.__ikXss=3</script><a href="javascript:window.__ikXss=4">link</a>' +
  '<svg onload="window.__ikXss=5"></svg><iframe src="https://evil.test"></iframe><strong>warm</strong>';

function stubSearch() {
  const hit = {
    id: 'd1',
    score: 1,
    source: { title: 'Jacket', description: 'A warm jacket', url: 'https://example.com/1' },
    highlights: { title: [HOSTILE], description: [HOSTILE] },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/api/v1/search')) {
      return new Response(JSON.stringify({ success: true, data: { results: [hit], total: { value: 1 } } }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }));
}

const widgets: [string, () => SearchApi][] = [
  ['source', () => SourceSearchDropinUI],
  ['served bundle', loadServedBundle],
];

describe.each(widgets)('search result highlights (%s)', (_name, load) => {
  let api: SearchApi;

  beforeEach(() => {
    document.body.innerHTML = '<div id="ik"></div>';
    Element.prototype.scrollIntoView = vi.fn();
    delete (window as unknown as { __ikXss?: number }).__ikXss;
    stubSearch();
    api = load();
  });
  afterEach(() => {
    api.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keep the emphasis tags and drop every other tag and attribute', async () => {
    api.init({ containerId: 'ik', accessToken: 'token', apiBaseUrl: 'https://interakt.test', mode: 'inline', aiSummary: false });
    await flush();
    const input = root().querySelector('input') as HTMLInputElement;
    input.value = 'jacket';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(root().querySelector('.ik-result-title')).not.toBeNull(), { timeout: 2000 });

    for (const selector of ['.ik-result-title', '.ik-result-snippet']) {
      const el = root().querySelector(selector) as HTMLElement;
      expect(el.innerHTML).toContain('<mark>Jack</mark>et');
      expect(el.innerHTML).toContain('<strong>warm</strong>');
      expect(el.querySelectorAll('img, script, a, svg, iframe')).toHaveLength(0);
      for (const node of el.querySelectorAll('*')) expect(node.attributes).toHaveLength(0);
      expect(el.textContent).toContain('link');
    }
    expect((window as unknown as { __ikXss?: number }).__ikXss).toBeUndefined();
  });
});
