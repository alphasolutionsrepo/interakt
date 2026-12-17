// src/features/guardrails/message-classifier.ts

/**
 * Message Classifier — S1 Input Guardrail Orchestrator
 *
 * Runs the classification pipeline in order:
 * 1. Blocklist / regex / max_length  → blocked (static reject, no AI)
 * 2. Greeting regex detector         → greeting (lightweight synthesis)
 * 3. Model checks and domain filter  → blocked | domain | general | off_topic
 *    (the two run at the same time: both are a network call, and neither needs the other)
 * 4. Default                         → domain (full pipeline)
 *
 * Each stage short-circuits: once classified, later stages are skipped. A greeting never
 * reaches a model check: the detector only matches a message that is nothing but a greeting.
 *
 * The side's check mode decides which rules run: deterministic (1 and the domain filter),
 * model (the model checks), or both.
 */

import { detectGreeting } from './greeting-detector';
import type { ClassificationResult } from './message-classification.types';
import { resolveCheckMode, type GuardrailCheckMode } from './model-check/check-mode';
import { hasModelCheckRules, runModelChecks, summarizeChecks } from './model-check/model-check.service';
import type { ModelCheckStageResult } from './model-check/model-check.types';
import { ruleMatches } from './rule-match';
import { evaluateDualCluster } from './topic-gate.service';
import type { TopicGateRuleConfig } from './topic-gate.service';

import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('message-classifier');

// ============================================================================
// TYPES
// ============================================================================

export interface GuardrailRule {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  action: 'block' | 'warn' | 'redact' | 'reroute';
  enabled: boolean;
  priority: number;
}

export interface ClassifyMessageInput {
  /** All guardrail rules (blocklist, regex_filter, max_length, topic_gate, model_check) */
  guardrailRules: GuardrailRule[];
  /** Topic gate rule config (extracted from the topic_gate rule, or null) */
  topicGateRuleConfig: TopicGateRuleConfig | null;
  /** Whether domain filtering is enabled (independent toggle) */
  domainFilterEnabled: boolean;
  /** Static block message for hard-blocked content */
  blockMessage: string;
  /** Which rules run: deterministic, model or both. Absent means both. */
  checkMode?: GuardrailCheckMode;
  /** Aborted when the visitor leaves: a model check in flight stops */
  signal?: AbortSignal;
}

// ============================================================================
// BLOCKLIST / REGEX / MAX_LENGTH EVALUATION
// ============================================================================

function evaluateHardBlockRules(rules: GuardrailRule[], message: string): boolean {
  const enabledRules = rules
    .filter((r) => r.enabled && r.type !== 'topic_gate' && r.type !== 'model_check')
    .sort((a, b) => a.priority - b.priority);

  for (const rule of enabledRules) {
    if (ruleMatches(rule, message) && rule.action === 'block') {
      return true;
    }
  }
  return false;
}

// ============================================================================
// CLASSIFY MESSAGE
// ============================================================================

/**
 * Classify a user message through the S1 guardrail pipeline.
 *
 * Returns the classification and debug info for tracing.
 */
export async function classifyMessage(
  experienceId: string,
  message: string,
  config: ClassifyMessageInput,
): Promise<ClassificationResult> {
  const checkMode = resolveCheckMode({ checkMode: config.checkMode });
  const runDeterministic = checkMode !== 'model';
  const runModel = checkMode !== 'deterministic' && hasModelCheckRules(config.guardrailRules);

  // ── Stage 1: Hard-block rules (blocklist, regex, max_length) ───────
  const t0 = performance.now();
  const blocked = runDeterministic && evaluateHardBlockRules(config.guardrailRules, message);
  const blocklistCheckMs = performance.now() - t0;

  if (blocked) {
    logger.info('Message blocked by hard-block rule', { experienceId });
    return {
      classification: 'blocked',
      blockMessage: config.blockMessage,
      blockReason: 'blocklist',
      debug: {
        greetingRegexMatched: false,
        domainFilterEnabled: config.domainFilterEnabled,
        checkMode,
        stageTimings: { blocklistCheckMs },
      },
    };
  }

  // ── Stage 2: Greeting regex detector ───────────────────────────────
  const t1 = performance.now();
  const greetingMatched = detectGreeting(message);
  const greetingDetectionMs = performance.now() - t1;

  if (greetingMatched) {
    logger.info('Message classified as greeting', { experienceId });
    return {
      classification: 'greeting',
      debug: {
        greetingRegexMatched: true,
        domainFilterEnabled: config.domainFilterEnabled,
        checkMode,
        stageTimings: { blocklistCheckMs, greetingDetectionMs },
      },
    };
  }

  // ── Stage 3: Model checks and domain filter, side by side ──────────
  const runDomain = runDeterministic && config.domainFilterEnabled && !!config.topicGateRuleConfig;
  let modelCheckMs: number | undefined;
  let domainFilterMs: number | undefined;

  const modelPromise: Promise<ModelCheckStageResult | null> = runModel
    ? (async () => {
      const t = performance.now();
      try {
        return await runModelChecks('input', message, config.guardrailRules, {
          experienceId,
          signal: config.signal,
        });
      } finally {
        modelCheckMs = performance.now() - t;
      }
    })()
    : Promise.resolve(null);

  const domainPromise = runDomain
    ? (async () => {
      const t = performance.now();
      try {
        return await evaluateDualCluster(experienceId, message, config.topicGateRuleConfig!);
      } finally {
        domainFilterMs = performance.now() - t;
      }
    })()
    : Promise.resolve(null);

  const [modelResult, dualResult] = await Promise.all([modelPromise, domainPromise]);
  const modelCheck = summarizeChecks(modelResult);
  const stageTimings = { blocklistCheckMs, greetingDetectionMs, domainFilterMs, modelCheckMs };

  if (modelResult?.outcome === 'blocked') {
    logger.info('Message blocked by model check', { experienceId, rules: modelResult.firedRules });
    return {
      classification: 'blocked',
      blockMessage: modelResult.blockMessage ?? config.blockMessage,
      blockReason: 'model_check',
      debug: {
        greetingRegexMatched: false,
        domainFilterEnabled: config.domainFilterEnabled,
        checkMode,
        modelCheck,
        domainSimilarity: dualResult?.domainSimilarity,
        generalSimilarity: dualResult?.generalSimilarity,
        closestDomainTerm: dualResult?.closestDomainTerm,
        closestGeneralTerm: dualResult?.closestGeneralTerm,
        stageTimings,
      },
    };
  }

  if (dualResult) {
    logger.info('Message classified by domain filter', {
      experienceId,
      classification: dualResult.classification,
    });

    return {
      classification: dualResult.classification,
      debug: {
        greetingRegexMatched: false,
        domainSimilarity: dualResult.domainSimilarity,
        generalSimilarity: dualResult.generalSimilarity,
        closestDomainTerm: dualResult.closestDomainTerm,
        closestGeneralTerm: dualResult.closestGeneralTerm,
        domainFilterEnabled: true,
        checkMode,
        modelCheck,
        stageTimings,
      },
    };
  }

  // ── Stage 4: Default — pass through to planner ─────────────────────
  logger.info('Message classified as domain (default pass-through)', { experienceId });
  return {
    classification: 'domain',
    debug: {
      greetingRegexMatched: false,
      domainFilterEnabled: config.domainFilterEnabled,
      checkMode,
      modelCheck,
      stageTimings,
    },
  };
}
