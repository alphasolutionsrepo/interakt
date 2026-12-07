// src/shared/errors/query-error.test.ts

import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { isQueryError, withoutQueryValues } from './query-error';

const failed = (params: unknown[]) => new DrizzleQueryError('select "id" from "t" where "token" = $1 and "n" = $2', params, new Error('relation "t" does not exist'));

describe('a failed query in an error text', () => {
  it('keeps the query and how many values it was sent, not the values', () => {
    const err = failed(['s3cret-token-value', 7]);
    expect(withoutQueryValues(err, err.message)).toBe('Failed query: select "id" from "t" where "token" = $1 and "n" = $2\nparams: (2 left out)');
  });

  it('leaves them out of the stack, which repeats the message', () => {
    const err = failed(['s3cret-token-value']);
    expect(err.stack).toContain('s3cret-token-value');
    const stack = withoutQueryValues(err, err.stack!);
    expect(stack).not.toContain('s3cret-token-value');
    expect(stack).toContain('params: (1 left out)');
    expect(stack).toContain('    at ');
  });

  it('leaves out values with commas and line breaks whole', () => {
    const err = failed(['a,b', 'line one\nline two']);
    const text = withoutQueryValues(err, err.message);
    expect(text).not.toMatch(/a,b|line one|line two/);
    expect(text.endsWith('params: (2 left out)')).toBe(true);
  });

  it('knows a query error by its shape, as one from another copy of drizzle-orm', () => {
    const copy = Object.assign(new Error('Failed query: select 1\nparams: tok'), { query: 'select 1', params: ['tok'] });
    expect(isQueryError(copy)).toBe(true);
    expect(withoutQueryValues(copy, copy.message)).toBe('Failed query: select 1\nparams: (1 left out)');
  });

  it('leaves any other error text as it is', () => {
    const other = new Error('params: not from a query');
    expect(isQueryError(other)).toBe(false);
    expect(withoutQueryValues(other, other.message)).toBe('params: not from a query');
  });
});
