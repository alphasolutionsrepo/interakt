/**
 * The hosted preview page: for a valid link it renders the experience's widget with its access
 * token and the widget script of this same Interakt; an expired link says so, and every other
 * reason reads the same. The real page, service and a real database (PGlite).
 */

import { eq, sql } from 'drizzle-orm';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PreviewWidget } from './_components/PreviewWidget';
import PreviewPage, { metadata } from './page';

import { aiExperiences } from '@/db/schema/ai-experience.schema';
import { searchExperiences } from '@/db/schema/search-experience.schema';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { EXPIRED_TEXT, UNAVAILABLE_TEXT } from '@/features/preview-page/preview-link';
import { turnPreviewOn } from '@/features/preview-page/preview-page.service';
import { previewWidgetProps } from '@/features/preview-page/preview-widget-config';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { textOf } from '@/shared/test/rendered-controls';

let testDb: AppTestDb;
const dbDown = vi.hoisted(() => ({ value: false }));
vi.mock('@/db/index', () => ({ get db() { if (dbDown.value) throw new Error('database unreachable'); return testDb.db; }, get analyticsDB() { return undefined; } }));
const requestHeaders = vi.hoisted(() => ({ value: {} as Record<string, string> }));
vi.mock('next/headers', () => ({ headers: async () => new Headers(requestHeaders.value) }));
const logs = vi.hoisted(() => [] as import('@/shared/test/log-recorder').LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));

const U = '00000000-0000-4000-8000-0000000000aa';
let n = 0;
async function makeSearch() {
  const [row] = await testDb.db.insert(searchExperiences).values({ name: `Store ${++n}`, slug: `store-${n}`, createdBy: U, searchConfig: {} as never, aiConfig: {} as never, toolsConfig: {} as never }).returning();
  return row;
}
async function makeChat() {
  const [row] = await testDb.db.insert(aiExperiences).values({ name: `Chat ${++n}`, slug: `chat-${n}`, createdBy: U, personaConfig: {} as never, sessionConfig: {} as never, accessConfig: { embedConfig: { primaryColor: '#123456' } } as never, observabilityConfig: {} as never }).returning();
  return row;
}

/** The props of the first element of `type` anywhere in what the page returned */
function propsOf(node: ReactNode, type: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(node)) return node.map((child) => propsOf(child, type)).find(Boolean);
  if (!isValidElement(node)) return undefined;
  const element = node as ReactElement<{ children?: ReactNode }>;
  return element.type === type ? (element.props as Record<string, unknown>) : propsOf(element.props.children, type);
}
const page = (token: string) => PreviewPage({ params: Promise.resolve({ token }) });
// The markup writes an apostrophe as an entity
const text = async (token: string) => textOf(renderToStaticMarkup((await page(token)) as ReactElement)).replaceAll('&#x27;', "'");

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(() => testDb.close());
beforeEach(async () => {
  dbDown.value = false;
  requestHeaders.value = {};
  clearFeatureSwitchCache();
  await setFeatureSwitches({ search: true, chat: true, 'help-assistant': true });
});

describe('the preview page of a valid link', () => {
  it('starts the search widget with the experience access token, placed in the page, from the same Interakt by a path, whatever the request headers say', async () => {
    const experience = await makeSearch();
    const { token } = await turnPreviewOn('search', experience.id, U);
    // A caller can send any forwarded host: the script address never takes it
    requestHeaders.value = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example' };
    const props = propsOf(await page(token), PreviewWidget)!;
    expect(props).toEqual({
      widget: 'search',
      scriptUrl: '/embed/v1/widgets.js',
      config: { containerId: 'interakt-search', accessToken: experience.accessToken, theme: 'light', mode: 'inline' },
    });
    expect(await text(token)).toContain(experience.name);
  });

  it('starts the chat widget with its access token and branding, placed in the page', async () => {
    const experience = await makeChat();
    const { token } = await turnPreviewOn('chat', experience.id, U);
    const props = propsOf(await page(token), PreviewWidget)!;
    expect(props).toEqual({
      widget: 'chat',
      // No address from a proxy: the script comes from the page's own address
      scriptUrl: '/embed/v1/widgets.js',
      config: { containerId: 'interakt-chat', accessToken: experience.accessToken, primaryColor: '#123456', theme: 'light', launcher: 'inline' },
    });
    expect(await text(token)).toContain(experience.name);
  });

  it('themes the page from the chat experience\'s own appearance settings: a header band in its colour, its name and welcome text', async () => {
    const experience = await makeChat();
    await testDb.db.update(aiExperiences).set({ accessConfig: { embedConfig: { primaryColor: '#123456', welcomeDescription: 'Ask us anything', logoUrl: 'https://example.com/l.png' } } as never }).where(eq(aiExperiences.id, experience.id));
    const { token } = await turnPreviewOn('chat', experience.id, U);
    const html = renderToStaticMarkup((await page(token)) as ReactElement);
    expect(html).toContain('background:#123456');
    expect(html).toContain('color:#ffffff');
    expect(html).toContain('Ask us anything');
    expect(html).toContain('src="https://example.com/l.png"');
  });

  it('uses the default look for a search experience, which keeps no appearance settings', async () => {
    const experience = await makeSearch();
    const { token } = await turnPreviewOn('search', experience.id, U);
    const html = renderToStaticMarkup((await page(token)) as ReactElement);
    expect(html).toContain('bg-primary');
    expect(html).not.toContain('background:#');
  });

  it('gives every page a header with the name and a Live demo label; a search page also a Powered by Interakt footer (the chat widget says it itself)', async () => {
    for (const make of [async () => ({ kind: 'search' as const, e: await makeSearch() }), async () => ({ kind: 'chat' as const, e: await makeChat() })]) {
      const { kind, e } = await make();
      const { token } = await turnPreviewOn(kind, e.id, U);
      const html = renderToStaticMarkup((await page(token)) as ReactElement);
      expect(html).toContain('<h1');
      expect(html).toContain('Live demo');
      if (kind === 'search') {
        expect(html).toContain('<footer');
        expect(await text(token)).toContain('Powered by Interakt');
      } else {
        expect(html).not.toContain('<footer');
      }
    }
  });

  it("keeps an 'auto' or unset widget light on the light page, and a light or dark choice as it is", async () => {
    const config = (embedConfig: Record<string, unknown>) => previewWidgetProps({ widget: 'chat', accessToken: 't', embedConfig }).config;
    expect(config({}).theme).toBe('light');
    expect(config({ widgetTheme: 'auto' }).theme).toBe('light');
    expect(config({ widgetTheme: 'dark' }).theme).toBe('dark');
    expect(config({ widgetTheme: 'light' }).theme).toBe('light');
  });

  it('shows search wide and inline, and chat in a narrower column', async () => {
    const search = await makeSearch();
    const searchHtml = renderToStaticMarkup((await page((await turnPreviewOn('search', search.id, U)).token)) as ReactElement);
    expect(searchHtml).toContain('max-w-5xl');
    expect(searchHtml).toContain('from-primary/10');
    const chat = await makeChat();
    const chatHtml = renderToStaticMarkup((await page((await turnPreviewOn('chat', chat.id, U)).token)) as ReactElement);
    expect(chatHtml).toContain('max-w-3xl');
    expect(chatHtml).not.toContain('max-w-5xl');
  });

  it('holds the experience access token and no other secret', async () => {
    const experience = await makeSearch();
    const { token } = await turnPreviewOn('search', experience.id, U);
    const html = renderToStaticMarkup((await page(token)) as ReactElement);
    expect(html).not.toContain(token);
    expect(JSON.stringify(propsOf(await page(token), PreviewWidget))).not.toContain(token);
  });

  it('asks search engines to stay away', () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });
});

