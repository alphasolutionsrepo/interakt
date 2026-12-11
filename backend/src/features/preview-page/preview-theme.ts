// src/features/preview-page/preview-theme.ts

/**
 * How the preview page looks, worked out from the appearance settings the experience already
 * has (a chat experience's embed settings: theme, colors, logo, welcome text). Nothing new is
 * stored. A search experience keeps no appearance settings, so it gets the plain defaults.
 * The page follows the same rule as the widget: light unless the experience's theme says dark
 * (an 'auto' or unset theme is light too), whatever the visitor's own system is set to.
 * Pure: every value is checked here, because the settings are stored JSON and end up in styles.
 */

import type { EmbedBrandingConfig } from '@/features/embed/build-snippet';

export type PreviewAppearance = EmbedBrandingConfig & { welcomeDescription?: string; welcomeMessage?: string };

export interface PreviewTheme {
  /** The header band color with the text color that reads on it (the experience's primary color, or a plain default) */
  band: { background: string; color: string };
  /** The page's own colors: dark only when the experience's theme is dark, light otherwise */
  page: { background: string; color: string };
  /** A faint wash of the primary color over the page, or null */
  tint: string | null;
  /** The widget's panel surround with the text color that reads on it (the experience's background color, or a plain default) */
  panel: { backgroundColor: string; color: string };
  /** An https address of the logo, or null (an http one would be mixed content on the https page) */
  logoUrl: string | null;
  /** The line under the name, or null */
  tagline: string | null;
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const LIGHT_PAGE = { background: '#ffffff', color: '#0f172a' };
const DARK_PAGE = { background: '#0b1220', color: '#f1f5f9' };
const LIGHT_BAND = { background: '#0f172a', color: '#ffffff' };
const DARK_BAND = { background: '#1e293b', color: '#f1f5f9' };
const LIGHT_PANEL = { backgroundColor: '#ffffff', color: '#0f172a' };
const DARK_PANEL = { backgroundColor: '#111a2e', color: '#f1f5f9' };

const hexOrNull = (value: unknown): string | null => (typeof value === 'string' && HEX.test(value) ? value.toLowerCase() : null);

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

/** White or near-black, whichever has the higher contrast on `background` */
export function readableOn(background: string): string {
  const l = luminance(background);
  const onWhite = 1.05 / (l + 0.05);
  const onDark = (l + 0.05) / (luminance('#0f172a') + 0.05);
  return onWhite >= onDark ? '#ffffff' : '#0f172a';
}

function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

const text = (value: unknown, max: number) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);

export function previewTheme(appearance: PreviewAppearance = {}): PreviewTheme {
  const primary = hexOrNull(appearance.primaryColor);
  const dark = appearance.widgetTheme === 'dark';
  const explicitBackground = hexOrNull(appearance.backgroundColor);
  return {
    band: primary ? { background: primary, color: readableOn(primary) } : dark ? DARK_BAND : LIGHT_BAND,
    page: dark ? DARK_PAGE : LIGHT_PAGE,
    tint: primary ? `color-mix(in srgb, ${primary} 7%, transparent)` : null,
    panel: explicitBackground ? { backgroundColor: explicitBackground, color: readableOn(explicitBackground) } : dark ? DARK_PANEL : LIGHT_PANEL,
    logoUrl: safeHttpsUrl(appearance.logoUrl),
    tagline: text(appearance.welcomeDescription, 500) ?? text(appearance.welcomeMessage, 500),
  };
}
