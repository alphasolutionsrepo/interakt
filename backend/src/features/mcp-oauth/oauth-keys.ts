// src/features/mcp-oauth/oauth-keys.ts

/**
 * The keys of the authorization server, with nothing new to set up:
 *  - the signing keys are made on first use and stored encrypted (Secrets Vault encryption,
 *    SECRETS_ENCRYPTION_KEY) in the database. Several instances starting together end with one
 *    key set: the first insert wins and the others read it.
 *  - the cookie keys are derived from AUTH_SECRET, newest first, so a key can be rotated later by
 *    adding the old secret to AUTH_SECRET_PREVIOUS.
 * Missing settings give an OAuthSetupError that says what to set, not a crash.
 */

import 'server-only';

import { createHmac, generateKeyPairSync, hkdfSync, randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import type { JWK } from 'oidc-provider';

import { db } from '@/db/index';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { decrypt, encrypt, encryptionKeyIsSet } from '@/features/secrets/secrets.encryption';
import { AppError } from '@/shared/errors/app-error';

const SIGNING_KEYS = { kind: 'SigningKeys', id: 'default' } as const;

export class OAuthSetupError extends AppError {
  constructor(message: string, hint: string) {
    super(message, { code: 'AI_APP_SIGN_IN_NOT_SET_UP', status: 500, hint, ourSide: true });
    this.name = 'OAuthSetupError';
  }
}

const authSecrets = (): string[] =>
  [process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET, ...(process.env.AUTH_SECRET_PREVIOUS ?? '').split(',')]
    .map((s) => s?.trim())
    .filter((s): s is string => !!s);

/** What stops sign-in for AI apps from working on this server, or null when it can work. */
export function oauthSetupProblem(): { message: string; hint: string } | null {
  if (!encryptionKeyIsSet()) {
    return {
      message: 'The server has no encryption key set, so the sign-in keys for AI apps can\'t be made or read.',
      hint: 'Set SECRETS_ENCRYPTION_KEY on the server to 64 hex characters (generate one with: openssl rand -hex 32), then restart.',
    };
  }
  if (authSecrets().length === 0) {
    return { message: 'The server has no AUTH_SECRET set, so sign-in for AI apps can\'t protect its cookies.', hint: 'Set AUTH_SECRET on the server (generate one with: openssl rand -base64 32), then restart.' };
  }
  return null;
}

export function assertOAuthSetUp(): void {
  const problem = oauthSetupProblem();
  if (problem) throw new OAuthSetupError(problem.message, problem.hint);
}

/** A key for one purpose, derived from a secret (HKDF-SHA256), so purposes never share a key */
export function deriveKey(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, 'interakt-ai-app-sign-in', purpose, 32));
}

/** The provider's cookie signing keys, newest first */
export function cookieKeys(): string[] {
  assertOAuthSetUp();
  return authSecrets().map((s) => deriveKey(s, 'oauth-cookies-v1').toString('base64url'));
}

/** A signature of `message` that only this server (with its AUTH_SECRET) can make, for tokens it hands out and checks later */
export function sign(purpose: string, message: string): string {
  assertOAuthSetUp();
  return createHmac('sha256', deriveKey(authSecrets()[0], purpose)).update(message).digest('base64url');
}

/** Every secret's signature of `message`, for checking a token made before a rotation */
export function acceptedSignatures(purpose: string, message: string): string[] {
  assertOAuthSetUp();
  return authSecrets().map((s) => createHmac('sha256', deriveKey(s, purpose)).update(message).digest('base64url'));
}

function newSigningKey(): JWK {
  const jwk = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
  return { ...jwk, use: 'sig', alg: 'RS256', kid: randomUUID() } as JWK;
}

async function readStoredKeys(): Promise<JWK[] | null> {
  const [row] = await db
    .select({ payload: oauthRecords.payload })
    .from(oauthRecords)
    .where(and(eq(oauthRecords.kind, SIGNING_KEYS.kind), eq(oauthRecords.id, SIGNING_KEYS.id)))
    .limit(1);
  if (!row) return null;
  return (JSON.parse(decrypt(String(row.payload.encrypted))) as { keys: JWK[] }).keys;
}

/** The signing keys; the first call anywhere makes and stores them, every later call reads them. */
export async function loadSigningKeys(): Promise<{ keys: JWK[] }> {
  assertOAuthSetUp();
  const existing = await readStoredKeys();
  if (existing) return { keys: existing };
  await db
    .insert(oauthRecords)
    .values({ ...SIGNING_KEYS, payload: { encrypted: encrypt(JSON.stringify({ keys: [newSigningKey()] })) } })
    .onConflictDoNothing();
  // Read back, not the one made here: another instance may have stored its own first
  const stored = await readStoredKeys();
  if (!stored) throw new OAuthSetupError('The sign-in keys for AI apps could not be stored.', 'Check that the database is reachable and up to date, then try again.');
  return { keys: stored };
}
