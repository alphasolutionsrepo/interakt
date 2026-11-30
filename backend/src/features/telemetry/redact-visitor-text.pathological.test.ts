// src/features/telemetry/redact-visitor-text.pathological.test.ts

/**
 * What the visitor types is what an engine echoes, so what redaction costs must not depend on
 * how it is shaped: long candidates that nearly match a long text, whitespace runs, alternating
 * patterns. Each case finishes within a small budget and never returns the raw text.
 */

import { describe, expect, it } from 'vitest';

import { REDACTION_FAILED_TEXT, redactVisitorText } from './redact-visitor-text';

const BUDGET_MS = 200;
const timed = (fn: () => string) => { const t = Date.now(); const out = fn(); return { out, ms: Date.now() - t }; };
const report = (name: string, ms: number) => process.stdout.write(`[perf] ${name}: ${ms} ms\n`);
/** Nothing here matches, so the text may come back as it is; or the fixed text if the limit was passed; never part of it */
const safe = (out: string, raw: string) => out === REDACTION_FAILED_TEXT || out === raw;

describe('redaction cost does not depend on the shape of the text', () => {
  it('the reviewer case: 20,000 "a" against a query and 49 values of "a"*k + "b"', () => {
    const text = 'a'.repeat(20_000);
    const inputs = { query: 'a'.repeat(1999) + 'b', filterValues: Array.from({ length: 49 }, (_, i) => 'a'.repeat(1999 - i) + 'b') };
    const { out, ms } = timed(() => redactVisitorText(text, inputs));
    report('a*20000 vs 50 near-matching candidates', ms);
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(out).not.toBe(text);
  });

  it('the same with spaces: "a a a ..." against "a a ... b" candidates', () => {
    const text = 'a '.repeat(10_000);
    const inputs = { query: `${'a '.repeat(999)}b`, filterValues: Array.from({ length: 49 }, (_, i) => `${'a '.repeat(999 - i)}b`) };
    const { out, ms } = timed(() => redactVisitorText(text, inputs));
    report('"a " * 10000 vs 50 near-matching candidates', ms);
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(out).not.toBe(text);
  });

  it('candidates that start with the odd character: "b" + "a"*k against "a"*20000', () => {
    const text = 'a'.repeat(20_000);
    const inputs = { filterValues: Array.from({ length: 50 }, (_, i) => 'b' + 'a'.repeat(1900 - i)) };
    const { out, ms } = timed(() => redactVisitorText(text, inputs));
    report('"b"+"a"*k vs a*20000', ms);
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(safe(out, text)).toBe(true);
  });

  it('alternating patterns "ab"*k against "ab"*10000 with a last-character miss', () => {
    const text = 'ab'.repeat(10_000);
    const inputs = { query: 'ab'.repeat(999) + 'c', filterValues: Array.from({ length: 49 }, (_, i) => 'ab'.repeat(900 - i) + 'ac') };
    const { out, ms } = timed(() => redactVisitorText(text, inputs));
    report('(ab)*k vs (ab)*10000', ms);
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(safe(out, text)).toBe(true);
  });

  it('long whitespace runs in the text and in the candidates', () => {
    const text = `x${' '.repeat(19_000)}y${' '.repeat(900)}z`;
    const inputs = { query: `x${' '.repeat(3000)}y`, filterValues: Array.from({ length: 49 }, (_, i) => `x${' '.repeat(500 + i)}q`) };
    const { out, ms } = timed(() => redactVisitorText(text, inputs));
    report('whitespace runs', ms);
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(out).toContain('[redacted:query]');
  });

  it('a cut-short scan over a long prefix repeated everywhere', () => {
    const text = 'abcdefgh'.repeat(2_500);
    const inputs = { filterValues: Array.from({ length: 50 }, (_, i) => 'abcdefgh'.repeat(240 - i) + 'zzz') };
    const { out, ms } = timed(() => redactVisitorText(text, inputs));
    report('cut-short scan over a repeated prefix', ms);
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(safe(out, text)).toBe(true);
  });

  it('hands back the fixed text, not the raw one, when a text takes more work than the limit', () => {
    const text = 'a'.repeat(20_000);
    const inputs = { query: 'a'.repeat(1999) + 'b', filterValues: Array.from({ length: 49 }, (_, i) => 'a'.repeat(1999 - i) + 'b') };
    expect(redactVisitorText(text, inputs)).toBe(REDACTION_FAILED_TEXT);
  });

  it('still redacts a long text that matches, in one pass', () => {
    const text = `${'x'.repeat(5000)} [${'secret words '.repeat(100).trim()}] ${'y'.repeat(5000)}`;
    const out = redactVisitorText(text, { query: 'secret words '.repeat(100).trim() });
    expect(out).toBe(`${'x'.repeat(5000)} [redacted:query] ${'y'.repeat(5000)}`);
  });
});
