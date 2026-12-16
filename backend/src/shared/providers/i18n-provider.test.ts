import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTranslation } from 'react-i18next';
import { afterAll, describe, expect, it } from 'vitest';

import { I18nProvider } from './i18n-provider';

import i18n from '@/shared/data/i18n';


// Runs the real react-i18next and our i18n setup (no mocks), as the admin's sidebar and theme toggle use them
function ThemeLabel() {
  const { t, i18n: live } = useTranslation();
  return createElement('span', { lang: live.language }, t('common.theme.label'));
}

const render = () => renderToStaticMarkup(createElement(I18nProvider, null, createElement(ThemeLabel)));

describe('I18nProvider', () => {
  afterAll(() => i18n.changeLanguage('en'));

  it('translates with the English texts', async () => {
    await i18n.changeLanguage('en');
    expect(render()).toBe('<span lang="en">Theme</span>');
  });

  it('follows a language change, as the language switcher makes one', async () => {
    await i18n.changeLanguage('da');
    expect(render()).toBe('<span lang="da">Tema</span>');
  });

  it('falls back to English for a language we have no texts for', async () => {
    await i18n.changeLanguage('fr');
    expect(render()).toContain('>Theme</span>');
  });
});
