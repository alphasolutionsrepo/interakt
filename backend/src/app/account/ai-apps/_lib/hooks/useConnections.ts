// app/account/ai-apps/_lib/hooks/useConnections.ts

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { disconnectApp, getChangeRecords, getConnections, getPastChangeRecords, pairApp, unpairApp, type ConnectionScope } from '../api-client';
import { connectionKeys, refetchWhileCodePending } from '../connection-view';

import { errorText } from '@/shared/api/api-error';

export function useConnections(scope: ConnectionScope) {
  return useQuery({ queryKey: connectionKeys.scope(scope), queryFn: () => getConnections(scope), refetchInterval: (query) => refetchWhileCodePending(query.state.data) });
}

export function useDisconnect() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: disconnectApp,
    onSuccess: () => {
      toast.success('App disconnected');
      queryClient.invalidateQueries({ queryKey: connectionKeys.all });
    },
    onError: (error: unknown) => {
      toast.error(errorText(error, 'Could not disconnect the app'));
      // "Not found" means the connection is already gone (disconnected elsewhere); read the list again so its row goes
      queryClient.invalidateQueries({ queryKey: connectionKeys.all });
    },
  });
}

/** Enter the code: the server's own words for a wrong or void code are shown by the form (the error stays on the mutation) */
export function usePair() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ grantId, code }: { grantId: string; code: string }) => pairApp(grantId, code),
    onSuccess: () => {
      toast.success('Write access granted');
      queryClient.invalidateQueries({ queryKey: connectionKeys.all });
    },
    // A void code ("ask for a new code") changes what the row says, so the list is read again
    onError: () => { queryClient.invalidateQueries({ queryKey: connectionKeys.all }); },
  });
}

export function useUnpair() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: unpairApp,
    onSuccess: () => {
      toast.success('Write access revoked');
      queryClient.invalidateQueries({ queryKey: connectionKeys.all });
    },
    onError: (error: unknown) => toast.error(errorText(error, 'Could not revoke write access')),
  });
}

export function useChangeRecords(grantId: string, enabled: boolean) {
  return useQuery({ queryKey: connectionKeys.records(grantId), queryFn: () => getChangeRecords(grantId), enabled });
}

/** Read again with the list: a disconnect (which invalidates connectionKeys.all) moves an app's records here */
export function usePastChangeRecords(scope: ConnectionScope) {
  return useQuery({ queryKey: connectionKeys.past(scope), queryFn: () => getPastChangeRecords(scope) });
}
