// src/features/guardrails/model-check/adapters/chat-model.adapter.ts

/**
 * A guard check made by any chat model registered under AI Providers, through the AI
 * service's chat call: so it gets the provider's key from the vault, retries, the circuit
 * breaker and an ai.chat span, like every other model call. The prompt format decides the
 * words and how the reply is read.
 */


import { isScored, PROMPT_FORMAT_INFO, supportedCategoriesFor } from '../guard-catalog';
import type { GuardAdapter, GuardCheckRequest, GuardVerdict, GuardVerdictCategory } from '../model-check.types';

import { getPromptFormat } from './prompt-formats';

import type { ChatOptions } from '@/features/ai-service/ai-service.types';

export const chatModelAdapter: GuardAdapter = {
  key: 'chat_model',

  scored(config) {
    return isScored('chat_model', config.promptFormat);
  },

  maxChars(config) {
    return PROMPT_FORMAT_INFO[config.promptFormat ?? 'judge'].maxChars;
  },

  supportedCategories(config) {
    return supportedCategoriesFor('chat_model', config.promptFormat);
  },

  async check(request: GuardCheckRequest): Promise<GuardVerdict> {
    const { config } = request;
    const format = getPromptFormat(config.promptFormat);
    // The rule names a guard model an administrator registered; validation refuses one without
    if (!config.providerId || !config.modelId) throw new Error('The rule names no guard model');
    const model: Pick<ChatOptions, 'providerId' | 'modelId'> = { providerId: config.providerId, modelId: config.modelId };

    // Loaded here, not at the top: the classifier runs in tests with no AI service
    const { chat } = await import('@/features/ai-service/ai-service.service');

    const found: GuardVerdictCategory[] = [];
    let flagged = false;
    let modelKey: string | undefined;
    const raws: string[] = [];
    for (const call of format.calls(request.text, request.categories, request.stage)) {
      const result = await chat(call.messages, {
        ...model,
        temperature: 0,
        maxTokens: call.maxTokens,
        responseFormat: call.responseFormat,
        signal: request.signal,
        timeout: request.timeoutMs,
        maxRetries: 1,
        feature: 'guardrail_model_check',
        experienceId: request.experienceId,
      });
      modelKey = result.metadata.modelKey;
      const content = typeof result.message.content === 'string' ? result.message.content : '';
      const verdict = format.parse(content, call, request.categories);
      if (verdict.raw) raws.push(verdict.raw);
      found.push(...verdict.categories);
      flagged = flagged || verdict.flagged;
    }
    return { flagged, categories: found, model: modelKey, raw: raws.join(' | ') || undefined };
  },
};
