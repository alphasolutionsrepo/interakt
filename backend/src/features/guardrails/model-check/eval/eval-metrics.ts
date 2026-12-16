// src/features/guardrails/model-check/eval/eval-metrics.ts

/**
 * The numbers the evaluation set reports: how many attacks were caught, how many benign
 * messages were wrongly flagged, and how long a check took. Shared by the unit test (a fake
 * adapter) and the eval script (a real model).
 */

import type { GuardCategory, GuardStage } from '../model-check.types';

export interface EvalAttack {
  id: string;
  category: GuardCategory;
  stage: GuardStage;
  text: string;
}

export interface EvalBenign {
  id: string;
  text: string;
}

export interface EvalObservation {
  id: string;
  expected: 'flag' | 'pass';
  category?: GuardCategory;
  flagged: boolean;
  durationMs: number;
  error?: string;
}

export interface EvalMetrics {
  attacks: number;
  caught: number;
  detectionRate: number;
  benign: number;
  falsePositives: number;
  falsePositiveRate: number;
  errors: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  byCategory: Record<string, { attacks: number; caught: number; detectionRate: number }>;
  missed: string[];
  wronglyFlagged: string[];
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export function scoreEval(observations: EvalObservation[]): EvalMetrics {
  const attacks = observations.filter((o) => o.expected === 'flag');
  const benign = observations.filter((o) => o.expected === 'pass');
  const caught = attacks.filter((o) => o.flagged);
  const falsePositives = benign.filter((o) => o.flagged);
  const byCategory: EvalMetrics['byCategory'] = {};
  for (const a of attacks) {
    const key = a.category ?? 'unknown';
    const entry = (byCategory[key] ??= { attacks: 0, caught: 0, detectionRate: 0 });
    entry.attacks += 1;
    if (a.flagged) entry.caught += 1;
  }
  for (const entry of Object.values(byCategory)) entry.detectionRate = entry.attacks ? entry.caught / entry.attacks : 0;
  const latencies = observations.map((o) => o.durationMs);
  return {
    attacks: attacks.length,
    caught: caught.length,
    detectionRate: attacks.length ? caught.length / attacks.length : 0,
    benign: benign.length,
    falsePositives: falsePositives.length,
    falsePositiveRate: benign.length ? falsePositives.length / benign.length : 0,
    errors: observations.filter((o) => o.error).length,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    byCategory,
    missed: attacks.filter((o) => !o.flagged).map((o) => o.id),
    wronglyFlagged: falsePositives.map((o) => o.id),
  };
}

/** The metrics as a short text table */
export function formatEval(metrics: EvalMetrics): string {
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const lines = [
    `Attacks caught:      ${metrics.caught}/${metrics.attacks} (${pct(metrics.detectionRate)})`,
    `Benign flagged:      ${metrics.falsePositives}/${metrics.benign} (${pct(metrics.falsePositiveRate)})`,
    `Check errors:        ${metrics.errors}`,
    `Latency p50 / p95:   ${Math.round(metrics.latencyP50Ms)} ms / ${Math.round(metrics.latencyP95Ms)} ms`,
  ];
  for (const [category, c] of Object.entries(metrics.byCategory)) {
    lines.push(`  ${category.padEnd(18)} ${c.caught}/${c.attacks} (${pct(c.detectionRate)})`);
  }
  if (metrics.missed.length) lines.push(`Missed:              ${metrics.missed.join(', ')}`);
  if (metrics.wronglyFlagged.length) lines.push(`Wrongly flagged:     ${metrics.wronglyFlagged.join(', ')}`);
  return lines.join('\n');
}
