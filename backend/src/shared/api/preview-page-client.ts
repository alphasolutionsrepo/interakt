// src/shared/api/preview-page-client.ts

/**
 * Turning an experience's hosted preview page on and off from the admin screens, for search
 * and chat experiences alike (the routes are /api/<kind>-experiences/<id>/preview).
 */

import { handleApiResponse } from '@/shared/api/api-error';

export type PreviewExperienceKind = 'search' | 'ai';

export function previewPageApi(kind: PreviewExperienceKind) {
  const route = (id: string) => `/api/${kind}-experiences/${id}/preview`;
  return {
    /** Turn the hosted preview page on: a new link that works for 30 days */
    turnPreviewOn: async (id: string): Promise<{ path: string; expiresAt: string }> =>
      handleApiResponse<{ path: string; expiresAt: string }>(await fetch(route(id), { method: 'POST' })),

    /** Turn the hosted preview page off: the link stops working at once */
    turnPreviewOff: async (id: string): Promise<void> => {
      await handleApiResponse<unknown>(await fetch(route(id), { method: 'DELETE' }));
    },
  };
}
