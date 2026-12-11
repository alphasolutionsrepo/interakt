// src/features/prompt-templates/prompt-templates.integration.test.ts

/**
 * Prompt templates end to end: the real route handlers, the real permission gate, the real
 * service, repository and seeder on a real Postgres (PGlite, all migrations). Only the session
 * is stubbed.
 *
 * Covers who may do what (view-only and edit-only callers, Admin-only "make live"), what a save
 * checks, that the default changes atomically and a person's choice sticks across a restart
 * (the seeder), and the overrides' error answers.
 */

import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SYSTEM_DEFAULT_TEMPLATES, shippedDefaultFor } from './prompt-template.defaults';
import * as repo from './prompt-template.repository';
import { invalidateTemplateCache, resolveTemplate } from './prompt-template.resolver';
import { LIVE_CHANGED_MEANWHILE, rollbackSystemDefault, seedSystemDefaults } from './prompt-template.service';

import * as overrideStepRoute from '@/app/api/ai-experiences/[id]/prompt-overrides/[step]/route';
import * as overrideRoute from '@/app/api/ai-experiences/[id]/prompt-overrides/route';
import * as rollbackRoute from '@/app/api/prompt-templates/[id]/rollback/route';
import * as promptsRoute from '@/app/api/prompt-templates/route';
import { aiExperiences } from '@/db/schema/ai-experience.schema';
import { aiExperiencePromptOverrides, promptTemplates } from '@/db/schema/prompt-templates.schema';
import { roles } from '@/db/schema/roles.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { type LogLine } from '@/shared/test/log-recorder';

let testDb: AppTestDb;
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
let session: { user: { id: string } } | null = null;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
vi.mock('@/features/auth/auth.api.handlers', () => ({ auth: async () => session }));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(() => testDb.close());

let n = 0;
async function makeUser(roleId: string): Promise<string> {
  const [row] = await testDb.db.insert(user).values({ email: `p${++n}@x.test`, roleId, isActive: true, firstName: 'First' }).returning();
  return row.id;
}
async function makeRole(permissions: string[]): Promise<string> {
  const [row] = await testDb.db.insert(roles).values({ name: `Role ${++n}`, permissions }).returning();
  return row.id;
}
const as = (userId: string | null) => { session = userId ? { user: { id: userId } } : null; };

type Route = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(fn: unknown, method: string, url: string, body?: unknown, params: Record<string, string> = {}) {
  const req = new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const res = await (fn as Route)(req, { params: Promise.resolve(params) });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null };
}

const rows = (step: string) => testDb.db.select().from(promptTemplates).where(eq(promptTemplates.step, step as never)).orderBy(promptTemplates.version);
const defaultOf = async (step: string) => (await rows(step)).filter((r) => r.isSystemDefault);
const SHIPPED_STEPS = SYSTEM_DEFAULT_TEMPLATES.map((t) => t.step);

let admin: string;
let editor: string; // prompts:edit, not an Admin
let promptViewer: string; // prompts:view only
let expViewer: string; // ai-experiences:view only
let expEditor: string;
beforeAll(async () => {
  admin = await makeUser(ADMIN_ROLE_ID);
  editor = await makeUser(await makeRole(['prompts:edit']));
  promptViewer = await makeUser(await makeRole(['prompts:view']));
  expViewer = await makeUser(await makeRole(['ai-experiences:view']));
  expEditor = await makeUser(await makeRole(['ai-experiences:edit']));
});

beforeEach(async () => {
  // A fresh start each time: no rows, nothing cached, the shipped text unchanged
  await testDb.db.delete(aiExperiencePromptOverrides);
  await testDb.db.delete(promptTemplates);
  invalidateTemplateCache();
  logs.length = 0;
  as(null);
});

async function experience(): Promise<string> {
  const tag = `${++n}`;
  const [row] = await testDb.db.insert(aiExperiences).values({
    name: `Exp ${tag}`, slug: `exp-${tag}`, accessToken: randomUUID(), createdBy: admin,
    personaConfig: {}, sessionConfig: {}, accessConfig: {}, observabilityConfig: {},
  } as never).returning();
  return row.id;
}

const PLANNER = 'turn_planner';
/** The shipped planner text, with a changed line: valid for the step */
const plannerText = (extra = 'Extra line.') => `${shippedDefaultFor(PLANNER)!.content}\n${extra}`;

/** A version stored before the content checks existed: uses a variable the step does not have */
async function storeText(parent: typeof promptTemplates.$inferSelect, content: string) {
  const version = Math.max(...(await rows(PLANNER)).map((r) => r.version)) + 1;
  const [row] = await testDb.db.insert(promptTemplates).values({
    step: PLANNER, version, parentId: parent.id, content,
    metadata: parent.metadata, status: 'active', isSystemDefault: false,
  }).returning();
  return row;
}

/** The previous release's turn planner v1 text (from the first commit of the defaults file) */
const OLD_PLANNER_V1 = `You are a turn planner for an AI assistant.

## Your job
Analyze the user's message in the context of the conversation and decide
what actions to take using the available tools.

## Available tools
{{toolList}}

<!-- section:rules -->
## Rules
1. Select tool(s) from the available list. Use exact tool slugs.
2. Order actions logically — if action 2 needs results from action 1, mark dependsOnPrevious=true.
<!-- /section:rules -->

{{#if businessDomain}}
## Business domain
{{businessDomain}}
{{/if}}`;

