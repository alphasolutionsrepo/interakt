// src/app/prompt-templates/(pages)/[id]/save-wiring.test.ts

/**
 * The template page wires the editor's save to one create-version request: "make live" ticked
 * sends makeDefault: true (saved and made live together), unticked sends no makeDefault at all.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const page = vi.hoisted(() => ({
  createVersion: vi.fn(async () => ({ id: 'v2' })),
  push: vi.fn(),
  editorProps: [] as Array<{ onSave: (input: { content: string; label?: string; makeActive: boolean }) => Promise<void> }>,
}));

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>();
  return {
    ...react,
    use: () => ({ id: 't1' }),
    // The page opens in the editor (its own isEditing starts false)
    useState: (initial: unknown) => [initial === false ? true : initial, vi.fn()],
  };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: page.push }) }));
vi.mock('next/link', () => ({ default: ({ children }: { children?: unknown }) => children }));
vi.mock('../../_lib/hooks/usePromptTemplates', () => ({
  usePromptTemplate: () => ({
    template: { id: 't1', step: 'turn_planner', version: 1, status: 'active', label: null, content: 'x', metadata: { variables: [], sections: [] } },
    isLoading: false, history: [], isLoadingHistory: false,
    rollback: vi.fn(), isRollingBack: false,
    createVersion: page.createVersion, isCreatingVersion: false,
  }),
}));
// Stands in for the editor (tested alone) and records what the page gives it
vi.mock('../../_components/PromptEditor', () => ({
  PromptEditor: (props: (typeof page.editorProps)[number]) => { page.editorProps.push(props); return null; },
}));
vi.mock('../../_components/VersionHistory', () => ({ VersionHistory: () => null }));
vi.mock('../../_components/ResultsByVersion', () => ({ ResultsByVersion: () => null }));
vi.mock('../../_components/VariableLegend', () => ({ VariableLegend: () => null }));
vi.mock('../../_components/SectionsList', () => ({ SectionsList: () => null }));
vi.mock('@/shared/ui/custom/PageHeader', () => ({ PageHeader: () => null }));

import PromptTemplateDetailPage from './page';

const save = async (input: { content: string; label?: string; makeActive: boolean }) => {
  renderToStaticMarkup(createElement(PromptTemplateDetailPage, { params: Promise.resolve({ id: 't1' }) }));
  expect(page.editorProps.length).toBeGreaterThan(0);
  await page.editorProps.at(-1)!.onSave(input);
};

beforeEach(() => {
  page.editorProps.length = 0;
  page.createVersion.mockClear();
  page.push.mockClear();
});

describe('the template page: saving from the editor', () => {
  it('"make live" ticked: one request that saves and makes the version live', async () => {
    await save({ content: 'new text', label: 'Shorter', makeActive: true });
    expect(page.createVersion).toHaveBeenCalledTimes(1);
    expect(page.createVersion).toHaveBeenCalledWith({ parentId: 't1', content: 'new text', label: 'Shorter', makeDefault: true });
    expect(page.push).toHaveBeenCalledWith('/prompt-templates/v2');
  });

  it('"make live" not ticked: the request does not ask to make it live', async () => {
    await save({ content: 'new text', makeActive: false });
    expect(page.createVersion).toHaveBeenCalledWith({ parentId: 't1', content: 'new text', label: undefined, makeDefault: undefined });
  });

  it('a failed save stays in the editor (no navigation)', async () => {
    page.createVersion.mockRejectedValueOnce(new Error('refused'));
    await save({ content: 'new text', makeActive: true });
    expect(page.push).not.toHaveBeenCalled();
  });
});
