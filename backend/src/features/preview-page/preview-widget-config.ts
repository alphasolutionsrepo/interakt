// src/features/preview-page/preview-widget-config.ts

/**
 * What the preview page hands the widget: the same init() settings the embed snippet pastes
 * (the experience's branding, its access token), with the widget placed in the page itself
 * rather than as a floating bubble or a modal. Pure.
 */

import { BUNDLE_PATH, buildInitConfig, DEFAULT_CONTAINER_ID, type EmbedBrandingConfig, type Widget } from '@/features/embed/build-snippet';

export interface PreviewWidgetProps {
  widget: Widget;
  /** The widget script, from this Interakt's own address */
  scriptUrl: string;
  /** What init() is called with */
  config: Record<string, string>;
}

/**
 * The script is loaded from this same Interakt by a path (no host), so the page never takes an
 * address from the request's headers.
 */
export function previewWidgetProps(input: { widget: Widget; accessToken: string; embedConfig: EmbedBrandingConfig }): PreviewWidgetProps {
  const { widget, accessToken, embedConfig } = input;
  // The page is light unless the experience chose light or dark itself, so an 'auto' widget would turn dark
  // inside a light page on a computer set to dark: it follows the page instead
  const widgetTheme = embedConfig.widgetTheme === 'dark' || embedConfig.widgetTheme === 'light' ? embedConfig.widgetTheme : 'light';
  const placed: EmbedBrandingConfig = widget === 'chat' ? { ...embedConfig, widgetTheme, launcher: 'inline' } : { ...embedConfig, widgetTheme, mode: 'inline' };
  return {
    widget,
    scriptUrl: BUNDLE_PATH,
    config: buildInitConfig({ containerId: DEFAULT_CONTAINER_ID[widget], accessToken, embedConfig: placed }),
  };
}
