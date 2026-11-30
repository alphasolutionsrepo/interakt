// src/features/telemetry/redact-visitor-text.test.ts

import { describe, expect, it } from 'vitest';

import {
  attachVisitorInputs,
  contentKeyOf,
  currentVisitorInputs,
  inputsOfRequest,
  inputsOfToolArguments,
  REDACTION_FAILED_TEXT,
  redactDeep,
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

  describe('short and numeric inputs are replaced bare only as a whole word', () => {
    it("a short query: 'led' inside \"Failed\" stays, the quoted echo goes with its quotes", () => {
      expect(redactVisitorText("Failed to parse query 'led'", { query: 'led' })).toBe(`Failed to parse query ${Q}`);
      expect(redactVisitorText('Failed to parse query: led not allowed', { query: 'led' })).toBe(`Failed to parse query: ${Q} not allowed`);
    });

    it('a number: 100 is not found inside 1000, is replaced as a word', () => {
      expect(redactVisitorText('status 1000', { filterValues: ['100'] })).toBe('status 1000');
      expect(redactVisitorText('value 100 is not', { filterValues: ['100'] })).toBe(`value ${V} is not`);
      expect(redactVisitorText('value 100', { filterValues: ['100'] })).toBe(`value ${V}`);
      expect(redactVisitorText('x100y 100.5', { filterValues: [100] })).toBe(`x100y ${V}.5`);
    });

    it('a long number is a whole word too, a wrapped one is always replaced', () => {
      expect(redactVisitorText('order 4821399 or 48213', { filterValues: ['48213'] })).toBe(`order 4821399 or ${V}`);
      expect(redactVisitorText('bad "48213x"', { filterValues: ['48213'] })).toBe('bad "48213x"');
      expect(redactVisitorText('bad "48213"', { filterValues: ['48213'] })).toBe(`bad ${V}`);
    });

    it('5 characters or more that are not all digits are replaced even inside a longer word', () => {
      expect(redactVisitorText('xjanedoey', { query: 'janedoe' })).toBe(`x${Q}y`);
      expect(redactVisitorText('xabcdey', { query: 'abcde' })).toBe(`x${Q}y`);
      expect(redactVisitorText('xabcdy', { query: 'abcd' })).toBe('xabcdy');
    });
  });

  describe('the cache key for a set of inputs', () => {
    it('is a fixed-length hash that does not hold the visitor\'s text, however long it is', () => {
      const big = `secretwords${'x'.repeat(1_000_000)}`;
      const key = contentKeyOf({ query: 'jane', filterValues: [big] });
      expect(key).not.toContain('secretwords');
      expect(key).not.toContain('jane');
      expect(key).toHaveLength(contentKeyOf({ filterValues: ['a'] }).length);
      expect(key.length).toBeLessThan(100);
    });

    it('reads a value only as far as the cap: the same first 20,000 characters give the same key', () => {
      const head = 'y'.repeat(20_000);
      expect(contentKeyOf({ filterValues: [`${head}one`] })).toBe(contentKeyOf({ filterValues: [`${head}two`] }));
      expect(contentKeyOf({ filterValues: ['one'] })).not.toBe(contentKeyOf({ filterValues: ['two'] }));
    });
  });

  it('is stable: redacting redacted text changes nothing', () => {
    const once = redactVisitorText('Failed to parse query [jane]', { query: 'jane' });
    expect(redactVisitorText(once, { query: 'jane' })).toBe(once);
  });
});

