// src/features/mcp-oauth/prompt-tools.integration.test.ts

/**
 * list_prompts, get_prompt, compare_prompt_versions, save_prompt_version and
 * make_prompt_version_live on the real services and a real database (PGlite), with the analytics
 * database (a second PGlite) switched on and off. Roles are real permission sets: a viewer reads,
 * an editor saves, only an Admin makes a version live, and the two changing tools need write
 * access, through the real wrapper. No AI model is called.
 */

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerReadTool, registerSetupTool, type McpConnection } from './admin-mcp-tools';
import { PROMPT_READ_TOOLS, PROMPT_SETUP_TOOLS } from './prompt-tools';
import { READ_TOOLS, SETUP_TOOLS } from './setup-tools';
import { ToolRefusal, type ToolContext } from './tool-types';

import { aiUsageEvents } from '@/db/analytics-schema';
import { aiAppActivity } from '@/db/schema/ai-app-activity.schema';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { aiExperiencePromptOverrides, promptTemplates } from '@/db/schema/prompt-templates.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS, PROMPT_DEFAULT_REFUSAL, effectivePermissions, type Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import * as repo from '@/features/prompt-templates/prompt-template.repository';
import { invalidateTemplateCache } from '@/features/prompt-templates/prompt-template.resolver';
import { LIVE_CHANGED_MEANWHILE, rollbackSystemDefault, seedSystemDefaults } from '@/features/prompt-templates/prompt-template.service';
import { LINES_MOVED } from '@/features/prompt-templates/prompt-template.diff';
import { STEP_GROUPS, STEP_LABELS } from '@/features/prompt-templates/prompt-template.step-labels';
import { createAnalyticsTestDb, type AnalyticsTestDb } from '@/shared/test/analytics-test-db';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
let analyticsDb: AnalyticsTestDb;
const analytics = vi.hoisted(() => ({ configured: true }));
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return analytics.configured ? analyticsDb.db : undefined; } }));
const pairing = vi.hoisted(() => ({ paired: true }));
vi.mock('./pairing', async (original) => ({ ...((await original()) as object), isPaired: async () => pairing.paired, currentCode: async () => ({ code: '000000', secondsLeft: 60 }), codeInstructions: () => 'Enter the code.' }));
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger([]));

