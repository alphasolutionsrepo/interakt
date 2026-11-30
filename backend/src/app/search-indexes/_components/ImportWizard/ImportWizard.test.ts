// src/app/search-indexes/_components/ImportWizard/ImportWizard.test.ts

/**
 * The import wizard when the preview has blocking errors (for example a language the chosen
 * engine doesn't support): the errors are shown, no preview is kept, Next stays unavailable
 * and the import is never called. A clean preview goes through to Import (control).
 *
 * There is no DOM environment in the repo, so the wizard is rendered on the server and its
 * state is kept in a small store behind a stubbed useState: calling a captured handler and
 * rendering again plays a click. Dialog, steps and Button are stubbed to expose what the
 * wizard hands them.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ImportWizard } from './ImportWizard';

const h = vi.hoisted(() => ({
    slots: [] as unknown[],
    cursor: 0,
    previewImport: vi.fn(),
    importIndex: vi.fn(),
    onFileLoaded: undefined as undefined | ((data: unknown) => Promise<void>),
    buttons: {} as Record<string, { disabled?: boolean; onClick?: () => unknown }>,
}));

vi.mock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
        ...actual,
        useState: (initial: unknown) => {
            const i = h.cursor++;
            if (!(i in h.slots)) h.slots[i] = initial;
            const set = (next: unknown) => {
                h.slots[i] = typeof next === 'function' ? (next as (p: unknown) => unknown)(h.slots[i]) : next;
            };
            return [h.slots[i], set];
        },
    };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('../../_lib/hooks/useSearchIndexExport', () => ({
    usePreviewImport: () => ({ mutateAsync: h.previewImport, isPending: false }),
    useImportSearchIndex: () => ({ mutateAsync: h.importIndex, isPending: false }),
}));
vi.mock('@/app/ai-providers/_lib/hooks/useAIProviders', () => ({
    useAIProviders: () => ({ providers: [] }),
    useModelsForPurpose: () => ({ data: [] }),
}));
vi.mock('@/components/ui/dialog', () => {
    const Inline = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
    return { Dialog: Inline, DialogContent: Inline, DialogHeader: Inline, DialogTitle: Inline, DialogFooter: Inline };
});
vi.mock('@/components/ui/steps-progress', () => ({ StepProgress: () => null }));
vi.mock('@/components/ui/button', () => ({
    Button: (p: { children?: unknown; disabled?: boolean; onClick?: () => unknown }) => {
        const label = /Import|Next/.exec(JSON.stringify(p.children))?.[0] ?? 'Back';
        h.buttons[label] = { disabled: p.disabled, onClick: p.onClick };
        return createElement('button', { disabled: p.disabled, 'data-label': label }, p.children as never);
    },
}));
vi.mock('./StepUpload', () => ({
    StepUpload: (p: { onFileLoaded: (d: unknown) => Promise<void>; error: string | null }) => {
        h.onFileLoaded = p.onFileLoaded;
        return createElement('p', { 'data-step': 'upload' }, p.error ?? '');
    },
}));
vi.mock('./StepConfigure', () => ({ StepConfigure: () => createElement('p', { 'data-step': 'configure' }) }));
vi.mock('./StepAIConfig', () => ({ StepAIConfig: () => createElement('p', { 'data-step': 'ai' }) }));
vi.mock('./StepReview', () => ({ StepReview: () => createElement('p', { 'data-step': 'review' }) }));

const FILE = { name: 'docs' };
const cleanPreview = { searchIndex: { nameConflict: false }, requiresAIConfig: false };
const BLOCK_MESSAGE = 'The language thai is not supported on Azure AI Search.';
const blockedPreview = { ...cleanPreview, blockingErrors: [BLOCK_MESSAGE] };

function render() {
    h.cursor = 0;
    return renderToStaticMarkup(createElement(ImportWizard, { open: true, onOpenChange: vi.fn() }));
}

/** Plays a click: run the captured handler, then render again so state shows */
async function click(label: 'Next' | 'Import') {
    await h.buttons[label].onClick!();
    return render();
}

beforeEach(() => {
    h.slots = [];
    h.buttons = {};
    h.previewImport.mockReset();
    h.importIndex.mockReset().mockResolvedValue({ searchIndexId: 'new-1' });
});

describe('import wizard with blocking errors in the preview', () => {
    beforeEach(async () => {
        h.previewImport.mockResolvedValue(blockedPreview);
        render();
        await h.onFileLoaded!(FILE);
    });

    it('shows the errors and stays on the upload step', () => {
        const html = render();
        expect(html).toContain(BLOCK_MESSAGE);
        expect(html).toContain('data-step="upload"');
        expect(html).toContain('Step 1 of 3');
    });

    it('keeps Next disabled and moving on does nothing', async () => {
        render();
        expect(h.buttons.Next.disabled).toBe(true);
        const html = await click('Next');
        expect(html).toContain('Step 1 of 3');
        expect(html).not.toContain('data-step="configure"');
    });

    it('never offers or runs the import', async () => {
        const html = render();
        expect(html).not.toContain('data-label="Import"');
        expect(h.importIndex).not.toHaveBeenCalled();
    });
});

describe('import wizard with a clean preview', () => {
    beforeEach(async () => {
        h.previewImport.mockResolvedValue(cleanPreview);
        render();
        await h.onFileLoaded!(FILE);
    });

    it('shows no error and enables Next', () => {
        const html = render();
        expect(html).not.toContain(BLOCK_MESSAGE);
        expect(h.buttons.Next.disabled).toBe(false);
    });

    it('reaches Import enabled and runs the import', async () => {
        render();
        await click('Next');
        const html = await click('Next');
        expect(html).toContain('data-step="review"');
        expect(h.buttons.Import.disabled).toBe(false);
        await h.buttons.Import.onClick!();
        expect(h.importIndex).toHaveBeenCalledTimes(1);
        expect(h.importIndex.mock.calls[0][0]).toMatchObject({ importData: FILE });
    });
});
