// src/features/preview-page/renew-token-toast.test.ts

/**
 * The preview card's one-step "Turn off and make a new access token" runs the experience's
 * token action, and its toast says the preview page is off too. Regenerate Token at the top of
 * the page keeps its own message. Both experience kinds.
 */

import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type MutationOptions = {
  mutationFn?: (variables?: unknown) => unknown;
  onSuccess?: (data: unknown, variables: unknown) => unknown;
  meta?: { label: string };
};

const { mutations, toast } = vi.hoisted(() => ({
  mutations: [] as Array<MutationOptions & { mutateAsync: ReturnType<typeof vi.fn> }>,
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('react', () => ({ useState: (value: unknown) => [value, vi.fn()], useEffect: vi.fn() }));
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: vi.fn(() => ({})),
  useQueryClient: () => new QueryClient(),
  useMutation: (options: MutationOptions) => {
    const entry = { ...options, mutateAsync: vi.fn() };
    mutations.push(entry);
    return { mutateAsync: entry.mutateAsync, isPending: false };
  },
}));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/app/data-sources/_lib/hooks/useHealthCheck', () => ({ useHealthCheck: vi.fn() }));

import { RENEW_DONE } from './preview-link';

import { aiExperiencesApi } from '@/app/ai-experiences/_lib/api-client';
import { useAIExperience } from '@/app/ai-experiences/_lib/hooks/useAIExperiences';
import { searchExperiencesApi } from '@/app/search-experiences/_lib/api-client';
import { useSearchExperience } from '@/app/search-experiences/_lib/hooks/useSearchExperiences';

const KINDS = [
  { kind: 'chat', use: useAIExperience, label: 'Regenerate token', api: aiExperiencesApi },
  { kind: 'search', use: useSearchExperience, label: 'Regenerate access token', api: searchExperiencesApi },
] as const;

beforeEach(() => {
  mutations.length = 0;
  toast.success.mockClear();
});

describe.each(KINDS)('$kind experience: replacing the access token', ({ use, label, api }) => {
  const tokenMutation = () => {
    const found = mutations.filter((m) => m.meta?.label === label);
    expect(found).toHaveLength(1);
    return found[0];
  };

  it("the card's one-step action runs the token action, marked as turning the preview off", async () => {
    const hook = use('exp-1');
    await hook.turnPreviewOffAndRenewToken();
    expect(tokenMutation().mutateAsync).toHaveBeenCalledWith({ previewOff: true });
  });

  it('the one-step action calls the same token request, for this experience only', async () => {
    const request = vi.spyOn(api, 'regenerateToken').mockResolvedValue({ accessToken: 'new' });
    use('exp-1');
    await tokenMutation().mutationFn!({ previewOff: true });
    expect(request).toHaveBeenCalledWith('exp-1');
    request.mockRestore();
  });

  it('after the one-step action, the toast says the preview page is off as well', async () => {
    use('exp-1');
    await tokenMutation().onSuccess!({}, { previewOff: true });
    expect(toast.success).toHaveBeenCalledWith(RENEW_DONE, expect.anything());
    expect(RENEW_DONE).toMatch(/preview page/i);
  });

  it('Regenerate Token at the top of the page keeps its own message', async () => {
    use('exp-1');
    await tokenMutation().onSuccess!({}, undefined);
    expect(toast.success).toHaveBeenCalledWith('Access token regenerated', expect.anything());
  });
});
