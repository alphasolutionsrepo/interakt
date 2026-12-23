// src/features/guardrails/message-classification.types.ts

/**
 * Message Classification Types
 *
 * Used by the S1 input guardrail to classify user messages and route them
 * to the appropriate handler (full pipeline, lightweight synthesis, or block).
 */

import type { GuardrailCheckMode } from './model-check/check-mode';
import type { ModelCheckSummary } from './model-check/model-check.service';

export type MessageClassification = 'domain' | 'general' | 'greeting' | 'off_topic' | 'blocked';

/** What blocked a message: a deterministic rule (blocklist, regex, length) or a model check */
/** What stopped a turn: a deterministic rule, a model check, or the AI provider's own content filter */
export type BlockReason = 'blocklist' | 'model_check' | 'provider_filter';

export interface ClassificationResult {
  classification: MessageClassification;
  /** Static block message (only for 'blocked') */
  blockMessage?: string;
  /** Only for 'blocked' */
  blockReason?: BlockReason;
  /** Embedding debug info (only when domain filter ran) */
  debug: {
    greetingRegexMatched: boolean;
    domainSimilarity?: number;
    generalSimilarity?: number;
    closestDomainTerm?: string;
    closestGeneralTerm?: string;
    domainFilterEnabled: boolean;
    /** Which rules the side ran */
    checkMode?: GuardrailCheckMode;
    /** The model checks, when any ran */
    modelCheck?: ModelCheckSummary;
    /** Stage timings in ms for tracing */
    stageTimings?: {
      blocklistCheckMs: number;
      greetingDetectionMs?: number;
      domainFilterMs?: number;
      modelCheckMs?: number;
    };
  };
}

/** Dual-cluster evaluation result from the topic gate embedding service. */
export interface DualClusterEvaluationResult {
  classification: 'domain' | 'general' | 'off_topic';
  domainSimilarity: number;
  generalSimilarity: number;
  closestDomainTerm: string;
  closestGeneralTerm: string;
}
