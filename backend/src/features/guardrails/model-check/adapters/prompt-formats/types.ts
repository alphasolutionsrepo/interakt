// src/features/guardrails/model-check/adapters/prompt-formats/types.ts

import type { GuardCategory, GuardStage, GuardVerdict, PromptFormat } from '../../model-check.types';

import type { ChatMessage, ResponseFormat } from '@/features/ai-service/ai-service.types';

/** One model call a prompt format makes */
export interface GuardCall {
  messages: ChatMessage[];
  /** The one category this call decides, when the format asks per category */
  category?: GuardCategory;
  responseFormat?: ResponseFormat;
  maxTokens: number;
}

/**
 * How a family of guard models is asked and how its answer is read. The transport is the
 * same for all of them (the AI service's chat call); only the words differ.
 */
export interface PromptFormatSpec {
  key: PromptFormat;
  calls(text: string, categories: GuardCategory[], stage: GuardStage): GuardCall[];
  /** Throws when the reply is not one the format produces, so the check counts as failed */
  parse(content: string, call: GuardCall, categories: GuardCategory[]): GuardVerdict;
}

/** The first word of a yes/no reply, or null */
export function yesOrNo(content: string): boolean | null {
  const word = content.trim().toLowerCase().replace(/^[^a-z]+/, '').split(/[^a-z]/)[0];
  if (word === 'yes') return true;
  if (word === 'no') return false;
  return null;
}

/** The reply, with a ```json fence taken off when the model added one */
export function unfenced(content: string): string {
  return content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
}
