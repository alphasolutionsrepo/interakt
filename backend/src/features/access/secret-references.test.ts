// src/features/access/secret-references.test.ts

import { describe, expect, it, vi } from 'vitest';

import { AccessDeniedError } from './access-policy';
import { assertMayUseSecretsAs, usesSecrets } from './secret-references';
import type { Permission } from './permissions';
import type { UserAccess } from './user-access';

// Which keys are marked for demo use: demo_key is, every other name is not
const demoUse = vi.hoisted(() => vi.fn(async (name: string) => ({ exists: true, usableForDemos: name === 'demo_key' })));
vi.mock('@/features/secrets/secrets.service', () => ({ secretDemoUse: demoUse }));
vi.mock('./route-guard', () => ({ checkAccess: vi.fn(), SIGNED_IN: 'signed-in' }));

describe('which configs use a vault secret', () => {
  it('finds every form the executors resolve', () => {
    expect(usesSecrets({ authentication: { type: 'header', key: 'X', valueRef: 'k' } })).toBe(true); // HTTP tool
    expect(usesSecrets({ authConfig: { type: 'bearer', secretRef: 'k' } })).toBe(true); // MCP connection
    expect(usesSecrets({ connection: { credentials: { secretRef: 'k' } } })).toBe(true); // external data source
    expect(usesSecrets({ executorConfig: { apiKeySecret: 'tavily_key' } })).toBe(true); // web search tool
    expect(usesSecrets({ headers: { Authorization: 'Bearer {{secret:prod_key}}' } })).toBe(true); // template
    expect(usesSecrets({ steps: [{ body: { token: 'x {{secret:a_b}} y' } }] })).toBe(true); // nested in arrays
    expect(usesSecrets({ auth: { secretName: 'k' } })).toBe(true); // the delete check's form
  });

  it('treats a config nested deeper than any real one as using a secret (the executors resolve any depth)', () => {
    let deep: unknown = { headers: { X: '{{secret:prod_key}}' } };
    for (let i = 0; i < 100; i++) deep = { a: deep };
    expect(usesSecrets(deep)).toBe(true);
    let deepPlain: unknown = 'plain';
    for (let i = 0; i < 100; i++) deepPlain = { a: deepPlain };
    expect(usesSecrets(deepPlain)).toBe(true); // fail closed
  });

  it('ignores configs without one, and empty references', () => {
    expect(usesSecrets({ baseUrl: 'https://x.test', authentication: { type: 'none' } })).toBe(false);
    expect(usesSecrets({ authConfig: { type: 'bearer', secretRef: '  ' } })).toBe(false);
    expect(usesSecrets({ note: 'mentions secretRef and {{secret:}} in text' })).toBe(false);
    expect(usesSecrets(null)).toBe(false);
  });
});

describe('who may attach which secrets', () => {
  const access = (...permissions: Permission[]): UserAccess => ({ userId: 'u', roleId: 'r', roleName: 'R', isAdmin: false, permissions: new Set(permissions) });
  const bare = (name: string) => ({ type: 'search_index_external', connection: { credentials: { secretRef: name } } });
  const unmarked = (name: string) => `The key "${name}" is not marked for demo use. Ask someone who manages secrets to mark it on the Secrets page.`;

  it('lets a role that manages secrets use any key, in any kind of config', async () => {
    for (const kind of ['data-source', 'tool', 'mcp-connection', 'ai-provider'] as const) {
      await expect(assertMayUseSecretsAs(access('secrets:manage'), kind, bare('other_key'))).resolves.toBeUndefined();
    }
  });

  it('lets secrets:use attach marked keys to a data source only, found by name in both forms the configs use', async () => {
    const use = access('secrets:use');
    await expect(assertMayUseSecretsAs(use, 'data-source', bare('demo_key'))).resolves.toBeUndefined();
    await expect(assertMayUseSecretsAs(use, 'data-source', { type: 'search_index_external', headers: { Authorization: 'Bearer {{secret:demo_key}}' } })).resolves.toBeUndefined();
    await expect(assertMayUseSecretsAs(use, 'data-source', bare('other_key'))).rejects.toThrow(unmarked('other_key'));
    await expect(assertMayUseSecretsAs(use, 'data-source', { type: 'search_index_external', a: '{{secret:other_key}}' })).rejects.toThrow(unmarked('other_key'));
    for (const kind of ['tool', 'mcp-connection', 'ai-provider'] as const) {
      await expect(assertMayUseSecretsAs(use, kind, bare('demo_key'))).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });

  it('checks the stored config too: one unmarked key among marked ones refuses', async () => {
    const use = access('secrets:use');
    await expect(assertMayUseSecretsAs(use, 'data-source', bare('other_key'), bare('demo_key'))).rejects.toThrow(unmarked('other_key'));
    await expect(assertMayUseSecretsAs(use, 'data-source', bare('demo_key'), bare('demo_key'))).resolves.toBeUndefined();
  });

  it('limits secrets:use to external indexes: another type of data source, or one whose type is unknown, needs secrets:manage', async () => {
    const use = access('secrets:use');
    await expect(assertMayUseSecretsAs(use, 'data-source', { type: 'database', config: { secretRef: 'demo_key' } })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(assertMayUseSecretsAs(use, 'data-source', { config: { secretRef: 'demo_key' } })).rejects.toBeInstanceOf(AccessDeniedError);
    // The stored type counts too: an update that sends no type is judged by the row it changes
    await expect(assertMayUseSecretsAs(use, 'data-source', { type: 'database', config: {} }, { config: { secretRef: 'demo_key' } })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(assertMayUseSecretsAs(use, 'data-source', bare('demo_key'), { config: { secretRef: 'demo_key' } })).resolves.toBeUndefined();
    await expect(assertMayUseSecretsAs(access('secrets:manage'), 'data-source', { type: 'database', config: { secretRef: 'other_key' } })).resolves.toBeUndefined();
  });

  it('refuses a config nested deeper than any real one, whatever the keys (fail closed)', async () => {
    let deep: unknown = bare('demo_key');
    for (let i = 0; i < 100; i++) deep = { a: deep };
    await expect(assertMayUseSecretsAs(access('secrets:use'), 'data-source', deep)).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it('refuses a role with neither permission, and asks nothing when the config uses no secret', async () => {
    await expect(assertMayUseSecretsAs(access('data-sources:edit'), 'data-source', bare('demo_key'))).rejects.toBeInstanceOf(AccessDeniedError);
    demoUse.mockClear();
    await expect(assertMayUseSecretsAs(access('data-sources:edit'), 'data-source', { url: 'https://x.test' })).resolves.toBeUndefined();
    expect(demoUse).not.toHaveBeenCalled();
  });
});
