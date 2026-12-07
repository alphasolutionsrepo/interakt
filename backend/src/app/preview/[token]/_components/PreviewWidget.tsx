'use client';

import { useEffect } from 'react';

import { GLOBAL_NAME, type Widget } from '@/features/embed/build-snippet';

interface PreviewWidgetProps {
  widget: Widget;
  scriptUrl: string;
  config: Record<string, string>;
}

type WidgetGlobal = { init?: (config: Record<string, string>) => void };

/**
 * Loads the widget script and starts it in the empty container. The script is added after the
 * page has loaded (not written into the page's HTML), so the widget fills the container once
 * React is done with it and the two never disagree about what is inside.
 */
export function PreviewWidget({ widget, scriptUrl, config }: PreviewWidgetProps) {
  useEffect(() => {
    const container = document.getElementById(config.containerId);
    if (!container || container.dataset.started) return;

    const start = () => {
      const global = (window as unknown as Record<string, WidgetGlobal | undefined>)[GLOBAL_NAME[widget]];
      if (container.dataset.started || !global?.init) return;
      container.dataset.started = 'true';
      global.init(config);
    };

    if ((window as unknown as Record<string, unknown>)[GLOBAL_NAME[widget]]) return start();
    // A second run of this effect (React's development double run) waits for the script already added
    const added = document.querySelector<HTMLScriptElement>('script[data-interakt-preview-widget]');
    if (added) return added.addEventListener('load', start);
    const script = document.createElement('script');
    script.src = scriptUrl;
    script.dataset.interaktPreviewWidget = widget;
    script.addEventListener('load', start);
    document.body.appendChild(script);
  }, [widget, scriptUrl, config]);

  return <div id={config.containerId} />;
}
