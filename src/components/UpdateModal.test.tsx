import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import enCatalog from '../i18n/catalogs/en';
import type { ManualUpdateStatus } from './settings/AboutSettingsTab';
import type { AvailableReleaseUpdate } from '../bindings/AvailableReleaseUpdate';

const mocks = vi.hoisted(() => ({
  downloads: [] as Array<{ status: string }>,
  updateState: {
    status: { type: 'idle' } as ManualUpdateStatus,
    isChecking: false,
    isModalOpen: false,
    isOpeningPackage: false,
    packageActionError: null as string | null,
    lastUpdate: null as AvailableReleaseUpdate | null,
    openModal: vi.fn(),
    closeModal: vi.fn(),
    setAvailableUpdate: vi.fn(),
    checkForUpdates: vi.fn(async () => undefined),
    installUpdate: vi.fn(async () => undefined),
  },
}));

vi.mock('@tauri-apps/api/app', () => ({
  getVersion: vi.fn(async () => '1.5.3'),
}));

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn(async () => undefined),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => undefined),
}));

vi.mock('../ipc', () => ({
  invokeCommand: vi.fn(async () => undefined),
}));

vi.mock('../hooks/useModalFocus', () => ({
  useModalFocus: () => ({ current: null }),
  isTopmostModal: () => true,
}));

vi.mock('../store/useSettingsStore', () => ({
  useSettingsStore: {
    getState: () => ({}),
  },
}));

vi.mock('../store/useDownloadStore', () => ({
  getProxyArgs: vi.fn(async () => null),
  flushDownloadPersistence: vi.fn(async () => undefined),
  waitForDownloadLifecycleWork: vi.fn(async () => undefined),
  useDownloadStore: Object.assign(
    (selector: (state: { downloads: Array<{ status: string }> }) => unknown) =>
      selector({ downloads: mocks.downloads }),
    {
      getState: () => ({
        downloads: mocks.downloads,
        pauseAll: vi.fn(async () => 0),
      }),
    },
  ),
}));

vi.mock('../store/useUpdateStore', () => ({
  countActiveTransfersForUpdate: (downloads: ReadonlyArray<{ status: string }>) =>
    downloads.filter(item => item.status === 'downloading' || item.status === 'queued').length,
  isUpdateInstallBusy: (status: ManualUpdateStatus) =>
    status.type === 'downloading' || status.type === 'installing',
  useUpdateStore: Object.assign(
    (selector: (state: typeof mocks.updateState) => unknown) => selector(mocks.updateState),
    {
      getState: () => mocks.updateState,
    },
  ),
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

import { UpdateModal } from './UpdateModal';

const sampleUpdate: AvailableReleaseUpdate = {
  version: '1.6.0',
  tag_name: 'v1.6.0',
  title: 'Firelink v1.6.0',
  release_notes: 'Added animated in-app updater.',
  release_url: 'https://github.com/nimbold/Firelink/releases/tag/v1.6.0',
  published_at: null,
  can_install_in_app: true,
  can_download_package: false,
  install_capability: { type: 'SelfUpdate' },
};

describe('UpdateModal', () => {
  beforeEach(() => {
    mocks.downloads = [];
    mocks.updateState.status = { type: 'idle' };
    mocks.updateState.isChecking = false;
    mocks.updateState.isModalOpen = false;
    mocks.updateState.isOpeningPackage = false;
    mocks.updateState.packageActionError = null;
    mocks.updateState.lastUpdate = null;
  });

  it('renders nothing when closed', () => {
    expect(renderToStaticMarkup(<UpdateModal appVersion="1.5.3" />)).toBe('');
  });

  it('renders active-download pause warning, release notes, and Download & Install when open', () => {
    mocks.downloads = [{ status: 'downloading' }, { status: 'queued' }, { status: 'completed' }];
    mocks.updateState.isModalOpen = true;
    mocks.updateState.lastUpdate = sampleUpdate;
    mocks.updateState.status = {
      type: 'update-available',
      version: '1.6.0',
      releaseUrl: sampleUpdate.release_url,
      canInstallInApp: true,
      installCapability: { type: 'SelfUpdate' },
      releaseNotes: sampleUpdate.release_notes,
      publishedAt: null,
    };

    const markup = renderToStaticMarkup(<UpdateModal appVersion="1.5.3" />);
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('v1.5.3');
    expect(markup).toContain('v1.6.0');
    expect(markup).toContain('2 active transfer(s) will be safely paused');
    expect(markup).toContain('Added animated in-app updater.');
    expect(markup).not.toContain(enCatalog.settings.about.ed25519VerifiedBadge);
    expect(markup).toContain('Download &amp; Install');
  });

  it('renders animated 4-step pipeline and shimmer progress bar during download', () => {
    mocks.updateState.isModalOpen = true;
    mocks.updateState.lastUpdate = sampleUpdate;
    mocks.updateState.status = {
      type: 'downloading',
      version: '1.6.0',
      downloadedBytes: 5 * 1024 * 1024,
      totalBytes: 10 * 1024 * 1024,
    };

    const markup = renderToStaticMarkup(<UpdateModal appVersion="1.5.3" />);
    expect(markup).toContain(enCatalog.settings.about.preparingUpdateRestart);
    expect(markup).toContain(enCatalog.settings.about.stepDownloadPayload);
    expect(markup).toContain('update-progress-shimmer');
    expect(markup).toContain('50%');
  });

  it('renders Retry button on error when in-app install is supported', () => {
    mocks.updateState.isModalOpen = true;
    mocks.updateState.lastUpdate = sampleUpdate;
    mocks.updateState.status = { type: 'error', message: 'Connection reset' };

    const markup = renderToStaticMarkup(<UpdateModal appVersion="1.5.3" />);
    expect(markup).toContain('Connection reset');
    expect(markup).toContain(enCatalog.settings.about.retryUpdate);
  });

  it('renders Install Package and Show in Folder when Linux .deb package is ready', () => {
    mocks.updateState.isModalOpen = true;
    mocks.updateState.lastUpdate = {
      ...sampleUpdate,
      can_install_in_app: false,
      can_download_package: true,
      install_capability: { type: 'PackageDownload', package_kind: 'LinuxDeb' },
    };
    mocks.updateState.status = {
      type: 'package-ready',
      version: '1.6.0',
      fileName: 'Firelink_1.6.0_Linux-x64.deb',
      packageKind: 'LinuxDeb',
    };

    const markup = renderToStaticMarkup(<UpdateModal appVersion="1.5.3" />);
    expect(markup).toContain('Verified &amp; ready to install');
    expect(markup).toContain('Firelink_1.6.0_Linux-x64.deb');
    expect(markup).toContain(enCatalog.settings.about.installPackage);
    expect(markup).toContain(enCatalog.settings.about.showInFolder);

    mocks.updateState.isOpeningPackage = true;
    mocks.updateState.packageActionError = 'SQLite backup failed';
    const retryMarkup = renderToStaticMarkup(<UpdateModal appVersion="1.5.3" />);
    expect(retryMarkup).toContain('role="alert"');
    expect(retryMarkup).toContain('SQLite backup failed');
    expect(retryMarkup).toContain(enCatalog.settings.about.installPackage);
    expect(retryMarkup).toContain(enCatalog.settings.about.showInFolder);
    expect(retryMarkup.match(/<button[^>]+disabled=""/g)).toHaveLength(4);
  });
});
