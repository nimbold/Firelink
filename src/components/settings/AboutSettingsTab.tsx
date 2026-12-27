import { AlertCircle, BadgeCheck, Code, ArrowUpCircle, ExternalLink, HeartHandshake, Info, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { UpdateInstallCapability } from '../../bindings/UpdateInstallCapability';
import type { UpdateManualReason } from '../../bindings/UpdateManualReason';
import type { UpdatePackageKind } from '../../bindings/UpdatePackageKind';
import { UpdateProgress } from '../UpdateProgress';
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
  onReviewUpdate?: () => void;
  openExternalUrl: (url: string, label: string) => Promise<void>;
  onOpenDonate?: () => void;
}

export const AboutSettingsTab = ({
  appVersion,
  manualUpdateStatus,
  isCheckingForUpdates,
  onCheckForUpdates,
  onReviewUpdate,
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
    manualUpdateStatus.type === 'downloading' ||
    manualUpdateStatus.type === 'installing';

  return (
    <div className="settings-pane space-y-6 max-w-[760px]">
      <div className="mac-settings-group p-5 flex flex-wrap items-center justify-between gap-5">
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
                : 'bg-accent/10 border-accent/20 text-text-primary'
          }`}
        >
          {manualUpdateStatus.type === 'downloading' ? (
            <UpdateProgress status={manualUpdateStatus} />
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                {manualUpdateStatus.type === 'up-to-date' ? (
                  <BadgeCheck size={16} className="shrink-0" />
                ) : manualUpdateStatus.type === 'error' ? (
                  <AlertCircle size={16} className="shrink-0" />
                ) : manualUpdateStatus.type === 'installing' ? (
                  <RefreshCw size={16} className="shrink-0 animate-spin" />
                ) : (
                  <Info size={16} className="shrink-0" />
                )}
                <span className="font-medium">
                  {manualUpdateStatus.type === 'up-to-date' &&
                    t($ => $.settings.about.upToDate, { version: manualUpdateStatus.latestVersion })}
                  {manualUpdateStatus.type === 'update-available' &&
                    t($ => $.settings.about.updateAvailable, { version: manualUpdateStatus.version })}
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
              {(manualUpdateStatus.type === 'update-available' || manualUpdateStatus.type === 'package-ready') && onReviewUpdate && (
                <button type="button" onClick={onReviewUpdate}
                  className="app-button app-button-primary px-3 py-1.5 text-xs flex items-center gap-1.5">
                  <ArrowUpCircle size={14} aria-hidden="true" />
                  {t($ => $.settings.about.reviewUpdate)}
                </button>
              )}
            </div>
          )}

          {manualUpdateStatus.type === 'update-available' &&
            !manualUpdateStatus.canInstallInApp &&
            manualUpdateStatus.installCapability.type === 'ManualOnly' && (
              <p className="text-[11px] text-text-secondary ps-6">
                {manualReasonLabel(manualUpdateStatus.installCapability.reason)}
              </p>
            )}

        </div>
      )}

      <div>
        <h2 className="settings-section-title">{t($ => $.settings.about.updates)}</h2>
        <div className="mac-settings-group">
          <div className="mac-settings-row py-3.5">
            <div className="settings-row-label">
              <span className="font-medium">{t($ => $.settings.about.checkForUpdates)}</span>
              <small>{t($ => $.settings.about.updateDescription)}</small>
            </div>
            <button
              type="button"
              onClick={onCheckForUpdates}
              disabled={isBusy}
              className="app-button px-3.5 text-xs shrink-0 whitespace-nowrap disabled:opacity-50"
            >
              {isCheckingForUpdates ? (
                <>
                  <RefreshCw size={13} className="animate-spin" />
                  {t($ => $.settings.about.checking)}
                </>
              ) : t($ => $.settings.about.checkNow)}
            </button>
          </div>
          <label className="mac-settings-row cursor-default py-3.5">
            <div className="settings-row-label">
              <span className="font-medium">{t($ => $.settings.about.automaticUpdates)}</span>
            </div>
            <input
              type="checkbox"
              role="switch"
              checked={autoCheckUpdates}
              onChange={(event) => setAutoCheckUpdates(event.target.checked)}
              className="mac-switch"
            />
          </label>
        </div>
      </div>

      <div className="mac-settings-group p-4 text-[11px] space-y-2.5">
        <div className="flex justify-between items-center gap-3">
          <span className="text-text-primary font-semibold">{t($ => $.settings.about.createdBy)}</span>
          <button
            type="button"
            onClick={() => void openExternalUrl(FIRELINK_LICENSE_URL, t($ => $.settings.about.mitLicense))}
            className="flex items-center gap-1.5 text-text-secondary hover:text-accent-text transition-colors font-medium shrink-0"
          >
            {t($ => $.settings.about.mitLicense)}
            <ExternalLink size={12} />
          </button>
        </div>
        <div className="text-text-muted">
          {t($ => $.settings.about.credits)}
        </div>
        <div className="text-text-muted pt-2 border-t border-border-color">
          {t($ => $.settings.about.copyright)}
        </div>
      </div>
    </div>
  );
};
