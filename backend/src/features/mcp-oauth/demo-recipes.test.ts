// src/features/mcp-oauth/demo-recipes.test.ts

/**
 * The demo recipes: every step names a tool that exists, each plan is offered only to a role and
 * a set of switched-on areas that can follow it (and the others are told why not), and a role that
 * can follow none is refused like any other tool.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { demoRecipesTool, RECIPES, renderRecipe, TOOLS_WITH_PREVIEW } from './demo-recipes';
import { READ_TOOLS, SETUP_TOOLS } from './setup-tools';

import { AccessDeniedError } from '@/features/access/access-policy';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS, effectivePermissions, type Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import { featureSwitchesStub } from '@/shared/test/feature-switches-stub';

vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);

const admin: UserAccess = { userId: 'u1', roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
const role = (permissions: readonly Permission[]): UserAccess => ({ userId: 'u1', roleId: 'r1', roleName: 'Role', isAdmin: false, permissions: new Set(effectivePermissions([...permissions])) });
type Answer = { recipes: Array<{ id: string; title: string; steps: Array<{ n: number; tool: string; do: string; ask?: string }> }>; unavailable: Array<{ title: string; why: string }> };
const answerFor = async (access: UserAccess) => (await demoRecipesTool.run({}, { access, clientId: 'app-1', grantId: 'g1' })).data as Answer;

beforeEach(() => featureSwitchesStub.reset());

describe('the recipes', () => {
  it('have unique ids, and every step names a tool that exists', () => {
    expect(new Set(RECIPES.map((r) => r.id)).size).toBe(RECIPES.length);
    const known = new Set([...SETUP_TOOLS, ...READ_TOOLS].map((t) => t.name).concat(['overview', 'request_write_access']));
    for (const recipe of RECIPES) {
      for (const step of recipe.steps) expect(known, `${recipe.id}: ${step.tool}`).toContain(step.tool);
    }
  });

  it('end with the clean-up, and every tool that makes something is told to pass the demo name', () => {
    for (const recipe of RECIPES) expect(recipe.steps.at(-1)!.tool).toBe('clean_up_demo');
    expect(RECIPES[0]!.steps[0]!.do).toMatch(/Pass the demo name as `demo`/);
    for (const recipe of RECIPES) {
      for (const step of recipe.steps.filter((st) => ['create_index', 'connect_external_index', 'create_search_experience'].includes(st.tool))) expect(step.do, `${recipe.id}: ${step.tool}`).toContain('the same `demo` name');
    }
    expect(demoRecipesTool.description).toMatch(/pass it as `demo` on every tool that makes something/);
  });
});

describe('the demo_recipes tool', () => {
  it('gives an Admin every plan, with numbered steps and where to ask', async () => {
    const answer = await answerFor(admin);
    expect(answer.recipes.map((r) => r.id)).toEqual(RECIPES.map((r) => r.id));
    expect(answer.unavailable).toEqual([]);
    expect(answer.recipes[0]!.steps.map((s) => s.n)).toEqual(RECIPES[0]!.steps.map((_, i) => i + 1));
    expect(answer.recipes[0]!.steps.find((s) => s.tool === 'try_experience')!.ask).toBeTruthy();
  });

  it('offers a plan to a role holding exactly what it needs, and tells a role short of one permission why not', async () => {
    for (const recipe of RECIPES) {
      expect((await answerFor(role(recipe.needs))).recipes.map((r) => r.id)).toContain(recipe.id);
      // Every permission of every plan but one of this plan's that another plan does not need
      const everything = RECIPES.flatMap((r) => r.needs);
      const own = recipe.needs.find((p) => RECIPES.some((r) => r !== recipe && !r.needs.includes(p)))!;
      const short = await answerFor(role(everything.filter((p) => p !== own)));
      expect(short.recipes.map((r) => r.id)).not.toContain(recipe.id);
      expect(short.unavailable.find((u) => u.title === recipe.title)!.why).toMatch(/^Your role does not hold /);
    }
  });

  it('tells a plan whose area is switched off as not available, with the switch\'s own words', async () => {
    featureSwitchesStub.off = new Set(['managed-indexes']);
    const answer = await answerFor(admin);
    expect(answer.recipes.map((r) => r.id)).toEqual(['search-on-external-index']);
    const why = 'Managed indexes are turned off. An admin can turn them on in Settings → Features.';
    expect(answer.unavailable).toEqual([{ title: 'Search over a JSON file', why }, { title: 'A chat assistant over your data', why }]);
  });

  it('refuses a role that can follow none of them, like any other tool', async () => {
    await expect(answerFor(role([]))).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(answerFor(role(['search-experiences:view']))).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it('is not a refusal when the role is fine and an area is off: the answer says why nothing is offered', async () => {
    featureSwitchesStub.off = new Set(['search', 'chat']);
    const answer = await answerFor(admin);
    expect(answer.recipes).toEqual([]);
    expect(answer.unavailable).toHaveLength(RECIPES.length);
  });
});

describe('renderRecipe', () => {
  it('writes the title, the summary and each step in order with where to ask', () => {
    const text = renderRecipe(RECIPES[1]!);
    expect(text).toContain(`# ${RECIPES[1]!.title}`);
    expect(text).toMatch(/1\. `overview`.*\n2\. `connect_external_index`.*Ask the person: Which engine/);
  });
});

describe('a step that makes something', () => {
  it('says to show a preview first for every tool that takes one, and only for those', () => {
    const takesPreview = SETUP_TOOLS.filter((t) => 'preview' in (t.inputSchema as unknown as { shape: Record<string, unknown> }).shape).map((t) => t.name).sort();
    expect([...TOOLS_WITH_PREVIEW].sort()).toEqual(takesPreview);
    for (const recipe of RECIPES) {
      const lines = renderRecipe(recipe).split('\n').filter((l) => /^\d+\. /.test(l));
      for (const [i, step] of recipe.steps.entries()) {
        expect(lines[i]!.includes('First call it with preview: true')).toBe(TOOLS_WITH_PREVIEW.includes(step.tool));
      }
    }
  });
});

describe('the demo_recipes answer', () => {
  it('carries the same "preview first" line on each step that makes something as the prompt does', async () => {
    const admin: UserAccess = { userId: 'u1', roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
    const out = await demoRecipesTool.run({}, { access: admin, clientId: 'app-1', grantId: 'g1' }) as { data: { recipes: Array<{ steps: Array<{ tool: string; first?: string }> }> } };
    expect(out.data.recipes.length).toBeGreaterThan(0);
    for (const recipe of out.data.recipes) {
      for (const step of recipe.steps) {
        expect(step.first).toBe(TOOLS_WITH_PREVIEW.includes(step.tool) ? 'First call it with preview: true, show the person what it would make and what they can change, and wait for their yes.' : undefined);
      }
    }
  });
});
