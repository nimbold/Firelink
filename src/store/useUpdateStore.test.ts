import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  callOrder,
  mockInvoke,
  mockPauseDownload,
  mockFlushDownloadPersistence,
  mockFlushSettingsPersistence,
  mockDownloads,
} = vi.hoisted(() => {
  const callOrder: string[] = [];
  const mockDownloads: Array<{ id: string; status: string }> = [];
  return {
    callOrder,
    mockDownloads,
    mockPauseDownload: vi.fn(async (id: string) => {
      callOrder.push(`pause:${id}`);
      const item = mockDownloads.find(row => row.id === id);
      if (item) item.status = 'paused';
    }),
    mockFlushDownloadPersistence: vi.fn(async () => {
      callOrder.push('flushDownloads');
    }),
    mockFlushSettingsPersistence: vi.fn(async () => {
      callOrder.push('flushSettings');
    }),
    mockInvoke: vi.fn(async (command: string, _args?: { onProgress: { onmessage: (event: unknown) => void } }): Promise<unknown> => {
      callOrder.push(`invoke:${command}`);
      return undefined;
    }),
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  Channel: class {
    constructor(public onmessage: (payload: unknown) => void) {}
  },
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
  hasPendingTransferOperations: vi.fn(() => false),
  getProxyArgs: vi.fn(async () => null),
  useDownloadStore: {
    getState: () => ({
      downloads: mockDownloads,
      pauseDownload: mockPauseDownload,
    }),
  },
}));

import { hasPendingTransferOperations } from './useDownloadStore';
import { countActiveTransfersForUpdate, useUpdateStore } from './useUpdateStore';

