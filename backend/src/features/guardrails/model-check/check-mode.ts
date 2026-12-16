// src/features/guardrails/model-check/check-mode.ts

/**
 * Which kind of rules a guardrail side runs: the deterministic ones (blocklist, regex,
 * length, topic gate), the model checks, or both. Absent means both, which is what every
 * side did before model checks existed, so stored configs keep their meaning.
 */

export const GUARDRAIL_CHECK_MODES = ['deterministic', 'model', 'both'] as const;
export type GuardrailCheckMode = (typeof GUARDRAIL_CHECK_MODES)[number];

export const GUARDRAIL_CHECK_MODE_LABELS: Record<GuardrailCheckMode, string> = {
  deterministic: 'Deterministic',
  model: 'Model-based',
  both: 'Both',
};

export const MODEL_CHECK_RULE_TYPE = 'model_check';

interface StageLike {
  checkMode?: unknown;
  rules?: unknown[];
}

export function resolveCheckMode(stage: StageLike | null | undefined): GuardrailCheckMode {
  const mode = stage?.checkMode;
  return mode === 'deterministic' || mode === 'model' ? mode : 'both';
}

export function isModelCheckRule(rule: { type: string }): boolean {
  return rule.type === MODEL_CHECK_RULE_TYPE;
}

/** Whether the mode lets this rule run */
export function ruleAllowedByMode(rule: { type: string }, mode: GuardrailCheckMode): boolean {
  if (mode === 'both') return true;
  return mode === 'model' ? isModelCheckRule(rule) : !isModelCheckRule(rule);
}

/** The enabled rules the side's mode lets run */
export function activeRules<T extends { type: string; enabled?: boolean }>(
  stage: { checkMode?: unknown; rules?: T[] } | null | undefined,
): T[] {
  const mode = resolveCheckMode(stage);
  const rules: T[] = stage?.rules ?? [];
  return rules.filter((r) => r.enabled !== false && ruleAllowedByMode(r, mode));
}
