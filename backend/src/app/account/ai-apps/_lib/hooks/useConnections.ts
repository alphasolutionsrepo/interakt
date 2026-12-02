// app/account/ai-apps/_lib/hooks/useConnections.ts

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { disconnectApp, getConnections, type ConnectionScope } from '../api-client';
import { connectionKeys } from '../connection-view';

import { errorText } from '@/shared/api/api-error';

export function useConnections(scope: ConnectionScope) {
  return useQuery({ queryKey: connectionKeys.scope(scope), queryFn: () => getConnections(scope) });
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
