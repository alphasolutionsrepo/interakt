// app/account/ai-apps/_lib/hooks/useConnections.test.ts

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useDisconnect } from './useConnections';

import { ApiError } from '@/shared/api/api-error';

const h = vi.hoisted(() => ({
  options: {} as { onSuccess: () => void; onError: (e: unknown) => void },
  invalidateQueries: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: vi.fn(),
  useQueryClient: () => ({ invalidateQueries: h.invalidateQueries }),
  useMutation: (o: typeof h.options) => ((h.options = o), o),
}));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));

describe('useDisconnect', () => {
  beforeEach(() => vi.clearAllMocks());

  it('on success: toasts and reads the list again', () => {
    useDisconnect();
    h.options.onSuccess();
    expect(h.success).toHaveBeenCalledWith('App disconnected');
    expect(h.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['ai-app-connections'] });
  });

  it('on "not found" (already disconnected elsewhere): toasts the message and reads the list again, so the stale row goes', () => {
    useDisconnect();
    h.options.onError(new ApiError('That connection was not found', 404));
    expect(h.error).toHaveBeenCalledWith('That connection was not found');
    expect(h.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['ai-app-connections'] });
  });
});