describe('the preview page of a link that does not work', () => {
  it('says an expired link has expired and what to do', async () => {
    const experience = await makeSearch();
    const { token } = await turnPreviewOn('search', experience.id, U);
    await testDb.db.update(searchExperiences).set({ previewExpiresAt: new Date(Date.now() - 1000) }).where(eq(searchExperiences.id, experience.id));
    expect(await text(token)).toBe(EXPIRED_TEXT);
    expect(EXPIRED_TEXT).toBe('This preview link has expired. Ask the person who shared it for a new one.');
    expect(propsOf(await page(token), PreviewWidget)).toBeUndefined();
  });

  it.each([
    ['unknown', async () => 'A'.repeat(43)],
    ['malformed', async () => 'not-a-token'],
    ['turned off', async () => { const e = await makeSearch(); const { token } = await turnPreviewOn('search', e.id, U); await testDb.db.update(searchExperiences).set({ previewToken: null, previewExpiresAt: null }).where(eq(searchExperiences.id, e.id)); return token; }],
    ['deactivated', async () => { const e = await makeChat(); const { token } = await turnPreviewOn('chat', e.id, U); await testDb.db.update(aiExperiences).set({ isActive: false }).where(eq(aiExperiences.id, e.id)); return token; }],
    ['built in', async () => { const e = await makeSearch(); const { token } = await turnPreviewOn('search', e.id, U); await testDb.db.update(searchExperiences).set({ isBuiltIn: true }).where(eq(searchExperiences.id, e.id)); return token; }],
    ['its area is off', async () => { const e = await makeChat(); const { token } = await turnPreviewOn('chat', e.id, U); await setFeatureSwitches({ chat: false }); clearFeatureSwitchCache(); return token; }],
  ])('says the same plain thing when the link is %s', async (_why, setUp) => {
    const token = await setUp();
    expect(await text(token)).toBe(UNAVAILABLE_TEXT);
    expect(UNAVAILABLE_TEXT).toBe("This preview isn't available.");
    expect(propsOf(await page(token), PreviewWidget)).toBeUndefined();
  });
});

describe('the widget on the page', () => {
  it('is an empty container for the widget to fill once the page has loaded', () => {
    const html = renderToStaticMarkup(createElement(PreviewWidget, { widget: 'search', scriptUrl: '/embed/v1/widgets.js', config: { containerId: 'interakt-search', accessToken: 't' } }));
    expect(html).toBe('<div id="interakt-search"></div>');
  });
});

describe('when the lookup fails', () => {
  it('shows the plain not-available page, not the framework error page', async () => {
    const experience = await makeSearch();
    const { token } = await turnPreviewOn('search', experience.id, U);
    dbDown.value = true;
    expect(await text(token)).toContain(UNAVAILABLE_TEXT);
  });

  it('logs that it failed without the token, which a failed query carries in its message', async () => {
    const experience = await makeSearch();
    const { token } = await turnPreviewOn('search', experience.id, U);
    logs.length = 0;
    // A real query failure: Drizzle's error says "Failed query: ... params: <token>"
    await testDb.db.execute(sql`ALTER TABLE search_experiences RENAME COLUMN preview_token TO preview_token_gone`);
    try {
      expect(await text(token)).toContain(UNAVAILABLE_TEXT);
    } finally {
      await testDb.db.execute(sql`ALTER TABLE search_experiences RENAME COLUMN preview_token_gone TO preview_token`);
    }
    const failed = logs.filter((line) => line.level === 'error');
    expect(failed).toHaveLength(1);
    expect(failed[0].message).toBe('Preview page: the lookup failed');
    expect(failed[0].context).toEqual({ code: 'INTERNAL_ERROR' });
    expect(JSON.stringify(logs)).not.toContain(token);
  });
});
