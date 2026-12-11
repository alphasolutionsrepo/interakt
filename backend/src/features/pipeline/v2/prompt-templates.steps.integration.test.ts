// src/features/pipeline/v2/prompt-templates.steps.integration.test.ts

/**
 * The prompt each chat step sends, on a real Postgres (PGlite) with the real resolver and seeder:
 *
 *  - drift: the shipped default text is the one source. A step with no template in the database
 *    sends exactly what a step with the seeded default sends (no second copy to fall behind);
 *  - overrides: an experience's override reaches every step, param extraction included, and only
 *    that experience;
 *  - the trace: which template (id, version, source) answered is put on the span;
 *  - failures: a lookup that fails is a logged warning, and the shipped text is used.
 */

import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ParamExtractionStep } from './action-steps/param-extraction.step';
import { extractParameters, _buildSystemPrompt as extractionPrompt } from './param-extraction';
import { synthesizeLightweightResponse, synthesizeResponse } from './response-synthesis';
import { _buildSystemPrompt as plannerPrompt, planTurn } from './turn-planner';
import type { ActionResult, ParamExtractionInput, SynthesisInput, TurnPlannerInput } from './v2.types';

import { aiExperiences } from '@/db/schema/ai-experience.schema';
import { aiExperiencePromptOverrides, promptTemplates } from '@/db/schema/prompt-templates.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import { renderTemplate } from '@/features/prompt-templates/prompt-template.renderer';
import { invalidateTemplateCache } from '@/features/prompt-templates/prompt-template.resolver';
import { seedSystemDefaults, createVersion, setExperienceOverride } from '@/features/prompt-templates/prompt-template.service';
import type { PromptTemplateStep } from '@/features/prompt-templates/prompt-template.types';
import { ATTR } from '@/features/telemetry/attribute-keys';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

const warn = vi.hoisted(() => vi.fn());
const error = vi.hoisted(() => vi.fn());
vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn, error }),
}));
vi.mock('@/features/prompt-templates/prompt-template.renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/prompt-templates/prompt-template.renderer')>();
  return { ...actual, renderTemplate: vi.fn(actual.renderTemplate) };
});
const spanAttributes = vi.hoisted(() => vi.fn());
vi.mock('@/features/telemetry/tracing-utils', () => ({ addSpanAttributes: spanAttributes }));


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
  warn.mockClear();
  spanAttributes.mockClear();
});

// ---------------------------------------------------------------------------
// One runner per step: the system prompt it sends for an experience
// ---------------------------------------------------------------------------

const tools = [
  { slug: 'product-search', name: 'Product Search', description: 'Search for products', operation: 'search', executorType: 'data_source' },
  { slug: 'product-lookup', name: 'Product Lookup', description: 'Look up a product by ID', operation: 'lookup', executorType: 'data_source' },
] as TurnPlannerInput['availableTools'];

const plannerInput = (experienceId: string): TurnPlannerInput => ({
  userMessage: 'red shoes', experienceId, conversationHistory: [], conversationSummary: null, turnLog: [], sessionFacts: {},
  resultMemoryIndex: [], episodicMemories: [], availableTools: tools, personaInstructions: 'You are a shop assistant.',
  businessDomain: 'E-commerce', dataContext: '## The data you can query\n- brand: text',
} as TurnPlannerInput);

const extractionInput = (experienceId: string): ParamExtractionInput => ({
  experienceId,
  userMessage: 'red shoes',
  action: { toolSlug: 'product-search', intent: 'Find red shoes', hints: {}, dependsOnPrevious: false },
  toolInputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Search text' } }, required: ['query'] },
  resultMemoryIndex: [],
  parameterContext: { enriched: true, fieldConstraints: { brand: { fieldName: 'brand', validValues: ['Acme'], hintValue: 'acme' } } } as never,
});

