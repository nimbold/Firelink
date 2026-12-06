import { AlertCircle, BadgeCheck, Code, Download, ExternalLink, HeartHandshake, Info, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { UpdateInstallCapability } from '../../bindings/UpdateInstallCapability';
import type { UpdateManualReason } from '../../bindings/UpdateManualReason';
import type { UpdatePackageKind } from '../../bindings/UpdatePackageKind';
import appIcon from '../../assets/app-icon.png';
import { useSettingsStore } from '../../store/useSettingsStore';

const FIRELINK_SOURCE_URL = 'https://github.com/nimbold/Firelink';
const FIRELINK_LICENSE_URL = 'https://github.com/nimbold/Firelink/blob/main/LICENSE';

export type ManualUpdateStatus =
  | { type: 'idle' }
  | { type: 'checking' }
  | { type: 'up-to-date'; latestVersion: string; localVersion: string }
  | {
      type: 'update-available';
      version: string;
      releaseUrl: string;
      canInstallInApp: boolean;
      canDownloadPackage?: boolean;
      installCapability: UpdateInstallCapability;
      releaseNotes?: string;
      publishedAt?: string | null;
    }
  | {
      type: 'package-ready';
      version: string;
      fileName: string;
      packageKind: UpdatePackageKind;
    }
  | {
      type: 'pausing';
      version: string;
      activeCount: number;
    }
  | {
      type: 'downloading';
      version: string;
      downloadedBytes: number;
      totalBytes: number | null;
    }
  | {
      type: 'installing';
      version: string;
      stage: 'verifying' | 'preparing' | 'installing';
    }
  | { type: 'error'; message: string };

interface AboutSettingsTabProps {
  appVersion: string;
  manualUpdateStatus: ManualUpdateStatus;
  isCheckingForUpdates: boolean;
  onCheckForUpdates: () => void;
  onInstallUpdate?: () => void;
  openExternalUrl: (url: string, label: string) => Promise<void>;
  onOpenDonate?: () => void;
}

const formatMegabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

export const AboutSettingsTab = ({
  appVersion,
  manualUpdateStatus,
  isCheckingForUpdates,
  onCheckForUpdates,
  onInstallUpdate,
  openExternalUrl,
  onOpenDonate,
}: AboutSettingsTabProps) => {
  const { t } = useTranslation();
  const autoCheckUpdates = useSettingsStore(state => state.autoCheckUpdates);
  const setAutoCheckUpdates = useSettingsStore(state => state.setAutoCheckUpdates);

  const manualReasonLabel = (reason: UpdateManualReason): string => {
    switch (reason) {
      case 'PortableInstall':
        return t($ => $.settings.about.manualReasonPortable);
      case 'LinuxSystemPackage':
        return t($ => $.settings.about.manualReasonLinuxPackage);
      case 'MacOsTranslocated':
        return t($ => $.settings.about.manualReasonMacOsTranslocated);
      case 'ReadOnlyInstallLocation':
        return t($ => $.settings.about.manualReasonReadOnly);
      case 'UpdaterNotConfigured':
        return t($ => $.settings.about.manualReasonNotConfigured);
      case 'UnsupportedPlatform':
        return t($ => $.settings.about.manualReasonUnsupported);
    }
  };

  const isBusy =
    isCheckingForUpdates ||
    manualUpdateStatus.type === 'pausing' ||
    manualUpdateStatus.type === 'downloading' ||
    manualUpdateStatus.type === 'installing';

  const downloadPercent =
    manualUpdateStatus.type === 'downloading' &&
    manualUpdateStatus.totalBytes &&
    manualUpdateStatus.totalBytes > 0
      ? Math.min(100, Math.round((manualUpdateStatus.downloadedBytes / manualUpdateStatus.totalBytes) * 100))
      : null;

  return (
    <div className="settings-pane space-y-6 max-w-[760px]">
      <div className="bg-bg-modal border border-border-modal/40 rounded-lg p-5 flex flex-wrap items-center justify-between gap-5">
        <div className="flex items-center gap-4 min-w-0">
          <img src={appIcon} alt={t($ => $.settings.about.firelinkIcon)} className="w-[68px] h-[68px] drop-shadow-md rounded-xl shrink-0" />
          <div className="space-y-1 min-w-0">
            <h3 className="text-[18px] font-bold text-text-primary leading-tight">Firelink</h3>
            <p className="text-text-secondary text-[12px] font-medium">{t($ => $.settings.about.version, { version: appVersion || t($ => $.settings.about.unknown) })}</p>
            <p className="text-text-muted text-[11px]">{t($ => $.settings.about.description)}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onOpenDonate && (
            <button
              type="button"
              onClick={onOpenDonate}
              className="app-button app-button-donate px-3 py-1.5 text-xs shrink-0 flex items-center gap-1.5"
            >
              <HeartHandshake size={14} aria-hidden="true" />
              {t($ => $.settings.about.donate)}
            </button>
          )}
          <button
            type="button"
            onClick={() => void openExternalUrl(FIRELINK_SOURCE_URL, t($ => $.settings.about.sourceCode))}
            className="app-button px-3 py-1.5 text-xs shrink-0 flex items-center gap-1.5"
          >
            <Code size={13} />
            {t($ => $.settings.about.source)}
            <ExternalLink size={12} />
          </button>
        </div>
      </div>

      {manualUpdateStatus.type !== 'idle' && manualUpdateStatus.type !== 'checking' && (
        <div
          className={`rounded-lg border px-4 py-3 text-[12px] space-y-2 ${
            manualUpdateStatus.type === 'up-to-date'
              ? 'bg-green-500/10 border-green-500/20 text-green-500'
              : manualUpdateStatus.type === 'error'
                ? 'bg-red-500/10 border-red-500/20 text-red-400'
                : 'bg-blue-500/10 border-blue-500/20 text-blue-400'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              {manualUpdateStatus.type === 'up-to-date' ? (
                <BadgeCheck size={16} className="shrink-0" />
              ) : manualUpdateStatus.type === 'error' ? (
                <AlertCircle size={16} className="shrink-0" />
              ) : manualUpdateStatus.type === 'pausing' || manualUpdateStatus.type === 'downloading' || manualUpdateStatus.type === 'installing' ? (
                <RefreshCw size={16} className="shrink-0 animate-spin" />
              ) : (
                <Info size={16} className="shrink-0" />
              )}
              <span className="font-medium">
                {manualUpdateStatus.type === 'up-to-date' &&
                  t($ => $.settings.about.upToDate, { version: manualUpdateStatus.latestVersion })}
                {manualUpdateStatus.type === 'update-available' &&
                  t($ => $.settings.about.updateAvailable, { version: manualUpdateStatus.version })}
                {manualUpdateStatus.type === 'pausing' &&
                  t($ => $.settings.about.pausingDownloads)}
                {manualUpdateStatus.type === 'downloading' &&
                  (manualUpdateStatus.totalBytes && downloadPercent !== null
                    ? t($ => $.settings.about.downloadingUpdateProgress, {
                        version: manualUpdateStatus.version,
                        percent: downloadPercent,
                        downloaded: formatMegabytes(manualUpdateStatus.downloadedBytes),
                        total: formatMegabytes(manualUpdateStatus.totalBytes),
                      })
                    : t($ => $.settings.about.downloadingUpdate, {
                        version: manualUpdateStatus.version,
                        downloaded: formatMegabytes(manualUpdateStatus.downloadedBytes),
                      }))}
                {manualUpdateStatus.type === 'installing' &&
                  (manualUpdateStatus.stage === 'verifying'
                    ? t($ => $.settings.about.verifyingUpdate)
                    : manualUpdateStatus.stage === 'preparing'
                      ? t($ => $.settings.about.preparingUpdateRestart)
                      : t($ => $.settings.about.installingUpdate))}
                {manualUpdateStatus.type === 'package-ready' &&
                  t($ => $.settings.about.packageReadyMessage, { fileName: manualUpdateStatus.fileName })}
                {manualUpdateStatus.type === 'error' && manualUpdateStatus.message}
              </span>
            </div>
            {manualUpdateStatus.type === 'update-available' && (
              <div className="flex items-center gap-2 shrink-0">
                {(manualUpdateStatus.canInstallInApp || manualUpdateStatus.canDownloadPackage) && onInstallUpdate && (
                  <button
                    type="button"
                    onClick={onInstallUpdate}
                    className="app-button app-button-primary px-3 py-1 text-xs shrink-0 flex items-center gap-1.5"
                  >
                    <Download size={12} />
                    {manualUpdateStatus.canInstallInApp
                      ? t($ => $.settings.about.downloadAndInstall)
                      : t($ => $.settings.about.downloadPackage)}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void openExternalUrl(manualUpdateStatus.releaseUrl, t($ => $.settings.about.viewRelease))}
                  className="app-button px-3 py-1 text-xs text-text-primary shrink-0 flex items-center gap-1.5"
                >
                  {t($ => $.settings.about.viewRelease)}
                  <ExternalLink size={12} />
                </button>
              </div>
            )}
          </div>

          {manualUpdateStatus.type === 'update-available' &&
            !manualUpdateStatus.canInstallInApp &&
            manualUpdateStatus.installCapability.type === 'ManualOnly' && (
              <p className="text-[11px] text-text-secondary pl-6">
                {manualReasonLabel(manualUpdateStatus.installCapability.reason)}
              </p>
            )}

          {manualUpdateStatus.type === 'downloading' && downloadPercent !== null && (
            <div className="w-full h-1.5 rounded-full bg-blue-500/20 overflow-hidden">
              <div
                className="h-full bg-blue-400 transition-all duration-150"
                style={{ width: `${downloadPercent}%` }}
              />
            </div>
          )}
        </div>
      )}

      <div className="space-y-2">
        <h4 className="text-[12px] font-bold text-text-primary px-1">{t($ => $.settings.about.updates)}</h4>
        <div className="bg-bg-modal border border-border-modal/40 rounded-lg overflow-hidden">
          <div className="p-4 flex items-center justify-between border-b border-border-modal/40">
            <div>
              <p className="text-[13px] font-bold text-text-primary">{t($ => $.settings.about.checkForUpdates)}</p>
              <p className="text-text-muted text-[11px] mt-0.5">{t($ => $.settings.about.updateDescription)}</p>
            </div>
            <button
              type="button"
              onClick={onCheckForUpdates}
              disabled={isBusy}
              className="app-button px-4 text-xs disabled:opacity-50"
            >
              {isCheckingForUpdates ? (
                <>
                  <RefreshCw size={13} className="animate-spin" />
                  {t($ => $.settings.about.checking)}
                </>
              ) : t($ => $.settings.about.checkNow)}
            </button>
          </div>
          <label className="p-4 flex items-center justify-between cursor-default">
            <span className="text-[13px] font-bold text-text-primary">{t($ => $.settings.about.automaticUpdates)}</span>
            <button
              type="button"
              role="switch"
              aria-checked={autoCheckUpdates}
              onClick={() => setAutoCheckUpdates(!autoCheckUpdates)}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors duration-200 ease-in-out border border-transparent ${autoCheckUpdates ? 'bg-accent' : 'bg-border-color'}`}
            >
              <span className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition duration-200 ease-in-out ${autoCheckUpdates ? 'translate-x-4' : 'translate-x-0'}`} />
            </button>
          </label>
        </div>
      </div>

      <div className="bg-bg-modal border border-border-modal/40 rounded-lg p-4 text-[11px] space-y-3">
        <div className="flex justify-between items-center">
          <span className="text-text-primary font-bold">{t($ => $.settings.about.createdBy)}</span>
          <button
            type="button"
            onClick={() => void openExternalUrl(FIRELINK_LICENSE_URL, t($ => $.settings.about.mitLicense))}
            className="flex items-center gap-1.5 text-text-secondary hover:text-accent transition-colors font-medium"
          >
            {t($ => $.settings.about.mitLicense)}
            <ExternalLink size={12} />
          </button>
        </div>
        <div className="text-text-muted">
          {t($ => $.settings.about.credits)}
        </div>
        <div className="text-text-muted pt-1 border-t border-border-modal/40">
          {t($ => $.settings.about.copyright)}
        </div>
      </div>
    </div>
  );
};
