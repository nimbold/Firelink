import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowDown,
  ArrowUp,
  CalendarClock,
  Gauge,
  Globe,
  HardDrive,
  SlidersHorizontal
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { invokeCommand as invoke } from '../ipc';
import { useDownloadStore } from '../store/useDownloadStore';
import { useDownloadProgressStore } from '../store/downloadProgressStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { formatDownloadBytes } from '../utils/downloadProgress';
import { isTransferActiveStatus } from '../utils/downloads';
import {
  formatBytesPerSec,
  formatSpeedLimitBadge,
  parseSpeedLimitToKiB,
  parseSpeedToBytesPerSec
} from '../utils/speed';
import type { DownloadTableStatusSummary } from './DownloadTable';

interface StatusBarProps {
  downloadTableSummary: DownloadTableStatusSummary | null;
}

export const StatusBar: React.FC<StatusBarProps> = React.memo(({ downloadTableSummary }) => {
  const { t } = useTranslation();
  const downloads = useDownloadStore(state => state.downloads);
  const progressMap = useDownloadProgressStore(state => state.progressMap);
  const {
    activeView,
    baseDownloadFolder,
    globalSpeedLimit,
    speedLimitPresetValues,
    schedulerEnabled,
    schedulerRunning,
    proxyMode,
    setActiveView,
    setActiveSettingsTab,
    setGlobalSpeedLimit,
    saveGlobalSpeedLimitSettings,
    toggleQuickSpeedLimit
  } = useSettingsStore(
    useShallow(state => ({
      activeView: state.activeView,
      baseDownloadFolder: state.baseDownloadFolder,
      globalSpeedLimit: state.globalSpeedLimit,
      speedLimitPresetValues: state.speedLimitPresetValues,
      schedulerEnabled: state.scheduler.enabled,
      schedulerRunning: state.schedulerRunning,
      proxyMode: state.proxyMode,
      setActiveView: state.setActiveView,
      setActiveSettingsTab: state.setActiveSettingsTab,
      setGlobalSpeedLimit: state.setGlobalSpeedLimit,
      saveGlobalSpeedLimitSettings: state.saveGlobalSpeedLimitSettings,
      toggleQuickSpeedLimit: state.toggleQuickSpeedLimit
    }))
  );

  const [speedPopoverOpen, setSpeedPopoverOpen] = useState(false);
  const [speedBusy, setSpeedBusy] = useState(false);
  const [freeSpace, setFreeSpace] = useState<string>('');
  const popoverRef = useRef<HTMLDivElement>(null);
  const speedTriggerRef = useRef<HTMLButtonElement>(null);

  const activeDownloads = useMemo(
    () => downloads.filter(download => isTransferActiveStatus(download.status)),
    [downloads]
  );
  const activeDownloadCount = activeDownloads.length;
  const queuedCount = useMemo(
    () => downloads.filter(download => download.status === 'queued' || download.status === 'staged').length,
    [downloads]
  );
  const doneCount = useMemo(
    () => downloads.filter(download => download.status === 'completed').length,
    [downloads]
  );

  const { totalDownBps, totalUpBps } = useMemo(() => {
    let down = 0;
    let up = 0;
    for (const download of activeDownloads) {
      const live = progressMap[download.id];
      down += parseSpeedToBytesPerSec(live?.speed ?? download.speed);
      up += parseSpeedToBytesPerSec(live?.upload_speed);
    }
    return { totalDownBps: down, totalUpBps: up };
  }, [activeDownloads, progressMap]);

  const hasActiveDownloads = activeDownloadCount > 0;
  useEffect(() => {
    if (!baseDownloadFolder) {
      setFreeSpace('');
      return;
    }
    let disposed = false;
    const refreshFreeSpace = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void invoke('get_free_space', { path: baseDownloadFolder })
        .then(value => {
          if (disposed) return;
          if (typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== 'unknown') {
            setFreeSpace(value.trim());
          } else {
            setFreeSpace('');
          }
        })
        .catch(() => undefined);
    };
    refreshFreeSpace();
    const interval = window.setInterval(refreshFreeSpace, hasActiveDownloads ? 15_000 : 60_000);
    return () => {
      disposed = true;
      window.clearInterval(interval);
    };
  }, [baseDownloadFolder, hasActiveDownloads]);

  useEffect(() => {
    if (!speedPopoverOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setSpeedPopoverOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (document.querySelector('.app-modal-backdrop, .app-modal, [role="dialog"][aria-modal="true"]')) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setSpeedPopoverOpen(false);
        speedTriggerRef.current?.focus();
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [speedPopoverOpen]);

  const formatStatusSummaryBytes = (value: number | null, isEstimated = false): string => {
    if (value === null) return t($ => $.downloadTable.summary.unknown);
    const formatted = formatDownloadBytes(value);
    return isEstimated
      ? t($ => $.downloadTable.summary.estimated, { value: formatted })
      : formatted;
  };

  const MAX_LIMIT_KIB = 10_485_760;
  const formattedLimit = formatSpeedLimitBadge(globalSpeedLimit);
  const currentLimitKiB = parseSpeedLimitToKiB(globalSpeedLimit);
  const presets = useMemo(
    () => Array.from(new Set(
      speedLimitPresetValues
        .filter(v => Number.isFinite(v) && v > 0)
        .map(v => Math.min(MAX_LIMIT_KIB / 1024, v))
    )).sort((a, b) => a - b),
    [speedLimitPresetValues]
  );

  const formatPresetLabel = (valueMb: number): string => {
    const kib = Math.max(1, Math.min(MAX_LIMIT_KIB, Math.round(valueMb * 1024)));
    if (kib < 1024) return `${kib} KB/s`;
    const mib = kib / 1024;
    const label = Number.isInteger(mib) ? String(mib) : Number(mib.toFixed(2)).toString();
    return `${label} MB/s`;
  };

  const handleToggleLimit = async () => {
    if (speedBusy) return;
    setSpeedBusy(true);
    try {
      await toggleQuickSpeedLimit();
    } catch {
      // Settings persistence listener reports failures
    } finally {
      setSpeedBusy(false);
    }
  };

  const handleSelectPreset = async (valueMb: number) => {
    if (speedBusy) return;
    setSpeedBusy(true);
    try {
      const kib = Math.max(1, Math.min(MAX_LIMIT_KIB, Math.round(valueMb * 1024)));
      const storageLimit = kib % 1024 === 0 ? `${kib / 1024}M` : `${kib}K`;
      const unit = kib < 1024 ? 'KB/s' : 'MB/s';
      await saveGlobalSpeedLimitSettings(storageLimit, kib, unit);
      setSpeedPopoverOpen(false);
    } catch {
      // Settings persistence listener reports failures
    } finally {
      setSpeedBusy(false);
    }
  };

  const handleClearLimit = async () => {
    if (speedBusy) return;
    setSpeedBusy(true);
    try {
      await setGlobalSpeedLimit('');
      setSpeedPopoverOpen(false);
    } catch {
      // Settings persistence listener reports failures
    } finally {
      setSpeedBusy(false);
    }
  };

  return (
    <div
      className="app-statusbar px-[14px] text-text-muted shrink-0 relative"
      data-summary-visible={activeView === 'downloads' && downloadTableSummary ? 'true' : 'false'}
    >
      <div className="app-statusbar-left flex items-center gap-2.5 min-w-0">
        {totalDownBps > 0 || totalUpBps > 0 ? (
          <div className="flex items-center gap-2 tabular-nums text-[11px] font-medium text-text-secondary" dir="ltr">
            <span className="inline-flex items-center gap-0.5 text-accent">
              <ArrowDown size={11} aria-hidden="true" />
              {formatBytesPerSec(totalDownBps)}
            </span>
            {totalUpBps > 0 && (
              <span className="inline-flex items-center gap-0.5 text-emerald-500">
                <ArrowUp size={11} aria-hidden="true" />
                {formatBytesPerSec(totalUpBps)}
              </span>
            )}
          </div>
        ) : (
          <span className="app-statusbar-ready">{t($ => $.status.ready)}</span>
        )}

        {/* Quick Speed Limiter / Turtle Mode Popover */}
        <div className="relative" ref={popoverRef}>
          <button
            ref={speedTriggerRef}
            type="button"
            onClick={() => setSpeedPopoverOpen(open => !open)}
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
              formattedLimit
                ? 'bg-accent/15 text-accent font-medium hover:bg-accent/25'
                : 'text-text-muted hover:bg-item-hover hover:text-text-primary'
            }`}
            aria-expanded={speedPopoverOpen}
            aria-haspopup="dialog"
            title={formattedLimit
              ? t($ => $.statusBar.speedLimitActive, { limit: formattedLimit })
              : t($ => $.statusBar.speedLimitUnlimited)}
          >
            <Gauge size={11} aria-hidden="true" />
            <span className="tabular-nums">
              {formattedLimit || t($ => $.statusBar.speedLimitUnlimited)}
            </span>
          </button>

          {speedPopoverOpen && (
            <div
              role="dialog"
              aria-label={t($ => $.statusBar.speedLimitTitle)}
              className="absolute bottom-full start-0 mb-2 w-60 rounded-lg border border-border-modal bg-modal-bg p-3 shadow-xl z-50"
            >
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-border-color">
                <span className="text-[12px] font-semibold text-text-primary flex items-center gap-1.5">
                  <Gauge size={13} className="text-accent" aria-hidden="true" />
                  {t($ => $.statusBar.speedLimitTitle)}
                </span>
                <button
                  type="button"
                  dir="ltr"
                  disabled={speedBusy}
                  onClick={() => void handleToggleLimit()}
                  role="switch"
                  aria-checked={Boolean(formattedLimit)}
                  aria-label={t($ => $.statusBar.speedLimitTitle)}
                  className={`relative inline-flex h-4 w-7 cursor-pointer items-center rounded-full transition-colors ${
                    formattedLimit ? 'bg-accent' : 'bg-item-hover'
                  }`}
                >
                  <span
                    className={`inline-block h-3 w-3 transform rounded-full bg-white transition-transform ${
                      formattedLimit ? 'translate-x-3.5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              <div className="mt-2.5 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={speedBusy}
                  onClick={() => void handleClearLimit()}
                  className={`rounded border px-2 py-1 text-[11px] transition-colors ${
                    !formattedLimit
                      ? 'border-accent bg-accent/15 text-accent font-medium'
                      : 'border-border-modal bg-bg-input text-text-secondary hover:bg-item-hover'
                  }`}
                >
                  {t($ => $.statusBar.speedLimitUnlimited)}
                </button>
                {presets.map(preset => {
                  const presetKiB = Math.max(1, Math.min(MAX_LIMIT_KIB, Math.round(preset * 1024)));
                  const isCurrent = currentLimitKiB !== null && currentLimitKiB === presetKiB;
                  return (
                    <button
                      key={preset}
                      type="button"
                      disabled={speedBusy}
                      onClick={() => void handleSelectPreset(preset)}
                      className={`rounded border px-2 py-1 text-[11px] tabular-nums transition-colors ${
                        isCurrent
                          ? 'border-accent bg-accent/15 text-accent font-medium'
                          : 'border-border-modal bg-bg-input text-text-secondary hover:bg-item-hover'
                      }`}
                    >
                      {formatPresetLabel(preset)}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={() => {
                  setSpeedPopoverOpen(false);
                  setActiveView('speedLimiter');
                }}
                className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded border border-border-color py-1 text-[11px] text-text-secondary hover:bg-item-hover hover:text-text-primary transition-colors"
              >
                <SlidersHorizontal size={11} aria-hidden="true" />
                {t($ => $.statusBar.openSpeedLimiter)}
              </button>
            </div>
          )}
        </div>

        {(schedulerEnabled || schedulerRunning) && (
          <button
            type="button"
            onClick={() => setActiveView('scheduler')}
            className={`hidden sm:inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
              schedulerRunning
                ? 'bg-emerald-500/15 text-emerald-500 font-medium'
                : 'text-text-muted hover:bg-item-hover hover:text-text-primary'
            }`}
            title={t($ => $.statusBar.schedulerActive)}
          >
            <CalendarClock size={11} aria-hidden="true" />
            <span>{t($ => $.statusBar.schedulerActive)}</span>
          </button>
        )}

        {proxyMode !== 'none' && (
          <button
            type="button"
            onClick={() => {
              setActiveSettingsTab('network');
              setActiveView('settings');
            }}
            className="hidden md:inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-text-muted hover:bg-item-hover hover:text-text-primary transition-colors"
            title={t($ => $.statusBar.proxyActive)}
          >
            <Globe size={11} aria-hidden="true" />
            <span>{t($ => $.statusBar.proxyActive)}</span>
          </button>
        )}

        {freeSpace && (
          <span
            className="hidden lg:inline-flex items-center gap-1 text-[11px] text-text-muted tabular-nums"
            title={t($ => $.statusBar.freeSpace, { space: freeSpace })}
          >
            <HardDrive size={11} aria-hidden="true" />
            <span>{t($ => $.statusBar.freeSpace, { space: freeSpace })}</span>
          </span>
        )}
      </div>

      <div className="app-statusbar-summary" dir="ltr">
        {activeView === 'downloads' && downloadTableSummary ? (
          <>
            <span className="app-statusbar-summary-metric">
              <span dir="auto">{t($ => $.downloadTable.summary.downloaded)}</span>
              <strong dir="auto">{formatStatusSummaryBytes(downloadTableSummary.summary.downloadedBytes)}</strong>
            </span>
            <span className="app-statusbar-summary-metric">
              <span dir="auto">{t($ => $.downloadTable.summary.remaining)}</span>
              <strong dir="auto">{formatStatusSummaryBytes(
                downloadTableSummary.summary.remainingBytes,
                downloadTableSummary.summary.remainingIsEstimated
              )}</strong>
            </span>
          </>
        ) : null}
      </div>

      <div className="app-statusbar-counters flex gap-3 tabular-nums">
        <span>{t($ => $.status.active, { count: activeDownloadCount })}</span>
        <span>{t($ => $.status.queued, { count: queuedCount })}</span>
        <span>{t($ => $.status.done, { count: doneCount })}</span>
      </div>
    </div>
  );
});
