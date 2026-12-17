// src/features/guardrails/model-check/adapters/registry.ts

import type { GuardAdapter, GuardAdapterKey } from '../model-check.types';

import { chatModelAdapter } from './chat-model.adapter';
import { openaiModerationAdapter } from './openai-moderation.adapter';


const ADAPTERS: Record<GuardAdapterKey, GuardAdapter> = {
  chat_model: chatModelAdapter,
  openai_moderation: openaiModerationAdapter,
};

export function getGuardAdapter(key: GuardAdapterKey): GuardAdapter {
  const adapter = ADAPTERS[key];
  if (!adapter) throw new Error(`Unknown guard adapter: ${String(key)}`);
  return adapter;
}
