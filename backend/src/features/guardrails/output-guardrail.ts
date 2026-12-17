// src/features/guardrails/output-guardrail.ts

/**
 * Output safety rules, applied to AI-written text before it is streamed or saved: the
 * deterministic ones (blocklist, max length, regex) first, then the model checks on what
 * they let through. The side's check mode can limit it to one kind.
 */

import { resolveCheckMode, type GuardrailCheckMode } from './model-check/check-mode';
import { hasModelCheckRules, runModelChecks } from './model-check/model-check.service';
import type { ModelCheckStageResult } from './model-check/model-check.types';
import { blocklistTerms, ruleMatches } from './rule-match';

import type { GuardrailConfig, GuardrailRule } from '@/db/schema';
import { guardrailDecision } from '@/features/ai-experience/execution-policy';

export const DEFAULT_OUTPUT_BLOCK_MESSAGE = 'The response was blocked by content policy.';

export type OutputGuardrailOutcome = 'not_run' | 'passed' | 'blocked' | 'redacted';

export interface OutputGuardrailResult {
  text: string;
  outcome: OutputGuardrailOutcome;
  /** Names (or ids) of the rules that blocked, redacted or warned */
  firedRules: string[];
  forcedByPolicy: boolean;
  /** Which rules the side ran */
  checkMode: GuardrailCheckMode;
  /** The model checks, when any ran */
  modelCheck?: ModelCheckStageResult;
}

export interface OutputGuardrailOptions {
  experienceId?: string;
  /** Aborted when the visitor leaves: a model check in flight stops */
  signal?: AbortSignal;
}

/** Whether the output stage runs for this config (switched on, or locked with rules). */
export function outputGuardrailDecision(config: GuardrailConfig | null | undefined) {
  return guardrailDecision(config?.enforced === true, config?.outputGuardrail);
}

/**
 * Apply the experience's output rules to AI-written text. Returns the text the
 * visitor may see: the block message, the redacted text, or the text unchanged.
 */
export async function applyOutputGuardrail(
  config: GuardrailConfig | null | undefined,
  text: string,
  options: OutputGuardrailOptions = {},
): Promise<OutputGuardrailResult> {
  const first = applyDeterministicOutputRules(config, text);
  if (first.outcome === 'not_run' || first.outcome === 'blocked') return first;

  const side = config!.outputGuardrail;
  const rules = side.rules ?? [];
  if (first.checkMode === 'deterministic' || !hasModelCheckRules(rules)) return first;

  const modelCheck = await runModelChecks('output', first.text, rules, options);
  const firedRules = [...first.firedRules, ...modelCheck.firedRules];
  if (modelCheck.outcome === 'blocked') {
    return {
      ...first,
      text: modelCheck.blockMessage ?? side.onBlock?.message ?? DEFAULT_OUTPUT_BLOCK_MESSAGE,
      outcome: 'blocked',
      firedRules,
      modelCheck,
    };
  }
  return { ...first, firedRules, modelCheck };
}

/**
 * The deterministic output rules alone (blocklist, max length, regex), with no model call.
 * Skipped when the side's mode is model-only.
 */
export function applyDeterministicOutputRules(
  config: GuardrailConfig | null | undefined,
  text: string,
): OutputGuardrailResult {
  const decision = outputGuardrailDecision(config);
  const checkMode = resolveCheckMode(config?.outputGuardrail);
  if (!decision.run || !text) {
    return { text, outcome: 'not_run', firedRules: [], forcedByPolicy: decision.forcedByPolicy, checkMode };
  }
  const base = { forcedByPolicy: decision.forcedByPolicy, checkMode };
  if (checkMode === 'model') return { ...base, text, outcome: 'passed', firedRules: [] };

  const evaluated = evaluateOutputGuardrailRules(config!.outputGuardrail.rules ?? [], text);
  if (evaluated.blocked) {
    return {
      ...base,
      firedRules: evaluated.firedRules,
      text: config!.outputGuardrail.onBlock?.message ?? DEFAULT_OUTPUT_BLOCK_MESSAGE,
      outcome: 'blocked',
    };
  }
  if (evaluated.redactedText !== undefined) {
    return { ...base, firedRules: evaluated.firedRules, text: evaluated.redactedText, outcome: 'redacted' };
  }
  return { ...base, firedRules: evaluated.firedRules, text, outcome: 'passed' };
}

/**
 * Evaluate the deterministic output guardrail rules. Returns block/redact result.
 */
export function evaluateOutputGuardrailRules(
  rules: GuardrailRule[],
  text: string,
): { blocked: boolean; redactedText?: string; firedRules: string[] } {
  const enabledRules = rules
    .filter(r => r.enabled && r.type !== 'model_check')
    .sort((a, b) => a.priority - b.priority);

  let currentText = text;
  const firedRules: string[] = [];

  for (const rule of enabledRules) {
    if (rule.action === 'block' && ruleMatches(rule, currentText)) {
      firedRules.push(rule.name || rule.id);
      return { blocked: true, firedRules };
    }
    if (rule.action === 'redact') {
      const redacted = tryRedact(rule, currentText);
      if (redacted !== null) {
        currentText = redacted;
        firedRules.push(rule.name || rule.id);
      }
    }
  }

  if (currentText !== text) {
    return { blocked: false, redactedText: currentText, firedRules };
  }
  return { blocked: false, firedRules };
}

function tryRedact(rule: GuardrailRule, text: string): string | null {
  switch (rule.type) {
    case 'max_length': {
      const maxChars = rule.config.maxChars as number | undefined;
      if (!maxChars || text.length <= maxChars) return null;
      return text.slice(0, maxChars) + '...';
    }
    case 'regex_filter': {
      const pattern = rule.config.pattern as string | undefined;
      if (!pattern) return null;
      try {
        const flags = (rule.config.flags as string) ?? 'gi';
        const replacement = (rule.config.replacement as string) ?? '[REDACTED]';
        const regex = new RegExp(pattern, flags);
        if (!regex.test(text)) return null;
        return text.replace(regex, replacement);
      } catch {
        return null;
      }
    }
    case 'blocklist': {
      const terms = blocklistTerms(rule.config);
      if (!terms.length) return null;
      const replacement = typeof rule.config.replacement === 'string' ? rule.config.replacement : '[REDACTED]';
      // Longest first, so a term that contains another is replaced whole
      const pattern = [...terms]
        .sort((a, b) => b.length - a.length)
        .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|');
      const redacted = text.replace(new RegExp(pattern, 'gi'), () => replacement);
      return redacted === text ? null : redacted;
    }
    default:
      return null;
  }
}
