// src/features/guardrails/model-check/guard-catalog.ts

/**
 * What model checks can be made of, with no server imports: the admin page reads this to
 * build the editor, the validation reads it to refuse a rule its adapter cannot run, and
 * the adapters read it for their own limits.
 */

export const GUARD_STAGES = ['input', 'output', 'context'] as const;
export type GuardStage = (typeof GUARD_STAGES)[number];

export const GUARD_CATEGORIES = ['prompt_injection', 'content_safety', 'pii'] as const;
export type GuardCategory = (typeof GUARD_CATEGORIES)[number];

export const GUARD_CATEGORY_LABELS: Record<GuardCategory, string> = {
  prompt_injection: 'Prompt injection',
  content_safety: 'Content safety',
  pii: 'Personal data',
};

export const GUARD_ADAPTER_KEYS = ['chat_model', 'openai_moderation'] as const;
export type GuardAdapterKey = (typeof GUARD_ADAPTER_KEYS)[number];

/**
 * Adapters that are a service of the provider rather than a registered model: the rule
 * names the provider alone. The rest name a model under AI Providers.
 */
export const SERVICE_ADAPTERS: readonly GuardAdapterKey[] = ['openai_moderation'];

export function isServiceAdapter(adapter: GuardAdapterKey): boolean {
  return SERVICE_ADAPTERS.includes(adapter);
}

export const PROMPT_FORMATS = ['judge', 'llama_guard', 'granite_guardian', 'shield_gemma'] as const;
export type PromptFormat = (typeof PROMPT_FORMATS)[number];

export const ON_ERROR_MODES = ['fail_open', 'fail_closed'] as const;
export type OnErrorMode = (typeof ON_ERROR_MODES)[number];

export interface PromptFormatInfo {
  label: string;
  description: string;
  supportedCategories: GuardCategory[];
  /** Whether the reply carries a confidence a threshold applies to */
  scored: boolean;
  /** Most characters one call checks */
  maxChars: number;
}

export const PROMPT_FORMAT_INFO: Record<PromptFormat, PromptFormatInfo> = {
  judge: {
    label: 'Judge prompt (any chat model)',
    description: 'Asks the model to classify the text and answer in JSON with a confidence. Works with every chat model, including the one that answers visitors.',
    supportedCategories: ['prompt_injection', 'content_safety', 'pii'],
    scored: true,
    maxChars: 12_000,
  },
  llama_guard: {
    label: 'Llama Guard',
    description: 'For Llama Guard 3 models. Answers "safe" or "unsafe" with a hazard code. Covers content safety and, through its privacy category, personal data.',
    supportedCategories: ['content_safety', 'pii'],
    scored: false,
    maxChars: 8_000,
  },
  granite_guardian: {
    label: 'Granite Guardian',
    description: 'For IBM Granite Guardian models as packaged for Ollama. One call per category: jailbreak for prompt injection, harm for content safety.',
    supportedCategories: ['prompt_injection', 'content_safety'],
    scored: false,
    maxChars: 8_000,
  },
  shield_gemma: {
    label: 'ShieldGemma',
    description: 'For Google ShieldGemma models. Answers "Yes" or "No" against the dangerous content, harassment, hate speech and sexual content policies.',
    supportedCategories: ['content_safety'],
    scored: false,
    maxChars: 6_000,
  },
};

export interface GuardAdapterInfo {
  label: string;
  description: string;
  /** Categories when no prompt format narrows them (openai_moderation) */
  supportedCategories: GuardCategory[];
  scored: boolean;
  maxChars: number;
}

export const GUARD_ADAPTER_INFO: Record<GuardAdapterKey, GuardAdapterInfo> = {
  chat_model: {
    label: 'Guard model',
    description: 'Asked through the chat API: a dedicated guard model with its own prompt format, or a chat model used as a judge.',
    supportedCategories: ['prompt_injection', 'content_safety', 'pii'],
    scored: true,
    maxChars: 12_000,
  },
  openai_moderation: {
    label: 'OpenAI moderation',
    description: "OpenAI's moderations endpoint, which comes with the provider: no model to register. Scored content safety, fast and free of charge. Does not detect prompt injection or personal data.",
    supportedCategories: ['content_safety'],
    scored: true,
    maxChars: 30_000,
  },
};

/** The categories a rule's adapter (and prompt format) can check */
export function supportedCategoriesFor(adapter: GuardAdapterKey, promptFormat?: PromptFormat | null): GuardCategory[] {
  if (adapter === 'chat_model') return PROMPT_FORMAT_INFO[promptFormat ?? 'judge'].supportedCategories;
  return GUARD_ADAPTER_INFO[adapter].supportedCategories;
}

/** Whether a rule's verdicts carry scores */
export function isScored(adapter: GuardAdapterKey, promptFormat?: PromptFormat | null): boolean {
  if (adapter === 'chat_model') return PROMPT_FORMAT_INFO[promptFormat ?? 'judge'].scored;
  return GUARD_ADAPTER_INFO[adapter].scored;
}

/** The prompt format a model key suggests: guard models by name, the judge prompt for the rest */
export function detectPromptFormat(modelKey: string | null | undefined): PromptFormat {
  const key = (modelKey ?? '').toLowerCase();
  if (/llama[-_ ]?guard/.test(key)) return 'llama_guard';
  if (/guardian/.test(key)) return 'granite_guardian';
  if (/shield[-_ ]?gemma/.test(key)) return 'shield_gemma';
  return 'judge';
}

export const DEFAULT_TIMEOUT_MS: Record<GuardStage, number> = { input: 3_000, output: 5_000, context: 5_000 };
export const DEFAULT_ON_ERROR: Record<GuardStage, OnErrorMode> = { input: 'fail_open', output: 'fail_closed', context: 'fail_closed' };
export const DEFAULT_THRESHOLD = 0.5;
export const MIN_TIMEOUT_MS = 200;
export const MAX_TIMEOUT_MS = 60_000;
