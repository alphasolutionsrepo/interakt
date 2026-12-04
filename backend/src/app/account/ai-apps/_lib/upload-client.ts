// app/account/ai-apps/_lib/upload-client.ts

import { UPLOAD_NOT_FINISHED } from '@/features/mcp-oauth/oauth-config';
import { ApiError, handleApiResponse } from '@/shared/api/api-error';

export type UploadLinkInfo = { indexName: string; appName: string; maxBytes: number; maxDocuments: number };

export type UploadResult = {
  indexName: string;
  total: number;
  indexed: number;
  failed: number;
  outcome: { status: string; summary?: string };
  errors: Array<{ documentIndex: number; error: string }>;
};

const linkUrl = (token: string) => `/api/ai-app-uploads/${encodeURIComponent(token)}`;

export const getUploadLink = async (token: string): Promise<UploadLinkInfo> => handleApiResponse<UploadLinkInfo>(await fetch(linkUrl(token)));

/** Sends the file as it is: the server reads it, checks it, and only then uses the link up */
export async function sendUploadFile(token: string, file: File): Promise<UploadResult> {
  return handleApiResponse<UploadResult>(await fetch(`${linkUrl(token)}?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: file }), 'Could not load the file');
}

/** The link does not work (not yours, expired, used, or its app lost write access): the server answers all of them 404 */
export const isDeadLink = (error: unknown): boolean => error instanceof ApiError && error.status === 404;

/** The link was used up and the upload then failed as a whole: nothing more to try with this link */
export const isUnfinished = (error: unknown): boolean => error instanceof ApiError && error.code === UPLOAD_NOT_FINISHED;
