// src/features/feature-switches/stored-switches.ts

/**
 * How the switches are kept: one list in the installation settings. An area in the list is off
 * (the way every area has always been stored). An area that is off by default (areas.ts,
 * DEFAULT_OFF_AREAS) is off unless the list holds "on:<area>", so an installation that never
 * touched it has it off and nothing in an existing list changes meaning. Pure.
 */

import { AREA_IDS, DEFAULT_OFF_AREAS, isArea, type Area } from './areas';

const ON_PREFIX = 'on:';

/** The areas an Admin chose to have off, with the ones that are off by default and not switched on */
export function offFromStored(stored: readonly string[]): ReadonlySet<Area> {
  const off = new Set(stored.filter(isArea));
  for (const area of DEFAULT_OFF_AREAS) if (!stored.includes(ON_PREFIX + area)) off.add(area);
  return off;
}

/** The stored list after switching areas on (true) or off (false); areas not named keep their state. */
export function applyChanges(stored: readonly string[], changes: Partial<Record<Area, boolean>>): string[] {
  const next = new Set(stored);
  for (const [area, wanted] of Object.entries(changes) as Array<[Area, boolean]>) {
    if ((DEFAULT_OFF_AREAS as readonly string[]).includes(area)) {
      next.delete(area);
      if (wanted) next.add(ON_PREFIX + area);
      else next.delete(ON_PREFIX + area);
    } else if (wanted) next.delete(area);
    else next.add(area);
  }
  return [...AREA_IDS.filter((a) => next.has(a)), ...DEFAULT_OFF_AREAS.map((a) => ON_PREFIX + a).filter((m) => next.has(m))];
}
