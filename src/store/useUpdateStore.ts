import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { create } from 'zustand';
import type { AppUpdateProgressEvent } from '../bindings/AppUpdateProgressEvent';
import type { AvailableReleaseUpdate } from '../bindings/AvailableReleaseUpdate';
import type { ManualUpdateStatus } from '../components/settings/AboutSettingsTab';
import { invokeCommand as invoke } from '../ipc';
import { flushDownloadPersistence, getProxyArgs } from './useDownloadStore';
import { useSettingsStore } from './useSettingsStore';
import { isTrustedFirelinkReleaseUrl } from '../utils/releaseUrls';

export interface UpdateErrorMessages {
  untrustedReleaseUrl: string;
  unexpectedResponse: string;
  checkFailed: (detail: string) => string;
  installFailed: (detail: string) => string;
}

interface UpdateStoreState {
  status: ManualUpdateStatus;
  isChecking: boolean;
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

  setAvailableUpdate: (update) => {
    const currentStatus = get().status;
    if (currentStatus.type === 'downloading' || currentStatus.type === 'installing') {
      return;
    }
    set({
      status: {
        type: 'update-available',
        version: update.version,
        releaseUrl: update.release_url,
        canInstallInApp: update.can_install_in_app,
        installCapability: update.install_capability,
      },
    });
  },

  checkForUpdates: async (messages) => {
    const { isChecking, status } = get();
    if (isChecking || status.type === 'downloading' || status.type === 'installing') {
      return;
    }

    set({ isChecking: true, status: { type: 'checking' } });

    try {
      const proxy = await getProxyArgs(useSettingsStore.getState());
      const result = await invoke('check_for_updates', { proxy });

      if (result.type === 'UpToDate') {
        set({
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
    const current = get().status;
    if (current.type !== 'update-available' || !current.canInstallInApp) {
      return;
    }

    const targetVersion = current.version;
    set({
      status: {
        type: 'downloading',
        version: targetVersion,
        downloadedBytes: 0,
        totalBytes: null,
      },
    });

    clearProgressListener();
    try {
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

      await flushDownloadPersistence().catch(() => undefined);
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
