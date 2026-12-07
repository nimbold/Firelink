import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  callOrder,
  mockInvoke,
  mockUnlisten,
  mockListen,
  mockPauseDownload,
  mockFlushDownloadPersistence,
  mockFlushSettingsPersistence,
  mockDownloads,
} = vi.hoisted(() => {
  const callOrder: string[] = [];
  const mockUnlisten = vi.fn();
  const mockDownloads: Array<{ id: string; status: string }> = [];
  return {
    callOrder,
    mockUnlisten,
    mockDownloads,
    mockPauseDownload: vi.fn(async (id: string) => {
      callOrder.push(`pause:${id}`);
    }),
    mockFlushDownloadPersistence: vi.fn(async () => {
      callOrder.push('flushDownloads');
    }),
    mockFlushSettingsPersistence: vi.fn(async () => {
      callOrder.push('flushSettings');
    }),
    mockInvoke: vi.fn(async (command: string): Promise<unknown> => {
      callOrder.push(`invoke:${command}`);
      return undefined;
    }),
    mockListen: vi.fn(async () => mockUnlisten),
  };
});

vi.mock('@tauri-apps/api/event', () => ({
  listen: mockListen,
}));

vi.mock('../ipc', () => ({
  invokeCommand: mockInvoke,
}));

vi.mock('./useSettingsStore', () => ({
  flushSettingsPersistence: mockFlushSettingsPersistence,
  useSettingsStore: {
    getState: () => ({}),
  },
}));

vi.mock('./useDownloadStore', () => ({
  flushDownloadPersistence: mockFlushDownloadPersistence,
  getProxyArgs: vi.fn(async () => null),
  useDownloadStore: {
    getState: () => ({
      downloads: mockDownloads,
      pauseDownload: mockPauseDownload,
    }),
  },
}));

import { countActiveTransfersForUpdate, useUpdateStore } from './useUpdateStore';

const sampleUpdate = {
  version: '1.6.0',
  tag_name: 'v1.6.0',
  title: 'Firelink v1.6.0',
  release_notes: 'Updater improvements',
  release_url: 'https://github.com/nimbold/Firelink/releases/tag/v1.6.0',
  published_at: '2026-12-06T00:00:00Z',
  can_install_in_app: true,
  can_download_package: false,
  install_capability: { type: 'SelfUpdate' } as const,
};

