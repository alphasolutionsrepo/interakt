// src/shared/utils/computed-fields.test.ts

import { describe, expect, it } from 'vitest';

import { getNestedValue } from './computed-fields';

describe('getNestedValue', () => {
    it('follows dotted paths through objects and array positions', () => {
        expect(getNestedValue({ a: { b: 1 } }, 'a.b')).toBe(1);
        expect(getNestedValue({ a: [{ b: 'x' }] }, 'a.0.b')).toBe('x');
        expect(getNestedValue({ a: null }, 'a.b')).toBeUndefined();
        expect(getNestedValue({}, '')).toBeUndefined();
    });

    it('reads own properties only, never what every object inherits', () => {
        expect(getNestedValue({}, '__proto__')).toBeUndefined();
        expect(getNestedValue({}, 'constructor')).toBeUndefined();
        expect(getNestedValue({ a: {} }, 'a.constructor.name')).toBeUndefined();
        expect(getNestedValue({ a: 'text' }, 'a.length')).toBeUndefined();
        expect(getNestedValue({ constructor: 'mine' }, 'constructor')).toBe('mine');
    });
});