const sampleUpdate = {
  version: '1.6.0',
  tag_name: 'v1.6.0',
  title: 'Firelink v1.6.0',
  release_history: [],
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

  it('ignores delayed byte counts and earlier stages during installation', async () => {
    useUpdateStore.getState().setAvailableUpdate(sampleUpdate);
    mockInvoke.mockImplementationOnce(async () => {
      const progress = mockInvoke.mock.calls[0][1]!.onProgress.onmessage;
      const report = (stage: string, downloaded_bytes = 0) =>
        progress({ stage, downloaded_bytes, total_bytes: 100 });
      report('Downloading', 80);
      report('Downloading', 10);
      expect(useUpdateStore.getState().status).toMatchObject({ downloadedBytes: 80 });
      report('Verifying');
      report('Downloading', 100);
      expect(useUpdateStore.getState().status).toMatchObject({ stage: 'verifying' });
      report('Installing');
      report('PreparingRestart');
      report('Verifying');
      expect(useUpdateStore.getState().status).toMatchObject({ stage: 'installing' });
    });
    await useUpdateStore.getState().installUpdate({ installFailed: String });
    expect(useUpdateStore.getState().status).toMatchObject({ stage: 'installing' });
  });

  it('isolates a retry from its previous channel and rejects inconsistent progress', async () => {
    const store = useUpdateStore.getState();
    store.setAvailableUpdate(sampleUpdate);
    mockInvoke.mockRejectedValueOnce(new Error('timeout'));
    await store.installUpdate({ installFailed: String });
    const old = mockInvoke.mock.calls[0][1]!.onProgress;
    mockInvoke.mockImplementationOnce(async (_, args) => {
      old.onmessage({ stage: 'Installing' });
      const report = (downloaded_bytes: number, total_bytes: number | null) =>
        args!.onProgress.onmessage({ stage: 'Downloading', downloaded_bytes, total_bytes });
      report(40, 100);
      report(50, null);
      report(60, 200);
      report(101, 100);
      report(NaN, null);
    });
    await store.installUpdate({ installFailed: String });
    expect(useUpdateStore.getState().status).toMatchObject({
      type: 'downloading', downloadedBytes: 50, totalBytes: 100,
    });
  });

  it('keeps a ready package through failed and matching checks, then replaces it on upgrade', async () => {
    const update = {
      ...sampleUpdate, can_install_in_app: false, can_download_package: true,
      install_capability: { type: 'PackageDownload', package_kind: 'LinuxDeb' } as const,
    };
    const ready = {
      type: 'package-ready', version: update.version, packageKind: 'LinuxDeb', fileName: 'Firelink.deb',
    } as const;
    const messages = {
      untrustedReleaseUrl: 'untrusted', unexpectedResponse: 'invalid', checkFailed: String, installFailed: String,
    };
    useUpdateStore.setState({ lastUpdate: update, status: ready });
    const { checkForUpdates } = useUpdateStore.getState();
    mockInvoke.mockRejectedValueOnce(new Error('offline'));
    await checkForUpdates(messages);
    expect(useUpdateStore.getState()).toMatchObject({ status: ready, lastUpdate: update });
    mockInvoke.mockRejectedValueOnce(new Error('download interrupted'));
    await useUpdateStore.getState().installUpdate(messages);
    expect(useUpdateStore.getState()).toMatchObject({ status: ready, packageActionError: 'Error: download interrupted' });
    mockInvoke.mockResolvedValueOnce({ type: 'UpdateAvailable', update });
    await checkForUpdates(messages);
    expect(useUpdateStore.getState()).toMatchObject({ status: ready, packageActionError: null });
    mockInvoke.mockResolvedValueOnce({
      type: 'UpdateAvailable', update: { ...update, version: '1.7.1', release_url: update.release_url.replace('1.6.0', '1.7.1') },
    });
    await checkForUpdates(messages);
    expect(useUpdateStore.getState().status).toMatchObject({ type: 'update-available', version: '1.7.1' });
  });

  it('blocks installer handoff when a pause is ineffective or a new start races persistence', async () => {
    const ready = {
      type: 'package-ready', version: '1.6.0', fileName: 'Firelink.rpm', packageKind: 'LinuxRpm',
    } as const;
    useUpdateStore.setState({ status: ready });
    const open = () => useUpdateStore.getState().openDownloadedPackage(false, { installFailed: String });
    mockDownloads.push({ id: 'a', status: 'downloading' });
    mockPauseDownload.mockResolvedValueOnce(undefined);
    await open();
    expect(mockInvoke).not.toHaveBeenCalled();
    mockFlushDownloadPersistence.mockImplementationOnce(async () => {
      mockDownloads.push({ id: 'b', status: 'seeding' });
    });
    await open();
    expect(mockInvoke).not.toHaveBeenCalled();
    vi.mocked(hasPendingTransferOperations).mockReturnValueOnce(false).mockReturnValueOnce(true);
    await open();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(useUpdateStore.getState()).toMatchObject({ status: ready, isOpeningPackage: false });
    await open();
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('requests the displayed version without pausing transfers before download', async () => {
    useUpdateStore.getState().setAvailableUpdate(sampleUpdate);

    await useUpdateStore.getState().installUpdate({
      installFailed: detail => `Install failed: ${detail}`,
    });

    expect(callOrder).toEqual(['invoke:install_app_update']);
    expect(mockInvoke).toHaveBeenCalledWith('install_app_update', {
      version: '1.6.0', proxy: null, onProgress: expect.anything(),
    });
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

  it('rejects a package for a different target and blocks duplicate downloads', async () => {
    const store = useUpdateStore.getState();
    store.setAvailableUpdate({
      ...sampleUpdate, can_install_in_app: false, can_download_package: true,
      install_capability: { type: 'PackageDownload', package_kind: 'MacOsDmg' },
    });
    mockInvoke.mockImplementationOnce(async (_, args) => {
      args!.onProgress.onmessage({ stage: 'Installing' });
      expect(useUpdateStore.getState().status.type).toBe('downloading');
      return { version: '1.7.1', package_kind: 'MacOsDmg', file_name: 'other.dmg' };
    });
    await Promise.all([store.installUpdate({ installFailed: String }), store.installUpdate({ installFailed: String })]);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(useUpdateStore.getState().status.type).toBe('error');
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
