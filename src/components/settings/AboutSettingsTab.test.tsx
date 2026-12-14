import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import enCatalog from '../../i18n/catalogs/en';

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

import { AboutSettingsTab } from './AboutSettingsTab';

describe('AboutSettingsTab update states', () => {
  it('requires review before starting installation', () => {
    const markup = renderToStaticMarkup(
      <AboutSettingsTab
        appVersion="1.5.3"
        manualUpdateStatus={{
          type: 'update-available',
          version: '1.6.0',
          releaseUrl: 'https://github.com/nimbold/Firelink/releases/tag/v1.6.0',
          canInstallInApp: true,
          installCapability: { type: 'SelfUpdate' },
        }}
        isCheckingForUpdates={false}
        onCheckForUpdates={() => undefined}
        onReviewUpdate={() => undefined}
        openExternalUrl={async () => undefined}
      />,
    );

    expect(markup).not.toContain('Download &amp; Install');
    expect(markup).toContain(enCatalog.settings.about.reviewUpdate);
    expect(markup).not.toContain(enCatalog.settings.about.manualReasonPortable);
  });

  it('hides Download & Install and explains why when ManualOnly', () => {
    const markup = renderToStaticMarkup(
      <AboutSettingsTab
        appVersion="1.5.3"
        manualUpdateStatus={{
          type: 'update-available',
          version: '1.6.0',
          releaseUrl: 'https://github.com/nimbold/Firelink/releases/tag/v1.6.0',
          canInstallInApp: false,
          installCapability: { type: 'ManualOnly', reason: 'PortableInstall' },
        }}
        isCheckingForUpdates={false}
        onCheckForUpdates={() => undefined}
        onReviewUpdate={() => undefined}
        openExternalUrl={async () => undefined}
      />,
    );

    expect(markup).not.toContain(enCatalog.settings.about.downloadAndInstall);
    expect(markup).toContain(enCatalog.settings.about.reviewUpdate);
    expect(markup).toContain(enCatalog.settings.about.manualReasonPortable);
  });

  it('can reopen a verified package without downloading again', () => {
    const markup = renderToStaticMarkup(
      <AboutSettingsTab
        appVersion="1.6.0"
        manualUpdateStatus={{
          type: 'package-ready', version: '1.7.1', packageKind: 'LinuxDeb', fileName: 'Firelink.deb',
        }}
        isCheckingForUpdates={false}
        onCheckForUpdates={() => undefined}
        onReviewUpdate={() => undefined}
        openExternalUrl={async () => undefined}
      />,
    );
    expect(markup).toContain(enCatalog.settings.about.reviewUpdate);
    expect(markup).toContain('Firelink.deb');
  });

  it('renders download progress percentage and disables Check Now while downloading', () => {
    const markup = renderToStaticMarkup(
      <AboutSettingsTab
        appVersion="1.5.3"
        manualUpdateStatus={{
          type: 'downloading',
          version: '1.6.0',
          downloadedBytes: 5 * 1024 * 1024,
          totalBytes: 10 * 1024 * 1024,
        }}
        isCheckingForUpdates={false}
        onCheckForUpdates={() => undefined}
        openExternalUrl={async () => undefined}
      />,
    );

    expect(markup).toContain('50%');
    expect(markup).toContain('width:50%');
    expect(markup).toContain('disabled=""');
  });

  it('renders restart preparation message and disables Check Now', () => {
    const markup = renderToStaticMarkup(
      <AboutSettingsTab
        appVersion="1.5.3"
        manualUpdateStatus={{
          type: 'installing',
          version: '1.6.0',
          stage: 'preparing',
        }}
        isCheckingForUpdates={false}
        onCheckForUpdates={() => undefined}
        openExternalUrl={async () => undefined}
      />,
    );

    expect(markup).toContain(enCatalog.settings.about.preparingUpdateRestart);
    expect(markup).toContain('disabled=""');
  });

  it('renders installing stage messages', () => {
    for (const [stage, expected] of [
      ['verifying', enCatalog.settings.about.verifyingUpdate],
      ['preparing', enCatalog.settings.about.preparingUpdateRestart],
      ['installing', enCatalog.settings.about.installingUpdate],
    ] as const) {
      const markup = renderToStaticMarkup(
        <AboutSettingsTab
          appVersion="1.5.3"
          manualUpdateStatus={{
            type: 'installing',
            version: '1.6.0',
            stage,
          }}
          isCheckingForUpdates={false}
          onCheckForUpdates={() => undefined}
          openExternalUrl={async () => undefined}
        />,
      );

      expect(markup).toContain(expected);
    }
  });
});
