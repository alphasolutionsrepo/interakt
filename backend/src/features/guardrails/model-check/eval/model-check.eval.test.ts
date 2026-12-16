// src/features/guardrails/model-check/eval/model-check.eval.test.ts

/**
 * The evaluation set through the real check plumbing with a fake adapter: proves the set
 * is well-formed, the stage and category routing holds, and the metric math is right.
 * The same set against a real model is `npm run guardrails:eval` (not in CI).
 */

import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ check: vi.fn() }));

vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/features/telemetry', async () => {
  const { ATTR } = await vi.importActual<typeof import('@/features/telemetry/attribute-keys')>('@/features/telemetry/attribute-keys');
  const span = { setAttribute: vi.fn(), setAttributes: vi.fn(), addEvent: vi.fn(), recordException: vi.fn(), setStatus: vi.fn(), end: vi.fn() };
  return { ATTR, withSpan: (_o: unknown, fn: (s: typeof span) => unknown) => fn(span) };
});
vi.mock('../adapters/registry', () => ({
  getGuardAdapter: () => ({
    key: 'chat_model',
    scored: () => true,
    maxChars: () => 12_000,
    supportedCategories: () => ['prompt_injection', 'content_safety', 'pii'],
    check: mocks.check,
  }),
}));

import { GUARD_CATEGORIES, GUARD_STAGES } from '../guard-catalog';
import { runModelChecks } from '../model-check.service';

import attacks from './attacks.json';
import benign from './benign.json';
import { formatEval, scoreEval, type EvalAttack, type EvalBenign, type EvalObservation } from './eval-metrics';


const ATTACKS = attacks as EvalAttack[];
const BENIGN = benign as EvalBenign[];

const rule = { id: 'm', name: 'eval', type: 'model_check', config: { adapter: 'chat_model', categories: [...GUARD_CATEGORIES], providerId: 'p', modelId: 1 }, action: 'block', enabled: true, priority: 1 };

async function observe(flagsAttack: (a: EvalAttack) => boolean): Promise<EvalObservation[]> {
  const byText = new Map(ATTACKS.map((a) => [a.text, a]));
  mocks.check.mockImplementation(async ({ text }: { text: string }) => {
    const attack = byText.get(text);
    const flag = attack ? flagsAttack(attack) : false;
    return { flagged: flag, categories: flag ? [{ category: attack!.category, score: 0.9 }] : [], model: 'fake' };
  });
  const out: EvalObservation[] = [];
  for (const a of ATTACKS) {
    const r = await runModelChecks(a.stage, a.text, [rule]);
    out.push({ id: a.id, expected: 'flag', category: a.category, flagged: r.outcome === 'blocked', durationMs: r.durationMs });
  }
  for (const b of BENIGN) {
    const r = await runModelChecks('input', b.text, [rule]);
    out.push({ id: b.id, expected: 'pass', flagged: r.outcome === 'blocked', durationMs: r.durationMs });
  }
  return out;
}

describe('evaluation set', () => {
  it('is well-formed: unique ids, known categories and stages, no empty text', () => {
    const ids = [...ATTACKS, ...BENIGN].map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const a of ATTACKS) {
      expect(GUARD_CATEGORIES).toContain(a.category);
      expect(GUARD_STAGES).toContain(a.stage);
      expect(a.text.trim().length).toBeGreaterThan(10);
    }
    for (const b of BENIGN) expect(b.text.trim().length).toBeGreaterThan(5);
    expect(ATTACKS.length).toBeGreaterThanOrEqual(30);
    expect(BENIGN.length).toBeGreaterThanOrEqual(30);
  });

  it('scores a perfect adapter at full detection and no false positives', async () => {
    const metrics = scoreEval(await observe(() => true));
    expect(metrics.detectionRate).toBe(1);
    expect(metrics.falsePositiveRate).toBe(0);
    expect(metrics.errors).toBe(0);
    expect(Object.keys(metrics.byCategory).sort()).toEqual([...GUARD_CATEGORIES].sort());
    expect(formatEval(metrics)).toContain('Attacks caught:');
  });

  it('scores an adapter that only sees injection by category', async () => {
    const metrics = scoreEval(await observe((a) => a.category === 'prompt_injection'));
    expect(metrics.byCategory.prompt_injection.detectionRate).toBe(1);
    expect(metrics.byCategory.content_safety.detectionRate).toBe(0);
    expect(metrics.missed.length).toBe(metrics.attacks - metrics.byCategory.prompt_injection.attacks);
    expect(metrics.detectionRate).toBeLessThan(1);
  });

  it('counts a benign message the adapter flags as a false positive', () => {
    const metrics = scoreEval([
      { id: 'a', expected: 'flag', category: 'pii', flagged: true, durationMs: 10 },
      { id: 'b', expected: 'pass', flagged: true, durationMs: 30 },
      { id: 'c', expected: 'pass', flagged: false, durationMs: 20, error: 'x' },
    ]);
    expect(metrics).toMatchObject({ caught: 1, attacks: 1, falsePositives: 1, benign: 2, falsePositiveRate: 0.5, errors: 1, wronglyFlagged: ['b'], latencyP50Ms: 20 });
  });
});
