// @vitest-environment happy-dom
import { createInstance, type BackendModule } from 'i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import { act, Suspense, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nextProvider, useTranslation } from 'react-i18next';
import { afterEach, describe, expect, it } from 'vitest';

import { I18nProvider } from './i18n-provider';

import i18n, { i18nOptions } from '@/shared/data/i18n';
import { ThemeToggle } from '@/shared/ui/custom/theme-toggle';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLElement | undefined;

function mount(node: ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(node));
  return container;
}

function ThemeLabel() {
  const { t } = useTranslation();
  return <span id="label">{t('common.theme.label')}</span>;
}

afterEach(async () => {
  act(() => root?.unmount());
  container?.remove();
  root = container = undefined;
  localStorage.clear();
  await act(() => i18n.changeLanguage('en'));
});

describe('live language switch', () => {
  it('re-renders a mounted component without remounting', async () => {
    const el = mount(<I18nProvider><ThemeLabel /></I18nProvider>);
    const node = el.querySelector('#label')!;
    expect(node.textContent).toBe('Theme');

    await act(() => i18n.changeLanguage('da'));
    expect(el.querySelector('#label')).toBe(node);
    expect(node.textContent).toBe('Tema');

    await act(() => i18n.changeLanguage('en'));
    expect(el.querySelector('#label')).toBe(node);
    expect(node.textContent).toBe('Theme');
  });

  it('re-translates the real ThemeToggle in place', async () => {
    const el = mount(<I18nProvider><ThemeToggle /></I18nProvider>);
    const button = el.querySelector('button')!;
    expect(button.title).toBe('Theme');
    expect(button.querySelector('.sr-only')!.textContent).toBe('Theme');

    await act(() => i18n.changeLanguage('da'));
    expect(el.querySelector('button')).toBe(button);
    expect(button.title).toBe('Tema');
    expect(button.querySelector('.sr-only')!.textContent).toBe('Tema');

    await act(() => i18n.changeLanguage('en'));
    expect(button.title).toBe('Theme');
  });
});

describe('i18n config', () => {
  it('starts in the language stored under the default localStorage key', async () => {
    localStorage.setItem('i18nextLng', 'da');
    const fresh = createInstance();
    await fresh.use(LanguageDetector).init(i18nOptions);
    expect(fresh.language).toBe('da');
    expect(fresh.t('common.theme.label')).toBe('Tema');
  });

  it('caches the chosen language in localStorage', async () => {
    const fresh = createInstance();
    await fresh.use(LanguageDetector).init(i18nOptions);
    await fresh.changeLanguage('da');
    expect(localStorage.getItem('i18nextLng')).toBe('da');
  });

  it('renders on the first pass without suspending while translations are still loading', async () => {
    let finish: () => void = () => {};
    const slowBackend: BackendModule = {
      type: 'backend',
      init: () => {},
      read: (_lng, _ns, callback) => {
        finish = () => callback(null, { common: { theme: { label: 'Loaded' } } });
      },
    };
    const fresh = createInstance();
    const ready = fresh
      .use(slowBackend)
      .init({ ...i18nOptions, resources: undefined, lng: 'en' });

    const el = mount(
      <I18nextProvider i18n={fresh}>
        <Suspense fallback={<i id="fallback" />}>
          <ThemeLabel />
        </Suspense>
      </I18nextProvider>,
    );
    // Rendered the (not yet translated) text straight away, not the Suspense fallback
    expect(el.querySelector('#fallback')).toBeNull();
    expect(el.querySelector('#label')).not.toBeNull();

    await act(async () => {
      finish();
      await ready;
    });
    expect(el.querySelector('#label')!.textContent).toBe('Loaded');
  });
});
