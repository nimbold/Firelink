import { listen } from '@tauri-apps/api/event';
import { create } from 'zustand';
import type { AppUpdateProgressEvent } from '../bindings/AppUpdateProgressEvent';
import type { AvailableReleaseUpdate } from '../bindings/AvailableReleaseUpdate';
import type { DownloadStatus } from '../bindings/DownloadStatus';
import type { ManualUpdateStatus } from '../components/settings/AboutSettingsTab';
import { invokeCommand as invoke } from '../ipc';
import { flushDownloadPersistence, getProxyArgs, useDownloadStore } from './useDownloadStore';
import { flushSettingsPersistence, useSettingsStore } from './useSettingsStore';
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
    status.type === 'downloading' ||
    status.type === 'installing'
  );
}

async function pauseActiveTransfersAndFlushDb(): Promise<void> {
  const { downloads, pauseDownload } = useDownloadStore.getState();
  const activeIds = downloads
    .filter(item => PAUSABLE_STATUSES.has(item.status))
    .map(item => item.id);
  if (activeIds.length > 0) {
    const pauses = await Promise.allSettled(activeIds.map(id => pauseDownload(id)));
    const failure = pauses.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
  await flushSettingsPersistence();
  await flushDownloadPersistence();
}

interface UpdateStoreState {
  status: ManualUpdateStatus;
  isChecking: boolean;
  isModalOpen: boolean;
  lastUpdate: AvailableReleaseUpdate | null;
  openModal: () => void;
  closeModal: () => void;
  setAvailableUpdate: (update: AvailableReleaseUpdate) => void;
  checkForUpdates: (messages: UpdateErrorMessages, automatic?: boolean) => Promise<AvailableReleaseUpdate | undefined>;
  isOpeningPackage: boolean;
  packageActionError: string | null;
  installUpdate: (messages: Pick<UpdateErrorMessages, 'installFailed'>) => Promise<void>;
  openDownloadedPackage: (
    revealOnly: boolean,
    messages: Pick<UpdateErrorMessages, 'installFailed'>,
  ) => Promise<void>;
}

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  status: { type: 'idle' },
  isChecking: false,
  isOpeningPackage: false,
  packageActionError: null,
  isModalOpen: false,
  lastUpdate: null,

  openModal: () => set({ isModalOpen: true }),

  closeModal: () => {
    if (get().isOpeningPackage || isUpdateInstallBusy(get().status)) {
      return;
    }
    set({ isModalOpen: false });
  },

  setAvailableUpdate: (update) => {
    if (get().isOpeningPackage || isUpdateInstallBusy(get().status)) {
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

  checkForUpdates: async (messages, automatic = false) => {
    const { isChecking, isOpeningPackage, status } = get();
    if (isChecking || isOpeningPackage || isUpdateInstallBusy(status) || (automatic && status.type !== 'idle')) {
      return;
    }

    set(automatic ? { isChecking: true } : { isChecking: true, lastUpdate: null, status: { type: 'checking' } });

    try {
      const proxy = await getProxyArgs(useSettingsStore.getState());
      const result = await invoke('check_for_updates', { proxy });

      if (result.type === 'UpToDate') {
        if (automatic) return;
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
        return result.update;
      } else {
        throw new Error(messages.unexpectedResponse);
      }
    } catch (error) {
      if (automatic) throw error;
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
    const { status, lastUpdate, isChecking, isOpeningPackage } = get();
    if (isChecking || isOpeningPackage || isUpdateInstallBusy(status)) {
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

    set({
      isModalOpen: true,
      status: {
        type: 'downloading',
        version: targetVersion,
        downloadedBytes: 0,
        totalBytes: null,
      },
    });

    let listening = true;
    let unlisten: (() => void) | undefined;
    try {
      unlisten = await listen<AppUpdateProgressEvent>(
        'app-update-progress',
        (event) => {
          if (!listening) return;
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
        await invoke('install_app_update', { version: targetVersion, proxy });
      } else {
        const downloaded = await invoke('download_package_update', {
          version: targetVersion,
          proxy,
        });
        set({
          packageActionError: null,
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
      listening = false;
      unlisten?.();
    }
  },

  openDownloadedPackage: async (revealOnly, messages) => {
    const { status, isOpeningPackage, isChecking } = get();
    if (status.type !== 'package-ready' || isOpeningPackage || isChecking) {
      return;
    }

    set({ isOpeningPackage: true, packageActionError: null });
    try {
      if (!revealOnly && (status.packageKind === 'LinuxDeb' || status.packageKind === 'LinuxRpm')) {
        await pauseActiveTransfersAndFlushDb();
      }
      await invoke('open_downloaded_update_package', { version: status.version, revealOnly });
    } catch (error) {
      set({ packageActionError: messages.installFailed(String(error)) });
    } finally {
      set({ isOpeningPackage: false });
    }
  },
}));