describe('useUpdateStore', () => {
  beforeEach(() => {
    callOrder.length = 0;
    mockDownloads.length = 0;
    vi.clearAllMocks();
    useUpdateStore.setState({
      status: { type: 'idle' },
      isChecking: false,
      isOpeningPackage: false,
      packageActionError: null,
      isModalOpen: false,
      lastUpdate: null,
    });
  });

  it('counts only active/pausable transfer statuses', () => {
    expect(
      countActiveTransfersForUpdate([
        { status: 'downloading' },
        { status: 'queued' },
        { status: 'seeding' },
        { status: 'paused' },
        { status: 'completed' },
        { status: 'failed' },
      ]),
    ).toBe(3);
  });

  it('requests the displayed version without pausing transfers before download', async () => {
    useUpdateStore.getState().setAvailableUpdate(sampleUpdate);

    await useUpdateStore.getState().installUpdate({
      installFailed: detail => `Install failed: ${detail}`,
    });

    expect(callOrder).toEqual(['invoke:install_app_update']);
    expect(mockInvoke).toHaveBeenCalledWith('install_app_update', { version: '1.6.0', proxy: null });
    expect(mockListen).toHaveBeenCalledWith('app-update-progress', expect.any(Function));
    expect(mockUnlisten).toHaveBeenCalledTimes(1);
  });

  it('blocks closeModal while busy and allows retrying after a failed install', async () => {
    useUpdateStore.getState().setAvailableUpdate(sampleUpdate);
    useUpdateStore.getState().openModal();
    useUpdateStore.setState({
      status: { type: 'downloading', version: '1.6.0', downloadedBytes: 100, totalBytes: 1000 },
    });

    useUpdateStore.getState().closeModal();
    expect(useUpdateStore.getState().isModalOpen).toBe(true);

    // Simulate failed install -> transitions to error and allows retry
    mockInvoke.mockRejectedValueOnce(new Error('network drop'));
    useUpdateStore.setState({
      status: {
        type: 'update-available',
        version: '1.6.0',
        releaseUrl: sampleUpdate.release_url,
        canInstallInApp: true,
        installCapability: { type: 'SelfUpdate' },
      },
    });

    await useUpdateStore.getState().installUpdate({
      installFailed: detail => `Install failed: ${detail}`,
    });
    expect(useUpdateStore.getState().status).toEqual({
      type: 'error',
      message: 'Install failed: Error: network drop',
    });

    // Retry succeeds
    mockInvoke.mockResolvedValueOnce(undefined);
    await useUpdateStore.getState().installUpdate({
      installFailed: detail => `Install failed: ${detail}`,
    });
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it('opens the downloaded package for the displayed version', async () => {
    useUpdateStore.getState().setAvailableUpdate({
      ...sampleUpdate,
      can_install_in_app: false,
      can_download_package: true,
      install_capability: { type: 'PackageDownload', package_kind: 'LinuxDeb' },
    });

    mockInvoke.mockImplementationOnce(async (command: string) => {
      callOrder.push(`invoke:${command}`);
      return {
        version: '1.6.0',
        file_name: 'Firelink_1.6.0_Linux-x64.deb',
        package_kind: 'LinuxDeb',
      };
    });

    await useUpdateStore.getState().installUpdate({
      installFailed: detail => `Install failed: ${detail}`,
    });
    expect(useUpdateStore.getState().status).toEqual({
      type: 'package-ready',
      version: '1.6.0',
      fileName: 'Firelink_1.6.0_Linux-x64.deb',
      packageKind: 'LinuxDeb',
    });

    callOrder.length = 0;
    mockDownloads.push(
      { id: 'dl-1', status: 'downloading' },
      { id: 'dl-2', status: 'paused' },
    );
    mockInvoke.mockImplementationOnce(async (command: string) => {
      callOrder.push(`invoke:${command}`);
      return undefined;
    });

    await useUpdateStore.getState().openDownloadedPackage(false, {
      installFailed: detail => `Install failed: ${detail}`,
    });

    expect(callOrder).toEqual([
      'pause:dl-1',
      'flushSettings',
      'flushDownloads',
      'invoke:open_downloaded_update_package',
    ]);
    expect(mockInvoke).toHaveBeenLastCalledWith('open_downloaded_update_package', { version: '1.6.0', revealOnly: false });

    // Reveal-only and MacOsDmg should not pause active transfers.
    callOrder.length = 0;
    mockInvoke.mockImplementationOnce(async (command: string) => {
      callOrder.push(`invoke:${command}`);
      return undefined;
    });
    await useUpdateStore.getState().openDownloadedPackage(true, {
      installFailed: detail => `Install failed: ${detail}`,
    });
    expect(callOrder).toEqual(['invoke:open_downloaded_update_package']);

    callOrder.length = 0;
    useUpdateStore.setState({
      status: {
        type: 'package-ready',
        version: '1.6.0',
        fileName: 'Firelink_1.6.0_macOS-ARM64.dmg',
        packageKind: 'MacOsDmg',
      },
    });
    mockInvoke.mockImplementationOnce(async (command: string) => {
      callOrder.push(`invoke:${command}`);
      return undefined;
    });
    await useUpdateStore.getState().openDownloadedPackage(false, {
      installFailed: detail => `Install failed: ${detail}`,
    });
    expect(callOrder).toEqual(['invoke:open_downloaded_update_package']);
  });
  it('shares the check lock between startup and Settings and blocks stale installs', async () => {
    const messages = {
      untrustedReleaseUrl: 'Untrusted release',
      unexpectedResponse: 'Unexpected response',
      checkFailed: String,
      installFailed: String,
    };
    let finishCheck!: (result: unknown) => void;
    mockInvoke.mockImplementationOnce(() => new Promise(resolve => { finishCheck = resolve; }));

    const startupCheck = useUpdateStore.getState().checkForUpdates(messages, true);
    await useUpdateStore.getState().checkForUpdates(messages);
    await useUpdateStore.getState().installUpdate(messages);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    finishCheck({ type: 'UpdateAvailable', update: sampleUpdate });
    await expect(startupCheck).resolves.toEqual(sampleUpdate);

    mockInvoke.mockRejectedValueOnce(new Error('network drop'));
    await useUpdateStore.getState().checkForUpdates(messages);
    expect(useUpdateStore.getState().lastUpdate).toBeNull();
    await useUpdateStore.getState().installUpdate(messages);
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it('waits for every pause and leaves the RPM ready when a pause fails', async () => {
    const ready = {
      type: 'package-ready', version: '1.6.0', fileName: 'Firelink.rpm', packageKind: 'LinuxRpm',
    } as const;
    useUpdateStore.setState({ status: ready, isModalOpen: true });
    mockDownloads.push({ id: 'torrent', status: 'seeding' }, { id: 'media', status: 'processing' });
    let finishPause!: () => void;
    mockPauseDownload.mockRejectedValueOnce(new Error('Aria2 pause failed'));
    mockPauseDownload.mockImplementationOnce(() => new Promise<void>(resolve => { finishPause = resolve; }));

    const preparing = useUpdateStore.getState().openDownloadedPackage(false, { installFailed: String });
    useUpdateStore.getState().closeModal();
    expect(useUpdateStore.getState().isModalOpen).toBe(true);
    expect(useUpdateStore.getState().isOpeningPackage).toBe(true);
    finishPause();
    await preparing;

    expect(mockInvoke).not.toHaveBeenCalled();
    expect(mockFlushSettingsPersistence).not.toHaveBeenCalled();
    expect(mockFlushDownloadPersistence).not.toHaveBeenCalled();
    expect(useUpdateStore.getState()).toMatchObject({
      status: ready, packageActionError: 'Error: Aria2 pause failed', isOpeningPackage: false,
    });

    mockInvoke.mockRejectedValueOnce(new Error('SQLite backup failed'));
    await useUpdateStore.getState().openDownloadedPackage(false, { installFailed: String });
    expect(useUpdateStore.getState()).toMatchObject({
      status: ready, packageActionError: 'Error: SQLite backup failed',
    });

    callOrder.length = 0;
    await useUpdateStore.getState().openDownloadedPackage(true, { installFailed: String });
    expect(callOrder).toEqual(['invoke:open_downloaded_update_package']);
    expect(useUpdateStore.getState()).toMatchObject({ status: ready, packageActionError: null });
  });

});
