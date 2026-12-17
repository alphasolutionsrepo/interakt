import { describe, it, expect } from 'vitest';

import { applyOutputGuardrail } from './output-guardrail';

import type { GuardrailConfig, GuardrailRule } from '@/db/schema';


let n = 0;
function rule(overrides: Partial<GuardrailRule>): GuardrailRule {
  n += 1;
  return {
    id: `r${n}`,
    name: `rule ${n}`,
    type: 'blocklist',
    config: {},
    action: 'block',
    enabled: true,
    priority: n,
    ...overrides,
  };
}

function config(
  rules: GuardrailRule[],
  opts: { enabled?: boolean; enforced?: boolean; message?: string } = {},
): GuardrailConfig {
  return {
    inputGuardrail: { enabled: false, rules: [], onBlock: { message: '' } },
    outputGuardrail: {
      enabled: opts.enabled ?? true,
      rules,
      onBlock: { message: opts.message as string },
    },
    enforced: opts.enforced,
  };
}

describe('applyOutputGuardrail', () => {
  it('does not run when the stage is off and the experience is not locked', async () => {
    const cfg = config([rule({ config: { terms: ['secret'] } })], { enabled: false });
    expect(await applyOutputGuardrail(cfg, 'a secret')).toEqual({
      text: 'a secret', outcome: 'not_run', firedRules: [], forcedByPolicy: false, checkMode: 'both',
    });
  });

  it('does not run without a config or for empty text', async () => {
    expect((await applyOutputGuardrail(null, 'hello')).outcome).toBe('not_run');
    expect((await applyOutputGuardrail(undefined, 'hello')).text).toBe('hello');
    const cfg = config([rule({ type: 'max_length', config: { maxChars: 1 } })]);
    expect((await applyOutputGuardrail(cfg, '')).outcome).toBe('not_run');
  });

  it('runs a locked experience with rules even when the stage is off', async () => {
    const cfg = config([rule({ config: { terms: ['secret'] }, name: 'no secrets' })], {
      enabled: false, enforced: true, message: 'nope',
    });
    expect(await applyOutputGuardrail(cfg, 'a secret')).toEqual({
      text: 'nope', outcome: 'blocked', firedRules: ['no secrets'], forcedByPolicy: true, checkMode: 'both',
    });
  });

  it('does not run a locked experience that has no rules', async () => {
    expect((await applyOutputGuardrail(config([], { enabled: false, enforced: true }), 'x')).outcome).toBe('not_run');
  });

  it('blocks on a blocklist term, ignoring case', async () => {
    const cfg = config([rule({ config: { terms: ['Forbidden'] } })], { message: 'BLOCKED' });
    const result = await applyOutputGuardrail(cfg, 'this is FORBIDDEN stuff');
    expect(result.outcome).toBe('blocked');
    expect(result.text).toBe('BLOCKED');
    expect((await applyOutputGuardrail(cfg, 'all good')).outcome).toBe('passed');
  });

  it('uses the default block message when none is set', async () => {
    const cfg = config([rule({ config: { terms: ['bad'] } })]);
    expect((await applyOutputGuardrail(cfg, 'bad')).text).toBe('The response was blocked by content policy.');
  });

  it('blocks text over max_length and passes text within it', async () => {
    const cfg = config([rule({ type: 'max_length', config: { maxChars: 10 } })], { message: 'too long' });
    expect((await applyOutputGuardrail(cfg, 'x'.repeat(11))).text).toBe('too long');
    expect(await applyOutputGuardrail(cfg, 'x'.repeat(10))).toMatchObject({ outcome: 'passed', text: 'x'.repeat(10) });
  });

  it('truncates with an ellipsis when max_length redacts', async () => {
    const cfg = config([rule({ type: 'max_length', action: 'redact', config: { maxChars: 5 }, name: 'short' })]);
    expect(await applyOutputGuardrail(cfg, 'abcdefghij')).toMatchObject({
      outcome: 'redacted', text: 'abcde...', firedRules: ['short'],
    });
  });

  it('redacts a regex match with its replacement, or [REDACTED] by default', async () => {
    const custom = config([rule({ type: 'regex_filter', action: 'redact', config: { pattern: '\\d{4}', replacement: '####' } })]);
    expect((await applyOutputGuardrail(custom, 'pin 1234 and 5678')).text).toBe('pin #### and ####');
    const plain = config([rule({ type: 'regex_filter', action: 'redact', config: { pattern: '\\d{4}' } })]);
    expect((await applyOutputGuardrail(plain, 'pin 1234')).text).toBe('pin [REDACTED]');
  });

  it('redacts to an empty string when the replacement is empty and the match is the whole text', async () => {
    const cfg = config([rule({ type: 'regex_filter', action: 'redact', config: { pattern: '^.*$', replacement: '' }, name: 'wipe' })]);
    expect(await applyOutputGuardrail(cfg, 'secret answer')).toMatchObject({
      outcome: 'redacted', text: '', firedRules: ['wipe'],
    });
  });

  it('ignores an invalid regex', async () => {
    const block = config([rule({ type: 'regex_filter', config: { pattern: '(' } })]);
    expect((await applyOutputGuardrail(block, 'text')).outcome).toBe('passed');
    const redact = config([rule({ type: 'regex_filter', action: 'redact', config: { pattern: '(' } })]);
    expect(await applyOutputGuardrail(redact, 'text')).toMatchObject({ outcome: 'passed', text: 'text', firedRules: [] });
  });

  it('skips disabled rules', async () => {
    const cfg = config([rule({ enabled: false, config: { terms: ['bad'] } })]);
    expect((await applyOutputGuardrail(cfg, 'bad')).outcome).toBe('passed');
  });

  it('applies rules in priority order, so a later block sees redacted text', async () => {
    const rules = [
      rule({ priority: 2, config: { terms: ['secret'] }, name: 'block' }),
      rule({ priority: 1, type: 'regex_filter', action: 'redact', config: { pattern: 'secret', replacement: 'xxx' }, name: 'redact' }),
    ];
    const result = await applyOutputGuardrail(config(rules), 'a secret');
    expect(result).toMatchObject({ outcome: 'redacted', text: 'a xxx', firedRules: ['redact'] });
  });

  it('reports a block by a rule after an earlier redact in firedRules', async () => {
    const rules = [
      rule({ priority: 1, type: 'regex_filter', action: 'redact', config: { pattern: 'a', replacement: 'b' }, name: 'redact' }),
      rule({ priority: 2, config: { terms: ['bbb'] }, name: 'block' }),
    ];
    const result = await applyOutputGuardrail(config(rules, { message: 'M' }), 'aaa');
    expect(result).toMatchObject({ outcome: 'blocked', text: 'M', firedRules: ['redact', 'block'] });
  });

  it('names a fired rule by its id when it has no name', async () => {
    const cfg = config([rule({ id: 'rule-x', name: '', config: { terms: ['bad'] } })]);
    expect((await applyOutputGuardrail(cfg, 'bad')).firedRules).toEqual(['rule-x']);
  });
  describe('blocklist rule set to redact', () => {
    const redactRule = (config: Record<string, unknown>) =>
      rule({ action: 'redact', name: 'words', config });

    it('replaces every case-variant occurrence with [REDACTED]', async () => {
      const cfg = config([redactRule({ terms: ['secret'] })]);
      const result = await applyOutputGuardrail(cfg, 'Secret, SECRET and secret.');
      expect(result.text).toBe('[REDACTED], [REDACTED] and [REDACTED].');
      expect(result.outcome).toBe('redacted');
      expect(result.firedRules).toContain('words');
    });

    it('uses the configured replacement literally', async () => {
      const cfg = config([redactRule({ terms: ['secret'], replacement: '$&***' })]);
      expect((await applyOutputGuardrail(cfg, 'a secret')).text).toBe('a $&***');
    });

    it('treats terms as plain text, not patterns', async () => {
      const cfg = config([redactRule({ terms: ['a.c'] })]);
      expect((await applyOutputGuardrail(cfg, 'abc a.c')).text).toBe('abc [REDACTED]');
    });

    it('passes the text through when no term matches', async () => {
      const cfg = config([redactRule({ terms: ['secret'] })]);
      expect(await applyOutputGuardrail(cfg, 'all fine')).toMatchObject({
        text: 'all fine', outcome: 'passed', firedRules: [],
      });
    });

    it('ignores non-string and empty terms', async () => {
      const cfg = config([redactRule({ terms: [null, 42, '', 'secret'] })]);
      expect((await applyOutputGuardrail(cfg, 'a secret 42')).text).toBe('a [REDACTED] 42');
      const none = config([redactRule({ terms: [null, ''] })]);
      expect((await applyOutputGuardrail(none, 'anything')).outcome).toBe('passed');
    });

    it('replaces the longer term whole when terms overlap', async () => {
      const cfg = config([redactRule({ terms: ['card', 'card number'] })]);
      expect((await applyOutputGuardrail(cfg, 'your card number and card')).text).toBe('your [REDACTED] and [REDACTED]');
    });
  });
});