async function storeBadVersion(parent: typeof promptTemplates.$inferSelect, status: 'active' | 'archived' = 'active') {
  const [bad] = await testDb.db.insert(promptTemplates).values({
    step: PLANNER, version: 2, parentId: parent.id, content: `${parent.content}\n{{notAVariable}}`,
    metadata: parent.metadata, status, isSystemDefault: false,
  }).returning();
  return bad;
}

describe('seeding', () => {
  it('seeds one default version 1 for every shipped step on first run', async () => {
    await seedSystemDefaults();
    for (const step of SHIPPED_STEPS) {
      const all = await rows(step);
      expect(all.map((r) => [r.version, r.isSystemDefault, r.createdBy, r.promotedBy])).toEqual([[1, true, null, null]]);
    }
  });

  it('changes nothing on a second run', async () => {
    await seedSystemDefaults();
    const before = await testDb.db.select().from(promptTemplates);
    await seedSystemDefaults();
    expect(await testDb.db.select().from(promptTemplates)).toEqual(before);
  });

  it('adds a promoted new version when the shipped text changed and nobody chose the default', async () => {
    await seedSystemDefaults();
    const shipped = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === PLANNER)!;
    const original = shipped.content;
    shipped.content = `${original}\nA new shipped line.`;
    try {
      await seedSystemDefaults();
      const all = await rows(PLANNER);
      expect(all.map((r) => [r.version, r.isSystemDefault])).toEqual([[1, false], [2, true]]);
      expect(all[1].content).toContain('A new shipped line.');
      expect(all[1].parentId).toBe(all[0].id);
      // Not a person's choice, so a later shipped change still upgrades it
      expect(all[1].promotedBy).toBeNull();
    } finally {
      shipped.content = original;
    }
  });

  it('refreshes the resolver cache at once when the seeder upgrades a default', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    expect((await resolveTemplate(PLANNER))?.content).toBe(v1.content); // primes the cache with the old default
    const shipped = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === PLANNER)!;
    const original = shipped.content;
    shipped.content = `${original}\nUpgraded shipped line.`;
    try {
      await seedSystemDefaults();
      expect((await resolveTemplate(PLANNER))?.content).toBe(shipped.content);
    } finally {
      shipped.content = original;
    }
  });

  it('keeps a default a person made live (a rollback to a seeded version) across a restart', async () => {
    await seedSystemDefaults();
    const shipped = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === PLANNER)!;
    const original = shipped.content;
    shipped.content = `${original}\nA new shipped line.`;
    try {
      await seedSystemDefaults();
      const [v1] = await rows(PLANNER);
      as(admin);
      expect((await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: v1.id }, { id: v1.id })).status).toBe(200);

      await seedSystemDefaults(); // the restart
      const all = await rows(PLANNER);
      expect(all.map((r) => [r.version, r.isSystemDefault])).toEqual([[1, true], [2, false]]);
      expect(all[0].promotedBy).toBe(admin);
      expect(all[0].promotedAt).toBeInstanceOf(Date);
    } finally {
      shipped.content = original;
    }
  });

  it('keeps a default a person wrote, and reports it', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const made = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText(), makeDefault: true });
    expect(made.status).toBe(201);

    const shipped = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === PLANNER)!;
    const original = shipped.content;
    shipped.content = `${original}\nA new shipped line.`;
    try {
      await seedSystemDefaults();
      const defaults = await defaultOf(PLANNER);
      expect(defaults.map((r) => r.id)).toEqual([made.body!.data.id]);
      // The new shipped text is saved beside it as v3, not live, ready to make live
      const all = await rows(PLANNER);
      expect(all.map((r) => [r.version, r.isSystemDefault])).toEqual([[1, false], [2, true], [3, false]]);
      expect(all[2]).toMatchObject({ content: shipped.content, createdBy: null, promotedBy: null, status: 'active' });
      // Once: later starts find it and add nothing
      await seedSystemDefaults();
      expect(await rows(PLANNER)).toHaveLength(3);
    } finally {
      shipped.content = original;
    }
  });

  it('adds nothing and warns about nothing on a restart when a person wrote their own default and the shipped text is unchanged', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText(), makeDefault: true });
    logs.length = 0;
    await seedSystemDefaults();
    expect(await rows(PLANNER)).toHaveLength(2);
    expect(logs.filter((l) => l.level === 'warn' && /shipped/i.test(l.message))).toEqual([]);
  });

  it('saves the newer shipped text once when app copies start together, and not again after an Admin archives it', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: v1.id }, { id: v1.id });
    const shipped = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === PLANNER)!;
    const original = shipped.content;
    shipped.content = `${original}
A new shipped line.`;
    try {
      // PGlite runs one transaction at a time, so this checks the "already saved" lookup. On
      // Postgres the lock on the step's default row makes a second copy wait, then find the row.
      await Promise.all([seedSystemDefaults(), seedSystemDefaults(), seedSystemDefaults()]);
      const all = await rows(PLANNER);
      expect(all.filter((r) => r.content === shipped.content)).toHaveLength(1);
      expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([v1.id]);

      const saved = all.find((r) => r.content === shipped.content)!;
      await testDb.db.update(promptTemplates).set({ status: 'archived' }).where(eq(promptTemplates.id, saved.id));
      await seedSystemDefaults();
      expect(await rows(PLANNER)).toHaveLength(all.length);
    } finally {
      shipped.content = original;
    }
  });

  it('corrects a changed label on an untouched default without making a version, and leaves a person\'s choice alone', async () => {
    await seedSystemDefaults();
    const direct = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === 'response_synthesis_direct')!;
    const planner = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === PLANNER)!;
    const labels = [direct.label, planner.label];
    // A person chose the planner's default (v1 promoted by hand); the direct step is untouched
    const [plannerV1] = await rows(PLANNER);
    as(admin);
    await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${plannerV1.id}/rollback`, { targetVersionId: plannerV1.id }, { id: plannerV1.id });
    direct.label = 'Renamed direct';
    planner.label = 'Renamed planner';
    try {
      await seedSystemDefaults();
      expect((await rows('response_synthesis_direct')).map((r) => [r.version, r.label])).toEqual([[1, 'Renamed direct']]);
      expect((await rows(PLANNER)).map((r) => [r.version, r.label])).toEqual([[1, labels[1]]]);
    } finally {
      direct.label = labels[0];
      planner.label = labels[1];
    }
  });

  it('works on the rows production already has: v1 for each step, and v2 for planner and param extraction', async () => {
    await seedSystemDefaults();
    for (const step of [PLANNER, 'param_extraction']) {
      const [v1] = await rows(step);
      await testDb.db.update(promptTemplates).set({ isSystemDefault: false }).where(eq(promptTemplates.id, v1.id));
      await testDb.db.insert(promptTemplates).values({ step: step as never, version: 2, parentId: v1.id, label: 'old v2', content: `${v1.content}\nold`, metadata: v1.metadata, status: 'active', isSystemDefault: true });
    }
    await seedSystemDefaults(); // the shipped text differs from the old v2: a v3 is added, promoted
    for (const step of [PLANNER, 'param_extraction']) {
      expect((await rows(step)).map((r) => [r.version, r.isSystemDefault])).toEqual([[1, false], [2, false], [3, true]]);
    }
    expect((await rows('response_synthesis')).map((r) => r.version)).toEqual([1]);
  });

  it('treats a duplicate from another app copy seeding at the same moment as already seeded', async () => {
    // This copy read "no default yet" (stale), but the other copy's rows are there
    await seedSystemDefaults();
    const spy = vi.spyOn(repo, 'getSystemDefault').mockResolvedValue(undefined);
    try {
      await expect(seedSystemDefaults()).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    for (const step of SHIPPED_STEPS) expect(await rows(step)).toHaveLength(1);
  });

  it('on first run, a failure other than a duplicate does not stop the other steps; it is reported at the end and nothing is half-made', async () => {
    const real = repo.insertFirstDefault;
    const spy = vi.spyOn(repo, 'insertFirstDefault').mockImplementation(async (input) => {
      if (input.step === PLANNER) throw new Error('connection lost');
      return real(input);
    });
    try {
      await expect(seedSystemDefaults()).rejects.toThrow(/turn_planner/);
    } finally {
      spy.mockRestore();
    }
    expect(await rows(PLANNER)).toEqual([]);
    for (const step of SHIPPED_STEPS.filter((s) => s !== PLANNER)) expect(await defaultOf(step)).toHaveLength(1);
    await seedSystemDefaults(); // the next start finishes the job
    expect(await defaultOf(PLANNER)).toHaveLength(1);
  });

  it('on an upgrade, a failure other than a duplicate does not stop the other steps either; one error names the failed step', async () => {
    await seedSystemDefaults();
    const [first, ...others] = SYSTEM_DEFAULT_TEMPLATES;
    const originals = SYSTEM_DEFAULT_TEMPLATES.map((t) => t.content);
    for (const t of SYSTEM_DEFAULT_TEMPLATES) t.content = `${t.content}\nA new shipped line.`;
    const real = repo.createNextVersion;
    const spy = vi.spyOn(repo, 'createNextVersion').mockImplementation(async (input, opts) => {
      if (input.step === first.step) throw new Error('connection lost');
      return real(input, opts);
    });
    try {
      await expect(seedSystemDefaults()).rejects.toThrow(new RegExp(first.step));
    } finally {
      spy.mockRestore();
      SYSTEM_DEFAULT_TEMPLATES.forEach((t, i) => { t.content = originals[i]; });
    }
    expect((await rows(first.step)).map((r) => r.version)).toEqual([1]);
    for (const t of others) expect((await rows(t.step)).map((r) => [r.version, r.isSystemDefault])).toEqual([[1, false], [2, true]]);
  });

  it('does not add a second upgrade when another app copy has already upgraded the step', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const shipped = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === PLANNER)!;
    const original = shipped.content;
    shipped.content = `${original}\nA new shipped line.`;
    try {
      await seedSystemDefaults(); // the first copy upgrades
      const spy = vi.spyOn(repo, 'getSystemDefault').mockImplementation(async (step) => (step === PLANNER ? v1 : undefined) as never);
      try {
        await seedSystemDefaults(); // the second copy still holds the old row from before
      } finally {
        spy.mockRestore();
      }
      expect((await rows(PLANNER)).map((r) => r.version)).toEqual([1, 2]);
      expect(await defaultOf(PLANNER)).toHaveLength(1);
    } finally {
      shipped.content = original;
    }
  });
});

describe('new versions', () => {
  it('are numbered after the highest version of the step, not after the parent', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const second = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText('Two.') });
    const third = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText('Three.') });
    expect([second.body!.data.version, third.body!.data.version]).toEqual([2, 3]);
  });

  it('ignore metadata sent by the caller and carry the parent\'s', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const res = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', {
      parentId: v1.id, content: plannerText(),
      metadata: { variables: [{ name: 'evil', description: 'x', source: 'pipeline_context' }], sections: [] },
    });
    expect(res.status).toBe(201);
    expect(res.body!.data.metadata).toEqual(v1.metadata);
  });

  it.each([
    ['text over 50,000 characters', () => `${plannerText()}${'x'.repeat(50_001)}`, /too long/],
    ['an {{#if}} that is never closed', () => `${plannerText()}\n{{#if businessDomain}}open`, /never closed/],
    ['a {{/if}} with nothing open', () => `${plannerText()}\n{{/if}}`, /no \{\{#if/],
    ['a variable the step does not have', () => `${plannerText()}\n{{notAVariable}}`, /notAVariable/],
    ['a variable of another step', () => `${plannerText()}\n{{resultData}}`, /resultData/],
    ['a step\'s required variable left out', () => shippedDefaultFor(PLANNER)!.content.replaceAll('{{toolList}}', ''), /must use: toolList/],
    ['placeholders the renderer would not fill', () => `${plannerText()}\n{{ toolList }}`, /not written as/],
  ])('are refused with a plain 400 for %s', async (_name, text, message) => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const res = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: text() });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(message);
    expect(await rows(PLANNER)).toHaveLength(1);
  });

  it('accept text of exactly 50,000 characters', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const base = shippedDefaultFor(PLANNER)!.content;
    const res = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: base + 'x'.repeat(50_000 - base.length) });
    expect(res.status).toBe(201);
  });

  it('refuse to save from an archived version with a plain 400', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const archived = await storeBadVersion(v1, 'archived');
    as(admin);
    const res = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: archived.id, content: plannerText() });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('not an active version');
    expect(await rows(PLANNER)).toHaveLength(2);
  });

  it('answer 404 for a parent that does not exist', async () => {
    as(admin);
    const res = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: '99999999-9999-4999-8999-999999999999', content: plannerText() });
    expect(res.status).toBe(404);
  });

  it('answer 409 (try again), not 500, when saves at the same moment still collide after the retries', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const spy = vi.spyOn(repo, 'createNextVersion').mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }));
    try {
      const res = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText() });
      expect(res.status).toBe(409);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('who may change prompts', () => {
  it('refuses a caller who can only view prompts: create and make live both answer 403', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(promptViewer);
    expect((await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText() })).status).toBe(403);
    expect((await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: v1.id }, { id: v1.id })).status).toBe(403);
    expect(await rows(PLANNER)).toHaveLength(1);
  });

  it('lets a non-Admin with prompts:edit save a version, but not make it live, by either route', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(editor);
    const saved = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText() });
    expect(saved.status).toBe(201);
    expect(saved.body!.data.isSystemDefault).toBe(false);

    const withFlag = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText('Other.'), makeDefault: true });
    expect(withFlag.status).toBe(403);
    expect(JSON.stringify(withFlag.body)).toContain('Only an Admin can make a prompt version live');

    const rolled = await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: saved.body!.data.id }, { id: v1.id });
    expect(rolled.status).toBe(403);
    // Nothing went live, and the refused save made no row
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([v1.id]);
    expect(await rows(PLANNER)).toHaveLength(2);
  });

  it('saves and makes live in one request for an Admin, recording who and when', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const res = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText(), makeDefault: true });
    expect(res.status).toBe(201);
    const defaults = await defaultOf(PLANNER);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]).toMatchObject({ id: res.body!.data.id, promotedBy: admin, createdBy: admin });
    expect(defaults[0].promotedAt).toBeInstanceOf(Date);
  });

  it('keeps the old default when the new one cannot be promoted: the clearing is undone with it', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const [extraction] = await rows('param_extraction');
    // A version of another step, and one that is archived: the old default was cleared first, then refused
    await expect(repo.setSystemDefault(extraction.id, PLANNER)).rejects.toThrow();
    await testDb.db.update(promptTemplates).set({ status: 'archived', isSystemDefault: false }).where(eq(promptTemplates.id, extraction.id));
    await expect(repo.setSystemDefault(extraction.id, 'param_extraction')).rejects.toThrow();
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([v1.id]);
  });

  it('makes a version live as an Admin, one default per step, and records who', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(editor);
    const v2 = (await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText() })).body!.data;
    as(admin);
    const res = await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: v2.id }, { id: v1.id });
    expect(res.status).toBe(200);
    const defaults = await defaultOf(PLANNER);
    expect(defaults.map((r) => r.id)).toEqual([v2.id]);
    expect(defaults[0].promotedBy).toBe(admin);
  });

  it('refreshes the resolver cache at once when a version is made live by the rollback route', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const v2 = (await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText('Cached change.') })).body!.data;
    expect((await resolveTemplate(PLANNER))?.content).toBe(v1.content); // primes the cache
    expect((await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: v2.id }, { id: v1.id })).status).toBe(200);
    expect((await resolveTemplate(PLANNER))?.content).toBe(v2.content);
  });

  it('refreshes the resolver cache at once when a version is saved and made live in one request', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    expect((await resolveTemplate(PLANNER))?.content).toBe(v1.content); // primes the cache
    const text = plannerText('Saved live.');
    expect((await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: text, makeDefault: true })).status).toBe(201);
    expect((await resolveTemplate(PLANNER))?.content).toBe(text);
  });

  it('logs a save once, and a make-live once, with who did it', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    logs.length = 0;
    const saved = (await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText('Logged save.') })).body!.data;
    const saveLines = logs.filter((l) => l.level === 'info');
    expect(saveLines).toHaveLength(1);
    expect(saveLines[0].context).toMatchObject({ id: saved.id, step: PLANNER, createdBy: admin, madeDefault: false });

    logs.length = 0;
    expect((await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: saved.id }, { id: v1.id })).status).toBe(200);
    const liveLines = logs.filter((l) => l.level === 'info' && !/cache invalidated/i.test(l.message));
    expect(liveLines).toHaveLength(1);
    expect(liveLines[0].context).toMatchObject({ step: PLANNER, newDefaultId: saved.id, promotedBy: admin });

    logs.length = 0;
    expect((await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText('Saved live.'), makeDefault: true })).status).toBe(201);
    expect(logs.filter((l) => l.level === 'info')).toHaveLength(1);
  });

  it('makes a stored version with an unknown variable live, with a warning', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const old = await storeBadVersion(v1);
    as(admin);
    const res = await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: old.id }, { id: v1.id });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain('notAVariable');
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([old.id]);
  });

  it('makes the previous release\'s shipped v1 live again', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const old = await storeText(v1, OLD_PLANNER_V1);
    as(admin);
    const res = await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: old.id }, { id: v1.id });
    expect(res.status).toBe(200);
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([old.id]);
  });

  it('refuses to make a stored version live when it misses a required variable, naming it', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const old = await storeText(v1, 'No tools here.');
    as(admin);
    const res = await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: old.id }, { id: v1.id });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('The prompt must use: toolList');
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([v1.id]);
  });

  it('refuses to make a stored version live when it has an unclosed {{#if}}', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const old = await storeText(v1, '{{toolList}}\n{{#if businessDomain}}open');
    as(admin);
    const res = await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: old.id }, { id: v1.id });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('{{#if');
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([v1.id]);
  });

  it('makes a stored version over the save length limit live (the limit is for saves)', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const old = await storeText(v1, `{{toolList}}\n${'x'.repeat(60_000)}`);
    as(admin);
    const res = await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: old.id }, { id: v1.id });
    expect(res.status).toBe(200);
  });

  it('answers 409 (try again), not 500, when making a version live collides with another change', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const v2 = (await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText() })).body!.data;
    const spy = vi.spyOn(repo, 'setSystemDefault').mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }));
    try {
      const res = await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: v2.id }, { id: v1.id });
      expect(res.status).toBe(409);
    } finally {
      spy.mockRestore();
    }
  });

  it('answers 400 for a target in another step', async () => {
    await seedSystemDefaults();
    const [planner] = await rows(PLANNER);
    const [extraction] = await rows('param_extraction');
    as(admin);
    const res = await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${planner.id}/rollback`, { targetVersionId: extraction.id }, { id: planner.id });
    expect(res.status).toBe(400);
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([planner.id]);
  });

  it('answers 400 for a target that is not active, and keeps the current default', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const v2 = (await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText() })).body!.data;
    await testDb.db.update(promptTemplates).set({ status: 'archived' }).where(eq(promptTemplates.id, v2.id));
    const res = await call(rollbackRoute.POST, 'POST', `/api/prompt-templates/${v1.id}/rollback`, { targetVersionId: v2.id }, { id: v1.id });
    expect(res.status).toBe(400);
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([v1.id]);
  });
});

describe('the database keeps one default and one number per step', () => {
  it('refuses a second default for a step and a repeated version number', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const insert = (version: number, isSystemDefault: boolean) =>
      testDb.db.insert(promptTemplates).values({ step: PLANNER, version, content: 'x', metadata: v1.metadata, status: 'active', isSystemDefault });
    await expect(insert(5, true)).rejects.toThrow();
    await expect(insert(1, false)).rejects.toThrow();
    await expect(insert(5, false)).resolves.toBeDefined();
  });
});

describe('making a version live only while the live one is the one the caller saw', () => {
  it('changes nothing and says why when another version went live, or when one is live where none was expected; goes ahead otherwise', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const v2 = await storeText(v1, plannerText('Second.'));
    const v3 = await storeText(v1, plannerText('Third.'));
    await expect(rollbackSystemDefault(v3.id, admin, { onlyIfLiveIs: v2.id })).rejects.toThrow(LIVE_CHANGED_MEANWHILE);
    await expect(rollbackSystemDefault(v3.id, admin, { onlyIfLiveIs: null })).rejects.toThrow(LIVE_CHANGED_MEANWHILE);
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([v1.id]);
    expect((await repo.getById(v3.id))!.promotedBy).toBeNull();

    await rollbackSystemDefault(v3.id, admin, { onlyIfLiveIs: v1.id });
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([v3.id]);
  });

  it('with no live version, goes ahead only when none was expected', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const v2 = await storeText(v1, plannerText('Second.'));
    await testDb.db.update(promptTemplates).set({ isSystemDefault: false }).where(eq(promptTemplates.step, PLANNER as never));
    await expect(rollbackSystemDefault(v2.id, admin, { onlyIfLiveIs: v1.id })).rejects.toThrow(LIVE_CHANGED_MEANWHILE);
    expect(await defaultOf(PLANNER)).toEqual([]);
    await rollbackSystemDefault(v2.id, admin, { onlyIfLiveIs: null });
    expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([v2.id]);
  });
});

describe('experience overrides', () => {
  it('lets a chat editor set and clear one; the second set updates the same row and keeps who first set it', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const v2 = (await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText() })).body!.data;
    const exp = await experience();
    const params = { id: exp };

    as(expEditor);
    expect((await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step: PLANNER, templateId: v1.id }, params)).status).toBe(200);
    as(admin);
    expect((await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step: PLANNER, templateId: v2.id }, params)).status).toBe(200);

    const stored = await testDb.db.select().from(aiExperiencePromptOverrides).where(eq(aiExperiencePromptOverrides.aiExperienceId, exp));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ templateId: v2.id, createdBy: expEditor, updatedBy: admin });

    expect((await call(overrideStepRoute.DELETE, 'DELETE', `/api/ai-experiences/${exp}/prompt-overrides/${PLANNER}`, undefined, { id: exp, step: PLANNER })).status).toBe(200);
    expect(await testDb.db.select().from(aiExperiencePromptOverrides).where(eq(aiExperiencePromptOverrides.aiExperienceId, exp))).toEqual([]);
  });

  it('refreshes the resolver cache at once when an override is set and when it is cleared', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const v2 = (await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText('Override only.') })).body!.data;
    const exp = await experience();
    expect((await resolveTemplate(PLANNER, exp))?.content).toBe(v1.content); // primes the cache

    expect((await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step: PLANNER, templateId: v2.id }, { id: exp })).status).toBe(200);
    expect((await resolveTemplate(PLANNER, exp))?.content).toBe(v2.content);

    expect((await call(overrideStepRoute.DELETE, 'DELETE', `/api/ai-experiences/${exp}/prompt-overrides/${PLANNER}`, undefined, { id: exp, step: PLANNER })).status).toBe(200);
    expect((await resolveTemplate(PLANNER, exp))?.content).toBe(v1.content);
  });

  it('refuses a caller who can only view chat experiences: set and clear both answer 403', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const exp = await experience();
    as(expViewer);
    expect((await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step: PLANNER, templateId: v1.id }, { id: exp })).status).toBe(403);
    expect((await call(overrideStepRoute.DELETE, 'DELETE', `/api/ai-experiences/${exp}/prompt-overrides/${PLANNER}`, undefined, { id: exp, step: PLANNER })).status).toBe(403);
    expect(await testDb.db.select().from(aiExperiencePromptOverrides)).toEqual([]);
  });

  it('answers 404 for an experience that does not exist, 400 for an id that is not a UUID, and 400 for a template of another step', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const [extraction] = await rows('param_extraction');
    const exp = await experience();
    as(admin);
    const ghost = '99999999-9999-4999-8999-999999999999';
    expect((await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${ghost}/prompt-overrides`, { step: PLANNER, templateId: v1.id }, { id: ghost })).status).toBe(404);
    expect((await call(overrideRoute.PUT, 'PUT', '/api/ai-experiences/nope/prompt-overrides', { step: PLANNER, templateId: v1.id }, { id: 'nope' })).status).toBe(400);
    expect((await call(overrideRoute.GET, 'GET', '/api/ai-experiences/nope/prompt-overrides', undefined, { id: 'nope' })).status).toBe(400);
    expect((await call(overrideStepRoute.DELETE, 'DELETE', `/api/ai-experiences/nope/prompt-overrides/${PLANNER}`, undefined, { id: 'nope', step: PLANNER })).status).toBe(400);
    expect((await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step: PLANNER, templateId: extraction.id }, { id: exp })).status).toBe(400);
    expect((await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step: PLANNER, templateId: ghost }, { id: exp })).status).toBe(404);
  });

  it('sets an override to a stored version with an unknown variable (with a warning), and to the previous release\'s v1', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const bad = await storeBadVersion(v1);
    const exp = await experience();
    as(admin);
    const put = (templateId: string) => call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step: PLANNER, templateId }, { id: exp });
    const withUnknown = await put(bad.id);
    expect(withUnknown.status).toBe(200);
    expect(JSON.stringify(withUnknown.body)).toContain('notAVariable');
    const old = await storeText(v1, OLD_PLANNER_V1);
    expect((await put(old.id)).status).toBe(200);
  });

  it('refuses an override to a stored version that would break the step, naming the problem, and to one that is not active', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const exp = await experience();
    as(admin);
    const put = (templateId: string) => call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step: PLANNER, templateId }, { id: exp });

    const missing = await put((await storeText(v1, 'No tools here.')).id);
    expect(missing.status).toBe(400);
    expect(JSON.stringify(missing.body)).toContain('The prompt must use: toolList');

    const unclosedRow = await storeText(v1, '{{toolList}}\n{{#if businessDomain}}open');
    const unclosed = await put(unclosedRow.id);
    expect(unclosed.status).toBe(400);
    expect(JSON.stringify(unclosed.body)).toContain('{{#if');

    await testDb.db.update(promptTemplates).set({ status: 'archived' }).where(eq(promptTemplates.id, unclosedRow.id));
    const archived = await put(unclosedRow.id);
    expect(archived.status).toBe(400);
    expect(JSON.stringify(archived.body)).toContain('not an active version of this step');

    expect(await testDb.db.select().from(aiExperiencePromptOverrides)).toEqual([]);
  });

  it('names what was not found: the experience for a missing experience, the template when it is deleted after being read', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    as(admin);
    const created = (await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: plannerText('Doomed.') })).body!.data;
    const exp = await experience();
    const ghost = '99999999-9999-4999-8999-999999999999';

    const noExperience = await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${ghost}/prompt-overrides`, { step: PLANNER, templateId: v1.id }, { id: ghost });
    expect(noExperience.status).toBe(404);
    expect(JSON.stringify(noExperience.body)).toContain('Experience not found');

    // Another Admin deletes the template between the service reading it and the write
    const realGetById = repo.getById;
    const spy = vi.spyOn(repo, 'getById').mockImplementationOnce(async (id: string) => {
      const row = await realGetById(id);
      await testDb.db.delete(promptTemplates).where(eq(promptTemplates.id, id));
      return row;
    });
    const noTemplate = await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step: PLANNER, templateId: created.id }, { id: exp });
    spy.mockRestore();
    expect(noTemplate.status).toBe(404);
    expect(JSON.stringify(noTemplate.body)).toContain('Template not found');
  });

  it('is what the step resolves to for that experience only (param extraction included)', async () => {
    await seedSystemDefaults();
    const [v1] = await rows('param_extraction');
    as(admin);
    const text = `${shippedDefaultFor('param_extraction')!.content}\nOverride line.`;
    const v2 = (await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: text })).body!.data;
    const [exp, other] = [await experience(), await experience()];
    await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step: 'param_extraction', templateId: v2.id }, { id: exp });

    expect((await resolveTemplate('param_extraction', exp))?.content).toBe(text);
    expect((await resolveTemplate('param_extraction', exp))?.source).toBe('override');
    expect((await resolveTemplate('param_extraction', other))?.content).toBe(v1.content);
    expect((await resolveTemplate('param_extraction'))?.source).toBe('system_default');
  });
});

describe('seeding does not need a flag on every call', () => {
  it('finds exactly one default per shipped step after seeding twice at once', async () => {
    await Promise.all([seedSystemDefaults(), seedSystemDefaults()]);
    for (const step of SHIPPED_STEPS) {
      expect(await defaultOf(step)).toHaveLength(1);
      expect((await rows(step)).length).toBeLessThanOrEqual(1);
    }
  });
});

describe('a default chosen before who-did-it was recorded', () => {
  it('is kept by the seeder when it carries only promoted_at (what the migration backfills for a rollback)', async () => {
    await seedSystemDefaults();
    const shipped = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === PLANNER)!;
    const original = shipped.content;
    try {
      shipped.content = `${original}\nShipped change one.`;
      await seedSystemDefaults(); // v2, promoted by the seeder: not a person's choice
      const [v1, v2] = await rows(PLANNER);
      expect(v2.isSystemDefault).toBe(true);
      expect(v2.promotedAt).toBeNull();

      // A rollback to v1 as the old code recorded it: no who, no when. The migration backfills promoted_at.
      await testDb.db.update(promptTemplates).set({ isSystemDefault: false }).where(eq(promptTemplates.id, v2.id));
      await testDb.db.update(promptTemplates).set({ isSystemDefault: true, promotedAt: new Date() }).where(eq(promptTemplates.id, v1.id));

      shipped.content = `${original}\nShipped change two.`;
      await seedSystemDefaults();
      expect((await defaultOf(PLANNER)).map((r) => r.id)).toEqual([v1.id]);
      // v1 stays live; the new shipped text is saved as v3, not live
      expect((await rows(PLANNER)).map((r) => [r.version, r.isSystemDefault, r.content])).toEqual([
        [1, true, expect.any(String)], [2, false, expect.any(String)], [3, false, shipped.content],
      ]);
    } finally {
      shipped.content = original;
    }
  });
});

describe('retryOnDuplicate (two writers saving at the same moment)', () => {
  const duplicate = () => Object.assign(new Error('duplicate key'), { code: '23505' });

  it('retries after a duplicate-key error and returns the second attempt', async () => {
    const write = vi.fn().mockRejectedValueOnce(duplicate()).mockResolvedValueOnce('saved');
    expect(await repo.retryOnDuplicate(write)).toBe('saved');
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('does not retry an error that is not a duplicate', async () => {
    const write = vi.fn().mockRejectedValue(new Error('connection lost'));
    await expect(repo.retryOnDuplicate(write)).rejects.toThrow('connection lost');
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('gives up after 3 attempts and surfaces the duplicate error', async () => {
    const write = vi.fn().mockRejectedValue(duplicate());
    await expect(repo.retryOnDuplicate(write)).rejects.toThrow('duplicate key');
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('gives two saves from the same parent at once two consecutive versions', async () => {
    await seedSystemDefaults();
    const [v1] = await rows(PLANNER);
    const make = (label: string) => repo.createNextVersion({ step: PLANNER, parentId: v1.id, label, content: plannerText(label), metadata: v1.metadata, status: 'active' });
    await Promise.all([make('a'), make('b')]);
    expect((await rows(PLANNER)).map((r) => r.version)).toEqual([1, 2, 3]);
  });
});

describe('the search steps (AI summary, query understanding)', () => {
  const SEARCH = ['search_summary', 'search_summary_request', 'query_interpretation', 'query_rewrite'] as const;

  it('are seeded as version 1 and the live default on first run', async () => {
    await seedSystemDefaults();
    for (const step of SEARCH) {
      const [only, ...rest] = await rows(step);
      expect(rest).toEqual([]);
      expect(only).toMatchObject({ version: 1, isSystemDefault: true, content: shippedDefaultFor(step)!.content });
    }
  });

  it('are added at an upgrade, without touching the steps that were already there', async () => {
    await seedSystemDefaults();
    const before = await testDb.db.select().from(promptTemplates).where(eq(promptTemplates.step, PLANNER));
    // An install from before these steps: the chat steps only
    for (const step of SEARCH) await testDb.db.delete(promptTemplates).where(eq(promptTemplates.step, step));
    invalidateTemplateCache();

    await seedSystemDefaults();
    for (const step of SEARCH) expect((await defaultOf(step)).map((r) => r.version)).toEqual([1]);
    expect(await testDb.db.select().from(promptTemplates).where(eq(promptTemplates.step, PLANNER))).toEqual(before);
  });

  it('can be saved by an editor and made live only by an Admin, like any step', async () => {
    await seedSystemDefaults();
    const [v1] = await rows('search_summary');
    const text = `${shippedDefaultFor('search_summary')!.content}\nAlways mention opening hours.`;
    as(editor);
    expect((await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: text, makeDefault: true })).status).toBe(403);
    const saved = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: text });
    expect(saved.status).toBe(201);

    as(admin);
    expect((await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: `${text} Second.`, makeDefault: true })).status).toBe(201);
    expect((await defaultOf('search_summary')).map((r) => r.version)).toEqual([3]);
  });

  it.each([
    ['search_summary', 'citingRules', /must use: citingRules/],
    ['search_summary', 'alwaysApplies', /must use: alwaysApplies/],
    ['search_summary_request', 'resultsText', /must use: resultsText/],
    ['search_summary_request', 'noAnswerRule', /must use: noAnswerRule/],
    ['query_interpretation', 'fieldList', /must use: fieldList/],
  ])('refuses a %s version that leaves out {{%s}}', async (step, variable, message) => {
    await seedSystemDefaults();
    const [v1] = await rows(step);
    as(admin);
    const res = await call(promptsRoute.POST, 'POST', '/api/prompt-templates', { parentId: v1.id, content: v1.content.replaceAll(`{{${variable}}}`, ''), makeDefault: true });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(message);
    expect(await rows(step)).toHaveLength(1);
  });

  it.each(SEARCH)('cannot be overridden for an experience (%s): set and clear both answer 400', async (step) => {
    await seedSystemDefaults();
    const [v1] = await rows(step);
    const exp = await experience();
    as(admin);
    expect((await call(overrideRoute.PUT, 'PUT', `/api/ai-experiences/${exp}/prompt-overrides`, { step, templateId: v1.id }, { id: exp })).status).toBe(400);
    expect((await call(overrideStepRoute.DELETE, 'DELETE', `/api/ai-experiences/${exp}/prompt-overrides/${step}`, undefined, { id: exp, step })).status).toBe(400);
    expect(await testDb.db.select().from(aiExperiencePromptOverrides)).toEqual([]);
  });

  it('are refused by the service too, were a caller to bypass the route check', async () => {
    await seedSystemDefaults();
    const [v1] = await rows('search_summary');
    const { setExperienceOverride } = await import('./prompt-template.service');
    await expect(setExperienceOverride(await experience(), 'search_summary', v1.id, admin)).rejects.toThrow(/cannot override/);
  });
});
