import { describe, expect, it } from 'vitest';

import { modelCheckConfigSchema, readModelCheckConfig } from './model-check.validation';

import { guardrailConfigSchema } from '@/features/ai-experience/ai-experience.validation';

describe('model check config', () => {
  it('accepts a judge rule on a registered guard model', () => {
    expect(readModelCheckConfig({ adapter: 'chat_model', categories: ['prompt_injection', 'pii'], providerId: 'p', modelId: 1 })).toMatchObject({ adapter: 'chat_model', modelId: 1 });
  });

  it('refuses a chat-model rule that names no guard model', () => {
    expect(readModelCheckConfig({ adapter: 'chat_model', categories: ['prompt_injection'] })).toBeNull();
    expect(readModelCheckConfig({ adapter: 'chat_model', categories: ['prompt_injection'], providerId: 'p' })).toBeNull();
  });

  it('needs only a provider for moderation, which comes with the provider', () => {
    expect(readModelCheckConfig({ adapter: 'openai_moderation', categories: ['content_safety'] })).toBeNull();
    expect(readModelCheckConfig({ adapter: 'openai_moderation', categories: ['content_safety'], providerId: 'p' })).toMatchObject({ providerId: 'p' });
  });

  it('refuses a category the adapter cannot check', () => {
    const r = modelCheckConfigSchema.safeParse({ adapter: 'openai_moderation', categories: ['prompt_injection'], providerId: 'p' });
    expect(r.success).toBe(false);
    expect(r.success ? '' : r.error.issues[0].message).toMatch(/cannot check: prompt_injection/);
    const llama = modelCheckConfigSchema.safeParse({ adapter: 'chat_model', promptFormat: 'llama_guard', categories: ['prompt_injection'], providerId: 'p', modelId: 1 });
    expect(llama.success).toBe(false);
  });

  it('refuses half a model', () => {
    expect(modelCheckConfigSchema.safeParse({ adapter: 'chat_model', categories: ['pii'], providerId: 'p' }).success).toBe(false);
    expect(modelCheckConfigSchema.safeParse({ adapter: 'chat_model', categories: ['pii'], providerId: 'p', modelId: 3 }).success).toBe(true);
  });

  it('refuses an out-of-range threshold or timeout', () => {
    expect(modelCheckConfigSchema.safeParse({ adapter: 'chat_model', categories: ['pii'], providerId: 'p', modelId: 1, threshold: 2 }).success).toBe(false);
    expect(modelCheckConfigSchema.safeParse({ adapter: 'chat_model', categories: ['pii'], providerId: 'p', modelId: 1, timeoutMs: 10 }).success).toBe(false);
  });

  it('is checked when a guardrail config is saved, with the path on the rule config', () => {
    const side = (rules: unknown[]) => ({ enabled: true, rules, onBlock: { message: 'no' } });
    const rule = (config: unknown) => ({ id: 'm1', name: 'Model', type: 'model_check', config, action: 'block', enabled: true, priority: 20 });
    const bad = guardrailConfigSchema.safeParse({ inputGuardrail: side([rule({ adapter: 'openai_moderation', categories: ['pii'], providerId: 'p' })]), outputGuardrail: side([]) });
    expect(bad.success).toBe(false);
    expect(bad.success ? [] : bad.error.issues[0].path).toEqual(['inputGuardrail', 'rules', 0, 'config', 'categories']);
    const good = guardrailConfigSchema.safeParse({
      inputGuardrail: { ...side([rule({ adapter: 'chat_model', categories: ['prompt_injection'], providerId: 'p', modelId: 1 })]), checkMode: 'model' },
      outputGuardrail: side([]),
    });
    expect(good.success).toBe(true);
    expect(good.success && good.data.inputGuardrail.checkMode).toBe('model');
  });

  it('refuses an unknown check mode', () => {
    const side = { enabled: true, rules: [], onBlock: { message: 'no' }, checkMode: 'magic' };
    expect(guardrailConfigSchema.safeParse({ inputGuardrail: side, outputGuardrail: side }).success).toBe(false);
  });
});
