// src/app/search-indexes/(pages)/[id]/edit/page.test.ts

/**
 * The index edit page's Text Analysis tab, per engine. On Azure AI Search the stop word card
 * says custom stop words aren't available instead of offering an input, and saving sends the
 * stored words back unchanged. On Elasticsearch the input stays. Both show the shared language
 * picker with the engine's own list.
 *
 * Rendered on the server (no DOM environment in the repo) with data hooks stubbed. Tabs and the
 * Select are stubbed to render everything inline, as Radix renders inactive tabs and select
 * items only on the client. The form is seeded with the stored index, because effects do not
 * run in a server render.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import EditSearchIndexPage from './page';

import { CUSTOM_STOP_WORDS_UNSUPPORTED_REASON } from '@/features/search/providers/index-languages';
import { uiAccess } from '@/shared/test/ui-access-stub';

const h = vi.hoisted(() => ({
    index: {} as Record<string, unknown>,
    updateIndex: vi.fn(),
    submitHandler: undefined as undefined | ((data: unknown) => Promise<void>),
    getValues: undefined as undefined | (() => unknown),
}));

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'idx-1' }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({}) }));
vi.mock('../../../_lib/hooks/useSearchIndexes', () => ({
    searchIndexKeys: {},
    useSearchIndex: () => ({ searchIndex: h.index, isLoading: false, updateIndex: h.updateIndex, isUpdating: false }),
}));
vi.mock('react-hook-form', async () => {
    const actual = await vi.importActual<typeof import('react-hook-form')>('react-hook-form');
    return {
        ...actual,
        useForm: (opts: { defaultValues: Record<string, unknown> }) => {
            const idx = h.index as { stopWords: string[]; language: string };
            const form = actual.useForm({
                ...opts,
                defaultValues: { ...opts.defaultValues, language: idx.language, stopWords: idx.stopWords },
            } as never);
            h.getValues = form.getValues;
            const handleSubmit = form.handleSubmit;
            return {
                ...form,
                // record what the page runs on save, so the test can run it
                handleSubmit: ((fn: (data: unknown) => Promise<void>) => { h.submitHandler = fn; return handleSubmit(fn as never); }) as never,
            };
        },
    };
});
vi.mock('../../../_components/IngestionKeysCard', () => ({ IngestionKeysCard: () => null }));
vi.mock('@/components/ui/tabs', () => {
    const Inline = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
    return { Tabs: Inline, TabsList: Inline, TabsTrigger: Inline, TabsContent: Inline };
});
vi.mock('@/components/ui/select', () => {
    const Inline = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
    return {
        Select: Inline,
        SelectTrigger: Inline,
        SelectValue: () => null,
        SelectContent: Inline,
        SelectItem: ({ value }: { value: string }) => createElement('option', { value }),
    };
});

function setIndex(searchProvider: string, extra: Record<string, unknown> = {}) {
    h.index = {
        id: 'idx-1', displayName: 'Docs', description: '', searchType: 'lexical', searchProvider,
        indexingStrategy: 'on_upload', language: 'english', synonyms: [], stopWords: ['the', 'of'],
        numberOfReplicas: 0, refreshInterval: '1s', isBuiltIn: false, isActive: false, status: 'ready',
        ...extra,
    };
}

const render = () => renderToStaticMarkup(createElement(EditSearchIndexPage));
const languageValues = (html: string) => [...html.matchAll(/<option value="([^"]*)"/g)].map(m => m[1]);
const NOTICE = renderToStaticMarkup(createElement('p', null, CUSTOM_STOP_WORDS_UNSUPPORTED_REASON)).slice(3, -4);
const STOP_WORD_INPUT = 'placeholder="e.g., the, a, an"';

beforeEach(() => {
    uiAccess.asAdmin();
    h.updateIndex.mockReset();
    h.submitHandler = undefined;
});

describe('edit page on Azure AI Search', () => {
    beforeEach(() => setIndex('azure-ai-search', { language: 'danish' }));

    it('shows the stop words notice and no input', () => {
        const html = render();
        expect(html).toContain('Not available on Azure');
        expect(html).toContain(NOTICE);
        expect(html).not.toContain(STOP_WORD_INPUT);
    });

    it('keeps already stored words listed', () => {
        const html = render();
        expect(html).toContain('>the<');
        expect(html).toContain('>of<');
    });

    it("offers Azure's languages, not CJK", () => {
        const values = languageValues(render());
        expect(values).toEqual(expect.arrayContaining(['danish', 'norwegian']));
        expect(values).not.toContain('cjk');
    });

    it('sends the stored stop words unchanged on save', async () => {
        render();
        await h.submitHandler!(h.getValues!());
        expect(h.updateIndex).toHaveBeenCalledTimes(1);
        expect(h.updateIndex.mock.calls[0][0]).toMatchObject({ language: 'danish', stopWords: ['the', 'of'] });
    });
});

describe('edit page on Elasticsearch', () => {
    beforeEach(() => setIndex('elasticsearch'));

    it('keeps the editable stop words card and no notice', () => {
        const html = render();
        expect(html).toContain(STOP_WORD_INPUT);
        expect(html).not.toContain(NOTICE);
        expect(html).not.toContain('Not available on Azure');
    });

    it("offers Elasticsearch's languages, including CJK", () => {
        expect(languageValues(render())).toContain('cjk');
    });
});
