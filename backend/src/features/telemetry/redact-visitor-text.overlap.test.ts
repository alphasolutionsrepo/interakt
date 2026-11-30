import { describe, expect, it } from 'vitest';
import { redactVisitorText } from './redact-visitor-text';

describe('redactVisitorText, overlapping inputs', () => {
  it('leaves nothing of an input that starts inside an earlier hit and runs past it', () => {
    const out = redactVisitorText('engine said: jane doe 48213 street was refused', {
      query: 'jane doe',
      filterValues: ['doe 48213 street'],
    });
    expect(out).not.toContain('48213');
    expect(out).not.toContain('street');
    expect(out).not.toContain('jane');
    expect(out).toContain('engine said:');
    expect(out).toContain('was refused');
  });
});

describe('redactVisitorText, OData-quoted values', () => {
  it('redacts a value the engine echoes with its apostrophe doubled', () => {
    const out = redactVisitorText(`Invalid expression: rating eq 'O''Brien' is not a number`, { filterValues: ["O'Brien"] });
    expect(out).not.toContain('Brien');
    expect(out).toContain('is not a number');
  });
});