const actionResult: ActionResult = {
  toolSlug: 'product-search', toolId: 't1', toolName: 'Search', intent: 'Find red shoes', parameters: {},
  result: { success: true, data: [{ id: '1', title: 'Red shoe' }], resultCount: 1 }, durationMs: 5,
};
const persona = { name: 'Bot', tone: 'friendly', systemInstructions: 'You are a shop assistant.', responseFormats: { enabledPresets: ['rich_text'], defaultPreset: 'rich_text' } };
const synthesisInput = (experienceId: string, over: Partial<SynthesisInput> = {}) => ({
  userMessage: 'red shoes', experienceId, actionResults: [actionResult],
  remainingActions: [{ toolSlug: 'product-lookup', intent: 'Look one up', hints: {}, dependsOnPrevious: false }],
  personaConfig: persona,
  plan: { actions: [], reasoning: '', directResponse: false, needsClarification: false, clarificationQuestion: null, confidence: 1 },
  directResponse: false, toolSlugToDisplayConfig: {}, ...over,
}) as SynthesisInput;

/** A chat stub that keeps the system prompt it was sent */
function chatStub() {
  const sent: string[] = [];
  const chat = vi.fn(async (messages: Array<{ role: string; content: string }>) => {
    sent.push(messages[0].content);
    return { message: { role: 'assistant', content: 'ok' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, finishReason: 'stop', metadata: {} };
  });
  return { sent, chat };
}

const RUNNERS: Record<string, (experienceId: string) => Promise<string>> = {
  turn_planner: (exp) => plannerPrompt(plannerInput(exp), exp),
  param_extraction: (exp) => extractionPrompt(extractionInput(exp)),
  response_synthesis: async (exp) => {
    const { sent, chat } = chatStub();
    await synthesizeResponse(synthesisInput(exp), { chat } as never, () => {});
    return sent[0];
  },
  response_synthesis_direct: async (exp) => {
    const { sent, chat } = chatStub();
    await synthesizeResponse(synthesisInput(exp, { actionResults: [], directResponse: true, clarificationQuestion: 'Which colour?' }), { chat } as never, () => {});
    return sent[0];
  },
  response_synthesis_lightweight: async (exp) => {
    const { sent, chat } = chatStub();
    await synthesizeLightweightResponse({ userMessage: 'hi', experienceId: exp, personaConfig: persona, classification: 'greeting' }, { chat } as never);
    return sent[0];
  },
};
const STEPS = Object.keys(RUNNERS) as PromptTemplateStep[];

const experience = async () => {
  const [row] = await testDb.db.insert(aiExperiences).values({
    name: `E ${randomUUID()}`, slug: `e-${randomUUID()}`, accessToken: randomUUID(), createdBy: adminId, personaConfig: {}, sessionConfig: {}, accessConfig: {}, observabilityConfig: {},
  } as never).returning();
  return row.id;
};
const lastAttributes = () => Object.assign({}, ...spanAttributes.mock.calls.map(([a]) => a));

describe.each(STEPS)('%s', (step) => {
  it('sends the same prompt with no template in the database as with the seeded default (the shipped text is the one source)', async () => {
    const exp = await experience();
    const fallback = await RUNNERS[step](exp);
    expect(lastAttributes()[ATTR.PROMPT_SOURCE]).toBe('inline_fallback');

    await seedSystemDefaults();
    invalidateTemplateCache();
    const seeded = await RUNNERS[step](exp);
    expect(lastAttributes()[ATTR.PROMPT_SOURCE]).toBe('system_default');

    expect(fallback).toBe(seeded);
    expect(fallback.length).toBeGreaterThan(20);
  });

  it('uses an override of that experience, records it on the span, and leaves other experiences on the default', async () => {
    await seedSystemDefaults();
    const [v1] = await testDb.db.select().from(promptTemplates).where(eq(promptTemplates.step, step as never));
    const marker = 'OVERRIDE-MARKER';
    // Same text as the default plus one marker line, which the shipped step variables all allow
    const v2 = await createVersion({ parentId: v1.id, content: `${v1.content}\n${marker}`, isAdmin: true });
    const [exp, other] = [await experience(), await experience()];
    await setExperienceOverride(exp, step, v2.id);
    spanAttributes.mockClear();

    expect(await RUNNERS[step](exp)).toContain(marker);
    expect(lastAttributes()).toMatchObject({
      [ATTR.PROMPT_STEP]: step, [ATTR.PROMPT_SOURCE]: 'override', [ATTR.PROMPT_TEMPLATE_ID]: v2.id, [ATTR.PROMPT_TEMPLATE_VERSION]: 2,
    });

    spanAttributes.mockClear();
    expect(await RUNNERS[step](other)).not.toContain(marker);
    expect(lastAttributes()).toMatchObject({ [ATTR.PROMPT_SOURCE]: 'system_default', [ATTR.PROMPT_TEMPLATE_ID]: v1.id, [ATTR.PROMPT_TEMPLATE_VERSION]: 1 });
  });
});

describe('param extraction', () => {
  it('reaches the override through the real entry point, with the experience id the caller passes', async () => {
    await seedSystemDefaults();
    const [v1] = await testDb.db.select().from(promptTemplates).where(eq(promptTemplates.step, 'param_extraction'));
    const v2 = await createVersion({ parentId: v1.id, content: `${v1.content}\nEXTRACT-OVERRIDE`, isAdmin: true });
    const [exp, other] = [await experience(), await experience()];
    await setExperienceOverride(exp, 'param_extraction', v2.id);

    const run = async (experienceId: string) => {
      const { sent, chat } = chatStub();
      chat.mockImplementation(async (messages) => {
        sent.push(messages[0].content);
        return { message: { role: 'assistant', content: JSON.stringify({ query: 'red shoes' }) }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, finishReason: 'stop', metadata: {} } as never;
      });
      await extractParameters(extractionInput(experienceId), { chat } as never);
      return sent[0];
    };
    expect(await run(exp)).toContain('EXTRACT-OVERRIDE');
    expect(await run(other)).not.toContain('EXTRACT-OVERRIDE');
  });
});

describe('the param extraction step of the action chain', () => {
  it('passes its experience on, so that experience\'s override is the prompt', async () => {
    await seedSystemDefaults();
    const [v1] = await testDb.db.select().from(promptTemplates).where(eq(promptTemplates.step, 'param_extraction'));
    const v2 = await createVersion({ parentId: v1.id, content: `${v1.content}\nSTEP-OVERRIDE`, isAdmin: true });
    const [exp, other] = [await experience(), await experience()];
    await setExperienceOverride(exp, 'param_extraction', v2.id);

    const run = async (experienceId: string) => {
      const sent: string[] = [];
      const chat = vi.fn(async (messages: Array<{ content: string }>) => {
        sent.push(messages[0].content);
        return { message: { role: 'assistant', content: JSON.stringify({ query: 'red shoes' }) }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, finishReason: 'stop', metadata: {} };
      });
      const input = extractionInput(experienceId);
      const ctx = {
        action: input.action, toolDef: { inputSchema: input.toolInputSchema }, toolId: 't', previousResults: [],
        turnContext: { userMessage: 'red shoes', experienceId, resultMemoryIndex: [] },
        paramContext: { enriched: false, fieldConstraints: {} }, sanitizedHints: {}, hintAnnotations: [],
      };
      const result = await new ParamExtractionStep().execute(ctx as never, { chat, config: { maxRetriesPerAction: 0 } } as never);
      expect(result.success).toBe(true);
      return sent[0];
    };
    expect(await run(exp)).toContain('STEP-OVERRIDE');
    expect(await run(other)).not.toContain('STEP-OVERRIDE');
  });
});

describe('when the template cannot be read', () => {
  it('logs an error and sends the shipped text, saying so on the span', async () => {
    const exp = await experience();
    error.mockClear();
    vi.spyOn(testDb.db, 'select').mockImplementationOnce(() => { throw new Error('connection lost'); });
    const prompt = await RUNNERS.response_synthesis_lightweight(exp);
    expect(prompt).toContain('You are a shop assistant.');
    expect(warn).not.toHaveBeenCalled(); // a failed lookup, not "no template"
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Could not look up'),
      expect.objectContaining({ message: 'connection lost' }),
      { step: 'response_synthesis_lightweight', experienceId: exp },
    );
    expect(lastAttributes()).toMatchObject({ [ATTR.PROMPT_SOURCE]: 'inline_fallback', [ATTR.PROMPT_TEMPLATE_ID]: '', [ATTR.PROMPT_TEMPLATE_VERSION]: 0 });
  });

  it('does not warn when the database simply has no template for the step', async () => {
    const exp = await experience();
    const prompt = await RUNNERS.response_synthesis_lightweight(exp);
    expect(prompt).toContain('You are a shop assistant.');
    expect(warn).not.toHaveBeenCalled();
    expect(lastAttributes()).toMatchObject({ [ATTR.PROMPT_SOURCE]: 'inline_fallback' });
  });

  describe.each(STEPS)('%s: a stored template that fails to render', (step) => {
    it('sends the shipped text, logs one warning and says inline_fallback on the span', async () => {
      await seedSystemDefaults();
      const exp = await experience();
      const shippedPrompt = await RUNNERS[step](exp); // what the seeded (shipped) text sends
      const [v1] = await testDb.db.select().from(promptTemplates).where(eq(promptTemplates.step, step as never));
      const marker = 'BREAKS-THE-RENDER';
      const v2 = await createVersion({ parentId: v1.id, content: `${v1.content}\n${marker}`, makeDefault: true, isAdmin: true, createdBy: adminId });

      // The renderer module the step-prompt helper uses fails on that stored text only
      const real = (await vi.importActual<typeof import('@/features/prompt-templates/prompt-template.renderer')>('@/features/prompt-templates/prompt-template.renderer')).renderTemplate;
      vi.mocked(renderTemplate).mockImplementation((content, variables) => {
        if (content.includes(marker)) throw new Error('bad template');
        return real(content, variables);
      });
      warn.mockClear();
      spanAttributes.mockClear();
      try {
        const prompt = await RUNNERS[step](exp);
        expect(prompt).toBe(shippedPrompt);
        expect(prompt).not.toContain(marker);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('render'), expect.objectContaining({ step, templateId: v2.id, error: 'bad template' }));
        expect(lastAttributes()).toMatchObject({ [ATTR.PROMPT_SOURCE]: 'inline_fallback', [ATTR.PROMPT_TEMPLATE_ID]: '', [ATTR.PROMPT_TEMPLATE_VERSION]: 0 });
      } finally {
        vi.mocked(renderTemplate).mockImplementation(real);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// The model call carries which template wrote its prompt, to be stored on its usage row
// ---------------------------------------------------------------------------

/** Run the real step with a chat stub; the options its model call was made with */
async function callOptions(step: string, experienceId: string) {
  const options: Array<Record<string, unknown> | undefined> = [];
  const chat = vi.fn(async (_messages: unknown, opts?: Record<string, unknown>) => {
    options.push(opts);
    return { message: { role: 'assistant', content: '{}' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, finishReason: 'stop', metadata: {} };
  });
  const deps = { chat } as never;
  switch (step) {
    case 'turn_planner': await planTurn(plannerInput(experienceId), deps); break;
    case 'param_extraction': await extractParameters(extractionInput(experienceId), deps); break;
    case 'response_synthesis': await synthesizeResponse(synthesisInput(experienceId), deps, () => {}); break;
    case 'response_synthesis_direct':
      await synthesizeResponse(synthesisInput(experienceId, { actionResults: [], directResponse: true, clarificationQuestion: 'Which colour?' }), deps, () => {});
      break;
    default: await synthesizeLightweightResponse({ userMessage: 'hi', experienceId, personaConfig: persona, classification: 'greeting' }, deps);
  }
  expect(options).toHaveLength(1);
  return options[0];
}

describe.each(STEPS)('%s: the prompt version on the model call', (step) => {
  it('names the override version for its experience, the default for another, and the shipped text when no template exists', async () => {
    await seedSystemDefaults();
    const [v1] = await testDb.db.select().from(promptTemplates).where(eq(promptTemplates.step, step as never));
    const v2 = await createVersion({ parentId: v1.id, content: `${v1.content}\nVERSION-TWO`, isAdmin: true });
    const [exp, other] = [await experience(), await experience()];
    await setExperienceOverride(exp, step, v2.id);

    expect((await callOptions(step, exp))?.prompts).toEqual([{ step, templateId: v2.id, version: 2, source: 'override' }]);
    expect((await callOptions(step, other))?.prompts).toEqual([{ step, templateId: v1.id, version: 1, source: 'system_default' }]);

    await testDb.db.delete(aiExperiencePromptOverrides);
    await testDb.db.delete(promptTemplates);
    invalidateTemplateCache();
    expect((await callOptions(step, other))?.prompts).toEqual([{ step, templateId: null, version: null, source: 'inline_fallback' }]);
  });
});
