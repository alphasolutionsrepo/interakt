// src/features/data-source/address-policy.test.ts

import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { addressPolicyFor, applyAddressPolicy } from './address-policy';

import type { Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';

const role = (...permissions: Permission[]): UserAccess => ({ userId: 'u1', roleId: 'r1', roleName: 'Role', isAdmin: false, permissions: new Set(permissions) });

const editor = role('data-sources:edit');
const demoBuilder = role('data-sources:edit', 'secrets:use');
const secretsManager = role('data-sources:edit', 'secrets:manage');

const noKey = { provider: 'elasticsearch', connection: { url: 'http://10.0.0.5:9200', indexName: 'shop', authType: 'none' } };
const keyed = { provider: 'elasticsearch', connection: { url: 'https://es.example.test', indexName: 'shop', authType: 'api_key', credentials: { secretRef: 'marked_key' } } };

describe('addressPolicyFor', () => {
  it('gives no limit to a source with no key saved by a role that is not limited to public addresses', () => {
    expect(addressPolicyFor(editor, noKey)).toBeUndefined();
  });

  it('limits a source that uses a key, and any source saved by a role limited to public addresses', () => {
    expect(addressPolicyFor(editor, keyed)).toBe('public-only');
    expect(addressPolicyFor(demoBuilder, noKey)).toBe('public-only');
  });

  it('keeps the limit a source already has when a role with no limit of its own edits it', () => {
    expect(addressPolicyFor(editor, noKey, { ...noKey, addressPolicy: 'public-only' })).toBe('public-only');
  });

  it('clears the limit when a role that manages secrets saves the source', () => {
    expect(addressPolicyFor(secretsManager, keyed, { ...keyed, addressPolicy: 'public-only' })).toBeUndefined();
  });
});

describe('applyAddressPolicy', () => {
  it('drops a policy the client sent and sets the one the save gives', () => {
    expect(applyAddressPolicy({ ...noKey, addressPolicy: 'public-only' }, editor)).toEqual(noKey);
    expect(applyAddressPolicy({ ...noKey, addressPolicy: undefined }, demoBuilder)).toEqual({ ...noKey, addressPolicy: 'public-only' });
  });

  it('keeps the stored limit on an edit that sends none', () => {
    expect(applyAddressPolicy(noKey, editor, { ...noKey, addressPolicy: 'public-only' })).toEqual({ ...noKey, addressPolicy: 'public-only' });
  });
});
