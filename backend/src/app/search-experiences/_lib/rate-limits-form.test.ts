// app/search-experiences/_lib/rate-limits-form.test.ts

import { describe, expect, it } from 'vitest';

import { RATE_LIMIT_FIELDS, rateLimitError, rateLimitsFromForm, rateLimitsToForm } from './rate-limits-form';

const empty = { searchPerMinute: '', summaryPerMinute: '', requestsPerDay: '' };

describe('the limits form', () => {
  it('shows a stored limit as its number, and an unset one empty', () => {
    expect(rateLimitsToForm({ searchPerMinute: 60, requestsPerDay: 2000 })).toEqual({ searchPerMinute: '60', summaryPerMinute: '', requestsPerDay: '2000' });
    expect(rateLimitsToForm(null)).toEqual(empty);
  });

  it('saves the three fields and keeps the AI-app limits it does not show', () => {
    const stored = { searchPerMinute: 60, mcpPerMinute: 20, mcpPerExperiencePerMinute: 100 };
    expect(rateLimitsFromForm({ searchPerMinute: '80', summaryPerMinute: '10', requestsPerDay: '1500' }, stored))
      .toEqual({ searchPerMinute: 80, summaryPerMinute: 10, requestsPerDay: 1500, mcpPerMinute: 20, mcpPerExperiencePerMinute: 100 });
  });

  it('takes a cleared field back to its default', () => {
    expect(rateLimitsFromForm({ ...empty, searchPerMinute: '60' }, { searchPerMinute: 60, requestsPerDay: 1500 })).toEqual({ searchPerMinute: 60 });
  });

  it('sends nothing when every limit is the default, and the default searches a minute when only another is set', () => {
    expect(rateLimitsFromForm(empty, null)).toBeNull();
    expect(rateLimitsFromForm({ ...empty, requestsPerDay: '300' }, null)).toEqual({ searchPerMinute: 60, requestsPerDay: 300 });
  });

  it('accepts a whole number in range or an empty field, and says what to enter otherwise', () => {
    expect(rateLimitError('requestsPerDay', '')).toBeNull();
    expect(rateLimitError('requestsPerDay', '5000')).toBeNull();
    for (const bad of ['0', '-1', '2.5', 'lots', '1000001']) {
      expect(rateLimitError('requestsPerDay', bad)).toBe('Enter a whole number from 1 to 1,000,000, or leave it empty for the default.');
    }
    expect(rateLimitError('searchPerMinute', '1001')).toBe('Enter a whole number from 1 to 1,000, or leave it empty for the default.');
  });

  it('lets a limit saved before this range save again unchanged, and checks it once it is changed', () => {
    const stored = rateLimitsToForm({ searchPerMinute: 60, requestsPerDay: 2_000_000 });
    expect(rateLimitError('requestsPerDay', stored.requestsPerDay, stored.requestsPerDay)).toBeNull();
    expect(rateLimitError('requestsPerDay', '3000000', stored.requestsPerDay)).toBe('Enter a whole number from 1 to 1,000,000, or leave it empty for the default.');
    expect(rateLimitsFromForm(stored, { searchPerMinute: 60, requestsPerDay: 2_000_000 })).toEqual({ searchPerMinute: 60, requestsPerDay: 2_000_000 });
  });

  it('names each default: 5,000 summaries a day, and summaries a minute no higher than searches a minute', () => {
    const def = (key: string, form = empty) => RATE_LIMIT_FIELDS.find((f) => f.key === key)!.defaultText(form);
    expect(def('requestsPerDay')).toBe('5,000');
    expect(def('searchPerMinute')).toBe('60');
    expect(def('summaryPerMinute')).toBe('30');
    expect(def('summaryPerMinute', { ...empty, searchPerMinute: '12' })).toBe('12');
  });
});
