import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTranslation } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import i18n, { changeAppLocale, i18nReady, syncDocumentLocale } from './index';
import { APP_LOCALES, DEFAULT_LOCALE, localeDirection, resolveAppLocale } from './locales';

let observedTranslationI18n: { language: string } | undefined;

const TranslationInstanceProbe = () => {
  observedTranslationI18n = useTranslation().i18n;
  return createElement('span', null, observedTranslationI18n.language);
};

describe('i18n runtime', () => {
  it('selects every bundled catalog instead of falling back to English', async () => {
    await i18nReady;
    const originalLanguage = i18n.language;

    try {
      const expectedLibraryLabels = {
        en: 'Library',
        'zh-CN': '库',
        he: 'ספרייה',
        fa: 'کتابخانه',
        uk: 'Бібліотека',
        ru: 'Библиотека',
      } as const;

      for (const locale of APP_LOCALES) {
        await changeAppLocale(locale);
        expect(i18n.language).toBe(locale);
        expect(i18n.t($ => $.navigation.library)).toBe(expectedLibraryLabels[locale]);
      }
    } finally {
      await changeAppLocale(resolveAppLocale(originalLanguage));
    }
  });

  it('syncs document language and direction for every supported locale', async () => {
    const documentElement = { lang: '', dir: '' };
    vi.stubGlobal('document', { documentElement });

    try {
      for (const locale of APP_LOCALES) {
        await changeAppLocale(locale);
        expect(documentElement).toEqual({ lang: locale, dir: localeDirection(locale) });
      }

      expect(syncDocumentLocale('de-DE')).toBe('en');
      expect(documentElement).toEqual({ lang: 'en', dir: 'ltr' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves empty-string translations under i18next 27', async () => {
    await i18nReady;
    const probe = i18n.cloneInstance({ forkResourceStore: true, lng: DEFAULT_LOCALE });
    const probeKey = '__firelink_empty_translation_contract';
    probe.addResource(DEFAULT_LOCALE, 'common', probeKey, '');

    expect(probe.options.returnEmptyString).toBe(true);
    expect((probe.t as (key: string) => string)(probeKey)).toBe('');
  });

  it('keeps a useTranslation i18n handle live across async locale changes', async () => {
    await i18nReady;
    const originalLocale = resolveAppLocale(i18n.language);

    try {
      await changeAppLocale(DEFAULT_LOCALE);
      renderToStaticMarkup(createElement(TranslationInstanceProbe));
      const capturedI18n = observedTranslationI18n;

      expect(capturedI18n?.language).toBe(DEFAULT_LOCALE);

      await changeAppLocale('fa');

      expect(capturedI18n?.language).toBe('fa');
    } finally {
      await changeAppLocale(originalLocale);
      observedTranslationI18n = undefined;
    }
  });

  it('uses English resources for an unknown i18next language', async () => {
    await i18nReady;
    const originalLanguage = i18n.language;

    try {
      await changeAppLocale('ru');
      await i18n.changeLanguage('ru-RU');
      expect(i18n.resolvedLanguage).toBe('ru');
      expect(i18n.t($ => $.navigation.library)).toBe('Библиотека');

      await i18n.changeLanguage('de-DE');
      expect(i18n.resolvedLanguage).toBe('en');
      expect(i18n.t($ => $.navigation.library)).toBe('Library');
      expect(resolveAppLocale('de-DE')).toBe('en');
      expect(resolveAppLocale('ru-RU')).toBe('ru');
      expect(resolveAppLocale('fa-IR')).toBe('fa');
      expect(resolveAppLocale('he-IL')).toBe('he');
      expect(resolveAppLocale('uk-UA')).toBe('uk');
      expect(resolveAppLocale('zh-Hans-CN')).toBe('zh-CN');
    } finally {
      await changeAppLocale(resolveAppLocale(originalLanguage));
    }
  });

  it('does not expand nested keys or placeholders inside interpolated values (GHSA-5xg9-f724-hv46)', async () => {
    await i18nReady;
    const probe = i18n.cloneInstance({ forkResourceStore: true, lng: DEFAULT_LOCALE });
    probe.addResource(
      DEFAULT_LOCALE,
      'common',
      '__firelink_nested_default_probe',
      '$t(__firelink_missing_probe, { "defaultValue": "{{untrusted}}" })',
    );
    probe.addResource(
      DEFAULT_LOCALE,
      'common',
      '__firelink_nested_join_probe',
      '$t(__firelink_list_probe, { "joinArrays": "{{sep}}" })',
    );
    probe.addResource(DEFAULT_LOCALE, 'common', '__firelink_list_probe', ['a', 'b'] as unknown as string);
    probe.addResource(DEFAULT_LOCALE, 'common', '__firelink_secret_probe', 'LEAKED_SECRET');

    const untrustedPayload = '$t(__firelink_secret_probe)';
    expect(
      probe.t($ => $.app.downloadCompleteBody, { fileName: untrustedPayload }),
    ).toBe(`${untrustedPayload} has finished downloading.`);

    const nestedDefault = (probe.t as (key: string, options?: Record<string, unknown>) => string)(
      '__firelink_nested_default_probe',
      { untrusted: untrustedPayload },
    );
    expect(nestedDefault).not.toContain('LEAKED_SECRET');

    const nestedJoin = (probe.t as (key: string, options?: Record<string, unknown>) => string)(
      '__firelink_nested_join_probe',
      { sep: '{{- __firelink_secret_probe}}' },
    );
    expect(nestedJoin).not.toContain('LEAKED_SECRET');
  });

  it('handles long values with unclosed placeholders in linear time (GHSA-w4q2-6pcp-m7vr)', async () => {
    await i18nReady;
    const probe = i18n.cloneInstance({ forkResourceStore: true, lng: DEFAULT_LOCALE });
    probe.addResource(DEFAULT_LOCALE, 'common', '__firelink_unescaped_probe', 'Value: {{- val}}');
    probe.addResource(DEFAULT_LOCALE, 'common', '__firelink_nested_key_probe', '$t({{val}})');

    const unclosed = '{{'.repeat(32_000);
    const unclosedUnescaped = '{{-'.repeat(21_000);
    const start = performance.now();
    const unescaped = (probe.t as (key: string, options?: Record<string, unknown>) => string)(
      '__firelink_unescaped_probe',
      { val: unclosed },
    );
    const unescapedPrefix = (probe.t as (key: string, options?: Record<string, unknown>) => string)(
      '__firelink_unescaped_probe',
      { val: unclosedUnescaped },
    );
    const nested = (probe.t as (key: string, options?: Record<string, unknown>) => string)(
      '__firelink_nested_key_probe',
      { val: unclosed },
    );
    const elapsedMs = performance.now() - start;

    expect(unescaped).toBe(`Value: ${unclosed}`);
    expect(unescapedPrefix).toBe(`Value: ${unclosedUnescaped}`);
    expect(nested).toBe(unclosed);
    expect(elapsedMs).toBeLessThan(1000);
  });
});
