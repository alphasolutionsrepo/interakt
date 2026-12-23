// src/features/guardrails/model-check/adapters/prompt-formats/index.ts

import type { PromptFormat } from '../../model-check.types';

import { graniteGuardianFormat } from './granite-guardian';
import { judgeFormat } from './judge';
import { llamaGuardFormat } from './llama-guard';
import { shieldGemmaFormat } from './shield-gemma';
import type { PromptFormatSpec } from './types';


const FORMATS: Record<PromptFormat, PromptFormatSpec> = {
  judge: judgeFormat,
  llama_guard: llamaGuardFormat,
  granite_guardian: graniteGuardianFormat,
  shield_gemma: shieldGemmaFormat,
};

export function getPromptFormat(key: PromptFormat | undefined | null): PromptFormatSpec {
  return FORMATS[key ?? 'judge'] ?? judgeFormat;
}

export type { GuardCall, PromptFormatSpec } from './types';
