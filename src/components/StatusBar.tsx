import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowDown,
  ArrowUp,
  CalendarClock,
  Check,
  ChevronRight,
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
  const [popoverShiftX, setPopoverShiftX] = useState(0);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverPanelRef = useRef<HTMLDivElement>(null);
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
    setSpeedPopoverOpen(false);
  }, [activeView]);

  useEffect(() => {
    if (!speedPopoverOpen) {
      setPopoverShiftX(0);
      return;
    }
    const handlePointerDown = (event: PointerEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setSpeedPopoverOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (document.querySelector('.app-modal-backdrop, .app-modal, dialog[open], [role="dialog"][aria-modal="true"]')) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setSpeedPopoverOpen(false);
        speedTriggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [speedPopoverOpen]);

  useLayoutEffect(() => {
    if (!speedPopoverOpen) return;
    const updatePosition = () => {
      const panel = popoverPanelRef.current;
      const anchor = popoverRef.current;
      if (!panel || !anchor) return;
      const panelWidth = panel.offsetWidth;
      if (panelWidth <= 0) return;
      const anchorRect = anchor.getBoundingClientRect();
      const isRtl = getComputedStyle(anchor).direction === 'rtl';
      const naturalLeft = isRtl ? anchorRect.right - panelWidth : anchorRect.left;
      const margin = 8;
      const maxLeft = Math.max(margin, window.innerWidth - panelWidth - margin);
      const clampedLeft = Math.min(maxLeft, Math.max(margin, naturalLeft));
      const nextShift = Math.round((clampedLeft - naturalLeft) * (isRtl ? -1 : 1));
      setPopoverShiftX(current => (current === nextShift ? current : nextShift));
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [speedPopoverOpen, totalDownBps, totalUpBps, globalSpeedLimit]);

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

  const showSummary = activeView === 'downloads'
    && Boolean(downloadTableSummary && downloadTableSummary.summary.itemCount > 0);

  return (
    <div
      className="app-statusbar px-[14px] text-text-muted shrink-0 relative"
      data-summary-visible={showSummary ? 'true' : 'false'}
    >
      <div className="app-statusbar-left">
        {totalDownBps > 0 || totalUpBps > 0 ? (
          <div className="flex items-center gap-2 tabular-nums text-[11px] font-medium text-text-secondary whitespace-nowrap shrink-0" dir="ltr">
            <span className="inline-flex items-center gap-0.5 text-accent-text">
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

        <span className="app-statusbar-sep" aria-hidden="true" />

        {/* Quick Speed Limiter / Turtle Mode Popover */}
        <div className="relative shrink-0" ref={popoverRef}>
          <button
            ref={speedTriggerRef}
            type="button"
            onClick={() => setSpeedPopoverOpen(open => !open)}
            className={`app-statusbar-pill ${
              formattedLimit
                ? 'bg-accent/15 text-accent-text font-medium hover:bg-accent/25'
                : 'text-text-muted hover:bg-item-hover hover:text-text-primary'
            }`}
            aria-expanded={speedPopoverOpen}
            aria-haspopup="dialog"
            title={formattedLimit
              ? t($ => $.statusBar.speedLimitActive, { limit: formattedLimit })
              : t($ => $.statusBar.speedLimitUnlimited)}
          >
            <Gauge size={12} aria-hidden="true" />
            <span className="tabular-nums">
              {formattedLimit || t($ => $.statusBar.speedLimitUnlimited)}
            </span>
          </button>

          {speedPopoverOpen && (
            <div
              ref={popoverPanelRef}
              role="dialog"
              aria-label={t($ => $.statusBar.speedLimitTitle)}
              className="app-popover app-popover--from-bottom absolute bottom-full start-0 mb-2 w-[268px] max-w-[calc(100vw-16px)] max-h-[calc(100vh-56px)] flex flex-col p-3.5 z-50"
              style={popoverShiftX !== 0 ? { marginInlineStart: `${popoverShiftX}px` } : undefined}
            >
              <div className="flex items-center justify-between gap-2.5 pb-2.5 border-b border-border-color shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent/14 text-accent-text">
                    <Gauge size={14} aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[12px] font-semibold leading-tight text-text-primary truncate">
                      {t($ => $.statusBar.speedLimitTitle)}
                    </div>
                    <div className="mt-0.5 text-[10.5px] leading-tight text-text-muted tabular-nums truncate">
                      {formattedLimit || t($ => $.statusBar.speedLimitUnlimited)}
                    </div>
                  </div>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  checked={Boolean(formattedLimit)}
                  disabled={speedBusy}
                  onChange={() => void handleToggleLimit()}
                  aria-label={t($ => $.statusBar.speedLimitTitle)}
                  className="mac-switch mac-switch--sm"
                />
              </div>

              <div className="mt-2.5 grid grid-cols-2 gap-1.5 max-h-[min(220px,45vh)] overflow-y-auto overscroll-contain pe-0.5">
                <button
                  type="button"
                  disabled={speedBusy}
                  onClick={() => void handleClearLimit()}
                  aria-pressed={!formattedLimit}
                  className={`flex h-8 items-center justify-between gap-1.5 rounded-lg border px-2.5 text-[11.5px] transition-colors disabled:opacity-50 ${
                    !formattedLimit
                      ? 'border-accent bg-accent/14 text-accent-text font-semibold'
                      : 'border-border-color bg-bg-input/80 text-text-secondary hover:border-border-modal hover:bg-item-hover hover:text-text-primary'
                  }`}
                >
                  <span className="truncate">{t($ => $.statusBar.speedLimitUnlimited)}</span>
                  {!formattedLimit && <Check size={12} className="shrink-0" aria-hidden="true" />}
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
                      aria-pressed={isCurrent}
                      className={`flex h-8 items-center justify-between gap-1.5 rounded-lg border px-2.5 text-[11.5px] tabular-nums transition-colors disabled:opacity-50 ${
                        isCurrent
                          ? 'border-accent bg-accent/14 text-accent-text font-semibold'
                          : 'border-border-color bg-bg-input/80 text-text-secondary hover:border-border-modal hover:bg-item-hover hover:text-text-primary'
                      }`}
                    >
                      <span className="truncate">{formatPresetLabel(preset)}</span>
                      {isCurrent && <Check size={12} className="shrink-0" aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>

              <div className="mt-2.5 pt-2 border-t border-border-color">
                <button
                  type="button"
                  onClick={() => {
                    setSpeedPopoverOpen(false);
                    setActiveView('speedLimiter');
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[11.5px] font-medium text-text-secondary hover:bg-item-hover hover:text-text-primary transition-colors"
                >
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <SlidersHorizontal size={12} className="shrink-0 text-text-muted" aria-hidden="true" />
                    <span className="truncate">{t($ => $.statusBar.openSpeedLimiter)}</span>
                  </span>
                  <ChevronRight size={12} className="shrink-0 text-text-muted rtl:rotate-180" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
        </div>

        {(schedulerEnabled || schedulerRunning) && (
          <button
            type="button"
            onClick={() => setActiveView('scheduler')}
            className={`app-statusbar-pill app-statusbar-pill--compactable ${
              schedulerRunning
                ? 'bg-emerald-500/15 text-emerald-500 font-medium hover:bg-emerald-500/20'
                : 'text-text-muted hover:bg-item-hover hover:text-text-primary'
            }`}
            aria-label={t($ => $.statusBar.schedulerActive)}
            title={t($ => $.statusBar.schedulerActive)}
          >
            <CalendarClock size={12} aria-hidden="true" />
            <span className="app-statusbar-pill-label">{t($ => $.statusBar.schedulerActive)}</span>
          </button>
        )}

        {proxyMode !== 'none' && (
          <button
            type="button"
            onClick={() => {
              setActiveSettingsTab('network');
              setActiveView('settings');
            }}
            className="app-statusbar-pill app-statusbar-pill--compactable text-text-muted hover:bg-item-hover hover:text-text-primary"
            aria-label={t($ => $.statusBar.proxyActive)}
            title={t($ => $.statusBar.proxyActive)}
          >
            <Globe size={12} aria-hidden="true" />
            <span className="app-statusbar-pill-label">{t($ => $.statusBar.proxyActive)}</span>
          </button>
        )}

        {freeSpace && (
          <span
            className="app-statusbar-freespace tabular-nums"
            title={t($ => $.statusBar.freeSpace, { space: freeSpace })}
          >
            <HardDrive size={11} aria-hidden="true" />
            <span>{t($ => $.statusBar.freeSpace, { space: freeSpace })}</span>
          </span>
        )}
      </div>

      <div className="app-statusbar-summary" dir="ltr">
        {showSummary && downloadTableSummary ? (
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

      <div className="app-statusbar-counters tabular-nums">
        <span>{t($ => $.status.active, { count: activeDownloadCount })}</span>
        <span>{t($ => $.status.queued, { count: queuedCount })}</span>
        <span>{t($ => $.status.done, { count: doneCount })}</span>
      </div>
    </div>
  );
});
