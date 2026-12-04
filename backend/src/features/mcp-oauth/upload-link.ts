// src/features/mcp-oauth/upload-link.ts

/**
 * The one-time upload link: a file too big for a chat goes to Interakt through the person's
 * browser instead. The AI app asks for a link (make_upload_link), gives it to the person, and the
 * person opens it signed in and chooses the file.
 *
 * One record per link, kind UploadLink, next to the connection's grant (its grant_id column names
 * the connection, so Disconnect, deactivating a person, a password change and deleting a person
 * remove it like its tokens). Its id is the SHA-256 of the link's secret (the adapter hashes it),
 * so a copy of the table holds no usable link. It names the person it is for, the app and the
 * index, works 30 minutes, and is used up by the first file it is used for (consumed_at, set by
 * one statement, so two uploads at the same moment can not both have it).
 */

import 'server-only';

import { randomBytes } from 'node:crypto';

import { and, eq, gt, isNull, sql } from 'drizzle-orm';

import { hashOAuthId, PostgresOAuthAdapter } from './oauth-adapter';
import { publicBaseUrl, UPLOAD_LINK } from './oauth-config';

import { db } from '@/db/index';
import { oauthRecords } from '@/db/schema/oauth-records.schema';

export const UPLOAD_LINK_KIND = 'UploadLink';

export type UploadLink = { userId: string; clientId: string; grantId: string; searchIndexId: string };

/** 32 random bytes, base64url: 43 characters */
const SECRET = /^[A-Za-z0-9_-]{43}$/;

export const uploadLinkPath = (secret: string): string => `/account/ai-apps/upload/${secret}`;

/** A new link for this person's connection and index: its address, and how many minutes it works */
export async function makeUploadLink(link: UploadLink): Promise<{ url: string; minutes: number }> {
  const secret = randomBytes(32).toString('base64url');
  await new PostgresOAuthAdapter(UPLOAD_LINK_KIND).upsert(secret, link, UPLOAD_LINK.minutes * 60);
  return { url: `${publicBaseUrl()}${uploadLinkPath(secret)}`, minutes: UPLOAD_LINK.minutes };
}

/** The link's record when it is live (not expired, not used) and is for this person; anything else reads the same: null */
const live = (secret: string, userId: string) => and(
  eq(oauthRecords.kind, UPLOAD_LINK_KIND),
  eq(oauthRecords.id, hashOAuthId(secret)),
  isNull(oauthRecords.consumedAt),
  gt(oauthRecords.expiresAt, sql`now()`),
  sql`${oauthRecords.payload}->>'userId' = ${userId}`,
);

const asLink = (payload: Record<string, unknown>): UploadLink | null => {
  const { userId, clientId, grantId, searchIndexId } = payload;
  return [userId, clientId, grantId, searchIndexId].every((v) => typeof v === 'string') ? payload as UploadLink : null;
};

/** Looks at a link without using it */
export async function peekUploadLink(secret: string, userId: string): Promise<UploadLink | null> {
  if (!SECRET.test(secret)) return null;
  const [row] = await db.select({ payload: oauthRecords.payload }).from(oauthRecords).where(live(secret, userId)).limit(1);
  return row ? asLink(row.payload) : null;
}

/** Uses the link up: the link when this call is the one that used it, null for a link that is not live or for someone else */
export async function consumeUploadLink(secret: string, userId: string): Promise<UploadLink | null> {
  if (!SECRET.test(secret)) return null;
  const [row] = await db.update(oauthRecords).set({ consumedAt: new Date() }).where(live(secret, userId)).returning({ payload: oauthRecords.payload });
  return row ? asLink(row.payload) : null;
}
