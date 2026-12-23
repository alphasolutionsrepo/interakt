// src/features/guardrails/model-check/model-check.types.ts

/**
 * Model-based guardrail checks: a `model_check` rule sends text to a guard model (or a
 * moderation endpoint) and acts on its verdict. Three stages share the machinery: the
 * visitor's message (input), the AI-written reply (output) and, later, retrieved content
 * (context).
 */

import type {
  GuardAdapterKey,
  GuardCategory,
  GuardStage,
  OnErrorMode,
  PromptFormat,
} from './guard-catalog';

export type { GuardAdapterKey, GuardCategory, GuardStage, OnErrorMode, PromptFormat };

/** The `config` of a `model_check` guardrail rule, as stored in the experience. */
export interface ModelCheckRuleConfig {
  adapter: GuardAdapterKey;
  categories: GuardCategory[];
  /** The provider that checks: of the guard model, or whose moderations endpoint is called */
  providerId?: string | null;
  /** chat_model: the guard model, as registered under AI Providers. A service adapter has none. */
  modelId?: number | null;
  /** chat_model only: how the model is prompted and its reply read. Default: judge. */
  promptFormat?: PromptFormat;
  /** Scoring adapters only: a category at or above this score counts as flagged (0-1). */
  threshold?: number;
  /** What a failed or timed-out check does. Defaults per stage: input fail_open, others fail_closed. */
  onError?: OnErrorMode;
  /** How long one check may take. */
  timeoutMs?: number;
  /** Shown to the visitor when this rule blocks; the side's block message otherwise. */
  blockMessage?: string;
}

export interface GuardVerdictCategory {
  category: GuardCategory;
  /** 0-1 when the adapter scores; absent for a yes/no verdict */
  score?: number;
  /** What the model named, for the trace: a Llama Guard code, a moderation category */
  detail?: string;
}

/** What one adapter call decided */
export interface GuardVerdict {
  flagged: boolean;
  categories: GuardVerdictCategory[];
  /** The model that answered, as the provider names it */
  model?: string;
  raw?: string;
}

export interface GuardCheckRequest {
  text: string;
  stage: GuardStage;
  categories: GuardCategory[];
  config: ModelCheckRuleConfig;
  experienceId?: string;
  /** Aborted when the check's time is up or the turn is over */
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface GuardAdapter {
  key: GuardAdapterKey;
  /** Whether this configuration returns scores a threshold applies to */
  scored(config: ModelCheckRuleConfig): boolean;
  /** Most characters one call checks; longer text is checked in pieces */
  maxChars(config: ModelCheckRuleConfig): number;
  supportedCategories(config: ModelCheckRuleConfig): GuardCategory[];
  check(request: GuardCheckRequest): Promise<GuardVerdict>;
}

export type ModelCheckOutcome = 'passed' | 'flagged' | 'error';

/** The action a check led to */
export type ModelCheckAppliedAction = 'none' | 'block' | 'warn';

/** One rule's check, as traced and shown in the playground */
export interface ModelCheckRecord {
  ruleId: string;
  ruleName: string;
  stage: GuardStage;
  adapter: GuardAdapterKey;
  promptFormat?: PromptFormat;
  model: string;
  categories: GuardCategory[];
  outcome: ModelCheckOutcome;
  action: ModelCheckAppliedAction;
  flagged: GuardVerdictCategory[];
  durationMs: number;
  onError: OnErrorMode;
  /** Pieces the text was checked in */
  chunks: number;
  error?: string;
}

export type ModelCheckStageOutcome = 'not_run' | 'passed' | 'warned' | 'blocked';

export interface ModelCheckStageResult {
  outcome: ModelCheckStageOutcome;
  /** Rule names that blocked or warned */
  firedRules: string[];
  checks: ModelCheckRecord[];
  /** The blocking rule's own message, when it has one */
  blockMessage?: string;
  durationMs: number;
}
