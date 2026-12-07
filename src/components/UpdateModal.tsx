import { useEffect, useId, useRef, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import {
  AlertCircle,
  ArrowRight,
  ArrowUpCircle,
  Check,
  Database,
  Download,
  ExternalLink,
  FolderOpen,
  PauseCircle,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { openUrl } from '@tauri-apps/plugin-opener';
import type { UpdateManualReason } from '../bindings/UpdateManualReason';
import { isTopmostModal, useModalFocus } from '../hooks/useModalFocus';
import { useDownloadStore } from '../store/useDownloadStore';
import {
  countActiveTransfersForUpdate,
  isUpdateInstallBusy,
  useUpdateStore,
} from '../store/useUpdateStore';
import { isTrustedFirelinkReleaseUrl } from '../utils/releaseUrls';
import type { ManualUpdateStatus } from './settings/AboutSettingsTab';

export interface UpdateModalProps {
  appVersion?: string;
}

type PipelineStepId = 'download' | 'verify' | 'save' | 'install';

const formatMegabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

function activePipelineStepIndex(status: ManualUpdateStatus): number {
  switch (status.type) {
    case 'downloading':
      return 0;
    case 'installing':
      if (status.stage === 'verifying') return 1;
      if (status.stage === 'preparing') return 2;
      return 3;
    default:
      return -1;
  }
}

export const UpdateModal = ({ appVersion }: UpdateModalProps) => {
  const isOpen = useUpdateStore(state => state.isModalOpen);
  if (!isOpen) return null;
  return <UpdateModalSurface appVersion={appVersion} />;
};

function UpdateModalSurface({ appVersion }: UpdateModalProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const modalRef = useModalFocus(true);
  const backdropPointerDownRef = useRef(false);
  const [resolvedAppVersion, setResolvedAppVersion] = useState(appVersion ?? '');

  useEffect(() => {
    if (appVersion !== undefined) {
      setResolvedAppVersion(appVersion);
      return;
    }
    getVersion().then(setResolvedAppVersion).catch(() => undefined);
  }, [appVersion]);

  const status = useUpdateStore(state => state.status);
  const lastUpdate = useUpdateStore(state => state.lastUpdate);
  const closeModal = useUpdateStore(state => state.closeModal);
  const checkForUpdates = useUpdateStore(state => state.checkForUpdates);
  const installUpdate = useUpdateStore(state => state.installUpdate);
  const openDownloadedPackage = useUpdateStore(state => state.openDownloadedPackage);
  const isOpeningPackage = useUpdateStore(state => state.isOpeningPackage);
  const packageActionError = useUpdateStore(state => state.packageActionError);
  const downloads = useDownloadStore(state => state.downloads);

  const isBusy = isOpeningPackage || isUpdateInstallBusy(status) || status.type === 'checking';
  const isVerified = status.type === 'package-ready' ||
    (status.type === 'installing' && status.stage !== 'verifying');
  const activeTransfers = countActiveTransfersForUpdate(downloads);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isBusy) return;
      if (!isTopmostModal(modalRef.current)) return;
      event.preventDefault();
      closeModal();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [closeModal, isBusy, modalRef]);

  const targetVersion =
    status.type === 'update-available' ||
    status.type === 'downloading' ||
    status.type === 'installing' ||
    status.type === 'package-ready'
      ? status.version
      : (lastUpdate?.version ?? '');

  const releaseUrl =
    status.type === 'update-available'
      ? status.releaseUrl
      : (lastUpdate?.release_url ?? '');

  const releaseNotes =
    status.type === 'update-available'
      ? (status.releaseNotes ?? lastUpdate?.release_notes ?? '')
      : (lastUpdate?.release_notes ?? '');

  const canInstallInApp =
    status.type === 'update-available'
      ? status.canInstallInApp
      : Boolean(lastUpdate?.can_install_in_app);

  const canDownloadPackage =
    status.type === 'update-available'
      ? Boolean(status.canDownloadPackage)
      : Boolean(lastUpdate?.can_download_package);

  const installCapability =
    status.type === 'update-available'
      ? status.installCapability
      : lastUpdate?.install_capability;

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

  const handleOpenRelease = () => {
    if (!releaseUrl || !isTrustedFirelinkReleaseUrl(releaseUrl)) return;
    void openUrl(releaseUrl);
  };

  const handleCheckForUpdates = () => {
    void checkForUpdates({
      untrustedReleaseUrl: t($ => $.settings.common.updateUntrustedReleaseUrl),
      unexpectedResponse: t($ => $.settings.common.updateUnexpectedResponse),
      checkFailed: detail => t($ => $.settings.common.updateFailed, { detail }),
      installFailed: detail => t($ => $.settings.common.updateInstallFailed, { detail }),
    });
  };

  const handleInstall = () => {
    void installUpdate({
      installFailed: detail => t($ => $.settings.common.updateInstallFailed, { detail }),
    });
  };

  const handleOpenPackage = (revealOnly: boolean) => {
    void openDownloadedPackage(revealOnly, {
      installFailed: detail => t($ => $.settings.common.updateInstallFailed, { detail }),
    });
  };

  const downloadPercent =
    status.type === 'downloading' &&
    status.totalBytes &&
    status.totalBytes > 0
      ? Math.min(100, Math.round((status.downloadedBytes / status.totalBytes) * 100))
      : null;

  const currentStepIndex = activePipelineStepIndex(status);
  const pipelineSteps: ReadonlyArray<{ id: PipelineStepId; label: string }> = [
    { id: 'download', label: t($ => $.settings.about.stepDownloadPayload) },
    { id: 'verify', label: t($ => $.settings.about.stepVerifySignature) },
    ...(canInstallInApp ? [
      { id: 'save' as const, label: t($ => $.settings.about.preparingUpdateRestart) },
      { id: 'install' as const, label: t($ => $.settings.about.stepInstallRestart) },
    ] : []),
  ];

  const showSafetyNotice =
    canInstallInApp ||
    (status.type === 'package-ready' &&
      (status.packageKind === 'LinuxDeb' || status.packageKind === 'LinuxRpm')) ||
    (installCapability?.type === 'PackageDownload' &&
      (installCapability.package_kind === 'LinuxDeb' ||
        installCapability.package_kind === 'LinuxRpm'));

  return (
    <div
      className="app-modal-backdrop fixed inset-0 z-50 flex items-center justify-center"
      onPointerDown={(event) => {
        backdropPointerDownRef.current = event.target === event.currentTarget;
      }}
      onPointerCancel={() => {
        backdropPointerDownRef.current = false;
      }}
      onClick={(event) => {
        const shouldClose =
          !isBusy && backdropPointerDownRef.current && event.target === event.currentTarget;
        backdropPointerDownRef.current = false;
        if (shouldClose) closeModal();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        data-modal-surface="true"
        className="app-modal update-modal flex w-full max-w-[540px] flex-col overflow-hidden text-sm"
        onClick={event => event.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-border-modal flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="p-2 rounded-lg bg-accent/15 text-accent shrink-0 flex items-center justify-center">
              {isBusy ? (
                <RefreshCw size={18} className="animate-spin" aria-hidden="true" />
              ) : (
                <ArrowUpCircle size={18} aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 id={titleId} className="text-[15px] font-semibold text-text-primary leading-tight m-0">
                  {t($ => $.settings.about.updateModalTitle)}
                </h2>
                {targetVersion && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-border-modal bg-bg-input px-2 py-0.5 text-[11px] font-mono text-text-secondary">
                    <span>{resolvedAppVersion ? `v${resolvedAppVersion}` : t($ => $.settings.about.unknown)}</span>
                    <ArrowRight size={10} className="text-text-muted" aria-hidden="true" />
                    <span className="text-accent font-semibold">v{targetVersion}</span>
                  </span>
                )}
              </div>
              {canInstallInApp && (
                <p className="text-[12px] text-text-muted leading-snug">
                  {t($ => $.settings.about.updateModalSubtitle)}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={closeModal}
            disabled={isBusy}
            aria-label={t($ => $.window.close)}
            className="app-icon-button h-7 w-7 shrink-0 text-text-muted hover:text-text-primary disabled:opacity-35 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4">
          {showSafetyNotice && <div
            className={`rounded-lg border px-3.5 py-2.5 flex items-start gap-2.5 text-[12px] ${
              activeTransfers > 0
                ? 'border-amber-500/30 bg-amber-500/10 text-text-primary'
                : 'border-emerald-500/25 bg-emerald-500/10 text-text-primary'
            }`}
          >
            {activeTransfers > 0 ? (
              <PauseCircle size={16} className="text-amber-500 shrink-0 mt-0.5" aria-hidden="true" />
            ) : (
              <Database size={16} className="text-emerald-500 shrink-0 mt-0.5" aria-hidden="true" />
            )}
            <span className="leading-snug text-text-secondary">
              {activeTransfers > 0
                ? t($ => $.settings.about.activeDownloadsPauseNotice, { count: activeTransfers })
                : t($ => $.settings.about.databaseIntactNotice)}
            </span>
          </div>}
          {isUpdateInstallBusy(status) && (
            <div className="rounded-lg border border-border-modal/60 bg-bg-modal/70 p-4 space-y-3">
              <ol className="space-y-2.5">
                {pipelineSteps.map((step, index) => {
                  const isDone = index < currentStepIndex;
                  const isCurrent = index === currentStepIndex;
                  return (
                    <li key={step.id} className="flex items-center gap-3 text-[12px]">
                      <span
                        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold transition-colors duration-200 ${
                          isDone
                            ? 'border-emerald-500 bg-emerald-500 text-white update-step-check-pop'
                            : isCurrent
                              ? 'border-accent bg-accent/15 text-accent update-step-active-ring'
                              : 'border-border-modal bg-bg-input text-text-muted'
                        }`}
                      >
                        {isDone ? (
                          <Check size={11} strokeWidth={3} aria-hidden="true" />
                        ) : (
                          index + 1
                        )}
                      </span>
                      <span
                        className={
                          isDone
                            ? 'text-text-secondary line-through decoration-text-muted/50'
                            : isCurrent
                              ? 'font-semibold text-text-primary'
                              : 'text-text-muted'
                        }
                      >
                        {step.label}
                      </span>
                    </li>
                  );
                })}
              </ol>

              {status.type === 'downloading' && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center justify-between text-[11px] text-text-secondary">
                    <span>
                      {status.totalBytes && downloadPercent !== null
                        ? t($ => $.settings.about.downloadingUpdateProgress, {
                            version: status.version,
                            percent: downloadPercent,
                            downloaded: formatMegabytes(status.downloadedBytes),
                            total: formatMegabytes(status.totalBytes),
                          })
                        : t($ => $.settings.about.downloadingUpdate, {
                            version: status.version,
                            downloaded: formatMegabytes(status.downloadedBytes),
                          })}
                    </span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-bg-input border border-border-modal/50 overflow-hidden">
                    <div
                      className="h-full bg-accent update-progress-shimmer transition-all duration-150"
                      style={{
                        width: downloadPercent !== null ? `${downloadPercent}%` : '45%',
                      }}
                    />
                  </div>
                </div>
              )}

              {status.type === 'installing' && (
                <p className="text-[11px] text-text-secondary">
                  {status.stage === 'verifying'
                    ? t($ => $.settings.about.verifyingUpdate)
                    : status.stage === 'preparing'
                      ? t($ => $.settings.about.preparingUpdateRestart)
                      : t($ => $.settings.about.installingUpdate)}
                </p>
              )}
            </div>
          )}

          {/* Package ready card (Linux .deb/.rpm & macOS .dmg fallback) */}
          {status.type === 'package-ready' && (
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-3 space-y-1.5 text-[12px]">
              <div className="flex items-center gap-2 font-semibold text-emerald-500">
                <ShieldCheck size={16} className="shrink-0" aria-hidden="true" />
                <span>{t($ => $.settings.about.packageReadyTitle)}</span>
              </div>
              <p className="text-text-secondary leading-snug">
                {t($ => $.settings.about.packageReadyMessage, { fileName: status.fileName })}
              </p>
            </div>
          )}

          {status.type === 'checking' && <p role="status">{t($ => $.settings.about.checking)}</p>}
          {status.type === 'up-to-date' && (
            <p role="status">{t($ => $.settings.about.upToDate, { version: status.latestVersion })}</p>
          )}

          {/* Error banner */}
          {status.type === 'error' && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 flex items-start gap-2.5 text-[12px] text-red-400">
              <AlertCircle size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
              <span className="leading-snug">{status.message}</span>
            </div>
          )}
          {status.type === 'package-ready' && packageActionError && (
            <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-red-400">
              {packageActionError}
            </p>
          )}

          {/* Manual-only explanation */}
          {status.type === 'package-ready' && status.packageKind === 'WindowsPortableZip' && (
            <p className="text-[12px] leading-snug text-text-secondary">
              {t($ => $.settings.about.portableUpdateInstructions)}
            </p>
          )}

          {!canInstallInApp && !canDownloadPackage && installCapability?.type === 'ManualOnly' && (
            <div className="rounded-lg border border-border-modal bg-bg-modal/70 px-3.5 py-2.5 flex items-start gap-2.5 text-[12px] text-text-secondary">
              <ShieldCheck size={16} className="text-text-muted shrink-0 mt-0.5" aria-hidden="true" />
              <span className="leading-snug">{manualReasonLabel(installCapability.reason)}</span>
            </div>
          )}

          {/* Release notes */}
          {releaseNotes && (
            <div className="space-y-1.5">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                {t($ => $.settings.about.releaseNotesLabel)}
              </h3>
              <div className="max-h-44 overflow-y-auto rounded-lg border border-border-modal/60 bg-bg-input/60 p-3 text-[12px] text-text-secondary whitespace-pre-wrap leading-relaxed">
                {releaseNotes}
              </div>
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-border-modal flex flex-wrap items-center justify-between gap-2 bg-bg-modal/40">
          {isVerified && (
            <div className="flex items-center gap-1.5 text-[11px] text-text-muted">
              <ShieldCheck size={13} className="text-emerald-500 shrink-0" aria-hidden="true" />
              <span>{t($ => $.settings.about.ed25519VerifiedBadge)}</span>
            </div>
          )}
          <div className="ms-auto flex flex-wrap items-center gap-2">
            {!isBusy && (
              <button
                type="button"
                onClick={closeModal}
                className="app-button px-3 py-1.5 text-xs"
              >
                {t($ => $.settings.about.later)}
              </button>
            )}
            {status.type === 'error' && (
              <button type="button" onClick={handleCheckForUpdates} className="app-button px-3 py-1.5 text-xs">
                {t($ => $.settings.about.checkNow)}
              </button>
            )}
            {releaseUrl && (
              <button
                type="button"
                onClick={handleOpenRelease}
                disabled={isBusy}
                className="app-button px-3 py-1.5 text-xs flex items-center gap-1.5 disabled:opacity-50"
              >
                {t($ => $.settings.about.viewRelease)}
                <ExternalLink size={12} aria-hidden="true" />
              </button>
            )}
            {status.type === 'package-ready' ? (
              <>
                <button
                  type="button"
                  disabled={isOpeningPackage}
                  onClick={() => handleOpenPackage(true)}
                  className="app-button px-3 py-1.5 text-xs flex items-center gap-1.5"
                >
                  <FolderOpen size={12} aria-hidden="true" />
                  {t($ => $.settings.about.showInFolder)}
                </button>
                {status.packageKind !== 'WindowsPortableZip' && (
                  <button
                    type="button"
                    disabled={isOpeningPackage}
                    onClick={() => handleOpenPackage(false)}
                    className="app-button app-button-primary px-3.5 py-1.5 text-xs flex items-center gap-1.5"
                  >
                    <Download size={12} aria-hidden="true" />
                    {status.packageKind === 'MacOsDmg'
                      ? t($ => $.settings.about.openDiskImage)
                      : t($ => $.settings.about.installPackage)}
                  </button>
                )}
              </>
            ) : (canInstallInApp || canDownloadPackage) && !isBusy && (
              <button
                type="button"
                onClick={handleInstall}
                className="app-button app-button-primary px-3.5 py-1.5 text-xs flex items-center gap-1.5"
              >
                {status.type === 'error' ? (
                  <>
                    <RotateCcw size={12} aria-hidden="true" />
                    {t($ => $.settings.about.retryUpdate)}
                  </>
                ) : (
                  <>
                    <Download size={12} aria-hidden="true" />
                    {canInstallInApp
                      ? t($ => $.settings.about.downloadAndInstall)
                      : t($ => $.settings.about.downloadPackage)}
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
