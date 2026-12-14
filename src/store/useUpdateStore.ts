import { Channel } from '@tauri-apps/api/core';
import i18n from '../i18n';
import { create } from 'zustand';
import type { AppUpdateProgressEvent } from '../bindings/AppUpdateProgressEvent';
import type { AvailableReleaseUpdate } from '../bindings/AvailableReleaseUpdate';
import type { DownloadStatus } from '../bindings/DownloadStatus';
import type { ManualUpdateStatus } from '../components/settings/AboutSettingsTab';
import { invokeCommand as invoke } from '../ipc';
import { flushDownloadPersistence, getProxyArgs, hasPendingTransferOperations, useDownloadStore } from './useDownloadStore';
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
  if (hasPendingTransferOperations() || downloads.some(item => item.status === 'moving')) {
    throw new Error(i18n.t($ => $.downloadTable.pauseFailed));
  }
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
    const { isChecking, isOpeningPackage, status, lastUpdate } = get();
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
        const capability = result.update.install_capability;
        if (status.type === 'package-ready' && status.version === result.update.version &&
            result.update.can_download_package && capability.type === 'PackageDownload' &&
            capability.package_kind === status.packageKind) {
          set({ lastUpdate: result.update, status, packageActionError: null });
        } else {
          get().setAvailableUpdate(result.update);
        }
        return result.update;
      } else {
        throw new Error(messages.unexpectedResponse);
      }
    } catch (error) {
      if (automatic) throw error;
      if (status.type === 'package-ready') {
        set({ status, lastUpdate, packageActionError: messages.checkFailed(String(error)) });
        return;
      }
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
      ((status.type === 'error' || (status.type === 'package-ready' && !!get().packageActionError)) &&
        Boolean(lastUpdate?.can_download_package));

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

    // Channels are scoped to one invocation, including the native shutdown phase.
    // A previous attempt may still have queued messages after its promise settles.
    let listening = true;
    try {
      const proxy = await getProxyArgs(useSettingsStore.getState());
      const onProgress = new Channel<AppUpdateProgressEvent>(payload => {
        if (!listening) return;
        const current = get().status;
        if (current.type !== 'downloading' && current.type !== 'installing') return;
        if (payload.stage === 'Downloading') {
          if (current.type !== 'downloading') return;
          const downloadedBytes = Number(payload.downloaded_bytes);
          const totalBytes = payload.total_bytes === null ? current.totalBytes : Number(payload.total_bytes);
          if (!Number.isSafeInteger(downloadedBytes) || downloadedBytes < current.downloadedBytes ||
              (totalBytes !== null && (!Number.isSafeInteger(totalBytes) || totalBytes < downloadedBytes ||
                (current.totalBytes !== null && current.totalBytes !== totalBytes)))) return;
          set({ status: { ...current, downloadedBytes, totalBytes } });
          return;
        }
        if (usePackageDownload && payload.stage !== 'Verifying') return;
        if (current.type === 'installing') {
          if (current.stage === 'installing' || payload.stage === 'Verifying') return;
          if (current.stage === 'preparing' && payload.stage !== 'Installing') return;
        }
        const stage = {
          Verifying: 'verifying', PreparingRestart: 'preparing', Installing: 'installing',
        } as const;
        set({ status: { type: 'installing', version: targetVersion, stage: stage[payload.stage] } });
      });
      const args = { version: targetVersion, proxy, onProgress };
      if (useInAppInstall) {
        await invoke('install_app_update', args);
      } else {
        const downloaded = await invoke('download_package_update', args);
        if (downloaded.version !== targetVersion || lastUpdate?.install_capability.type !== 'PackageDownload' ||
            downloaded.package_kind !== lastUpdate.install_capability.package_kind) {
          throw new Error(i18n.t($ => $.settings.common.updateUnexpectedResponse));
        }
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
      const message = messages.installFailed(String(error));
      // The native cache replaces a verified package only after a successful download.
      if (status.type === 'package-ready') set({ status, packageActionError: message });
      else set({ status: { type: 'error', message } });
    } finally {
      listening = false;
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
        // A fulfilled pause can mean that completion or a newer lifecycle won.
        // Check the live state immediately before invoking the package manager.
        if (hasPendingTransferOperations() || countActiveTransfersForUpdate(useDownloadStore.getState().downloads)) {
          throw new Error(i18n.t($ => $.downloadTable.pauseFailed));
        }
      }
      await invoke('open_downloaded_update_package', { version: status.version, revealOnly });
    } catch (error) {
      set({ packageActionError: messages.installFailed(String(error)) });
    } finally {
      set({ isOpeningPackage: false });
    }
  },
}));
