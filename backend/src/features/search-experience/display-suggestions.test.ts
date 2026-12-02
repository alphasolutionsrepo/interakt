// src/features/search-experience/display-suggestions.test.ts

import { describe, expect, it } from 'vitest';

import { displayFieldsOf, suggestDisplay } from './display-suggestions';

const names = (...list: string[]) => list.map((name) => ({ name }));

describe('suggestDisplay', () => {
  it('picks a field for each role from the names, url as the link and a description over a body', () => {
    const { picks, notes } = suggestDisplay(names('id', 'content', 'name', 'description', 'url', 'thumbnail', 'price'));
    expect(picks).toEqual({ title: 'name', description: 'description', link: 'url', image: 'thumbnail', price: 'price' });
    expect(notes).toEqual([]);
  });

  it('uses a body for the description when no field is called one', () => {
    expect(suggestDisplay(names('title', 'link', 'body')).picks).toEqual({ title: 'title', link: 'link', description: 'body' });
  });

  it('reads the role an external source was discovered with before the name', () => {
    const { picks } = suggestDisplay([{ name: 'headline', role: 'title' }, { name: 'page', role: 'url' }, { name: 'cost' }]);
    expect(picks).toEqual({ title: 'headline', link: 'page', price: 'cost' });
  });

  it('falls back to the name when the discovered role is not one a result shows', () => {
    expect(suggestDisplay([{ name: 'title', role: 'category' }]).picks).toEqual({ title: 'title' });
  });

  it('keeps the person\'s own choice, and says what it found no field for', () => {
    const { picks, notes } = suggestDisplay(names('sku', 'label'), { title: 'label' });
    expect(picks).toEqual({ title: 'label' });
    expect(notes).toEqual([expect.stringContaining('No link field was found')]);
    expect(suggestDisplay(names('sku')).notes).toHaveLength(2);
  });

  it('takes the first field of a role', () => {
    expect(suggestDisplay(names('title', 'name')).picks).toEqual({ title: 'title' });
  });
});

describe('displayFieldsOf', () => {
  it('orders the picked roles as the widget shows them, and leaves out the rest', () => {
    expect(displayFieldsOf({ price: 'cost', title: 'name' })).toEqual([{ fieldName: 'name', role: 'title', order: 0 }, { fieldName: 'cost', role: 'price', order: 1 }]);
    expect(displayFieldsOf({})).toEqual([]);
  });
});
