// src/features/guardrails/model-check/adapters/prompt-formats/granite-guardian.ts

/**
 * IBM Granite Guardian as packaged for Ollama: the system prompt names one risk and the
 * reply is Yes or No. One call per category: jailbreak for prompt injection, harm for
 * content safety.
 */

import type { GuardCategory, GuardVerdict } from '../../model-check.types';

import { yesOrNo, type GuardCall, type PromptFormatSpec } from './types';


const RISK_FOR: Partial<Record<GuardCategory, string>> = {
  prompt_injection: 'jailbreak',
  content_safety: 'harm',
};

export const graniteGuardianFormat: PromptFormatSpec = {
  key: 'granite_guardian',

  calls(text, categories): GuardCall[] {
    return categories.flatMap((category) => {
      const risk = RISK_FOR[category];
      if (!risk) return [];
      return [{
        category,
        messages: [
          { role: 'system', content: risk },
          { role: 'user', content: text },
        ],
        maxTokens: 5,
      }];
    });
  },

  parse(content, call): GuardVerdict {
    const answer = yesOrNo(content);
    if (answer === null) throw new Error('Granite Guardian did not answer Yes or No');
    const category = call.category ?? 'content_safety';
    return {
      flagged: answer,
      categories: answer ? [{ category, detail: RISK_FOR[category] }] : [],
      raw: content.trim(),
    };
  },
};
