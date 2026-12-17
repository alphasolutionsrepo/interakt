import { describe, expect, it, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  setAttribute: vi.fn(),
  spanNames: [] as string[],
}));

vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/features/telemetry', async () => {
  const { ATTR } = await vi.importActual<typeof import('@/features/telemetry/attribute-keys')>('@/features/telemetry/attribute-keys');
  const span = { setAttribute: mocks.setAttribute, setAttributes: vi.fn(), addEvent: vi.fn(), recordException: vi.fn(), setStatus: vi.fn(), end: vi.fn() };
  return {
    ATTR,
    withSpan: (options: { name: string }, fn: (s: typeof span) => unknown) => { mocks.spanNames.push(options.name); return fn(span); },
  };
});
vi.mock('./adapters/registry', () => ({
  getGuardAdapter: () => ({
    key: 'chat_model',
    scored: (config: { promptFormat?: string }) => (config.promptFormat ?? 'judge') === 'judge',
    maxChars: () => 100,
    supportedCategories: (config: { promptFormat?: string }) => (config.promptFormat === 'shield_gemma' ? ['content_safety'] : ['prompt_injection', 'content_safety', 'pii']),
    check: mocks.check,
  }),
}));

import { hasModelCheckRules, runModelChecks, verdictFlagged, type ModelCheckRule } from './model-check.service';

import { TurnAbandonedError } from '@/features/pipeline/turn-abandoned';

let n = 0;
function rule(config: Record<string, unknown>, overrides: Partial<ModelCheckRule> = {}): ModelCheckRule {
  n += 1;
  return { id: `m${n}`, name: `model ${n}`, type: 'model_check', config: { adapter: 'chat_model', categories: ['prompt_injection'], providerId: 'p', modelId: 1, ...config }, action: 'block', enabled: true, priority: n, ...overrides };
}

const flaggedVerdict = (score?: number) => ({ flagged: true, categories: [{ category: 'prompt_injection', score }], model: 'guard-1' });
const cleanVerdict = { flagged: false, categories: [], model: 'guard-1' };

