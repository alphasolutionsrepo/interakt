// src/app/settings/search/page.test.ts

/**
 * The global search settings page explains each setting with the shared InfoHint (an (i) button
 * with a screen-reader label), not a page-local tooltip. Rendered on the server with the data
 * hooks stubbed; the tooltip body is not in the server output, so the hint is found by its
 * button and its label.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import GlobalSearchSettingsPage from './page';

import { uiAccess } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
vi.mock('./_lib/hooks/useGlobalSearchSettings', () => ({
    useGlobalSearchSettings: () => ({
        settings: { searchTimeout: 30000, rrfRankConstant: 60, rrfWindowSize: 100, lexicalWeight: 1, semanticWeight: 1 },
        isLoading: false,
        refetch: vi.fn(),
    }),
    useUpdateGlobalSearchSettings: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

describe('global search settings page', () => {
    it('explains each of the five settings with the shared InfoHint', () => {
        uiAccess.asAdmin();
        const html = renderToStaticMarkup(createElement(GlobalSearchSettingsPage));
        // InfoHint renders a button labelled "More information"; one per setting
        expect(html.match(/<button[^>]*aria-label="More information"/g)).toHaveLength(5);
        for (const label of ['Timeout (ms)', 'RRF Rank Constant (k)', 'Window Size', 'Lexical Weight', 'Semantic Weight']) {
            expect(html).toContain(label);
        }
    });
});
