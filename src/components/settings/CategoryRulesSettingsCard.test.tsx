import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import enCatalog from '../../i18n/catalogs/en';

vi.mock('../../ipc', () => ({
  invokeCommand: vi.fn(async () => null),
}));

import { useSettingsStore } from '../../store/useSettingsStore';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      i18n: { language: 'en' },
      t: (
        selector: (catalog: typeof enCatalog) => string,
        vars?: Record<string, string | number>,
      ) => {
        let text = selector(enCatalog);
        if (vars) {
          for (const [key, value] of Object.entries(vars)) {
            text = text.replace(`{{${key}}}`, String(value));
          }
        }
        return text;
      },
    }),
  };
});

import { CategoryRulesSettingsCard } from './CategoryRulesSettingsCard';

describe('CategoryRulesSettingsCard', () => {
  beforeEach(() => {
    useSettingsStore.getState().resetCategoryLocations();
    useSettingsStore.getState().setCategorySubfoldersEnabled(true);
  });

  it('renders built-in and custom categories with extensions and destinations', () => {
    useSettingsStore.getState().addCustomCategory({
      name: 'Ebooks',
      extensions: ['epub', 'mobi', 'azw3'],
      subfolder: 'Ebooks',
      icon: 'book-open',
      color: 'emerald',
    });

    const settings = useSettingsStore.getState();
    const markup = renderToStaticMarkup(
      <CategoryRulesSettingsCard
        settings={settings}
        onBrowseFolder={async () => null}
        onToast={() => undefined}
      />
    );

    expect(markup).toContain('Categories &amp; File Rules');
    expect(markup).toContain('8 built-in · 1 custom');
    expect(markup).toContain('Ebooks');
    expect(markup).toContain('.epub');
    expect(markup).toContain('~/Downloads/Ebooks');
    expect(markup).toContain(enCatalog.settings.locations.customBadge);
    expect(markup).toContain(enCatalog.settings.locations.catchAllBadge);
    // Moving .epub/.mobi/.azw3 to a custom category should not falsely flag Documents as Modified.
    expect(markup).not.toContain(enCatalog.settings.locations.modifiedBadge);

    useSettingsStore.getState().setCategorySubfolder('Movies', 'Cinema');
    const modifiedMarkup = renderToStaticMarkup(
      <CategoryRulesSettingsCard
        settings={useSettingsStore.getState()}
        onBrowseFolder={async () => null}
        onToast={() => undefined}
      />
    );
    expect(modifiedMarkup).toContain(enCatalog.settings.locations.modifiedBadge);
  });

  it('marks controls disabled when category subfolders are turned off', () => {
    useSettingsStore.getState().setCategorySubfoldersEnabled(false);
    const settings = useSettingsStore.getState();
    const markup = renderToStaticMarkup(
      <CategoryRulesSettingsCard
        settings={settings}
        onBrowseFolder={async () => null}
        onToast={() => undefined}
      />
    );

    expect(markup).toContain(enCatalog.settings.locations.disabled);
    expect(markup).toContain('aria-disabled="true"');
  });

  it('renders accessible radiogroup icon/color pickers and confirmation dialogs', () => {
    useSettingsStore.getState().addCustomCategory({
      name: 'Ebooks',
      extensions: ['epub'],
      subfolder: 'Ebooks',
      icon: 'book-open',
      color: 'emerald',
    });

    const settings = useSettingsStore.getState();
    const markup = renderToStaticMarkup(
      <CategoryRulesSettingsCard
        settings={settings}
        onBrowseFolder={async () => null}
        onToast={() => undefined}
      />
    );

    expect(markup).toContain('role="radiogroup"');
    expect(markup).toContain('role="radio"');
    expect(markup).toContain('aria-checked="true"');
    expect(markup).toContain('<dialog class="category-confirm-dialog"');
  });
});
