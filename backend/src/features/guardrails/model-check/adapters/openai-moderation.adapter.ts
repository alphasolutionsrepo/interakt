// src/features/guardrails/model-check/adapters/openai-moderation.adapter.ts

/**
 * OpenAI's moderation endpoint, through an OpenAI provider already registered under AI
 * Providers: its key comes from the vault, the call goes through the provider's circuit
 * breaker and retries. The endpoint comes with the provider, so the rule names no model;
 * the provider must offer it (OpenAI's own host does, a gateway when the administrator
 * says so). Scored content safety; it does not see prompt injection or personal data,
 * which the catalog says.
 */

import { GUARD_ADAPTER_INFO } from '../guard-catalog';
import type { GuardAdapter, GuardCheckRequest, GuardVerdict } from '../model-check.types';

import { AdapterError, errorFromResponse, noAnswerError, requestSignal } from '@/features/ai-service/adapters/types';
import { fetchOnSameServer } from '@/shared/http/same-server-fetch';

export const DEFAULT_MODERATION_MODEL = 'omni-moderation-latest';

interface ModerationResponse {
  results?: Array<{
    flagged?: boolean;
    categories?: Record<string, boolean>;
    category_scores?: Record<string, number>;
  }>;
}

/** The verdict in a moderation answer: the highest score, and the categories the endpoint flagged */
export function parseModerationResponse(body: ModerationResponse): GuardVerdict {
  const result = body.results?.[0];
  if (!result) throw new Error('The moderation endpoint answered without a result');
  const scores = result.category_scores ?? {};
  const flaggedNames = Object.entries(result.categories ?? {}).filter(([, v]) => v === true).map(([k]) => k);
  const top = Math.max(0, ...Object.values(scores).filter((v) => typeof v === 'number'));
  const detail = (flaggedNames.length ? flaggedNames : Object.entries(scores).sort((a, b) => b[1] - a[1]).slice(0, 1).map(([k]) => k)).join(', ');
  return {
    flagged: result.flagged === true,
    categories: [{ category: 'content_safety', score: Math.min(1, top), detail: detail || undefined }],
  };
}

export const openaiModerationAdapter: GuardAdapter = {
  key: 'openai_moderation',

  scored() {
    return true;
  },

  maxChars() {
    return GUARD_ADAPTER_INFO.openai_moderation.maxChars;
  },

  supportedCategories() {
    return GUARD_ADAPTER_INFO.openai_moderation.supportedCategories;
  },

  async check(request: GuardCheckRequest): Promise<GuardVerdict> {
    const { providerId } = request.config;
    if (!providerId) throw new Error('The rule names no provider to moderate on');

    const [{ getProviderConfigById }, { offersModeration }, { withProviderKey }, { withResilience }] = await Promise.all([
      import('@/features/ai-providers/ai-providers.service'),
      import('@/features/ai-providers/ai-providers.types'),
      import('@/features/ai-providers/provider-key'),
      import('@/features/ai-service/ai-service.resilience'),
    ]);
    const stored = await getProviderConfigById(providerId);
    if (!stored) throw new Error('The moderation rule names a provider that no longer exists');
    if (!stored.isEnabled) throw new Error(`Provider "${stored.displayName}" is disabled`);
    if (!offersModeration(stored)) {
      throw new Error(`Provider "${stored.displayName}" does not offer OpenAI moderation`);
    }
    const provider = await withProviderKey(stored);
    const url = `${provider.baseUrl.replace(/\/+$/, '')}/moderations`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
    const model = DEFAULT_MODERATION_MODEL;

    const body = await withResilience(
      async () => {
        const timeout = AbortSignal.timeout(request.timeoutMs);
        let response: Response;
        try {
          response = await fetchOnSameServer(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({ model, input: request.text }),
            signal: requestSignal(timeout, request.signal),
          });
        } catch (error) {
          throw noAnswerError(error, provider.providerKey, request.signal);
        }
        if (!response.ok) {
          throw await errorFromResponse(response, provider.providerKey, (b) => (b as { error?: { message?: string } })?.error?.message);
        }
        return (await response.json()) as ModerationResponse;
      },
      { providerId: provider.id, providerKey: provider.providerKey, retry: { maxRetries: 1 }, signal: request.signal },
    );
    const verdict = parseModerationResponse(body);
    return { ...verdict, model };
  },
};

export { AdapterError };
