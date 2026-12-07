'use client';

// src/shared/hooks/use-browser-origin.ts

import { useEffect, useState } from 'react';

/**
 * The address as this browser reaches Interakt (e.g. https://admin.example.com), for showing a
 * link. Empty on the server and until the page is in the browser, so the first render matches.
 */
export function useBrowserOrigin(): string {
  const [origin, setOrigin] = useState('');
  useEffect(() => setOrigin(window.location.origin), []);
  return origin;
}