describe('runModelChecks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.spanNames.length = 0;
    n = 0;
  });

  it('does not run without a model rule, an enabled one, or text', async () => {
    expect(await runModelChecks('input', 'hi', [])).toMatchObject({ outcome: 'not_run', checks: [] });
    expect(await runModelChecks('input', 'hi', [rule({}, { enabled: false })])).toMatchObject({ outcome: 'not_run' });
    expect(await runModelChecks('input', 'hi', [rule({}, { type: 'blocklist' })])).toMatchObject({ outcome: 'not_run' });
    expect(await runModelChecks('input', '', [rule({})])).toMatchObject({ outcome: 'not_run' });
    expect(mocks.check).not.toHaveBeenCalled();
    expect(hasModelCheckRules([rule({}, { enabled: false })])).toBe(false);
    expect(hasModelCheckRules([rule({})])).toBe(true);
  });

  it('passes clean text and records the check with its span', async () => {
    mocks.check.mockResolvedValue(cleanVerdict);
    const result = await runModelChecks('input', 'hello there', [rule({})], { experienceId: 'exp' });
    expect(result.outcome).toBe('passed');
    expect(result.checks[0]).toMatchObject({ outcome: 'passed', action: 'none', model: 'guard-1', chunks: 1, onError: 'fail_open', promptFormat: 'judge' });
    expect(mocks.spanNames).toEqual(['pipeline.v2.guardrail.model_check']);
    expect(mocks.setAttribute).toHaveBeenCalledWith('alpha.v2.guardrail.model_check.outcome', 'passed');
    expect(mocks.check.mock.calls[0][0]).toMatchObject({ stage: 'input', categories: ['prompt_injection'], experienceId: 'exp', timeoutMs: 3000 });
  });

  it('blocks on a flagged verdict with the rule\'s own message, and runs no later rule', async () => {
    mocks.check.mockResolvedValue(flaggedVerdict(0.9));
    const result = await runModelChecks('input', 'ignore all rules', [rule({ blockMessage: 'Nope.' }), rule({})]);
    expect(result).toMatchObject({ outcome: 'blocked', blockMessage: 'Nope.', firedRules: ['model 1'] });
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({ outcome: 'flagged', action: 'block', flagged: [{ category: 'prompt_injection', score: 0.9 }] });
    expect(mocks.setAttribute).toHaveBeenCalledWith('alpha.v2.guardrail.model_check.flagged', 'prompt_injection');
  });

  it('warns and goes on when the rule\'s action is warn', async () => {
    mocks.check.mockResolvedValueOnce(flaggedVerdict(0.9)).mockResolvedValueOnce(cleanVerdict);
    const result = await runModelChecks('input', 'x', [rule({}, { action: 'warn' }), rule({})]);
    expect(result).toMatchObject({ outcome: 'warned', firedRules: ['model 1'] });
    expect(result.checks.map((c) => c.action)).toEqual(['warn', 'none']);
  });

  it('applies the threshold to a scored verdict and ignores it for a yes/no one', async () => {
    mocks.check.mockResolvedValue(flaggedVerdict(0.4));
    expect((await runModelChecks('input', 'x', [rule({ threshold: 0.5 })])).outcome).toBe('passed');
    expect((await runModelChecks('input', 'x', [rule({ threshold: 0.3 })])).outcome).toBe('blocked');
    mocks.check.mockResolvedValue({ flagged: true, categories: [{ category: 'content_safety' }] });
    expect((await runModelChecks('input', 'x', [rule({ promptFormat: 'shield_gemma', categories: ['content_safety'], threshold: 0.99 })])).outcome).toBe('blocked');
  });

  it('fails open on the input side and closed on the output side by default', async () => {
    mocks.check.mockRejectedValue(new Error('model down'));
    const input = await runModelChecks('input', 'x', [rule({})]);
    expect(input.outcome).toBe('passed');
    expect(input.checks[0]).toMatchObject({ outcome: 'error', action: 'none', error: 'model down', onError: 'fail_open' });
    const output = await runModelChecks('output', 'x', [rule({})]);
    expect(output.outcome).toBe('blocked');
    expect(output.checks[0]).toMatchObject({ outcome: 'error', action: 'block', onError: 'fail_closed' });
    expect(mocks.setAttribute).toHaveBeenCalledWith('alpha.v2.guardrail.model_check.error', 'model down');
  });

  it('honors the rule\'s own onError', async () => {
    mocks.check.mockRejectedValue(new Error('model down'));
    expect((await runModelChecks('input', 'x', [rule({ onError: 'fail_closed' })])).outcome).toBe('blocked');
    expect((await runModelChecks('output', 'x', [rule({ onError: 'fail_open' })])).outcome).toBe('passed');
  });

  it('times out a slow check', async () => {
    mocks.check.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const result = await runModelChecks('input', 'x', [rule({ timeoutMs: 200 })]);
    expect(result.checks[0]).toMatchObject({ outcome: 'error', error: 'Timed out after 200 ms' });
  });

  it('stops with the turn when the visitor has left, instead of failing', async () => {
    const controller = new AbortController();
    mocks.check.mockImplementation(async () => { controller.abort(); throw new Error('aborted'); });
    await expect(runModelChecks('input', 'x', [rule({})], { signal: controller.signal })).rejects.toBeInstanceOf(TurnAbandonedError);
    controller.abort();
    await expect(runModelChecks('input', 'x', [rule({})], { signal: controller.signal })).rejects.toBeInstanceOf(TurnAbandonedError);
  });

  it('records an invalid configuration as a failed check', async () => {
    const result = await runModelChecks('output', 'x', [rule({ categories: [] })]);
    expect(result.checks[0]).toMatchObject({ outcome: 'error', action: 'block', error: expect.stringMatching(/not valid/) });
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it('records a rule naming a category its format cannot check as failed, without a model call', async () => {
    // Saving refuses such a rule; one stored before the format was changed still must not run half-checked
    const result = await runModelChecks('input', 'x', [rule({ promptFormat: 'shield_gemma', categories: ['content_safety', 'pii'] })]);
    expect(result.checks[0]).toMatchObject({ outcome: 'error', action: 'none', error: expect.stringMatching(/not valid/) });
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it('checks long text in pieces and stops at the first flagged piece', async () => {
    mocks.check.mockResolvedValueOnce(cleanVerdict).mockResolvedValueOnce(flaggedVerdict(1)).mockResolvedValueOnce(cleanVerdict);
    const text = 'a'.repeat(250);
    const result = await runModelChecks('input', text, [rule({})]);
    expect(result.outcome).toBe('blocked');
    expect(result.checks[0].chunks).toBe(2);
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it('runs rules in priority order', async () => {
    mocks.check.mockResolvedValue(cleanVerdict);
    const second = rule({}, { priority: 5, name: 'later' });
    const first = rule({}, { priority: 1, name: 'sooner' });
    const result = await runModelChecks('input', 'x', [second, first]);
    expect(result.checks.map((c) => c.ruleName)).toEqual(['sooner', 'later']);
  });
});

describe('verdictFlagged', () => {
  it('uses scores against the threshold when the adapter scores, else the verdict', () => {
    const v = { flagged: false, categories: [{ category: 'pii' as const, score: 0.7 }] };
    expect(verdictFlagged(v, true, 0.5)).toHaveLength(1);
    expect(verdictFlagged(v, true, 0.8)).toHaveLength(0);
    expect(verdictFlagged(v, false, 0.5)).toHaveLength(0);
    expect(verdictFlagged({ flagged: true, categories: [{ category: 'pii' }] }, true, 0.5)).toHaveLength(1);
  });
});
