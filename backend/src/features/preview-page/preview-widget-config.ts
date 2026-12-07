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
 * `origin` is the address this Interakt is reached at as the browser sees it; with none known
 * the script is loaded from the page's own address (a relative path), which is the same place.
 */
export function previewWidgetProps(input: { widget: Widget; accessToken: string; embedConfig: EmbedBrandingConfig; origin: string | null }): PreviewWidgetProps {
  const { widget, accessToken, embedConfig, origin } = input;
  const placed: EmbedBrandingConfig = widget === 'chat' ? { ...embedConfig, launcher: 'inline' } : { ...embedConfig, mode: 'inline' };
  return {
    widget,
    scriptUrl: `${origin ?? ''}${BUNDLE_PATH}`,
    config: buildInitConfig({ containerId: DEFAULT_CONTAINER_ID[widget], accessToken, embedConfig: placed }),
  };
}
