// src/features/guardrails/model-check/model-check.service.ts

/**
 * Runs a stage's `model_check` rules over a text, in priority order, and says what they
 * decided: passed, warned or blocked. Each rule's check is its own span, so a trace shows
 * which model looked, how long it took and what it found.
 *
 * A check that fails (the model is down, times out, answers nonsense) follows the rule's
 * onError: fail_open lets the text through and records the failure; fail_closed blocks.
 * The defaults differ per stage: a visitor's message is let through (the chat must not go
 * down with the guard model), a reply and retrieved content are held back.
 */

import { getGuardAdapter } from './adapters/registry';
import { isModelCheckRule } from './check-mode';
import { chunkForGuard } from './chunking';
import { DEFAULT_ON_ERROR, DEFAULT_THRESHOLD, DEFAULT_TIMEOUT_MS, GUARD_ADAPTER_INFO } from './guard-catalog';
import type {
  GuardCategory,
  GuardStage,
  GuardVerdict,
  GuardVerdictCategory,
  ModelCheckAppliedAction,
  ModelCheckRecord,
  ModelCheckRuleConfig,
  ModelCheckStageResult,
  OnErrorMode,
} from './model-check.types';
import { readModelCheckConfig } from './model-check.validation';

import { stopIfAbandoned } from '@/features/pipeline/turn-abandoned';
import { ATTR, withSpan } from '@/features/telemetry';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('model-check');

export const MODEL_CHECK_SPAN = 'pipeline.v2.guardrail.model_check';

/** The parts of a guardrail rule the checks read */
export interface ModelCheckRule {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  action: string;
  enabled: boolean;
  priority: number;
}

export interface RunModelChecksOptions {
  experienceId?: string;
  /** The turn's signal: aborted when the visitor leaves or the turn times out */
  signal?: AbortSignal;
}

/** Whether a rule list has a model check to run at all */
export function hasModelCheckRules(rules: ReadonlyArray<{ type: string; enabled?: boolean }> | null | undefined): boolean {
  return (rules ?? []).some((r) => r.enabled !== false && isModelCheckRule(r));
}

/** Whether the verdict counts as flagged: by score against the threshold when it scores, else as it says */
export function verdictFlagged(verdict: GuardVerdict, scored: boolean, threshold: number): GuardVerdictCategory[] {
  if (scored && verdict.categories.some((c) => typeof c.score === 'number')) {
    return verdict.categories.filter((c) => (c.score ?? 1) >= threshold);
  }
  return verdict.flagged ? verdict.categories : [];
}

function appliedAction(action: string): ModelCheckAppliedAction {
  // A redaction needs the spans an adapter marks; none does yet, so a hit holds the text back
  return action === 'warn' || action === 'reroute' ? 'warn' : 'block';
}

export async function runModelChecks(
  stage: GuardStage,
  text: string,
  rules: ReadonlyArray<ModelCheckRule>,
  options: RunModelChecksOptions = {},
): Promise<ModelCheckStageResult> {
  const t0 = performance.now();
  const checks: ModelCheckRecord[] = [];
  const firedRules: string[] = [];
  let blockMessage: string | undefined;
  let outcome: ModelCheckStageResult['outcome'] = 'not_run';

  const toRun = rules
    .filter((r) => r.enabled && isModelCheckRule(r))
    .sort((a, b) => a.priority - b.priority);
  if (!toRun.length || !text) {
    return { outcome, firedRules, checks, durationMs: performance.now() - t0 };
  }
  outcome = 'passed';

  for (const rule of toRun) {
    const record = await checkOneRule(stage, text, rule, options);
    checks.push(record);
    if (record.action === 'block') {
      firedRules.push(rule.name || rule.id);
      outcome = 'blocked';
      const config = readModelCheckConfig(rule.config);
      blockMessage = config?.blockMessage || undefined;
      break;
    }
    if (record.action === 'warn') {
      firedRules.push(rule.name || rule.id);
      if (outcome === 'passed') outcome = 'warned';
    }
  }

  return { outcome, firedRules, checks, blockMessage, durationMs: performance.now() - t0 };
}

