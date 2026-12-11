// src/app/search-experiences/_components/summary-fields-ai-tab.test.ts

/**
 * The edit page's AI tab shows "Fields the summary reads" with the saved list, and a change
 * goes to the form as summary.contextFields. With AI summaries off it stays visible and disabled.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { AiTab } from './SearchExperienceEdit';

import { uiAccess } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/' }));
vi.mock('@/shared/ui/custom/ProviderModelSelect', () => ({ ProviderModelSelect: () => 'PROVIDER' }));
vi.mock('./CreateWizard/CustomInstructionsGenerator', () => ({ CustomInstructionsGenerator: () => null }));
const loaded = vi.hoisted(() => ({ indexIds: [] as string[] }));
vi.mock('../_lib/hooks/useAvailableDisplayFields', () => ({
  useAvailableDisplayFields: (indexIds: string[]) => {
    loaded.indexIds = indexIds;
    return {
      availableFields: [
        { id: 1, fieldName: 'name', displayName: 'Name', fieldType: 'text', includeInResponse: true },
        { id: 2, fieldName: 'variants', displayName: 'Variants', fieldType: 'json', includeInResponse: true },
      ],
      isLoading: false, error: null,
    };
  },
}));
const picker = vi.hoisted(() => ({ onChange: undefined as undefined | ((next: string[]) => void) }));
vi.mock('./SummaryFieldsPicker', async (importOriginal) => {
  const real = await importOriginal<typeof import('./SummaryFieldsPicker')>();
  return {
    SummaryFieldsPicker: (props: Parameters<typeof real.SummaryFieldsPicker>[0]) => {
      picker.onChange = props.onChange;
      return real.SummaryFieldsPicker(props);
    },
  };
});

const render = (contextFields: string[] | undefined, updateSummaryConfig = vi.fn()) => ({
  updateSummaryConfig,
  out: renderToStaticMarkup(createElement(AiTab, {
    formData: { aiConfig: { enabled: true, providerId: null, modelId: null, summary: { enabled: true, maxResultsForContext: 10, ...(contextFields && { contextFields }) } } },
    experience: { indexes: [{ searchIndexId: 'idx-1' }], externalSources: [] },
    updateAIConfig: vi.fn(), updateSummaryConfig, updateQueryUnderstandingConfig: vi.fn(), onProviderModelChange: vi.fn(),
    summaryInstructionsOpen: false, setSummaryInstructionsOpen: vi.fn(), onOpenSummaryGenerator: vi.fn(),
  } as never)),
});

describe('the AI tab\'s "Fields the summary reads"', () => {
  it('shows the saved list from the experience\'s indexes, and stores a change as summary.contextFields', () => {
    uiAccess.asAdmin();
    const { out, updateSummaryConfig } = render(['name']);
    expect(loaded.indexIds).toEqual(['idx-1']);
    expect(out).toContain('Fields the summary reads');
    expect(out).toContain('1 of 2 fields ticked');
    picker.onChange!(['name', 'variants']);
    expect(updateSummaryConfig).toHaveBeenCalledWith('contextFields', ['name', 'variants']);
  });

  it('stays visible and disabled when AI summaries is off', () => {
    uiAccess.asAdmin();
    uiAccess.areasOff('ai-summaries');
    const { out } = render(['name']);
    expect(out).toContain('Fields the summary reads');
    const disabledFrom = out.search(/<fieldset[^>]*disabled/);
    expect(disabledFrom).toBeGreaterThan(-1);
    expect(out.indexOf('Fields the summary reads')).toBeGreaterThan(disabledFrom);
  });
});