describe('every value shape a filter clause allows', () => {
  // string, number, boolean, null, string[], number[], and a range { from, to, includeLower, includeUpper }
  it('collects range bounds and list members, and not the range flags', () => {
    const inputs = inputsOfRequest({ filters: [
      { field: 'd', operator: 'range', value: { from: '2024-01-15', to: 'zulu-9000', includeLower: true, includeUpper: false } },
      { field: 'c', operator: 'in', value: ['alpha-77', 'beta-88'] },
      { field: 'n', operator: 'in', value: [4421, 5532] },
      { field: 'x', operator: 'exists', value: null },
      { field: 'g', operator: 'and', filters: [{ field: 'p', operator: 'gte', value: 'low-1234' }] },
    ] });
    const msg = 'bounds 2024-01-15 to zulu-9000; in alpha-77, beta-88, 4421 and 5532; true; low-1234';
    expect(redactVisitorText(msg, inputs)).toBe(`bounds ${V} to ${V}; in ${V}, ${V}, ${V} and ${V}; true; ${V}`);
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

describe('other ways a message writes the same text', () => {
  it('URL-encoded, with %20 or + for spaces', () => {
    expect(redactVisitorText('GET /search?q=red%20running%20shoes failed', { query: 'red running shoes' })).toBe(`GET /search?q=${Q} failed`);
    expect(redactVisitorText('GET /search?q=red+running+shoes failed', { query: 'red running shoes' })).toBe(`GET /search?q=${Q} failed`);
    expect(redactVisitorText('q=caf%C3%A9%40example.org', { filterValues: ['café@example.org'] })).toBe(`q=${V}`);
  });

  it('whitespace collapsed by the engine, or in the input', () => {
    expect(redactVisitorText('bad value [john smith@example.com]', { query: 'john  smith@example.com' })).toBe(`bad value ${Q}`);
    expect(redactVisitorText('bad value [john   smith@example.com]', { query: 'john smith@example.com' })).toBe(`bad value ${Q}`);
    expect(redactVisitorText('q=john%20smith', { query: 'john   smith' })).toBe(`q=${Q}`);
  });

  it('finds a cut-short echo after characters whose lowercase is longer or different', () => {
    // 'İ'.toLowerCase() is two characters: positions taken from a lowercased copy would shift
    const text = 'İstanbul straße cafe-48213-and-more';
    expect(redactVisitorText(`İİİ failed on "İstanbul straße cafe-4…" today`, { query: text })).toBe(`İİİ failed on ${Q} today`);
    expect(redactVisitorText('Failed at STRAßE-48213-long-echo…', { query: 'straße-48213-long-echo-and-more' })).toBe(`Failed at ${Q}`);
  });

  it('applies the minimum length to every message of a conversation alike', () => {
    expect(redactVisitorText('ok then, a book', { query: ['ok', 'hello world'] })).toBe('ok then, a book');
    expect(redactVisitorText('failed near [ok]', { query: ['ok'] })).toBe(`failed near ${Q}`);
  });
});

describe('more than 10 queries in the scope', () => {
  it('always looks for the first and the last, the innermost work\'s own query', () => {
    const queries = Array.from({ length: 14 }, (_, i) => `visitor-${'abcdefghijklmn'[i]}-text`);
    const out = redactVisitorText(`${queries[0]} / ${queries[13]} / ${queries[5]} / ${queries[12]}`, { query: queries });
    expect(out).toBe(`${Q} / ${Q} / ${Q} / ${queries[12]}`);
  });
});

describe('inputsOfToolArguments', () => {
  it('takes the query, and every other string or number as a value, but not a clause\'s structure', () => {
    const inputs = inputsOfToolArguments({ query: 'shirts', id: 'ord-1', n: 42, nested: { names: ['Jane Doe'] }, filters: [{ field: 'status', operator: 'eq', value: 'open' }], sort: [{ field: 'price', direction: 'asc' }] });
    expect(inputs.query).toBe('shirts');
    expect(inputs.filterValues).toEqual(['ord-1', 42, 'Jane Doe', 'open']);
  });
});

describe('bounds and failing safe', () => {
  const timed = <T>(fn: () => T): { out: T; ms: number } => { const t = Date.now(); const out = fn(); return { out, ms: Date.now() - t }; };

  it('redacts against 10,000 filter values within a small time budget, without throwing', () => {
    const filters = Array.from({ length: 10_000 }, (_, i) => ({ field: 'f', operator: 'eq', value: `value-number-${i}-${'x'.repeat(40)}` }));
    const { out, ms } = timed(() => {
      const inputs = inputsOfRequest({ query: 'shirts', filters });
      return redactVisitorText('Failed to parse query [shirts] near value-number-120-' + 'x'.repeat(40), inputs);
    });
    expect(out).toBe(`Failed to parse query ${Q} near ${V}`);
    expect(ms).toBeLessThan(1000);
  });

  it('looks for at most 50 values, the longest first, and always for the query', () => {
    const values = Array.from({ length: 100 }, (_, i) => `v${'x'.repeat(i + 3)}`);
    const out = redactVisitorText(`${values[99]} / ${values[0]} / shirts`, { query: 'shirts', filterValues: values });
    expect(out).toBe(`${V} / ${values[0]} / ${Q}`);
  });

  it('takes a bounded number of values from a very large request', () => {
    const inputs = inputsOfRequest({ filters: Array.from({ length: 10_000 }, (_, i) => ({ value: `v${i}` })) });
    expect(inputs.filterValues!.length).toBeLessThanOrEqual(1000);
  });

  it('reads a deeply nested request without overflowing the stack, to a limited depth', () => {
    let node: Record<string, unknown> = { value: 'deepest-value' };
    for (let i = 0; i < 50_000; i++) node = { and: [node] };
    const { out, ms } = timed(() => inputsOfRequest({ filters: [{ value: 'top-value-here', and: [node] }] }));
    expect(out.filterValues).toEqual(['top-value-here']);
    expect(ms).toBeLessThan(1000);
  });

  it('redacts against very long values and many repeats within the budget', () => {
    const long = 'abcdefghij'.repeat(5_000);
    const { out, ms } = timed(() => redactVisitorText(`bad [${long}] and ${long.slice(0, 40)}…`, { query: long, filterValues: Array.from({ length: 200 }, (_, i) => `${long}${i}`) }));
    expect(out).not.toContain('abcdefghij');
    expect(ms).toBeLessThan(1000);
  });

  it('puts a fixed text in place of the message when redaction itself fails, and does not throw', () => {
    const broken = { get query(): string { throw new Error('boom'); } } as unknown as { query: string };
    expect(redactVisitorText('Failed to parse query [secret words]', broken)).toBe(REDACTION_FAILED_TEXT);
    expect(REDACTION_FAILED_TEXT).toBe('[redacted:error text]');
    expect(redactDeep({ a: 'secret words' }, broken)).toEqual({ value: { a: REDACTION_FAILED_TEXT }, changed: true });
  });
});

describe('a filter value longer than the 2,000 characters that are looked for', () => {
  const value = Array.from({ length: 300 }, (_, i) => `word${i}x`).join(' ');

  it('is replaced whole, not only its first 2,000 characters', () => {
    expect(value.length).toBeGreaterThan(2000);
    const out = redactVisitorText(`Failed: "${value}" is not valid`, { filterValues: [value] });
    expect(out).toBe('Failed: [redacted:value] is not valid');
    expect(out).not.toContain('word299x');
  });

  it('is replaced whole when the engine wrote it JSON-escaped', () => {
    const quoted = `${value} "end"`;
    const out = redactVisitorText(`bad ${JSON.stringify(quoted)} here`, { filterValues: [quoted] });
    expect(out).not.toMatch(/word299x|end/);
  });

  it('takes only as much of the rest as the text repeats, and leaves what follows', () => {
    const out = redactVisitorText(`${value.slice(0, 2600)} and more words`, { filterValues: [value] });
    expect(out).toBe('[redacted:value] and more words');
  });
});