async function checkOneRule(
  stage: GuardStage,
  text: string,
  rule: ModelCheckRule,
  options: RunModelChecksOptions,
): Promise<ModelCheckRecord> {
  const config = readModelCheckConfig(rule.config);
  const onError: OnErrorMode = config?.onError ?? DEFAULT_ON_ERROR[stage];
  const base = {
    ruleId: rule.id,
    ruleName: rule.name || rule.id,
    stage,
    adapter: config?.adapter ?? ((rule.config?.adapter as ModelCheckRecord['adapter']) ?? 'chat_model'),
    promptFormat: config?.adapter === 'chat_model' ? config.promptFormat ?? 'judge' : undefined,
    categories: config?.categories ?? [],
    onError,
  };

  return withSpan(
    {
      name: MODEL_CHECK_SPAN,
      experienceId: options.experienceId,
      attributes: {
        [ATTR.V2_GUARDRAIL_MODEL_CHECK_STAGE]: stage,
        [ATTR.V2_GUARDRAIL_MODEL_CHECK_RULE]: base.ruleName,
        [ATTR.V2_GUARDRAIL_MODEL_CHECK_ADAPTER]: base.adapter,
        [ATTR.V2_GUARDRAIL_MODEL_CHECK_CATEGORIES]: base.categories.join(','),
        [ATTR.V2_GUARDRAIL_MODEL_CHECK_ON_ERROR]: onError,
        ...(base.promptFormat ? { [ATTR.V2_GUARDRAIL_MODEL_CHECK_PROMPT_FORMAT]: base.promptFormat } : {}),
      },
      errorFor: (record: ModelCheckRecord) => record.error,
    },
    async (span) => {
      const t0 = performance.now();
      const finish = (partial: Omit<ModelCheckRecord, keyof typeof base | 'durationMs'>): ModelCheckRecord => {
        const record: ModelCheckRecord = { ...base, ...partial, durationMs: Math.round(performance.now() - t0) };
        span.setAttribute(ATTR.V2_GUARDRAIL_MODEL_CHECK_MODEL, record.model);
        span.setAttribute(ATTR.V2_GUARDRAIL_MODEL_CHECK_OUTCOME, record.outcome);
        span.setAttribute(ATTR.V2_GUARDRAIL_MODEL_CHECK_ACTION, record.action);
        span.setAttribute(ATTR.V2_GUARDRAIL_MODEL_CHECK_DURATION_MS, record.durationMs);
        span.setAttribute(ATTR.V2_GUARDRAIL_MODEL_CHECK_CHUNKS, record.chunks);
        if (record.flagged.length) {
          span.setAttribute(ATTR.V2_GUARDRAIL_MODEL_CHECK_FLAGGED, record.flagged.map((f) => f.category).join(','));
          span.setAttribute(
            ATTR.V2_GUARDRAIL_MODEL_CHECK_SCORES,
            record.flagged.map((f) => `${f.category}${f.score !== undefined ? `=${f.score.toFixed(2)}` : ''}${f.detail ? ` (${f.detail})` : ''}`).join(', '),
          );
        }
        if (record.error) span.setAttribute(ATTR.V2_GUARDRAIL_MODEL_CHECK_ERROR, record.error);
        return record;
      };
      // What the rule asked for, when the call never got as far as telling us the model's key
      const intendedModel = !config ? 'unknown' : config.modelId ? `model ${config.modelId}` : GUARD_ADAPTER_INFO[config.adapter].label;
      const failed = (error: string): ModelCheckRecord => {
        logger.warn('Model check failed', { stage, rule: base.ruleName, onError, error, experienceId: options.experienceId });
        return finish({
          model: intendedModel,
          outcome: 'error',
          action: onError === 'fail_closed' ? 'block' : 'none',
          flagged: [],
          chunks: 0,
          error,
        });
      };

      if (!config) return failed('The rule\'s configuration is not valid');
      const adapter = getGuardAdapter(config.adapter);
      const supported = adapter.supportedCategories(config);
      const categories: GuardCategory[] = config.categories.filter((c) => supported.includes(c));
      if (!categories.length) return failed('The adapter cannot check any of the rule\'s categories');

      const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS[stage];
      const scored = adapter.scored(config);
      const threshold = config.threshold ?? DEFAULT_THRESHOLD;
      const chunks = chunkForGuard(text, adapter.maxChars(config));
      let model = intendedModel;
      let flagged: GuardVerdictCategory[] = [];
      let checked = 0;

      try {
        for (const chunk of chunks) {
          stopIfAbandoned(options.signal, `the ${base.ruleName} check`);
          const timeout = AbortSignal.timeout(timeoutMs);
          const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
          let verdict: GuardVerdict;
          try {
            verdict = await adapter.check({
              text: chunk,
              stage,
              categories,
              config,
              experienceId: options.experienceId,
              signal,
              timeoutMs,
            });
          } catch (error) {
            // The turn is over: the check stops with it, it didn't fail
            stopIfAbandoned(options.signal, `the ${base.ruleName} check`);
            if (timeout.aborted) throw new Error(`Timed out after ${timeoutMs} ms`);
            throw error;
          }
          checked += 1;
          if (verdict.model) model = verdict.model;
          flagged = verdictFlagged(verdict, scored, threshold);
          if (flagged.length) break;
        }
      } catch (error) {
        stopIfAbandoned(options.signal, `the ${base.ruleName} check`);
        const message = error instanceof Error ? error.message : String(error);
        return finish({
          model,
          outcome: 'error',
          action: onError === 'fail_closed' ? 'block' : 'none',
          flagged: [],
          chunks: checked,
          error: message,
        });
      }

      if (flagged.length) {
        logger.info('Model check flagged text', {
          stage, rule: base.ruleName, categories: flagged.map((f) => f.category), action: rule.action, experienceId: options.experienceId,
        });
      }
      return finish({
        model,
        outcome: flagged.length ? 'flagged' : 'passed',
        action: flagged.length ? appliedAction(rule.action) : 'none',
        flagged,
        chunks: checked,
      });
    },
  );
}

/** A compact description of the checks for the playground and the classification event */
export function summarizeChecks(result: ModelCheckStageResult | null | undefined): ModelCheckSummary | undefined {
  if (!result || result.outcome === 'not_run') return undefined;
  return {
    outcome: result.outcome,
    firedRules: result.firedRules,
    checks: result.checks.map((c) => ({
      rule: c.ruleName,
      stage: c.stage,
      adapter: c.adapter,
      model: c.model,
      outcome: c.outcome,
      action: c.action,
      flagged: c.flagged.map((f) => f.category),
      durationMs: c.durationMs,
      error: c.error,
    })),
    durationMs: Math.round(result.durationMs),
  };
}

export interface ModelCheckSummary {
  outcome: ModelCheckStageResult['outcome'];
  firedRules: string[];
  checks: Array<{
    rule: string;
    stage: GuardStage;
    adapter: string;
    model: string;
    outcome: ModelCheckRecord['outcome'];
    action: ModelCheckAppliedAction;
    flagged: GuardCategory[];
    durationMs: number;
    error?: string;
  }>;
  durationMs: number;
}

export type { ModelCheckRuleConfig };
