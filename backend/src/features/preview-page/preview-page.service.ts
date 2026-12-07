// src/features/preview-page/preview-page.service.ts

/**
 * The hosted preview page of an experience (search or chat): turning it on and off, and finding
 * the experience a link belongs to. The link is a random token kept on the experience row;
 * the lookup compares it by the database's unique column, after checking its shape.
 *
 * Who may turn it on or off is decided by the admin routes (the experience's edit permission,
 * and Admin for a built-in one) and by the AI-app tools (the same); this is the shared rule
 * underneath: a built-in experience never gets a link.
 */

import 'server-only';

import { randomBytes } from 'node:crypto';

import { eq } from 'drizzle-orm';

import { BUILT_IN_MESSAGE, isPreviewExpired, isPreviewTokenShape, previewExpiryFrom } from './preview-link';

import { db } from '@/db/index';
import { aiExperiences } from '@/db/schema/ai-experience.schema';
import { searchExperiences } from '@/db/schema/search-experience.schema';
import { aiExperienceCache } from '@/features/ai-experience/ai-experience.cache';
import type { EmbedBrandingConfig } from '@/features/embed/build-snippet';
import { isAreaOn } from '@/features/feature-switches/feature-switches.service';
import * as searchCache from '@/features/search-experience/search-experience.cache';
import { createLogger } from '@/shared/logger/logger';
import { isUuidShape } from '@/shared/utils/uuid';

const logger = createLogger('preview-page');

export type PreviewKind = 'search' | 'chat';

/** The experience does not exist, or may not have a preview page; the message is for the person changing it */
export class PreviewRefusal extends Error {
  constructor(message: string, readonly code: 'NOT_FOUND' | 'BAD_REQUEST') {
    super(message);
  }
}

const NOT_FOUND = 'That experience was not found.';

export type PreviewLink = { token: string; expiresAt: Date };

type Subject = { id: string; name: string; isBuiltIn: boolean; accessToken: string };

async function subjectOf(kind: PreviewKind, id: string): Promise<Subject | null> {
  if (!isUuidShape(id)) return null;
  const table = kind === 'search' ? searchExperiences : aiExperiences;
  const [row] = await db
    .select({ id: table.id, name: table.name, isBuiltIn: table.isBuiltIn, accessToken: table.accessToken })
    .from(table)
    .where(eq(table.id, id))
    .limit(1);
  return row ?? null;
}

/**
 * Writes the link (or clears it with nulls), then drops the cached copies of the experience. The
 * preview page reads the database itself, so a cache that cannot be cleared only delays what the
 * admin screens show (until the copy expires): it is logged, and the change still stands.
 */
async function store(kind: PreviewKind, subject: Subject, userId: string, link: { previewToken: string; previewExpiresAt: Date } | { previewToken: null; previewExpiresAt: null }): Promise<void> {
  const values = { ...link, updatedBy: userId, updatedAt: new Date() };
  if (kind === 'search') await db.update(searchExperiences).set(values).where(eq(searchExperiences.id, subject.id));
  else await db.update(aiExperiences).set(values).where(eq(aiExperiences.id, subject.id));
  try {
    if (kind === 'search') await searchCache.invalidateExperience(subject.id, subject.accessToken);
    // Entries are keyed by token as well as id, so the whole cache goes (as every change to a chat experience does)
    else await aiExperienceCache.clear();
  } catch (error) {
    logger.error('Preview page: the experience cache could not be cleared after a change', error instanceof Error ? error : new Error(String(error)), { kind, experienceId: subject.id });
  }
}

/**
 * Turns the preview page on: a new random link every time (earlier links stop working), valid
 * for 30 days from now. Refused for a built-in experience.
 */
export async function turnPreviewOn(kind: PreviewKind, id: string, userId: string): Promise<PreviewLink> {
  const subject = await subjectOf(kind, id);
  if (!subject) throw new PreviewRefusal(NOT_FOUND, 'NOT_FOUND');
  if (subject.isBuiltIn) throw new PreviewRefusal(BUILT_IN_MESSAGE, 'BAD_REQUEST');
  const link = { token: randomBytes(32).toString('base64url'), expiresAt: previewExpiryFrom() };
  await store(kind, subject, userId, { previewToken: link.token, previewExpiresAt: link.expiresAt });
  // Never the token or address in the log
  logger.info('Preview page turned on', { kind, experienceId: id, userId });
  return link;
}

