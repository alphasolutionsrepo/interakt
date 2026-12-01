// src/features/mcp-oauth/admin-mcp-auth.test.ts

import { OAuthErrorCode } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';

import { verifyAccessToken } from './admin-mcp-auth';

import { reported, type LogLine } from '@/shared/test/log-recorder';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
vi.mock('./oauth-provider', () => ({ getOAuthProvider: async () => ({ AccessToken: { find: async () => { throw new Error('database went away'); } } }) }));
vi.mock('@/features/access/access.service', () => ({ resolveAccess: async () => null }));

describe('verifyAccessToken', () => {
  it('logs a failure that is not a verdict on the token (the database) and answers it as server_error', async () => {
    await expect(verifyAccessToken('t')).rejects.toMatchObject({ code: OAuthErrorCode.ServerError });
    expect(reported(logs).map((l) => l.message)).toEqual(['Admin MCP: could not check a token']);
  });
});
