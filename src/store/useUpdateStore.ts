import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { create } from 'zustand';
import type { AppUpdateProgressEvent } from '../bindings/AppUpdateProgressEvent';
import type { AvailableReleaseUpdate } from '../bindings/AvailableReleaseUpdate';
import type { DownloadStatus } from '../bindings/DownloadStatus';
import type { ManualUpdateStatus } from '../components/settings/AboutSettingsTab';
import { invokeCommand as invoke } from '../ipc';
import {
  flushDownloadPersistence,
  getProxyArgs,
  useDownloadStore,
  waitForDownloadLifecycleWork,
} from './useDownloadStore';
import { useSettingsStore } from './useSettingsStore';
import { isTrustedFirelinkReleaseUrl } from '../utils/releaseUrls';

export interface UpdateErrorMessages {
  untrustedReleaseUrl: string;
  unexpectedResponse: string;
  checkFailed: (detail: string) => string;
  installFailed: (detail: string) => string;
}

const PAUSABLE_STATUSES = new Set<DownloadStatus>([
  'downloading',
  'processing',
  'retrying',
  'verifying',
  'queued',
  'seeding',
  'waitingToSeed',
  'moving',
]);

export function countActiveTransfersForUpdate(
  downloads: ReadonlyArray<{ status: DownloadStatus }>,
): number {
  return downloads.filter(item => PAUSABLE_STATUSES.has(item.status)).length;
}

export function isUpdateInstallBusy(status: ManualUpdateStatus): boolean {
  return (
    status.type === 'pausing' ||
    status.type === 'downloading' ||
    status.type === 'installing'
  );
}

interface UpdateStoreState {
  status: ManualUpdateStatus;
  isChecking: boolean;
  isModalOpen: boolean;
  lastUpdate: AvailableReleaseUpdate | null;
  openModal: () => void;
  closeModal: () => void;
  setAvailableUpdate: (update: AvailableReleaseUpdate) => void;
  checkForUpdates: (messages: UpdateErrorMessages) => Promise<void>;
  installUpdate: (messages: Pick<UpdateErrorMessages, 'installFailed'>) => Promise<void>;
  openDownloadedPackage: (
    revealOnly: boolean,
    messages: Pick<UpdateErrorMessages, 'installFailed'>,
  ) => Promise<void>;
}

let activeProgressUnlisten: UnlistenFn | null = null;

function clearProgressListener() {
  if (activeProgressUnlisten) {
    activeProgressUnlisten();
    activeProgressUnlisten = null;
  }
}

