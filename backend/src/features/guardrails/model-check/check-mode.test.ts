import { describe, expect, it } from 'vitest';

import { activeRules, resolveCheckMode, ruleAllowedByMode } from './check-mode';

describe('check mode', () => {
  it('reads an absent or unknown mode as both', () => {
    expect(resolveCheckMode(undefined)).toBe('both');
    expect(resolveCheckMode({})).toBe('both');
    expect(resolveCheckMode({ checkMode: 'anything' })).toBe('both');
    expect(resolveCheckMode({ checkMode: 'model' })).toBe('model');
    expect(resolveCheckMode({ checkMode: 'deterministic' })).toBe('deterministic');
  });

  it('lets each kind of rule run only under its mode', () => {
    const model = { type: 'model_check' };
    const blocklist = { type: 'blocklist' };
    expect(ruleAllowedByMode(model, 'deterministic')).toBe(false);
    expect(ruleAllowedByMode(blocklist, 'deterministic')).toBe(true);
    expect(ruleAllowedByMode(model, 'model')).toBe(true);
    expect(ruleAllowedByMode(blocklist, 'model')).toBe(false);
    expect(ruleAllowedByMode(model, 'both')).toBe(true);
    expect(ruleAllowedByMode(blocklist, 'both')).toBe(true);
  });

  it('lists the enabled rules the mode allows', () => {
    const rules = [
      { type: 'blocklist', enabled: true },
      { type: 'model_check', enabled: true },
      { type: 'model_check', enabled: false },
      { type: 'regex_filter' },
    ];
    expect(activeRules({ checkMode: 'model', rules })).toEqual([{ type: 'model_check', enabled: true }]);
    expect(activeRules({ checkMode: 'deterministic', rules }).map((r) => r.type)).toEqual(['blocklist', 'regex_filter']);
    expect(activeRules({ rules })).toHaveLength(3);
    expect(activeRules(null)).toEqual([]);
  });
});