/** Turns the preview page off: the link stops working at once. Safe to repeat. */
export async function turnPreviewOff(kind: PreviewKind, id: string, userId: string): Promise<void> {
  const subject = await subjectOf(kind, id);
  if (!subject) throw new PreviewRefusal(NOT_FOUND, 'NOT_FOUND');
  await store(kind, subject, userId, { previewToken: null, previewExpiresAt: null });
  logger.info('Preview page turned off', { kind, experienceId: id, userId });
}

/** The link now in force (read from the database, not a cache), or null while the preview is off. It may have expired. */
export async function currentPreview(kind: PreviewKind, id: string): Promise<PreviewLink | null> {
  if (!isUuidShape(id)) return null;
  const table = kind === 'search' ? searchExperiences : aiExperiences;
  const [row] = await db.select({ token: table.previewToken, expiresAt: table.previewExpiresAt }).from(table).where(eq(table.id, id)).limit(1);
  return row?.token ? { token: row.token, expiresAt: row.expiresAt ?? new Date(0) } : null;
}

export type PreviewUnavailableReason = 'not-found' | 'expired' | 'inactive' | 'built-in' | 'area-off';

export type PreviewLookup =
  | { available: true; kind: PreviewKind; name: string; accessToken: string; embedConfig: EmbedBrandingConfig; expiresAt: Date }
  | { available: false; reason: PreviewUnavailableReason };

type Found = { kind: PreviewKind; name: string; accessToken: string; embedConfig: EmbedBrandingConfig; isActive: boolean; isBuiltIn: boolean; previewExpiresAt: Date | null };

async function findByToken(token: string): Promise<Found | null> {
  const [search] = await db
    .select({ name: searchExperiences.name, accessToken: searchExperiences.accessToken, isActive: searchExperiences.isActive, isBuiltIn: searchExperiences.isBuiltIn, previewExpiresAt: searchExperiences.previewExpiresAt })
    .from(searchExperiences)
    .where(eq(searchExperiences.previewToken, token))
    .limit(1);
  // Search experiences have no branding settings (their snippet is minimal)
  if (search) return { kind: 'search', embedConfig: {}, ...search };
  const [chat] = await db
    .select({ name: aiExperiences.name, accessToken: aiExperiences.accessToken, isActive: aiExperiences.isActive, isBuiltIn: aiExperiences.isBuiltIn, previewExpiresAt: aiExperiences.previewExpiresAt, accessConfig: aiExperiences.accessConfig })
    .from(aiExperiences)
    .where(eq(aiExperiences.previewToken, token))
    .limit(1);
  if (!chat) return null;
  const { accessConfig, ...rest } = chat;
  return { kind: 'chat', embedConfig: (accessConfig as { embedConfig?: EmbedBrandingConfig } | null)?.embedConfig ?? {}, ...rest };
}

/**
 * The experience a preview link belongs to, or why there is none. The database is read on every
 * request (never a cache), so turning the preview off takes effect at once.
 */
export async function lookupPreview(token: string): Promise<PreviewLookup> {
  if (!isPreviewTokenShape(token)) return { available: false, reason: 'not-found' };
  const found = await findByToken(token);
  if (!found) return { available: false, reason: 'not-found' };
  if (isPreviewExpired(found.previewExpiresAt)) return { available: false, reason: 'expired' };
  if (found.isBuiltIn) return { available: false, reason: 'built-in' };
  if (!found.isActive) return { available: false, reason: 'inactive' };
  if (!(await isAreaOn(found.kind === 'chat' ? 'chat' : 'search'))) return { available: false, reason: 'area-off' };
  return { available: true, kind: found.kind, name: found.name, accessToken: found.accessToken, embedConfig: found.embedConfig, expiresAt: found.previewExpiresAt! };
}
