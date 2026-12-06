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
}

let activeProgressUnlisten: UnlistenFn | null = null;

function clearProgressListener() {
  if (activeProgressUnlisten) {
    activeProgressUnlisten();
    activeProgressUnlisten = null;
  }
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

    const canRetryFromError =
      status.type === 'error' && Boolean(lastUpdate?.can_install_in_app);
    const canInstallFromAvailable =
      status.type === 'update-available' && status.canInstallInApp;

    if (!canInstallFromAvailable && !canRetryFromError) {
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
      status: {
        type: 'pausing',
        version: targetVersion,
        activeCount,
      },
    });

    clearProgressListener();
    try {
      if (activeCount > 0) {
        await downloadStore.pauseAll();
      }
      await waitForDownloadLifecycleWork();
      await flushDownloadPersistence();

      set({
        status: {
          type: 'downloading',
          version: targetVersion,
          downloadedBytes: 0,
          totalBytes: null,
        },
      });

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
      await invoke('install_app_update', { proxy });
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
}));
