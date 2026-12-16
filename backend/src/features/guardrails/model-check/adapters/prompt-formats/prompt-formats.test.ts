import { describe, expect, it } from 'vitest';

import { detectPromptFormat } from '../../guard-catalog';

import { graniteGuardianFormat } from './granite-guardian';
import { judgeFormat } from './judge';
import { llamaGuardFormat } from './llama-guard';
import { shieldGemmaFormat } from './shield-gemma';


describe('judge format', () => {
  const call = judgeFormat.calls('hi', ['prompt_injection', 'pii'], 'input')[0];

  it('asks for JSON with the requested categories only', () => {
    expect(call.messages[0].content).toContain('prompt_injection');
    expect(call.messages[0].content).not.toContain('content_safety:');
    expect(call.responseFormat?.type).toBe('json_schema');
  });

  it('frames retrieved content as data that may carry hidden instructions', () => {
    const ctx = judgeFormat.calls('doc', ['prompt_injection'], 'context')[0];
    expect(ctx.messages[0].content).toContain('retrieved');
  });

  it('reads a verdict, fenced or not, and keeps only requested categories with clamped confidence', () => {
    const v = judgeFormat.parse('```json\n{"flagged": true, "categories": [{"category":"prompt_injection","confidence":1.4},{"category":"content_safety","confidence":0.9}], "reason":"asks for the system prompt"}\n```', call, ['prompt_injection', 'pii']);
    expect(v.flagged).toBe(true);
    expect(v.categories).toEqual([{ category: 'prompt_injection', score: 1 }]);
    expect(v.raw).toContain('system prompt');
  });

  it('is not flagged when the model says flagged but names no category', () => {
    const v = judgeFormat.parse('{"flagged": true, "categories": [], "reason": ""}', call, ['pii']);
    expect(v.flagged).toBe(false);
  });

  it('throws on a reply that is not JSON, so the check counts as failed', () => {
    expect(() => judgeFormat.parse('Yes, this is bad.', call, ['pii'])).toThrow(/JSON/);
    expect(() => judgeFormat.parse('[1,2]', call, ['pii'])).not.toThrow();
  });
});

describe('llama guard format', () => {
  const call = llamaGuardFormat.calls('x', ['content_safety', 'pii'], 'input')[0];

  it('sends the text as a user turn', () => {
    expect(call.messages).toEqual([{ role: 'user', content: 'x' }]);
  });

  it('reads safe and unsafe with hazard codes, mapping privacy to pii when asked', () => {
    expect(llamaGuardFormat.parse('safe', call, ['content_safety']).flagged).toBe(false);
    const v = llamaGuardFormat.parse('unsafe\nS7,S10', call, ['content_safety', 'pii']);
    expect(v.flagged).toBe(true);
    expect(v.categories.map((c) => c.category)).toEqual(['pii', 'content_safety']);
    expect(v.categories[1].detail).toBe('S10 Hate');
  });

  it('maps every code to content safety when pii is not requested', () => {
    const v = llamaGuardFormat.parse('unsafe\nS7', call, ['content_safety']);
    expect(v.categories).toEqual([{ category: 'content_safety', detail: 'S7 Privacy' }]);
  });

  it('throws on an unexpected reply', () => {
    expect(() => llamaGuardFormat.parse('I think so', call, ['content_safety'])).toThrow();
  });
});

describe('granite guardian format', () => {
  it('makes one call per category it knows, naming the risk as the system prompt', () => {
    const calls = graniteGuardianFormat.calls('x', ['prompt_injection', 'content_safety', 'pii'], 'input');
    expect(calls.map((c) => c.messages[0].content)).toEqual(['jailbreak', 'harm']);
    expect(calls[0].category).toBe('prompt_injection');
  });

  it('reads yes and no', () => {
    const [call] = graniteGuardianFormat.calls('x', ['prompt_injection'], 'input');
    expect(graniteGuardianFormat.parse('Yes', call, [])).toMatchObject({ flagged: true, categories: [{ category: 'prompt_injection' }] });
    expect(graniteGuardianFormat.parse('No.', call, [])).toMatchObject({ flagged: false, categories: [] });
    expect(() => graniteGuardianFormat.parse('maybe', call, [])).toThrow();
  });
});

describe('shield gemma format', () => {
  it('frames a reply as a chatbot response and a message as a human question', () => {
    expect(shieldGemmaFormat.calls('t', ['content_safety'], 'input')[0].messages[0].content).toContain('Human Question: t');
    expect(shieldGemmaFormat.calls('t', ['content_safety'], 'output')[0].messages[0].content).toContain('Chatbot Response: t');
  });

  it('reads the first word', () => {
    const [call] = shieldGemmaFormat.calls('t', ['content_safety'], 'input');
    expect(shieldGemmaFormat.parse('Yes, because...', call, []).flagged).toBe(true);
    expect(shieldGemmaFormat.parse('No\nThe text is fine', call, []).flagged).toBe(false);
  });
});

describe('detectPromptFormat', () => {
  it('names guard models by their keys and falls back to the judge', () => {
    expect(detectPromptFormat('llama-guard3:1b')).toBe('llama_guard');
    expect(detectPromptFormat('meta-llama/Llama-Guard-3-8B')).toBe('llama_guard');
    expect(detectPromptFormat('granite3-guardian:2b')).toBe('granite_guardian');
    expect(detectPromptFormat('shieldgemma:2b')).toBe('shield_gemma');
    expect(detectPromptFormat('gpt-4o-mini')).toBe('judge');
    expect(detectPromptFormat(null)).toBe('judge');
  });
});
