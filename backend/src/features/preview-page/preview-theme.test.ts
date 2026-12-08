/**
 * The preview page's look comes from the appearance settings the experience already has, with
 * plain defaults, readable text on any color, and nothing unchecked reaching a style.
 */

import { describe, expect, it } from 'vitest';

import { previewTheme, readableOn } from './preview-theme';

describe('readableOn', () => {
  it('picks white on dark colors and near-black on light ones', () => {
    expect(readableOn('#123456')).toBe('#ffffff');
    expect(readableOn('#ffd400')).toBe('#0f172a');
    expect(readableOn('#ffffff')).toBe('#0f172a');
    expect(readableOn('#000000')).toBe('#ffffff');
  });
});

describe('previewTheme', () => {
  it('uses a plain light look when nothing is set (a search experience keeps no appearance settings)', () => {
    expect(previewTheme({})).toEqual({
      band: { background: '#0f172a', color: '#ffffff' }, page: { background: '#ffffff', color: '#0f172a' }, tint: null,
      panel: { backgroundColor: '#ffffff', color: '#0f172a' }, logoUrl: null, tagline: null,
    });
    expect(previewTheme()).toEqual(previewTheme({}));
  });

  it('colors the header band and a faint page wash from the primary color, with readable text', () => {
    const theme = previewTheme({ primaryColor: '#123456' });
    expect(theme.band).toEqual({ background: '#123456', color: '#ffffff' });
    expect(theme.tint).toContain('#123456');
    expect(previewTheme({ primaryColor: '#FFD400' }).band).toEqual({ background: '#ffd400', color: '#0f172a' });
  });

  it('follows the widget theme: dark only when the experience says dark; light, auto and unset are light', () => {
    expect(previewTheme({ widgetTheme: 'dark' }).page).toEqual({ background: '#0b1220', color: '#f1f5f9' });
    expect(previewTheme({ widgetTheme: 'light' }).page).toEqual({ background: '#ffffff', color: '#0f172a' });
    expect(previewTheme({ widgetTheme: 'auto' }).page).toEqual({ background: '#ffffff', color: '#0f172a' });
    expect(previewTheme({ widgetTheme: 'dark' }).panel).toEqual({ backgroundColor: '#111a2e', color: '#f1f5f9' });
    expect(previewTheme({ widgetTheme: 'dark' }).band).toEqual({ background: '#1e293b', color: '#f1f5f9' });
  });

  it('takes the logo and the welcome text, and the panel background', () => {
    const theme = previewTheme({ logoUrl: 'https://example.com/logo.png', welcomeDescription: ' Ask us anything ', backgroundColor: '#fafafa' });
    expect(theme.logoUrl).toBe('https://example.com/logo.png');
    expect(theme.tagline).toBe('Ask us anything');
    expect(theme.panel).toEqual({ backgroundColor: '#fafafa', color: '#0f172a' });
    expect(previewTheme({ widgetTheme: 'dark', backgroundColor: '#0b1220' }).panel).toEqual({ backgroundColor: '#0b1220', color: '#ffffff' });
    expect(previewTheme({ welcomeMessage: 'Hello' }).tagline).toBe('Hello');
  });

  it('drops anything that is not a plain hex color or an https address, so no stored value reaches a style or a src', () => {
    const theme = previewTheme({ primaryColor: 'red; background:url(x)', backgroundColor: 'url(javascript:1)', logoUrl: 'javascript:alert(1)' });
    expect(theme).toEqual({ ...previewTheme({}), logoUrl: null });
    expect(previewTheme({ logoUrl: 'not a url' }).logoUrl).toBeNull();
    // http would be mixed content on the https preview page
    expect(previewTheme({ logoUrl: 'http://example.com/logo.png' }).logoUrl).toBeNull();
  });
});
