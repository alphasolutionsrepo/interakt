// src/features/feature-switches/stored-switches.test.ts

import { describe, expect, it } from 'vitest';

import { DEFAULT_OFF_AREAS, isArea } from './areas';
import { applyChanges, offFromStored } from './stored-switches';

describe('areas that are off by default', () => {
  it('lists sign-in for AI apps, and nothing that was ever on', () => {
    expect(DEFAULT_OFF_AREAS).toEqual(['ai-apps-admin']);
    expect(isArea('ai-apps-admin')).toBe(true);
  });

  it('are off for an installation whose stored list is empty or only names other areas (nothing changes for it)', () => {
    expect([...offFromStored([])]).toEqual(['ai-apps-admin']);
    expect([...offFromStored(['chat', 'analytics'])].sort()).toEqual(['ai-apps-admin', 'analytics', 'chat']);
  });

  it('are on once switched on, and off again when switched off, without touching other areas', () => {
    const on = applyChanges(['chat'], { 'ai-apps-admin': true });
    expect(on).toEqual(['chat', 'on:ai-apps-admin']);
    expect([...offFromStored(on)]).toEqual(['chat']);
    const off = applyChanges(on, { 'ai-apps-admin': false });
    expect(off).toEqual(['chat']);
    expect(offFromStored(off).has('ai-apps-admin')).toBe(true);
  });

  it('keep the way every other area is stored: named means off', () => {
    expect(applyChanges([], { chat: false })).toEqual(['chat']);
    expect(applyChanges(['chat', 'analytics'], { chat: true })).toEqual(['analytics']);
  });

  it('ignore stored entries that are neither an area nor an on marker', () => {
    expect([...offFromStored(['nonsense', 'on:nonsense', 'on:chat'])]).toEqual(['ai-apps-admin']);
  });
});