const ADMIN_ID = '00000000-0000-4000-8000-0000000000e1';
const EDITOR_ID = '00000000-0000-4000-8000-0000000000e2';
const admin: UserAccess = { userId: ADMIN_ID, roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
const role = (permissions: readonly Permission[], userId = EDITOR_ID): UserAccess => ({ userId, roleId: 'r1', roleName: 'Role', isAdmin: false, permissions: new Set(effectivePermissions([...permissions])) });
const viewer = role(['prompts:view']);
const editor = role(['prompts:edit']);
const nobody = role([]);

const all = [...SETUP_TOOLS, ...READ_TOOLS];
const ctx = (access: UserAccess): ToolContext => ({ access, clientId: 'app-1', grantId: 'g1' });
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read field by field
type Out = { data: Record<string, any>; summary?: string; outcome?: string; record?: false; target?: unknown };
const call = async (name: string, args: Record<string, unknown>, access: UserAccess = admin) => all.find((t) => t.name === name)!.run(args, ctx(access)) as Promise<Out>;

const STEP = 'search_summary';
const liveOf = async (step = STEP) => (await repo.getSystemDefault(step))!;
const versionsOf = async (step = STEP) => repo.listByStep(step);
/** The live text with one more line: still passes every content check */
const edited = async (line = 'Keep it to three sentences.') => `${(await liveOf()).content}\n${line}`;

beforeAll(async () => {
  testDb = await createAppTestDb();
  analyticsDb = await createAnalyticsTestDb();
  await testDb.db.insert(user).values({ id: ADMIN_ID, email: 'prompt-admin@x.test', roleId: ADMIN_ROLE_ID, isActive: true });
}, 60_000);
afterAll(async () => { await testDb.close(); await analyticsDb.close(); });
beforeEach(async () => {
  pairing.paired = true;
  analytics.configured = true;
  await analyticsDb.reset();
  await testDb.db.delete(aiAppActivity);
  await testDb.db.delete(aiExperiencePromptOverrides);
  await testDb.db.delete(promptTemplates);
  invalidateTemplateCache();
  await seedSystemDefaults();
});

describe('list_prompts', () => {
  it('lists every step under the Prompts page headings, with the live version and the number of versions', async () => {
    const out = await call('list_prompts', {}, viewer);
    expect(out.data.groups.map((g: { title: string }) => g.title)).toEqual(STEP_GROUPS.map((g) => g.title));
    expect(out.data.groups.flatMap((g: { steps: Array<{ step: string }> }) => g.steps.map((s) => s.step))).toEqual(STEP_GROUPS.flatMap((g) => g.steps));
    const live = await liveOf();
    const summary = out.data.groups[1].steps.find((s: { step: string }) => s.step === STEP);
    expect(summary).toMatchObject({ label: STEP_LABELS[STEP].label, description: STEP_LABELS[STEP].description, versions: 1 });
    expect(summary.live).toMatchObject({ id: live.id, version: 1, isLive: true, savedBy: 'shipped with Interakt' });
    expect(summary.live.savedAt).toBe(live.createdAt.toISOString());
    expect(JSON.stringify(out.data)).not.toContain(live.content.slice(0, 60));
  });

  it('counts a saved version, and tells who saved the live one only as you or someone else', async () => {
    await call('save_prompt_version', { step: STEP, content: await edited() }, editor);
    const row = (await versionsOf()).find((v) => v.version === 2)!;
    await rollbackSystemDefault(row.id, ADMIN_ID);
    const mine = (await call('list_prompts', {}, role(['prompts:view'], EDITOR_ID))).data.groups[1].steps.find((s: { step: string }) => s.step === STEP);
    const theirs = (await call('list_prompts', {}, viewer)).data.groups[1].steps.find((s: { step: string }) => s.step === STEP);
    expect(mine).toMatchObject({ versions: 2, live: { version: 2, savedBy: 'you' } });
    expect(mine.live.madeLiveAt).toBeDefined();
    expect(theirs.live.savedBy).toBe('you');
    const other = (await call('list_prompts', {}, role(['prompts:view'], '00000000-0000-4000-8000-0000000000e3'))).data.groups[1].steps.find((s: { step: string }) => s.step === STEP);
    expect(other.live.savedBy).toBe('someone else');
  });

  it('is refused to a role that cannot view prompts', async () => {
    await expect(call('list_prompts', {}, nobody)).rejects.toThrow(/does not hold prompts:view/);
  });
});

describe('get_prompt', () => {
  it('gives the live version of a step: its text, variables with the required ones marked, editable sections and history', async () => {
    const live = await liveOf();
    const out = await call('get_prompt', { step: STEP }, viewer);
    expect(out.data).toMatchObject({ step: STEP, stepLabel: STEP_LABELS[STEP].label, id: live.id, version: 1, isLive: true, content: live.content });
    const byName = Object.fromEntries(out.data.variables.map((v: { name: string }) => [v.name, v]));
    expect(byName.citingRules).toMatchObject({ required: true, placeholder: '{{citingRules}}' });
    expect(out.data.variables.some((v: { required: boolean }) => !v.required)).toBe(true);
    expect(out.data.variables.every((v: { description: string }) => v.description.length > 0)).toBe(true);
    expect(out.data.editableSections.length).toBeGreaterThan(0);
    expect(out.data.history.map((h: { version: number; isLive: boolean }) => [h.version, h.isLive])).toEqual([[1, true]]);
    expect(out.data.howToChange).toContain(live.id);
  });

  it('finds a version by id or by step and number, and lists the history with the live one marked', async () => {
    const saved = await call('save_prompt_version', { step: STEP, content: await edited(), label: 'Shorter' }, editor);
    const byId = await call('get_prompt', { templateId: saved.data.id }, viewer);
    expect(byId.data).toMatchObject({ version: 2, isLive: false, label: 'Shorter', savedBy: 'you' });
    expect(byId.data.content).toContain('Keep it to three sentences.');
    expect(byId.data.history.map((h: { version: number; isLive: boolean }) => [h.version, h.isLive])).toEqual([[2, false], [1, true]]);
    const byNumber = await call('get_prompt', { step: STEP, version: 1 }, viewer);
    expect(byNumber.data).toMatchObject({ version: 1, isLive: true });
    expect((await call('get_prompt', { step: STEP, version: '' }, viewer)).data.version).toBe(1);
  });

  it('refuses plainly: no id or step, an id that names nothing, a version that does not exist, a step with no live version', async () => {
    await expect(call('get_prompt', {}, viewer)).rejects.toThrow(/Say which prompt/);
    await expect(call('get_prompt', { templateId: '00000000-0000-4000-8000-000000000999' }, viewer)).rejects.toThrow(/prompt version was not found/);
    await expect(call('get_prompt', { templateId: 'not-an-id' }, viewer)).rejects.toThrow(/prompt version was not found/);
    await expect(call('get_prompt', { step: STEP, version: 9 }, viewer)).rejects.toThrow(/prompt version was not found/);
    await expect(call('get_prompt', { step: 'agentic_loop' }, viewer)).rejects.toThrow(/has no live version/);
  });

  it('is refused to a role that cannot view prompts', async () => {
    await expect(call('get_prompt', { step: STEP }, nobody)).rejects.toThrow(/does not hold prompts:view/);
  });
});

describe('compare_prompt_versions', () => {
  const useLive = async (o: { success?: boolean; source?: 'api' | 'admin_test'; timedOut?: boolean } = {}) => {
    const live = await liveOf();
    await analyticsDb.db.insert(aiUsageEvents).values({
      requestId: crypto.randomUUID(), timestamp: new Date(Date.now() - 3_600_000), operation: 'chat', providerId: crypto.randomUUID(), providerKey: 'ollama', modelKey: 'm',
      inputTokens: 100, outputTokens: 10, totalTokens: 110, durationMs: 1000, timeToFirstToken: 400, success: o.success ?? true, source: o.source ?? 'api',
      prompts: [{ step: STEP, templateId: live.id, version: live.version, source: 'system_default' }], requestMetadata: o.timedOut ? { timedOut: true } : null,
    });
    return live;
  };

  it('gives each version\'s results for the step, live first', async () => {
    const live = await useLive();
    await useLive();
    const out = await call('compare_prompt_versions', { step: STEP, days: 7 }, viewer);
    expect(out.data).toMatchObject({ step: STEP, days: 7, includesTests: false, analyticsAvailable: true });
    expect(out.data.versions).toEqual([expect.objectContaining({ templateId: live.id, version: 1, isLive: true, usedAs: 'live', calls: 2, medianTimeToFirstWordsMs: 400, p90TimeToFirstWordsMs: 400, avgInputTokens: 100, avgOutputTokens: 10, failureRate: 0 })]);
    expect(out.data.reading).toContain('Rates are 0 to 1');
    expect(out.data.explanation).toBeUndefined();
  });

  it('says, for the AI summary only, that summaries shown again or shared make no model call and are not counted', async () => {
    const note = 'a summary shown again for the same search, or shared with an identical request, makes no model call and is not counted';
    expect((await call('compare_prompt_versions', { step: STEP }, viewer)).data.reading).toContain(note);
    expect((await call('compare_prompt_versions', { step: 'search_summary_request' }, viewer)).data.reading).toContain(note);
    expect((await call('compare_prompt_versions', { step: 'query_rewrite' }, viewer)).data.reading).not.toContain(note);
  });

  it('gives calls stopped by a time limit apart from failures, and says what that rate means', async () => {
    await useLive();
    await useLive({ success: false });
    await useLive({ success: false, timedOut: true });
    await useLive({ success: false, timedOut: true });
    const out = await call('compare_prompt_versions', { step: STEP, days: 7 }, viewer);
    expect(out.data.versions).toEqual([expect.objectContaining({ calls: 4, failureRate: 0.25, timedOutRate: 0.5 })]);
    expect(out.data.reading).toContain('timedOutRate counts calls stopped by a time limit');
  });

  it('works from a version id, leaves tests out unless asked, and refuses a period that is not 7, 30 or 90', async () => {
    const live = await useLive({ source: 'admin_test' });
    expect((await call('compare_prompt_versions', { templateId: live.id }, viewer)).data).toMatchObject({ days: 30, versions: [expect.objectContaining({ calls: 0 })] });
    expect((await call('compare_prompt_versions', { templateId: live.id, includeTests: true }, viewer)).data).toMatchObject({ includesTests: true, versions: [expect.objectContaining({ calls: 1 })] });
    await expect(call('compare_prompt_versions', { step: STEP, days: 14 }, viewer)).rejects.toThrow(/7, 30 or 90/);
  });

  it('says plainly when this Interakt has no analytics database, and that this is not the same as no answers', async () => {
    analytics.configured = false;
    const out = await call('compare_prompt_versions', { step: STEP }, viewer);
    expect(out.data).toMatchObject({ analyticsAvailable: false, versions: [] });
    expect(out.data.explanation).toContain('no analytics database');
    expect(out.data.explanation).toContain('does not mean nobody used the prompt');
  });

  it('is refused to a role that cannot view prompts, and a version that is not found is said so', async () => {
    await expect(call('compare_prompt_versions', { step: STEP }, nobody)).rejects.toThrow(/does not hold prompts:view/);
    await expect(call('compare_prompt_versions', { templateId: '00000000-0000-4000-8000-000000000999' }, viewer)).rejects.toThrow(/was not found/);
  });
});

describe('save_prompt_version', () => {
  it('saves a new version of the live one, never live, and says an Admin makes it live', async () => {
    const live = await liveOf();
    const text = await edited();
    const out = await call('save_prompt_version', { step: STEP, content: text, label: 'Three sentences' }, editor);
    expect(out.data).toMatchObject({ saved: true, step: STEP, version: 2, isLive: false });
    expect(out.data.note).toContain('make_prompt_version_live');
    expect(out.data.note).toContain('not live');
    expect(out.summary).toBe(`Saved version 2 of the ${STEP_LABELS[STEP].label} prompt`);
    expect(JSON.stringify(out)).not.toContain('three sentences.');
    const row = (await repo.getById(out.data.id))!;
    expect(row).toMatchObject({ step: STEP, version: 2, label: 'Three sentences', content: text, parentId: live.id, createdBy: EDITOR_ID, isSystemDefault: false });
    expect((await liveOf()).id).toBe(live.id);
  });

  it('saves from a named version (parentId), and an Admin saving still does not make it live', async () => {
    const first = await call('save_prompt_version', { step: STEP, content: await edited() }, editor);
    const second = await call('save_prompt_version', { parentId: first.data.id, content: await edited('Another line.') }, admin);
    expect(second.data).toMatchObject({ version: 3, isLive: false });
    expect((await repo.getById(second.data.id))!.parentId).toBe(first.data.id);
    expect((await liveOf()).version).toBe(1);
  });

  it('refuses text the server\'s checks refuse, with their words, and saves nothing', async () => {
    const live = await liveOf();
    await expect(call('save_prompt_version', { step: STEP, content: live.content.replaceAll('{{citingRules}}', '') }, editor)).rejects.toThrow(/The prompt must use: citingRules/);
    await expect(call('save_prompt_version', { step: STEP, content: `${live.content}\n{{notAVariable}}` }, editor)).rejects.toThrow(/These variables do not exist for this step: notAVariable/);
    await expect(call('save_prompt_version', { step: STEP, content: `${live.content}\n{{two words}}` }, editor)).rejects.toThrow(/not written as \{\{name\}\}/);
    await expect(call('save_prompt_version', { step: STEP, content: live.content + 'x'.repeat(60_000) }, editor)).rejects.toThrow(/too long/);
    expect(await versionsOf()).toHaveLength(1);
  });

  it('refuses without a base or with one that is not found, and without the permission', async () => {
    await expect(call('save_prompt_version', { content: 'text' }, editor)).rejects.toThrow(/Say which prompt/);
    await expect(call('save_prompt_version', { parentId: '00000000-0000-4000-8000-000000000999', content: 'text' }, editor)).rejects.toThrow(/was not found/);
    await expect(call('save_prompt_version', { step: STEP, content: await edited() }, viewer)).rejects.toThrow(/does not hold prompts:edit/);
    await expect(call('save_prompt_version', { step: STEP, content: await edited() }, nobody)).rejects.toThrow(/does not hold prompts:edit/);
    expect(await versionsOf()).toHaveLength(1);
  });
});

describe('make_prompt_version_live', () => {
  const saveSecond = async (line = 'Keep it to three sentences.') => (await call('save_prompt_version', { step: STEP, content: await edited(line), label: 'Shorter' }, editor)).data.id as string;

  it('first shows the change and a confirm value and changes nothing, writes no change record', async () => {
    const live = await liveOf();
    const id = await saveSecond();
    const out = await call('make_prompt_version_live', { templateId: id });
    expect(out.data).toMatchObject({
      step: STEP, stepLabel: STEP_LABELS[STEP].label,
      liveNow: { id: live.id, version: 1 }, willBecomeLive: { id, version: 2, label: 'Shorter' },
      warnings: [], textChange: { linesAdded: 1, linesRemoved: 0, addedExamples: ['Keep it to three sentences.'] },
      expiresInMinutes: 10,
    });
    expect(out.data.confirm).toMatch(/^\d{3}-\d{3}$/);
    expect(out.data.nothingWasChanged).toContain('nothing was changed');
    expect(out.data.next).toContain('Do not ask the person to type anything');
    expect(out.record).toBe(false);
    expect((await liveOf()).id).toBe(live.id);
    expect((await repo.getById(id))!.promotedBy).toBeNull();
  });

  it('with the confirm value an Admin makes it live and it records who did', async () => {
    const live = await liveOf();
    const id = await saveSecond();
    const first = await call('make_prompt_version_live', { step: STEP, version: 2 });
    const done = await call('make_prompt_version_live', { step: STEP, version: 2, confirm: first.data.confirm });
    expect(done.data).toMatchObject({ madeLive: true, step: STEP, previousLive: { id: live.id, version: 1 }, nowLive: { id, version: 2 }, warnings: [] });
    expect(done.summary).toBe(`Made version 2 of the ${STEP_LABELS[STEP].label} prompt live (was version 1)`);
    const now = await liveOf();
    expect(now).toMatchObject({ id, version: 2, promotedBy: ADMIN_ID });
    expect(now.promotedAt).toBeInstanceOf(Date);
    expect((await repo.getById(live.id))!.isSystemDefault).toBe(false);
    expect((await call('get_prompt', { step: STEP }, viewer)).data.version).toBe(2);
  });

  it('works once: the same confirm value again, a wrong one, and one made for another version do nothing', async () => {
    const id = await saveSecond();
    const third = await saveSecond('A third line.');
    const first = await call('make_prompt_version_live', { templateId: id });
    await call('make_prompt_version_live', { templateId: id, confirm: first.data.confirm });
    // Live again, as it was before: only the used-up confirm value stops a repeat
    await rollbackSystemDefault((await versionsOf()).find((v) => v.version === 1)!.id, ADMIN_ID);
    await expect(call('make_prompt_version_live', { templateId: id, confirm: first.data.confirm })).rejects.toThrow(/no longer valid/);
    expect((await liveOf()).version).toBe(1);

    const again = await call('make_prompt_version_live', { templateId: third });
    await expect(call('make_prompt_version_live', { templateId: third, confirm: '123-456' })).rejects.toThrow(/no longer valid/);
    // The wrong try used the confirmation up
    await expect(call('make_prompt_version_live', { templateId: third, confirm: again.data.confirm })).rejects.toThrow(/no longer valid/);
    expect((await liveOf()).version).toBe(1);

    const forThird = await call('make_prompt_version_live', { templateId: third });
    await expect(call('make_prompt_version_live', { templateId: id, confirm: forThird.data.confirm })).rejects.toThrow(/no longer valid/);
    expect((await liveOf()).version).toBe(1);
  });

  it('changes nothing with a confirm value past its 10 minutes', async () => {
    const live = await liveOf();
    const id = await saveSecond();
    const first = await call('make_prompt_version_live', { templateId: id });
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRecords.kind, 'PromptLive'));
    await expect(call('make_prompt_version_live', { templateId: id, confirm: first.data.confirm })).rejects.toThrow(/no longer valid/);
    expect((await liveOf()).id).toBe(live.id);
  });

  it('makes the change once when the same confirm value arrives twice at the same moment', async () => {
    const id = await saveSecond();
    const first = await call('make_prompt_version_live', { templateId: id });
    const both = await Promise.allSettled([1, 2].map(() => call('make_prompt_version_live', { templateId: id, confirm: first.data.confirm })));
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(String((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/no longer valid/);
    expect((await liveOf()).id).toBe(id);
  });

  it('changes nothing when the live version changed after the first call', async () => {
    const id = await saveSecond();
    const third = await saveSecond('A third line.');
    const first = await call('make_prompt_version_live', { templateId: id });
    await rollbackSystemDefault(third, ADMIN_ID);
    await expect(call('make_prompt_version_live', { templateId: id, confirm: first.data.confirm })).rejects.toThrow(/no longer valid/);
    expect((await liveOf()).id).toBe(third);
  });

  it('changes nothing when another version is made live between its own check and the change', async () => {
    const live = await liveOf();
    const id = await saveSecond();
    const third = await saveSecond('A third line.');
    const first = await call('make_prompt_version_live', { templateId: id });
    // Another Admin makes the third version live just after this call read the live version
    const read = vi.spyOn(repo, 'getSystemDefault').mockImplementationOnce(async () => {
      await rollbackSystemDefault(third, ADMIN_ID);
      return live;
    });
    try {
      await expect(call('make_prompt_version_live', { templateId: id, confirm: first.data.confirm })).rejects.toThrow(LIVE_CHANGED_MEANWHILE);
      expect(read).toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
    expect((await liveOf()).id).toBe(third);
  });

  it('refuses in plain words when the version stopped being active between its check and the change', async () => {
    const live = await liveOf();
    const id = await saveSecond();
    const first = await call('make_prompt_version_live', { templateId: id });
    const read = vi.spyOn(repo, 'getSystemDefault').mockImplementationOnce(async () => {
      await testDb.db.update(promptTemplates).set({ status: 'archived' }).where(eq(promptTemplates.id, id));
      return live;
    });
    try {
      const refused = call('make_prompt_version_live', { templateId: id, confirm: first.data.confirm });
      await expect(refused).rejects.toBeInstanceOf(ToolRefusal);
      await expect(refused).rejects.toThrow(/Only an active version can be made the default/);
      expect(read).toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
    expect((await liveOf()).id).toBe(live.id);
  });

  it('says so when the new version only puts the same lines in another order', async () => {
    const live = await liveOf();
    const lines = live.content.split('\n');
    const [a, b] = lines.map((l, i) => [l, i] as const).filter(([l]) => l.trim() !== '' && !l.includes('{{')).slice(0, 2).map(([, i]) => i);
    [lines[a], lines[b]] = [lines[b], lines[a]];
    const moved = (await call('save_prompt_version', { step: STEP, content: lines.join('\n') }, editor)).data.id as string;
    const out = await call('make_prompt_version_live', { templateId: moved });
    expect(out.data.textChange).toMatchObject({ linesAdded: 0, linesRemoved: 0, otherChange: LINES_MOVED });
  });

  it('is refused to anyone but an Admin, naming who can, before and after a confirm value exists, and writes nothing', async () => {
    const id = await saveSecond();
    const first = await call('make_prompt_version_live', { templateId: id });
    await expect(call('make_prompt_version_live', { templateId: id }, editor)).rejects.toThrow(PROMPT_DEFAULT_REFUSAL);
    await expect(call('make_prompt_version_live', { templateId: id, confirm: first.data.confirm }, editor)).rejects.toThrow(PROMPT_DEFAULT_REFUSAL);
    await expect(call('make_prompt_version_live', { templateId: id }, viewer)).rejects.toThrow(/does not hold prompts:edit/);
    expect((await liveOf()).version).toBe(1);
    // The editor's try used the Admin's confirmation up (it is the connection's): the Admin is shown the change again
    await expect(call('make_prompt_version_live', { templateId: id, confirm: first.data.confirm })).rejects.toThrow(/no longer valid/);
  });

  it('shows the live check\'s warnings, and refuses a version that would break the step', async () => {
    const live = await liveOf();
    const withGhost = (await repo.createNextVersion({ step: STEP as never, parentId: live.id, label: 'Old', content: `${live.content}\n{{gone}}`, metadata: live.metadata, status: 'active', createdBy: EDITOR_ID }))!;
    const first = await call('make_prompt_version_live', { templateId: withGhost.id });
    expect(first.data.warnings).toEqual([expect.stringContaining('gone')]);
    const done = await call('make_prompt_version_live', { templateId: withGhost.id, confirm: first.data.confirm });
    expect(done.data.warnings).toEqual([expect.stringContaining('gone')]);

    const broken = (await repo.createNextVersion({ step: STEP as never, parentId: live.id, label: 'Broken', content: 'No variables at all', metadata: live.metadata, status: 'active', createdBy: EDITOR_ID }))!;
    await expect(call('make_prompt_version_live', { templateId: broken.id })).rejects.toThrow(/cannot be made live: The prompt must use/);
  });

  it('says so when the version is already live, and refuses one that is not active or not named', async () => {
    const live = await liveOf();
    const same = await call('make_prompt_version_live', { templateId: live.id });
    expect(same.data).toMatchObject({ alreadyLive: true });
    expect(same.data.confirm).toBeUndefined();
    const id = await saveSecond();
    await repo.updateStatus(id, 'archived');
    await expect(call('make_prompt_version_live', { templateId: id })).rejects.toThrow('Only an active version can be made live.');
    await expect(call('make_prompt_version_live', { step: STEP })).rejects.toThrow(/Say which version/);
    await expect(call('make_prompt_version_live', {})).rejects.toThrow(/Say which prompt/);
  });
});

describe('the changing tools need write access, through the real wrapper', () => {
  type Answer = { isError?: boolean; content: Array<{ text: string }> };
  const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
  const server = { registerTool: (name: string, config: unknown, handler: (a: Record<string, unknown>) => Promise<unknown>) => { handlers.set(name, handler); configs.set(name, config as { annotations: Record<string, unknown>; description: string }); } };
  const configs = new Map<string, { annotations: Record<string, unknown>; description: string }>();
  const connection = (access: UserAccess): McpConnection => ({ access, clientId: 'app-1', grantId: 'g1' });
  const through = async (name: string, args: Record<string, unknown>, access: UserAccess = admin) => {
    handlers.clear();
    const tool = all.find((t) => t.name === name)!;
    if ((SETUP_TOOLS as unknown[]).includes(tool)) registerSetupTool(server as never, connection(access), tool as never);
    else registerReadTool(server as never, connection(access), tool as never);
    return (await handlers.get(name)!(args)) as Answer;
  };
  const stored = async () => JSON.stringify(await testDb.db.select().from(promptTemplates));

  it('are listed with the other tools, and registered with hints that match what they do', async () => {
    expect(PROMPT_READ_TOOLS.map((t) => t.name)).toEqual(['list_prompts', 'get_prompt', 'compare_prompt_versions']);
    expect(PROMPT_SETUP_TOOLS.map((t) => t.name)).toEqual(['save_prompt_version', 'make_prompt_version_live']);
    for (const t of PROMPT_READ_TOOLS) { expect(READ_TOOLS).toContain(t); await through(t.name, {}); expect(configs.get(t.name)!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false }); }
    for (const t of PROMPT_SETUP_TOOLS) { expect(SETUP_TOOLS).toContain(t); await through(t.name, {}); expect(configs.get(t.name)!.annotations).toMatchObject({ readOnlyHint: false }); expect(configs.get(t.name)!.description).toContain('needs write access'); }
    await through('make_prompt_version_live', {});
    expect(configs.get('make_prompt_version_live')!.annotations).toMatchObject({ destructiveHint: true });
    await through('save_prompt_version', {});
    expect(configs.get('save_prompt_version')!.annotations).toMatchObject({ destructiveHint: false });
  });

  it('refuse a connection without write access, with the code instructions, change nothing and write the refusal to Activity', async () => {
    const id = (await call('save_prompt_version', { step: STEP, content: await edited() }, editor)).data.id as string;
    pairing.paired = false;
    const before = await stored();
    const save = await through('save_prompt_version', { step: STEP, content: await edited('Other.') }, editor);
    const live = await through('make_prompt_version_live', { templateId: id });
    for (const answer of [save, live]) {
      expect(answer.isError).toBe(true);
      expect(answer.content[0]!.text).toBe('Enter the code. Nothing was changed.');
    }
    expect(await stored()).toBe(before);
    expect((await testDb.db.select().from(aiAppActivity)).map((r) => [r.tool, r.outcome]).sort()).toEqual([['make_prompt_version_live', 'refused'], ['save_prompt_version', 'refused']]);
  });

  it('every changing tool of the server is refused on a connection without write access, and the read tools are not', async () => {
    pairing.paired = false;
    const before = await stored();
    for (const tool of SETUP_TOOLS) {
      const answer = await through(tool.name, {});
      expect(answer.isError, tool.name).toBe(true);
      expect(answer.content[0]!.text, tool.name).toContain('Nothing was changed.');
    }
    expect(await stored()).toBe(before);
    expect((await through('list_prompts', {}, viewer)).isError).toBeUndefined();
  });

  it('says once that nothing was changed when a confirm value is no longer valid', async () => {
    const saved = JSON.parse((await through('save_prompt_version', { step: STEP, content: await edited('Another line.') }, editor)).content[0]!.text);
    const answer = await through('make_prompt_version_live', { templateId: saved.id, confirm: '000-000' });
    expect(answer.isError).toBe(true);
    expect(answer.content[0]!.text).toMatch(/^That confirmation is no longer valid for this change .* Nothing was changed\.$/);
    expect(answer.content[0]!.text.match(/Nothing was changed/g)).toHaveLength(1);
  });

  it('records a save and a make-live with the step and version only, never the text, and the confirm step as a look', async () => {
    const saved = JSON.parse((await through('save_prompt_version', { step: STEP, content: await edited('A secret line.'), label: 'Secret label' }, editor)).content[0]!.text);
    const first = JSON.parse((await through('make_prompt_version_live', { templateId: saved.id })).content[0]!.text);
    expect((await testDb.db.select().from(aiAppActivity)).filter((r) => r.tool === 'make_prompt_version_live')).toEqual([]);
    await through('make_prompt_version_live', { templateId: saved.id, confirm: first.confirm });
    const rows = await testDb.db.select().from(aiAppActivity).where(eq(aiAppActivity.outcome, 'done'));
    expect(rows.map((r) => [r.tool, r.summary]).sort()).toEqual([
      ['make_prompt_version_live', `Made version 2 of the ${STEP_LABELS[STEP].label} prompt live (was version 1)`],
      ['save_prompt_version', `Saved version 2 of the ${STEP_LABELS[STEP].label} prompt`],
    ]);
    expect(JSON.stringify(rows)).not.toContain('secret');
    expect(rows.every((r) => (r.target as { type: string }).type === 'prompt')).toBe(true);
  });

  it('tells a refused save as a refusal with the server\'s words', async () => {
    const answer = await through('save_prompt_version', { step: STEP, content: 'No variables.' }, editor);
    expect(answer.isError).toBe(true);
    expect(answer.content[0]!.text).toMatch(/^The prompt must use: .* Nothing was changed\.$/);
    expect(await versionsOf()).toHaveLength(1);
  });
});
