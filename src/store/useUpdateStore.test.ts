import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  callOrder,
  mockPauseAll,
  mockWaitForLifecycle,
  mockFlushPersistence,
  mockInvoke,
  mockUnlisten,
  mockListen,
  state,
} = vi.hoisted(() => {
  const callOrder: string[] = [];
  const mockUnlisten = vi.fn();
  return {
    callOrder,
    mockUnlisten,
    mockPauseAll: vi.fn(async () => {
      callOrder.push('pauseAll');
      return 1;
    }),
    mockWaitForLifecycle: vi.fn(async () => {
      callOrder.push('waitForDownloadLifecycleWork');
    }),
    mockFlushPersistence: vi.fn(async () => {
      callOrder.push('flushDownloadPersistence');
    }),
    mockInvoke: vi.fn(async (command: string): Promise<unknown> => {
      callOrder.push(`invoke:${command}`);
      return undefined;
    }),
    mockListen: vi.fn(async () => mockUnlisten),
    state: {
      downloads: [] as Array<{ status: string }>,
    },
  };
});

vi.mock('@tauri-apps/api/event', () => ({
  listen: mockListen,
}));

vi.mock('../ipc', () => ({
  invokeCommand: mockInvoke,
}));

vi.mock('./useSettingsStore', () => ({
  useSettingsStore: {
    getState: () => ({}),
  },
}));

vi.mock('./useDownloadStore', () => ({
  getProxyArgs: vi.fn(async () => null),
  flushDownloadPersistence: mockFlushPersistence,
  waitForDownloadLifecycleWork: mockWaitForLifecycle,
  useDownloadStore: {
    getState: () => ({
      downloads: state.downloads,
      pauseAll: mockPauseAll,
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
    state.downloads = [];
    vi.clearAllMocks();
    useUpdateStore.setState({
      status: { type: 'idle' },
      isChecking: false,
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

  it('pauses active downloads, drains lifecycle, flushes DB persistence, then invokes install_app_update', async () => {
    state.downloads = [{ status: 'downloading' }, { status: 'completed' }];
    useUpdateStore.getState().setAvailableUpdate(sampleUpdate);

    await useUpdateStore.getState().installUpdate({
      installFailed: detail => `Install failed: ${detail}`,
    });

    expect(callOrder).toEqual([
      'pauseAll',
      'waitForDownloadLifecycleWork',
      'flushDownloadPersistence',
      'invoke:install_app_update',
    ]);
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

  it('downloads verified package and pauses active transfers before opening .deb/.rpm', async () => {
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

    state.downloads = [{ status: 'downloading' }];
    callOrder.length = 0;
    mockInvoke.mockImplementationOnce(async (command: string) => {
      callOrder.push(`invoke:${command}`);
      return undefined;
    });

    await useUpdateStore.getState().openDownloadedPackage(false, {
      installFailed: detail => `Install failed: ${detail}`,
    });

    expect(callOrder).toEqual([
      'pauseAll',
      'waitForDownloadLifecycleWork',
      'flushDownloadPersistence',
      'invoke:open_downloaded_update_package',
    ]);
  });
});
