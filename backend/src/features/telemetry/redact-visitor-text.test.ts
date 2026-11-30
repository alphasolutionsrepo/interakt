// src/features/telemetry/redact-visitor-text.test.ts

import { describe, expect, it } from 'vitest';

import {
  attachVisitorInputs,
  currentVisitorInputs,
  inputsOfRequest,
  redactVisitorText,
  runWithVisitorInputs,
  visitorInputsFor,
  visitorInputsFromAttributes,
} from './redact-visitor-text';

const Q = '[redacted:query]';
const V = '[redacted:value]';

describe('redactVisitorText', () => {
  it('replaces a query the engine wrapped in brackets, brackets included', () => {
    expect(redactVisitorText('Failed to parse query [jane AND (order 48213]', { query: 'jane AND (order 48213' }))
      .toBe(`Failed to parse query ${Q}`);
  });

  it('replaces a filter value in quotes, quotes included, keeping the field name', () => {
    expect(redactVisitorText(`"jane-doe-48213" isn't a valid value for rating`, { filterValues: ['jane-doe-48213'] }))
      .toBe(`${V} isn't a valid value for rating`);
  });

  it('replaces a bare value inside a sentence', () => {
    expect(redactVisitorText('rating: value abc is not a number', { filterValues: ['abc'] })).toBe(`rating: value ${V} is not a number`);
  });

  it('matches regardless of case', () => {
    expect(redactVisitorText('Unknown term JANE.Doe here', { query: 'jane.doe' })).toBe(`Unknown term ${Q} here`);
  });

  it('replaces every occurrence, of every input', () => {
    expect(redactVisitorText('red is not red; blue is not shirts', { query: 'shirts', filterValues: ['red', 'blue'] }))
      .toBe(`${V} is not ${V}; ${V} is not ${Q}`);
  });

  it('replaces the JSON-escaped forms of an input', () => {
    const query = 'say "hi"\nthere';
    const once = JSON.stringify(`bad query: ${query}`);
    expect(redactVisitorText(once, { query })).toBe(JSON.stringify(`bad query: ${Q}`));
    const twice = JSON.stringify(once);
    expect(redactVisitorText(twice, { query })).toBe(JSON.stringify(JSON.stringify(`bad query: ${Q}`)));
  });

  it('replaces a JSON-quoted value (escaped quotes) with the wrapper', () => {
    expect(redactVisitorText('{"reason":"\\"jane-48213\\" is bad"}', { filterValues: ['jane-48213'] })).toBe(`{"reason":"${V} is bad"}`);
  });

  it('replaces regex characters in the input literally', () => {
    expect(redactVisitorText('Failed to parse query [a.b* AND (c+]', { query: 'a.b* AND (c+' })).toBe(`Failed to parse query ${Q}`);
  });

  it('replaces an echo cut short by the engine (a prefix followed by an ellipsis)', () => {
    const value = 'jane-doe-48213-and-more-words';
    expect(redactVisitorText(`"${value.slice(0, 14)}…" isn't valid`, { filterValues: [value] })).toBe(`${V} isn't valid`);
    expect(redactVisitorText(`Failed to parse query [${value.slice(0, 14)}...`, { query: value })).toBe(`Failed to parse query ${Q}`);
  });

  it('writes the query placeholder for the query and the value placeholder for a value equal to it', () => {
    expect(redactVisitorText('bad shirts', { query: 'shirts', filterValues: ['shirts'] })).toBe(`bad ${Q}`);
  });

  it('prefers the longer input where one contains the other', () => {
    expect(redactVisitorText('no match for red shirts', { query: 'red shirts', filterValues: ['red'] })).toBe(`no match for ${Q}`);
  });

  it('leaves a message that repeats nothing as it is', () => {
    expect(redactVisitorText('all shards failed', { query: 'shirts', filterValues: ['red'] })).toBe('all shards failed');
  });

  it('does nothing without inputs, with empty or blank ones', () => {
    expect(redactVisitorText('some text', {})).toBe('some text');
    expect(redactVisitorText('some text', { query: '', filterValues: ['', '   ', null, undefined, {}] })).toBe('some text');
  });

  it('flattens arrays and stringifies numbers and booleans', () => {
    expect(redactVisitorText('price 12345 or true', { filterValues: [[12345], true] })).toBe(`price ${V} or ${V}`);
  });

  describe('short inputs', () => {
    it('does not blank out letters of other words for a 1 or 2 character query', () => {
      const message = 'Failed to parse the query: unexpected token near "a"';
      expect(redactVisitorText(message, { query: 'a' })).toBe(`Failed to parse the query: unexpected token near ${Q}`);
      expect(redactVisitorText('number is not a valid option', { filterValues: ['no'] })).toBe('number is not a valid option');
    });

    it('still replaces a short input where it stands alone in brackets or quotes', () => {
      expect(redactVisitorText('Failed to parse query [ab]', { query: 'ab' })).toBe(`Failed to parse query ${Q}`);
      expect(redactVisitorText(`"x" isn't a valid value for size`, { filterValues: ['x'] })).toBe(`${V} isn't a valid value for size`);
    });

    it('replaces an input of the minimum length (3) bare', () => {
      expect(redactVisitorText('no results for red', { filterValues: ['red'] })).toBe(`no results for ${V}`);
    });
  });

  it('is stable: redacting redacted text changes nothing', () => {
    const once = redactVisitorText('Failed to parse query [jane]', { query: 'jane' });
    expect(redactVisitorText(once, { query: 'jane' })).toBe(once);
  });
});

