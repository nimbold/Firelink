import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import enCatalog from '../../i18n/catalogs/en';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (selector: (catalog: typeof enCatalog) => string) => selector(enCatalog),
    }),
  };
});

import { MacOsVisibilitySetting } from './MacOsVisibilitySetting';

describe('MacOsVisibilitySetting', () => {
  it('renders all three accessible macOS visibility radio choices and active note', () => {
    const markup = renderToStaticMarkup(
      <MacOsVisibilitySetting mode="menuBar" onChange={() => undefined} />
    );

    expect(markup).toContain('role="radiogroup"');
    expect(markup).toContain('Dock &amp; Menu Bar');
    expect(markup).toContain(enCatalog.settings.lookAndFeel.macosVisibilityDockOnly);
    expect(markup).toContain(enCatalog.settings.lookAndFeel.macosVisibilityMenuBarOnly);
    expect(markup).toContain(enCatalog.settings.lookAndFeel.macosVisibilityMenuBarOnlyNote);
    expect(markup).toContain('value="menuBar"');
    expect(markup).toContain('checked=""');
  });

  it('displays Dock Only guidance when dock mode is selected', () => {
    const markup = renderToStaticMarkup(
      <MacOsVisibilitySetting mode="dock" onChange={() => undefined} />
    );

    expect(markup).toContain(enCatalog.settings.lookAndFeel.macosVisibilityDockOnlyNote);
    expect(markup).not.toContain(enCatalog.settings.lookAndFeel.macosVisibilityMenuBarOnlyNote);
  });
});
