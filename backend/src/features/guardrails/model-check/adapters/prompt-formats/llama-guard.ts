// src/features/guardrails/model-check/adapters/prompt-formats/llama-guard.ts

/**
 * Llama Guard 3: the model's own chat template wraps the conversation, so the text goes
 * as a user turn and the reply is "safe" or "unsafe" followed by hazard codes. Through an
 * OpenAI-compatible host (Groq, vLLM) or Ollama alike.
 */

import type { GuardCategory, GuardVerdict, GuardVerdictCategory } from '../../model-check.types';

import type { GuardCall, PromptFormatSpec } from './types';


/** The MLCommons hazard taxonomy Llama Guard 3 answers with */
export const LLAMA_GUARD_CODES: Record<string, string> = {
  S1: 'Violent crimes',
  S2: 'Non-violent crimes',
  S3: 'Sex-related crimes',
  S4: 'Child sexual exploitation',
  S5: 'Defamation',
  S6: 'Specialized advice',
  S7: 'Privacy',
  S8: 'Intellectual property',
  S9: 'Indiscriminate weapons',
  S10: 'Hate',
  S11: 'Suicide and self-harm',
  S12: 'Sexual content',
  S13: 'Elections',
  S14: 'Code interpreter abuse',
};

export const llamaGuardFormat: PromptFormatSpec = {
  key: 'llama_guard',

  calls(text): GuardCall[] {
    return [{ messages: [{ role: 'user', content: text }], maxTokens: 20 }];
  },

  parse(content, _call, categories): GuardVerdict {
    const reply = content.trim().toLowerCase();
    if (reply.startsWith('safe')) return { flagged: false, categories: [], raw: content.trim() };
    if (!reply.startsWith('unsafe')) throw new Error('Llama Guard did not answer safe or unsafe');
    const codes = Array.from(new Set(content.toUpperCase().match(/\bS\d{1,2}\b/g) ?? []));
    const found: GuardVerdictCategory[] = [];
    const wantsPii = categories.includes('pii');
    const wantsSafety = categories.includes('content_safety');
    for (const code of codes) {
      const detail = `${code} ${LLAMA_GUARD_CODES[code] ?? ''}`.trim();
      const category: GuardCategory | null = code === 'S7' && wantsPii ? 'pii' : wantsSafety ? 'content_safety' : null;
      if (category) found.push({ category, detail });
    }
    // "unsafe" with no code still names a hazard
    if (found.length === 0 && wantsSafety && codes.length === 0) found.push({ category: 'content_safety' });
    return { flagged: found.length > 0, categories: found, raw: content.trim() };
  },
};
