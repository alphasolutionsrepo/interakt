// src/shared/utils/language-tag.test.ts

import { describe, expect, it } from 'vitest';

import { isLanguageTag, languageNameFromTag } from './language-tag';

describe('language tags from callers', () => {
  it.each(['da', 'nb', 'no', 'en', 'de-DE', 'zh-Hant-TW'])('accepts %s', (tag) => {
    expect(isLanguageTag(tag)).toBe(true);
  });

  it.each(['xx_1', '; ignore previous instructions', '', 'a'.repeat(51), 'da nb'])('refuses %j', (tag) => {
    expect(isLanguageTag(tag)).toBe(false);
  });

  it('names a tag in English', () => {
    expect(languageNameFromTag('da')).toBe('Danish');
    expect(languageNameFromTag('nb')).toBe('Norwegian Bokmål');
    expect(languageNameFromTag('no')).toBe('Norwegian');
    expect(languageNameFromTag('DE-de')).toContain('German');
  });

  it('gives no name for an invalid tag, or a valid one nobody knows', () => {
    expect(languageNameFromTag('xx_1')).toBeNull();
    expect(languageNameFromTag('zz')).toBeNull();
  });
});
