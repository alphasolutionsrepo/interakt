// src/features/chat/summary-prompt-templates.integration.test.ts

/**
 * The AI summary's prompts are prompt templates. On a real Postgres (PGlite) with the real
 * resolver, seeder and service, and the real summary stream (only the model is a stub):
 *
 *  - an Admin making a new version of "AI summary" or "AI summary request" live changes the prompt
 *    of the next summary, and that summary is a new model call: an answer written by the old
 *    version is not reused;
 *  - with no change the same request is still reused (the control);
 *  - the span says which template version wrote the prompt.
 */

import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
vi.mock('@/shared/logger/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

const model = vi.hoisted(() => ({ sent: [] as Array<Array<{ role: string; content: string }>>, options: [] as Array<{ prompts?: unknown }> }));
vi.mock('@/features/ai-service/ai-service.service', () => ({
  async *streamChat(messages: Array<{ role: string; content: string }>, options: { prompts?: unknown }) {
    model.sent.push(messages);
    model.options.push(options);
    yield { content: 'Opening hours are 9 to 5 [1].' };
    yield { content: '', done: true, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } };
  },
}));

// The renderer fails on one marker only (it does not throw on any text a person can save today)
const RENDER_FAILS = 'BREAKS-THE-RENDER';
vi.mock('@/features/prompt-templates/prompt-template.renderer', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/features/prompt-templates/prompt-template.renderer')>();
  return {
    ...real,
    renderTemplate: (content: string, variables: Record<string, string | undefined>) => {
      if (content.includes('BREAKS-THE-RENDER')) throw new Error('bad template');
      return real.renderTemplate(content, variables);
    },
  };
});

const spans = vi.hoisted(() => ({ list: [] as Array<{ name: string; attributes: Record<string, unknown> }> }));
vi.mock('@/features/telemetry', async () => ({
  ATTR: (await import('@/features/telemetry/attribute-keys')).ATTR,
  flushTelemetry: vi.fn(),
  shouldLogContent: () => false,
  withSpan: (opts: { name: string; attributes?: Record<string, unknown> }, fn: (s: unknown) => Promise<unknown>) => {
    spans.list.push({ name: opts.name, attributes: opts.attributes ?? {} });
    return fn({ setAttribute: vi.fn() });
  },
}));

import { aiExperiencePromptOverrides, promptTemplates } from '@/db/schema/prompt-templates.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import { invalidateTemplateCache } from '@/features/prompt-templates/prompt-template.resolver';
import { createVersion, seedSystemDefaults } from '@/features/prompt-templates/prompt-template.service';
import * as repo from '@/features/prompt-templates/prompt-template.repository';
import { ATTR } from '@/features/telemetry/attribute-keys';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

import { prepareSummary } from './summary-stream';

let adminId: string;
beforeAll(async () => {
  testDb = await createAppTestDb();
  [{ id: adminId }] = await testDb.db.insert(user).values({ email: 'a@x.test', roleId: ADMIN_ROLE_ID, isActive: true }).returning();
}, 60_000);
afterAll(() => testDb.close());

beforeEach(async () => {
  await testDb.db.delete(aiExperiencePromptOverrides);
  await testDb.db.delete(promptTemplates);
  invalidateTemplateCache();
  await seedSystemDefaults();
  model.sent.length = 0;
  model.options.length = 0;
  spans.list.length = 0;
});

