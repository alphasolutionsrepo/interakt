// src/app/secrets/_components/SecretTable.test.ts

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { SecretTable } from './SecretTable';

const secret = (name: string, usableForDemos: boolean) => ({ id: name, name, description: null, usableForDemos, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' });
const render = (...secrets: ReturnType<typeof secret>[]) => renderToStaticMarkup(createElement(SecretTable, { secrets, onEdit: () => {}, onDelete: () => {} }));

describe('the secrets list', () => {
  it('marks a key that Demo builders may use, with what that means, and no other', () => {
    const html = render(secret('shared_key', true), secret('private_key', false));
    expect(html.match(/Demo use/g)).toHaveLength(1);
    expect(html).toContain('People with the Demo builder role can attach this key to a data source with any address they enter. They never see the key in Interakt, so mark only keys meant for demos. Turning this off later does not stop data sources already using the key; you will be shown which they are.');
    expect(html.indexOf('shared_key')).toBeLessThan(html.indexOf('Demo use'));
    expect(html.indexOf('Demo use')).toBeLessThan(html.indexOf('private_key'));
  });
});
