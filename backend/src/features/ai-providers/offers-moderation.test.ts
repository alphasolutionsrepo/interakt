import { describe, expect, it } from 'vitest';

import { isOpenAIHost, offersModeration } from './ai-providers.types';

describe('offersModeration', () => {
  it("is on by itself for OpenAI's own host", () => {
    expect(isOpenAIHost('https://api.openai.com/v1')).toBe(true);
    expect(offersModeration({ connectionType: 'openai_compatible', baseUrl: 'https://api.openai.com/v1', settings: {} })).toBe(true);
  });

  it('is off for other OpenAI-compatible hosts and for Ollama', () => {
    expect(isOpenAIHost('https://example.openai.azure.com/openai/v1')).toBe(false);
    expect(offersModeration({ connectionType: 'openai_compatible', baseUrl: 'https://api.groq.com/openai/v1', settings: {} })).toBe(false);
    expect(offersModeration({ connectionType: 'ollama', baseUrl: 'http://localhost:11434', settings: { offersModeration: true } })).toBe(false);
  });

  it('follows the switch when an administrator set it', () => {
    expect(offersModeration({ connectionType: 'openai_compatible', baseUrl: 'https://gateway.example.com/v1', settings: { offersModeration: true } })).toBe(true);
    expect(offersModeration({ connectionType: 'openai_compatible', baseUrl: 'https://api.openai.com/v1', settings: { offersModeration: false } })).toBe(false);
  });

  it('survives a base URL that is not a URL', () => {
    expect(isOpenAIHost('')).toBe(false);
    expect(isOpenAIHost(undefined)).toBe(false);
  });
});