describe('inputsOfRequest', () => {
  it('takes the query and every filter value, also from nested groups', () => {
    const inputs = inputsOfRequest({
      query: 'shirts',
      filters: [{ field: 'color', value: 'red' }, { and: [{ field: 'size', value: ['s', 'm'] }, { or: [{ field: 'brand', value: 'acme' }] }] }],
    });
    expect(inputs.query).toBe('shirts');
    expect(inputs.filterValues).toEqual(['red', ['s', 'm'], 'acme']);
  });

  it('handles a request without filters or a query', () => {
    expect(inputsOfRequest({})).toEqual({ query: undefined, filterValues: [] });
    expect(inputsOfRequest(undefined)).toEqual({ query: undefined, filterValues: [] });
  });
});

describe('visitor inputs in scope', () => {
  it('are known below runWithVisitorInputs and not outside it', async () => {
    expect(currentVisitorInputs()).toEqual({});
    await runWithVisitorInputs({ query: 'shirts' }, async () => {
      await Promise.resolve();
      expect(currentVisitorInputs().query).toEqual(['shirts']);
    });
    expect(currentVisitorInputs()).toEqual({});
  });

  it('nested scopes add to the outer one', async () => {
    await runWithVisitorInputs({ query: 'a b c' }, () => runWithVisitorInputs({ filterValues: ['red'] }, async () => {
      expect(currentVisitorInputs()).toEqual({ query: ['a b c'], filterValues: ['red'] });
    }));
  });

  it('an error that leaves the scope carries the inputs, also on its cause', async () => {
    const cause = new Error('engine said');
    const error = new Error('wrapped', { cause });
    await expect(runWithVisitorInputs({ query: 'jane' }, () => Promise.reject(error))).rejects.toBe(error);
    expect(visitorInputsFor(error).query).toEqual(['jane']);
    expect(visitorInputsFor(cause).query).toBeUndefined() ;
    const outer = new Error('outer', { cause: error });
    expect(visitorInputsFor(outer).query).toEqual(['jane']);
  });

  it('attachVisitorInputs ignores values that are not objects', () => {
    expect(() => attachVisitorInputs('text', { query: 'x' })).not.toThrow();
    expect(visitorInputsFor('text')).toEqual({});
  });
});

describe('visitorInputsFromAttributes', () => {
  it('reads a span\'s query attributes and its tool input', () => {
    const inputs = visitorInputsFromAttributes({
      'alpha.search.query': 'shirts',
      'alpha.tool.input_params': JSON.stringify({ query: 'red shirts', filters: [{ field: 'color', value: 'red' }] }),
      'alpha.other': 'x',
    });
    expect(inputs.query).toEqual(expect.arrayContaining(['shirts', 'red shirts']));
    expect(inputs.filterValues).toEqual(['red']);
  });

  it('ignores a tool input that is not JSON', () => {
    expect(visitorInputsFromAttributes({ 'alpha.tool.input_params': 'not json' }).filterValues).toEqual([]);
  });
});