// A new experience each time: the stored answers of a summary are keyed on the experience
const experience = () => ({
  id: randomUUID(), slug: 'shop', indexes: [{ searchIndex: { displayName: 'Pages', name: 'pages' } }],
  aiConfig: { providerId: 'prov', modelId: 'model-a', summary: { enabled: true, maxTokens: 500, customInstructions: 'Be brief.' } },
}) as never;
const request = () => ({ query: 'opening hours', results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Library', body: 'Open 9 to 5' } }] }) as never;

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (let r = await reader.read(); !r.done; r = await reader.read()) text += decoder.decode(r.value);
  return text;
}
/** One whole summary: what the model was sent (null when none was: the answer was reused) */
async function summarize(exp: unknown) {
  const before = model.sent.length;
  const prepared = await prepareSummary(exp as never, request());
  await drain(prepared.stream());
  return { sent: model.sent.length > before ? model.sent.at(-1)! : null, needsNewCall: prepared.needsNewCall };
}

/** An Admin saves a changed version of a step and makes it live */
async function makeLive(step: 'search_summary' | 'search_summary_request', change: (text: string) => string) {
  const current = (await repo.getSystemDefault(step))!;
  return createVersion({ parentId: current.id, content: change(current.content), label: 'Admin edit', createdBy: adminId, makeDefault: true, isAdmin: true });
}

describe('an Admin making a new "AI summary" version live', () => {
  it('changes the prompt of the next summary, and does not reuse the answer the old version wrote', async () => {
    const exp = experience();
    const first = await summarize(exp);
    expect(first.sent![0].content).not.toContain('Always mention the opening hours.');

    // Control: no change, the same request is answered from the stored answer
    expect(await summarize(exp)).toMatchObject({ sent: null, needsNewCall: false });

    await makeLive('search_summary', (text) => `${text}\n\nAlways mention the opening hours.`);

    const next = await summarize(exp);
    expect(next.needsNewCall).toBe(true);
    expect(next.sent![0].content).toContain('Always mention the opening hours.');
    // The new version is stored, and reused in its turn
    expect(await summarize(exp)).toMatchObject({ sent: null });
  });

  it('keeps the same prompt as before while no version is made live', async () => {
    const { sent } = await summarize(experience());
    expect(sent![0].content).toContain('You are generating a summary of search results for the user.');
    expect(sent![0].content).toContain('<domain>\nYou are an assistant with access to: Pages\n</domain>');
    expect(sent![0].content).toContain('Be brief.');
    expect(sent![1].content).toMatch(/^Search query: "opening hours"\n\nShowing top 1 results:\n\n\[1\] Library\nBody: Open 9 to 5\n\nAnswer the search query/);
  });
});

describe('the fields the summary reads (summary.contextFields)', () => {
  const withFields = (contextFields?: string[]) => {
    const exp = experience() as unknown as { aiConfig: { summary: Record<string, unknown> } };
    if (contextFields) exp.aiConfig.summary.contextFields = contextFields;
    return exp;
  };
  const wide = () => ({ query: 'opening hours', results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Library', body: 'Open 9 to 5', skuList: 'SKU-1, SKU-2, SKU-3', updatedAt: '2025-03-19' } }] }) as never;
  const requestSent = async (exp: unknown) => {
    const prepared = await prepareSummary(exp as never, wide());
    await drain(prepared.stream());
    return model.sent.at(-1)![1].content;
  };

  it('reads only the named fields, and still has each result\'s title on its [n] line', async () => {
    const sent = await requestSent(withFields(['body']));
    expect(sent).toContain('[1] Library\nBody: Open 9 to 5');
    expect(sent).not.toContain('SKU-1');
    expect(sent).not.toContain('2025-03-19');
  });

  it('reads every field when none are named, or the list is empty (as before the setting)', async () => {
    for (const exp of [withFields(), withFields([])]) {
      const sent = await requestSent(exp);
      expect(sent).toContain('Body: Open 9 to 5');
      expect(sent).toContain('SKU-1, SKU-2, SKU-3');
      expect(sent).toContain('2025-03-19');
    }
  });

  it('skips a named field a result does not have', async () => {
    const sent = await requestSent(withFields(['body', 'notAField']));
    expect(sent).toContain('Body: Open 9 to 5');
    expect(sent).not.toContain('SKU-1');
  });

  it('reads a ticked dotted field whether the engine returns it flat or nested', async () => {
    const nested = { query: 'opening hours', results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Library', specs: { sku: 'SKU-9' }, skuList: 'SKU-1' } }] } as never;
    const flat = { query: 'opening hours', results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Library', 'specs.sku': 'SKU-9', skuList: 'SKU-1' } }] } as never;
    for (const req of [nested, flat]) {
      const prepared = await prepareSummary(withFields(['specs.sku']) as never, req);
      await drain(prepared.stream());
      const sent = model.sent.at(-1)![1].content;
      expect(sent).toContain('SKU-9');
      expect(sent).not.toContain('SKU-1');
    }
  });

  it('still names each result by the experience\'s title field when that field is not ticked', async () => {
    const exp = withFields(['body']) as unknown as Record<string, unknown>;
    exp.displayConfig = { displayFields: [{ fieldName: 'headline', role: 'title', order: 0 }] };
    const req = { query: 'opening hours', results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { headline: 'City Library', body: 'Open 9 to 5', skuList: 'SKU-1' } }] } as never;
    const prepared = await prepareSummary(exp as never, req);
    await drain(prepared.stream());
    expect(model.sent.at(-1)![1].content).toContain('[1] City Library\nBody: Open 9 to 5');
  });

  it('keeps the flat dotted keys under a ticked parent field', async () => {
    const flat = { query: 'opening hours', results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Library', 'specs.sku': 'SKU-9', skuList: 'SKU-1' } }] } as never;
    const prepared = await prepareSummary(withFields(['specs']) as never, flat);
    await drain(prepared.stream());
    expect(model.sent.at(-1)![1].content).toContain('SKU-9');
    expect(model.sent.at(-1)![1].content).not.toContain('SKU-1');
  });

  it('still writes a summary from the titles when a result has none of the ticked fields', async () => {
    const sent = await requestSent(withFields(['notAField']));
    expect(sent).toContain('[1] Library');
    expect(sent).not.toContain('Open 9 to 5');
  });

  it('gives a new answer, not the stored one, once the fields change', async () => {
    const exp = withFields();
    const first = await prepareSummary(exp as never, wide());
    await drain(first.stream());
    const again = await prepareSummary(exp as never, wide());
    expect(again.needsNewCall).toBe(false);
    await drain(again.stream());
    exp.aiConfig.summary.contextFields = ['body'];
    const changed = await prepareSummary(exp as never, wide());
    expect(changed.needsNewCall).toBe(true);
    await drain(changed.stream());
  });
});

describe('an Admin making a new "AI summary request" version live', () => {
  it('changes the request of the next summary and does not reuse the old answer', async () => {
    const exp = experience();
    await summarize(exp);
    expect(await summarize(exp)).toMatchObject({ sent: null });

    await makeLive('search_summary_request', (text) => `${text}\nUse a friendly voice.`);
    const next = await summarize(exp);
    expect(next.needsNewCall).toBe(true);
    expect(next.sent![1].content).toContain('Use a friendly voice.');
  });
});

describe('the summary span', () => {
  it('records which template versions wrote the prompt, shipped ones at first and a new live one after', async () => {
    const exp = experience();
    const [system, request1] = await Promise.all(['search_summary', 'search_summary_request'].map((s) => repo.getSystemDefault(s as never)));
    await summarize(exp);
    expect(spans.list.at(-1)!.attributes).toMatchObject({
      [ATTR.PROMPT_STEP]: 'search_summary', [ATTR.PROMPT_TEMPLATE_ID]: system!.id, [ATTR.PROMPT_TEMPLATE_VERSION]: 1, [ATTR.PROMPT_SOURCE]: 'system_default',
      [ATTR.PROMPT_REQUEST_TEMPLATE_ID]: request1!.id, [ATTR.PROMPT_REQUEST_TEMPLATE_VERSION]: 1, [ATTR.PROMPT_REQUEST_SOURCE]: 'system_default',
    });

    const v2 = await makeLive('search_summary', (text) => `${text}\nExtra.`);
    await summarize(exp);
    expect(spans.list.at(-1)!.attributes).toMatchObject({ [ATTR.PROMPT_TEMPLATE_ID]: v2.id, [ATTR.PROMPT_TEMPLATE_VERSION]: 2, [ATTR.PROMPT_REQUEST_TEMPLATE_VERSION]: 1 });
  });

  it('sends the shipped text when the live template fails to render, and says so', async () => {
    await makeLive('search_summary', (text) => `${text}\n${RENDER_FAILS}`);
    const prepared = await prepareSummary(experience(), request());
    await drain(prepared.stream());
    const sent = model.sent.at(-1)!;
    expect(sent[0].content).toContain('You are generating a summary of search results for the user.');
    expect(sent[0].content).not.toContain(RENDER_FAILS);
    expect(spans.list.at(-1)!.attributes).toMatchObject({ [ATTR.PROMPT_SOURCE]: 'inline_fallback', [ATTR.PROMPT_REQUEST_SOURCE]: 'system_default' });
  });

  it('says the shipped text was used when the database has no template', async () => {
    await testDb.db.delete(promptTemplates);
    invalidateTemplateCache();
    const { sent } = await summarize(experience());
    expect(sent![0].content).toContain('You are generating a summary of search results for the user.');
    expect(spans.list.at(-1)!.attributes).toMatchObject({ [ATTR.PROMPT_SOURCE]: 'inline_fallback', [ATTR.PROMPT_TEMPLATE_VERSION]: 0, [ATTR.PROMPT_REQUEST_SOURCE]: 'inline_fallback' });
  });
});

describe('the summary model call', () => {
  it('carries both template versions that wrote the prompt, to be stored on its usage row', async () => {
    const [system, requestTemplate] = await Promise.all(['search_summary', 'search_summary_request'].map((s) => repo.getSystemDefault(s as never)));
    await summarize(experience());
    expect(model.options.at(-1)?.prompts).toEqual([
      { step: 'search_summary', templateId: system!.id, version: 1, source: 'system_default' },
      { step: 'search_summary_request', templateId: requestTemplate!.id, version: 1, source: 'system_default' },
    ]);

    const v2 = await makeLive('search_summary_request', (text) => `${text}\nExtra.`);
    await summarize(experience());
    expect(model.options.at(-1)?.prompts).toEqual([
      { step: 'search_summary', templateId: system!.id, version: 1, source: 'system_default' },
      { step: 'search_summary_request', templateId: v2.id, version: 2, source: 'system_default' },
    ]);
  });

  it('says the shipped text was used when the database has no template', async () => {
    await testDb.db.delete(promptTemplates);
    invalidateTemplateCache();
    await summarize(experience());
    expect(model.options.at(-1)?.prompts).toEqual([
      { step: 'search_summary', templateId: null, version: null, source: 'inline_fallback' },
      { step: 'search_summary_request', templateId: null, version: null, source: 'inline_fallback' },
    ]);
  });
});
