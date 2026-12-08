// src/features/access/ui-actions.test.ts

/**
 * Every UI action asks for exactly what the server checks on the routes it calls, so a button
 * never shows to a role the server refuses, nor hides from one it allows. The server's rules
 * come from the route-permissions snapshot, which routes.access.test.ts keeps in step with
 * every route file.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Permission } from './permissions';
import { allowsAction, UI_ACTIONS } from './ui-actions';

const SNAPSHOT = join(__dirname, '__snapshots__', 'route-permissions.txt');

const rows = readFileSync(SNAPSHOT, 'utf8').split('\n').filter(Boolean).map((line) => {
  // The [area] at the end is the route's feature switch; it isn't part of the rule
  const [method, path, ...rest] = line.replace(/\s+\[[^\]]+\]$/, '').trim().split(/\s+/);
  const marks: string[] = rest.filter((w) => w === '+built-in' || w === '+admin-only');
  return {
    route: `${method} ${path}`,
    rule: rest.filter((w) => !marks.includes(w)).join(' '),
    builtIn: marks.includes('+built-in'),
    adminOnly: marks.includes('+admin-only'),
  };
});
/** "METHOD /api/path" -> the rule as the snapshot writes it */
const serverRules = new Map(rows.map((r) => [r.route, r.rule] as const));
/** Routes that need an Admin as well as the permission */
const adminOnlyRoutes = new Set(rows.filter((r) => r.adminOnly).map((r) => r.route));
/** Routes that also refuse a non-Admin's change to the built-in help */
const builtInRoutes = new Set(rows.filter((r) => r.builtIn).map((r) => r.route));

const asRule = (permission: Permission | readonly Permission[]) =>
  typeof permission === 'string' ? permission : `any of ${permission.join(' | ')}`;

describe('UI actions', () => {
  it.each(Object.entries(UI_ACTIONS))('%s needs what the server checks on each of its routes', (_id, action) => {
    const checkedIn = 'checkedIn' in action ? action.checkedIn : undefined;
    expect(action.routes.length > 0 || !!checkedIn, 'an action names its routes, or the file that checks it').toBe(true);
    if (checkedIn) {
      // A public route checks the permission in code: that file must ask for exactly it
      expect(readFileSync(join(__dirname, '..', '..', '..', checkedIn), 'utf8')).toContain(`'${asRule(action.permission)}'`);
    }
    for (const route of action.routes) {
      expect(serverRules.has(route), `${route} is not an API route`).toBe(true);
      expect(serverRules.get(route), route).toBe(asRule(action.permission));
    }
  });

  it.each(Object.entries(UI_ACTIONS))('%s is marked builtIn exactly when its routes refuse changes to the built-in help', (_id, action) => {
    const guarded = action.routes.map((r) => builtInRoutes.has(r));
    expect(new Set(guarded).size, 'all of its routes or none').toBeLessThanOrEqual(1);
    expect('builtIn' in action && action.builtIn === true).toBe(guarded[0] ?? false);
  });

  it.each(Object.entries(UI_ACTIONS))('%s is marked adminOnly exactly when its routes need an Admin', (_id, action) => {
    const guarded = action.routes.map((r) => adminOnlyRoutes.has(r));
    expect(new Set(guarded).size, 'all of its routes or none').toBeLessThanOrEqual(1);
    expect('adminOnly' in action && action.adminOnly === true).toBe(guarded[0] ?? false);
  });

  it('allows an action only with its permission', () => {
    const holding = (...held: Permission[]) => (p: Permission) => held.includes(p);
    expect(allowsAction(holding('ai-providers:manage'), 'ai-providers.add')).toBe(true);
    expect(allowsAction(holding('ai-providers:view'), 'ai-providers.add')).toBe(false);
    expect(allowsAction(holding('ai-providers:manage'), 'system-defaults.save')).toBe(false);
  });
});
