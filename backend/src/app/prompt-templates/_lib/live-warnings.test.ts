// src/app/prompt-templates/_lib/live-warnings.test.ts

/**
 * Making a version live with text that names variables the step no longer fills: the person
 * sees the warnings the server returns, for the default and for an experience's own prompt.
 */

import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type MutationOptions = { onSuccess?: (data: unknown) => unknown; meta?: { label: string } };

const { mutations, toast } = vi.hoisted(() => ({
  mutations: [] as MutationOptions[],
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: vi.fn(() => ({})),
  useQueryClient: () => new QueryClient(),
  useMutation: (options: MutationOptions) => {
    mutations.push(options);
    return { mutateAsync: vi.fn(), isPending: false };
  },
}));
vi.mock('sonner', () => ({ toast }));

import { useExperienceOverrides, usePromptTemplate } from './hooks/usePromptTemplates';
import { toastMadeLive } from './live-warnings';

const WARNING = 'The prompt uses {{oldVar}}, which this step does not fill: it is left empty.';

beforeEach(() => {
  mutations.length = 0;
  toast.success.mockClear();
  toast.warning.mockClear();
});

describe('toastMadeLive', () => {
  it('a plain success when there is nothing to warn about', () => {
    toastMadeLive(toast, 'Done', {});
    toastMadeLive(toast, 'Done', { warnings: [] });
    toastMadeLive(toast, 'Done', undefined);
    expect(toast.success).toHaveBeenCalledTimes(3);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('a warning that stays, naming each problem, when there are warnings', () => {
    toastMadeLive(toast, 'Done', { warnings: [WARNING, 'Another.'] });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith('Done', { description: `${WARNING} Another.`, duration: Infinity });
  });
});

describe.each([
  ['making a version the default', () => usePromptTemplate('t-1'), 'Rollback'],
  ["assigning an experience's own prompt", () => useExperienceOverrides('exp-1'), 'Assign override'],
])('%s', (_name, mountHook, label) => {
  const onSuccess = () => {
    mountHook();
    const found = mutations.filter((m) => m.meta?.label === label);
    expect(found).toHaveLength(1);
    return found[0].onSuccess!;
  };

  it("shows the server's warnings", async () => {
    await onSuccess()({ id: 'v1', warnings: [WARNING] });
    expect(toast.warning).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ description: WARNING }));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('a plain success without warnings', async () => {
    await onSuccess()({ id: 'v1' });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
