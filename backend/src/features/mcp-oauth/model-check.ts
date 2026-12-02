// src/features/mcp-oauth/model-check.ts

/**
 * Whether an AI model can run, for the tools that make or try something that spends AI tokens
 * (an AI summary, a chat): checked before anything is made or asked, so a missing model or a
 * provider that is turned off is told in words instead of failing once it is used. Each problem
 * is a sentence for the person, with what to do.
 */

import 'server-only';

import { ToolRefusal } from './tool-types';

import { getProviderById, getResolvedDefaults, listModelsWithProvider } from '@/features/ai-providers/ai-providers.service';

const MAX_KEYS_TOLD = 20;

/** What the words say the model is for: "An AI summary needs a default chat model", "The AI provider that writes summaries is turned off" */
export type ModelUse = { needs: string; providerJob: string };

/**
 * Why a chat model cannot run for these settings, in words for the person, or null when it can:
 * the settings' own model, else the system default chat model, must be set and its provider on.
 */
export async function chatModelProblem(config: { providerId?: string | null; modelId?: number | null }, use: ModelUse, ifNot: string): Promise<string | null> {
  let { providerId, modelId } = config;
  if (!providerId || !modelId) ({ providerId, modelId } = (await getResolvedDefaults()).chat);
  if (!providerId || !modelId) return `${use.needs} needs a default chat model (Settings → System defaults). ${ifNot}`;
  const provider = await getProviderById(providerId);
  if (!provider?.isEnabled) return `The AI provider that ${use.providerJob} is turned off (Settings → AI providers). ${ifNot}`;
  return null;
}

/** Why the topic rule cannot be made (it needs an embedding model), or null when it can */
export async function embeddingModelProblem(ifNot: string): Promise<string | null> {
  const { providerId, modelId } = (await getResolvedDefaults()).embedding;
  if (!providerId || !modelId) return `Topics need a default embedding model (Settings → System defaults). ${ifNot}`;
  const provider = await getProviderById(providerId);
  if (!provider?.isEnabled) return `The AI provider that makes embeddings is turned off (Settings → AI providers). ${ifNot}`;
  return null;
}

/**
 * The chat model with this key, among those available on providers that are on. A key two
 * providers both offer needs the provider's key too. A refusal lists the keys that can be used.
 */
export async function resolveNamedChatModel(key: string, providerKey?: string): Promise<{ providerId: string; modelId: number }> {
  const models = await listModelsWithProvider({ modelType: 'chat', isAvailable: true, includeProvider: true });
  const usable = models.filter((m) => m.provider.isEnabled);
  const named = usable.filter((m) => m.modelKey === key && (!providerKey || m.provider.providerKey === providerKey));
  if (named.length === 1) return { providerId: named[0].providerId, modelId: named[0].id };
  if (named.length > 1) {
    throw new ToolRefusal(`More than one AI provider offers "${key}": ${named.map((m) => m.provider.providerKey).join(', ')}. Say which one in provider.`);
  }
  const keys = [...new Set(usable.map((m) => m.modelKey))];
  const shown = keys.slice(0, MAX_KEYS_TOLD).join(', ');
  const more = keys.length > MAX_KEYS_TOLD ? ', …' : '';
  throw new ToolRefusal(`No available chat model is named "${key}"${providerKey ? ` on the provider "${providerKey}"` : ''}. The chat models you can use are: ${shown || 'none'}${more}. Leave model out to use the default.`);
}
