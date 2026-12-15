import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import enCatalog from '../i18n/catalogs/en';
import { UsenetSettings } from './UsenetSettings';

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
}));

vi.mock('../ipc', () => ({
  invokeCommand: vi.fn(async () => undefined),
}));

vi.mock('../store/useDownloadStore', () => ({
  getProxyArgs: vi.fn(async () => null),
  useDownloadStore: {
    getState: () => ({
      downloads: [],
      pauseDownload: vi.fn(async () => undefined),
    }),
  },
}));

vi.mock('../store/useSettingsStore', () => ({
  useSettingsStore: {
    getState: () => ({}),
  },
}));

vi.mock('../store/downloadWorkBarrier', () => ({
  beginDownloadWork: () => () => undefined,
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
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

describe('UsenetSettings', () => {
  it('renders the Engine-consistent card shell, heading, and initial checking state', () => {
    const markup = renderToStaticMarkup(<UsenetSettings />);

    expect(markup).toContain('Usenet downloads');
    expect(markup).toContain('Install NZBGet on demand or send NZBs to your own server.');
    expect(markup).toContain('NZBGet:');
    expect(markup).toContain('Checking...');
    expect(markup).toContain('border-border-modal rounded-lg p-4');
  });
});
