// app/account/ai-apps/_lib/hooks/useConnections.test.ts

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { connectionKeys } from '../connection-view';

import { useConnections, usePair, usePastChangeRecords, useUnpair, useDisconnect } from './useConnections';

import { ApiError } from '@/shared/api/api-error';

const h = vi.hoisted(() => ({
  queryOptions: {} as { refetchInterval: (q: { state: { data: unknown } }) => number | false },
  options: {} as { onSuccess: () => void; onError: (e: unknown) => void },
  invalidateQueries: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (o: unknown) => ((h.queryOptions = o as typeof h.queryOptions), o),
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

describe('usePair and useUnpair', () => {
  beforeEach(() => vi.clearAllMocks());

  it('after a right code: toasts and reads the list again, so the card says write access', () => {
    usePair();
    h.options.onSuccess();
    expect(h.success).toHaveBeenCalledWith('Write access granted');
    expect(h.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['ai-app-connections'] });
  });

  it('after a wrong or void code: reads the list again (a void code changes the row) and leaves the words to the form, with no toast', () => {
    usePair();
    h.options.onError(new ApiError('That code doesn\'t match.', 400));
    expect(h.error).not.toHaveBeenCalled();
    expect(h.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['ai-app-connections'] });
  });

  it('revoking write access: toasts and reads the list again; a failure says why', () => {
    useUnpair();
    h.options.onSuccess();
    expect(h.success).toHaveBeenCalledWith('Write access revoked');
    h.options.onError(new ApiError('That connection was not found', 404));
    expect(h.error).toHaveBeenCalledWith('That connection was not found');
  });
});

describe('useConnections', () => {
  const intervalFor = (data: unknown) => { // eslint-disable-next-line react-hooks/rules-of-hooks -- the hook is mocked to hand back its options
    useConnections('mine'); return h.queryOptions.refetchInterval({ state: { data } }); };

  it('reads the list again every 15 seconds while a card is waiting for a code, so an expired or used code updates it, and not otherwise', () => {
    expect(intervalFor([{ changes: { state: 'read-only' } }, { changes: { state: 'code-pending' } }])).toBe(15_000);
    expect(intervalFor([{ changes: { state: 'read-only' } }, { changes: { state: 'write-access' } }])).toBe(false);
    expect(intervalFor(undefined)).toBe(false);
  });
});

describe('usePastChangeRecords', () => {
  it('is read under the list\'s key, so a disconnect (which reads the list again) reads it again too', () => {
    usePastChangeRecords('all');
    const key = (h.queryOptions as unknown as { queryKey: readonly string[] }).queryKey;
    expect(key).toEqual(['ai-app-connections', 'past', 'all']);
    expect(key.slice(0, connectionKeys.all.length)).toEqual([...connectionKeys.all]);
  });
});
