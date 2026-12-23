// src/features/guardrails/output-guardrail.model-check.test.ts

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ runModelChecks: vi.fn() }));
vi.mock('./model-check/model-check.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./model-check/model-check.service')>();
  return { ...actual, runModelChecks: mocks.runModelChecks };
});

import { applyOutputGuardrail } from './output-guardrail';

import type { GuardrailConfig, GuardrailRule } from '@/db/schema';

const blocklist: GuardrailRule = { id: 'b', name: 'words', type: 'blocklist', config: { terms: ['secret'] }, action: 'block', enabled: true, priority: 1 };
const redact: GuardrailRule = { id: 'r', name: 'digits', type: 'regex_filter', config: { pattern: '\\d+', replacement: '#' }, action: 'redact', enabled: true, priority: 2 };
const modelRule: GuardrailRule = { id: 'm', name: 'safety', type: 'model_check', config: { adapter: 'chat_model', categories: ['content_safety'], providerId: 'p', modelId: 1 }, action: 'block', enabled: true, priority: 20 };

function config(rules: GuardrailRule[], checkMode?: 'deterministic' | 'model' | 'both'): GuardrailConfig {
  return {
    inputGuardrail: { enabled: false, rules: [], onBlock: { message: '' } },
    outputGuardrail: { enabled: true, checkMode, rules, onBlock: { message: 'Held back.' } },
  };
}

const blocked = { outcome: 'blocked', firedRules: ['safety'], checks: [], durationMs: 5 };
const warned = { outcome: 'warned', firedRules: ['safety'], checks: [], durationMs: 5 };
const passed = { outcome: 'passed', firedRules: [], checks: [], durationMs: 5 };

describe('applyOutputGuardrail with model checks', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.runModelChecks.mockResolvedValue(passed); });

  it('runs the model check on the text the deterministic rules let through', async () => {
    const r = await applyOutputGuardrail(config([redact, modelRule]), 'call 123', { experienceId: 'e' });
    expect(r).toMatchObject({ outcome: 'redacted', text: 'call #', firedRules: ['digits'], checkMode: 'both' });
    expect(mocks.runModelChecks).toHaveBeenCalledWith('output', 'call #', [redact, modelRule], expect.objectContaining({ experienceId: 'e' }));
  });

  it('does not call the model when a deterministic rule already blocked', async () => {
    const r = await applyOutputGuardrail(config([blocklist, modelRule]), 'a secret');
    expect(r.outcome).toBe('blocked');
    expect(mocks.runModelChecks).not.toHaveBeenCalled();
  });

  it('replaces the text with the block message when the model blocks', async () => {
    mocks.runModelChecks.mockResolvedValue(blocked);
    const r = await applyOutputGuardrail(config([modelRule]), 'something awful');
    expect(r).toMatchObject({ outcome: 'blocked', text: 'Held back.', firedRules: ['safety'] });
    expect(r.modelCheck).toBe(blocked);
    mocks.runModelChecks.mockResolvedValue({ ...blocked, blockMessage: 'Own message' });
    expect((await applyOutputGuardrail(config([modelRule]), 'x')).text).toBe('Own message');
  });

  it('keeps the text and names the rule when the model warns', async () => {
    mocks.runModelChecks.mockResolvedValue(warned);
    expect(await applyOutputGuardrail(config([modelRule]), 'fine')).toMatchObject({ outcome: 'passed', text: 'fine', firedRules: ['safety'] });
  });

  it('in deterministic mode never calls the model', async () => {
    const r = await applyOutputGuardrail(config([blocklist, modelRule], 'deterministic'), 'ok');
    expect(r).toMatchObject({ outcome: 'passed', checkMode: 'deterministic' });
    expect(mocks.runModelChecks).not.toHaveBeenCalled();
  });

  it('in model mode skips the deterministic rules', async () => {
    const r = await applyOutputGuardrail(config([blocklist, modelRule], 'model'), 'a secret');
    expect(r).toMatchObject({ outcome: 'passed', text: 'a secret', checkMode: 'model' });
    expect(mocks.runModelChecks).toHaveBeenCalledTimes(1);
  });

  it('passes text untouched on a model-only side whose only rules are deterministic', async () => {
    const r = await applyOutputGuardrail(config([blocklist], 'model'), 'a secret');
    expect(r).toMatchObject({ outcome: 'passed', text: 'a secret', firedRules: [] });
    expect(mocks.runModelChecks).not.toHaveBeenCalled();
  });

  it('makes no model call without a model rule', async () => {
    await applyOutputGuardrail(config([blocklist]), 'ok');
    expect(mocks.runModelChecks).not.toHaveBeenCalled();
  });
});