async function pauseActiveTransfersAndFlushDb(): Promise<void> {
  const downloadStore = useDownloadStore.getState();
  const activeCount = countActiveTransfersForUpdate(downloadStore.downloads);
  if (activeCount > 0) {
    await downloadStore.pauseAll();
  }
  await waitForDownloadLifecycleWork();
  await flushDownloadPersistence();
}

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  status: { type: 'idle' },
  isChecking: false,
  isModalOpen: false,
  lastUpdate: null,

  openModal: () => set({ isModalOpen: true }),

  closeModal: () => {
    if (isUpdateInstallBusy(get().status)) {
      return;
    }
    set({ isModalOpen: false });
  },

  setAvailableUpdate: (update) => {
    if (isUpdateInstallBusy(get().status)) {
      return;
    }
    set({
      lastUpdate: update,
      status: {
        type: 'update-available',
        version: update.version,
        releaseUrl: update.release_url,
        canInstallInApp: update.can_install_in_app,
        canDownloadPackage: update.can_download_package,
        installCapability: update.install_capability,
        releaseNotes: update.release_notes,
        publishedAt: update.published_at,
      },
    });
  },

  checkForUpdates: async (messages) => {
    const { isChecking, status } = get();
    if (isChecking || isUpdateInstallBusy(status)) {
      return;
    }

    set({ isChecking: true, status: { type: 'checking' } });

    try {
      const proxy = await getProxyArgs(useSettingsStore.getState());
      const result = await invoke('check_for_updates', { proxy });

      if (result.type === 'UpToDate') {
        set({
          lastUpdate: null,
          status: {
            type: 'up-to-date',
            latestVersion: result.latest_version,
            localVersion: result.local_version,
          },
        });
      } else if (result.type === 'UpdateAvailable') {
        if (!isTrustedFirelinkReleaseUrl(result.update.release_url)) {
          throw new Error(messages.untrustedReleaseUrl);
        }
        get().setAvailableUpdate(result.update);
      } else {
        set({
          status: {
            type: 'error',
            message: messages.unexpectedResponse,
          },
        });
      }
    } catch (error) {
      set({
        status: {
          type: 'error',
          message: messages.checkFailed(String(error)),
        },
      });
    } finally {
      set({ isChecking: false });
    }
  },

  installUpdate: async (messages) => {
    const { status, lastUpdate } = get();
    if (isUpdateInstallBusy(status)) {
      return;
    }

    const useInAppInstall =
      (status.type === 'update-available' && status.canInstallInApp) ||
      (status.type === 'error' && Boolean(lastUpdate?.can_install_in_app));
    const usePackageDownload =
      (status.type === 'update-available' && Boolean(status.canDownloadPackage)) ||
      (status.type === 'error' && Boolean(lastUpdate?.can_download_package));

    if (!useInAppInstall && !usePackageDownload) {
      return;
    }

    const targetVersion =
      status.type === 'update-available'
        ? status.version
        : (lastUpdate?.version ?? '');

    if (!targetVersion) {
      return;
    }

    const downloadStore = useDownloadStore.getState();
    const activeCount = countActiveTransfersForUpdate(downloadStore.downloads);

    set({
      isModalOpen: true,
      status: useInAppInstall
        ? {
            type: 'pausing',
            version: targetVersion,
            activeCount,
          }
        : {
            type: 'downloading',
            version: targetVersion,
            downloadedBytes: 0,
            totalBytes: null,
          },
    });

    clearProgressListener();
    try {
      if (useInAppInstall) {
        await pauseActiveTransfersAndFlushDb();
        set({
          status: {
            type: 'downloading',
            version: targetVersion,
            downloadedBytes: 0,
            totalBytes: null,
          },
        });
      }

      activeProgressUnlisten = await listen<AppUpdateProgressEvent>(
        'app-update-progress',
        (event) => {
          const payload = event.payload;
          if (payload.stage === 'Downloading') {
            set({
              status: {
                type: 'downloading',
                version: targetVersion,
                downloadedBytes: Number(payload.downloaded_bytes),
                totalBytes: payload.total_bytes === null ? null : Number(payload.total_bytes),
              },
            });
          } else if (payload.stage === 'Verifying') {
            set({
              status: {
                type: 'installing',
                version: targetVersion,
                stage: 'verifying',
              },
            });
          } else if (payload.stage === 'PreparingRestart') {
            set({
              status: {
                type: 'installing',
                version: targetVersion,
                stage: 'preparing',
              },
            });
          } else if (payload.stage === 'Installing') {
            set({
              status: {
                type: 'installing',
                version: targetVersion,
                stage: 'installing',
              },
            });
          }
        },
      );

      const proxy = await getProxyArgs(useSettingsStore.getState());
      if (useInAppInstall) {
        await invoke('install_app_update', { proxy });
      } else {
        const downloaded = await invoke('download_package_update', {
          version: targetVersion,
          proxy,
        });
        set({
          status: {
            type: 'package-ready',
            version: downloaded.version,
            fileName: downloaded.file_name,
            packageKind: downloaded.package_kind,
          },
        });
      }
    } catch (error) {
      set({
        status: {
          type: 'error',
          message: messages.installFailed(String(error)),
        },
      });
    } finally {
      clearProgressListener();
    }
  },

  openDownloadedPackage: async (revealOnly, messages) => {
    const { status } = get();
    if (status.type !== 'package-ready') {
      return;
    }

    try {
      if (
        !revealOnly &&
        (status.packageKind === 'LinuxDeb' || status.packageKind === 'LinuxRpm')
      ) {
        await pauseActiveTransfersAndFlushDb();
      }
      await invoke('open_downloaded_update_package', { revealOnly });
    } catch (error) {
      set({
        status: {
          type: 'error',
          message: messages.installFailed(String(error)),
        },
      });
    }
  },
}));
