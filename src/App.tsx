import { initMediaDomains, isActiveDownloadStatus, isTransferActiveStatus } from './utils/downloads';
import { schedulerCompletionState } from './utils/schedulerCompletion';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, type CSSProperties } from "react";
import { useShallow } from 'zustand/react/shallow';
import { Sidebar, SidebarFilter } from "./components/Sidebar";
import { DownloadTable, type DownloadTableStatusSummary } from "./components/DownloadTable";
import { StatusBar } from "./components/StatusBar";
// Keep the primary Add action eager so the modal cannot disappear behind a
// null Suspense fallback while its development chunk is being transformed.
import { AddDownloadsModal } from './components/AddDownloadsModal';
import { KeychainPermissionModal } from './components/KeychainPermissionModal';
import { extractValidDownloadUrls } from './utils/url';
import { takeSettledStartupInputs } from './utils/startupInputs';
import { readClipboardDownloadUrls, writeClipboardSecret } from './utils/clipboard';
import { listenEvent as listen, invokeCommand as invoke } from "./ipc";
import { flushDownloadPersistence, initializeDownloadPersistence, subscribeToAutoStartedDownloads, subscribeToAutoStartFailures, useDownloadStore, waitForDownloadLifecycleWork, MAIN_QUEUE_ID, type ExtensionDownloadRequest } from './store/useDownloadStore';
import { closeDownloadWorkAdmission, reopenDownloadWorkAdmission } from './store/downloadWorkBarrier';
import type { ExtensionMediaDiscoveryUpdate } from './bindings/ExtensionMediaDiscoveryUpdate';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  drainPendingTrayActionsAfterHydration,
  flushPendingTrayActionsForExit,
  initDownloadListener
} from './store/downloadStore';
import {
  subscribeToSettingsPersistenceErrors,
  flushSettingsPersistence,
  useSettingsStore,
  waitForSettingsHydration,
} from "./store/useSettingsStore";
import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { WindowControls } from "./components/WindowControls";
import { PropertiesWindowBridgeHost } from "./components/PropertiesWindowBridgeHost";
import { useToast } from "./contexts/ToastContext";
import { setLogStreamActive } from './utils/logger';
import { updateDockBadge } from './utils/dockBadge';
import { getPlatformInfo, shouldUseCustomWindowControls, usePlatformInfo } from './utils/platform';
import { getWindowControlRevealOffset, resolveWindowControlStyle } from './utils/windowControlStyle';
import {
  getKeychainAccessReady,
  getKeychainConsentVersion,
  getKeychainStartupDecision
} from './utils/keychainStartup';
import { getVersion } from '@tauri-apps/api/app';
import type { PostQueueAction } from './bindings/PostQueueAction';
import { PanelLeft } from 'lucide-react';
import { useUpdateStore } from './store/useUpdateStore';
import { changeAppLocale, localeDirection, resolveAppLocale, syncDocumentLocale } from './i18n';
import { useTranslation } from 'react-i18next';
import { synchronizeDocumentAppearance } from './utils/documentAppearance';
import { createMainWindowSizePersistence } from './utils/mainWindowState';
import { createSidebarResizeSession, readSidebarWidth, saveSidebarWidth } from './utils/sidebarResize';
import { frontendLifecycle, listenerScope, retainExitListener } from './utils/exitListener';
import { MediaExitRecoveryQueue } from './utils/mediaExitRecovery';
import {
  resolveFallbackFilter,
  shouldRestoreSidebarRevealFocus,
  shouldRestoreSidebarToggleFocus
} from './utils/sidebarFocus';
import type { MainWindowSize } from './bindings/MainWindowSize';
import {
  beginSchedulerControl,
  consumeSchedulerHandoffIds,
  handoffSupersededSchedulerIds,
  isSchedulerControlCurrent,
  registerPostActionCanceller,
  registerSchedulerStartPendingCanceller,
  resolveSchedulerStopOutcome
} from './utils/schedulerControl';
import { createSerialTaskQueue } from './utils/serialTaskQueue';
import { shouldApplySchedulerTriggerToRun } from './utils/schedulerTrigger';
import { useWindowFocusState } from './utils/windowFocus';
import { useWindowMaximizedState } from './utils/windowMaximized';

const loadSettingsView = () => import('./components/SettingsView');
const loadSchedulerView = () => import('./components/SchedulerView');
const loadSpeedLimiterView = () => import('./components/SpeedLimiterView');
const loadLogsView = () => import('./components/LogsView');
const pageChunkLoaders = [
  loadSettingsView,
  loadSchedulerView,
  loadSpeedLimiterView,
  loadLogsView,
] as const;

const SettingsView = lazy(loadSettingsView);
const SchedulerView = lazy(loadSchedulerView);
const SpeedLimiterView = lazy(loadSpeedLimiterView);
const LogsView = lazy(loadLogsView);
const DeleteConfirmationModal = lazy(() => import('./components/DeleteConfirmationModal').then(module => ({
  default: module.DeleteConfirmationModal,
})));
const DonateModal = lazy(() => import('./components/DonateModal').then(module => ({
  default: module.DonateModal,
})));
const UpdateModal = lazy(() => import('./components/UpdateModal').then(module => ({
  default: module.UpdateModal,
})));
const preloadPageChunks = async () => {
  for (const load of pageChunkLoaders) {
    try {
      await load();
    } catch (error) {
      console.warn('Failed to preload page chunk:', error);
    }
  }
};

const scheduleAfterFirstPaint = (task: () => void): (() => void) => {
  const idleWindow = window as typeof window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
  };

  if (idleWindow.requestIdleCallback) {
    const handle = idleWindow.requestIdleCallback(task, { timeout: 1000 });
    return () => idleWindow.cancelIdleCallback?.(handle);
  }

  let timeoutHandle: number | null = null;
  const frameHandle = window.requestAnimationFrame(() => {
    timeoutHandle = window.setTimeout(task, 0);
  });
  return () => {
    window.cancelAnimationFrame(frameHandle);
    if (timeoutHandle !== null) window.clearTimeout(timeoutHandle);
  };
};

const PageLoadingFallback = () => {
  const { t } = useTranslation();

  return (
    <div className="flex flex-1 items-center justify-center bg-main-bg" role="status" aria-live="polite">
      <span className="sr-only">{t($ => $.app.loading)}</span>
      <div className="h-1.5 w-24 overflow-hidden rounded-full bg-item-hover" aria-hidden="true">
        <div className="h-full w-1/3 animate-pulse rounded-full bg-accent" />
      </div>
    </div>
  );
};

let automaticUpdateCheckStarted = false;
let concurrentLimitSync: Promise<void> = Promise.resolve();
let powerPreferencesSync: Promise<void> = Promise.resolve();
let trayAndDockPolicySync: Promise<void> = Promise.resolve();
let frontendExitPreparing = false;

let downloadStateInitialization: Promise<void> | null = null;
const initializeDownloadState = (): Promise<void> => {
  if (!downloadStateInitialization) {
    downloadStateInitialization = (async () => {
      await waitForSettingsHydration();
      await useDownloadStore.getState().initDB();
      initializeDownloadPersistence('main');
    })().catch(error => {
      downloadStateInitialization = null;
      throw error;
    });
  }
  return downloadStateInitialization;
};

const getScheduledQueueIds = (runQueueIds?: string[] | null) => {
  const downloadState = useDownloadStore.getState();
  const availableQueueIds = new Set(downloadState.queues.map(queue => queue.id));
  const selectedQueueIds = runQueueIds ?? useSettingsStore.getState().scheduler.selectedQueueIds;
  return selectedQueueIds.filter(queueId => availableQueueIds.has(queueId));
};

type AudioContextConstructor = typeof AudioContext;

const playCompletionChime = async () => {
  const AudioCtor =
    window.AudioContext ||
    (window as Window & { webkitAudioContext?: AudioContextConstructor }).webkitAudioContext;
  if (!AudioCtor) return;

  const context = new AudioCtor();
  if (context.state === 'suspended') {
    await context.resume();
  }

  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(880, context.currentTime);
  oscillator.frequency.exponentialRampToValueAtTime(1320, context.currentTime + 0.12);
  gain.gain.setValueAtTime(0.0001, context.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.18, context.currentTime + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.24);
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start();
  oscillator.stop(context.currentTime + 0.24);
  oscillator.onended = () => {
    void context.close();
  };
};

function App() {
  const { i18n, t } = useTranslation();
  const platform = usePlatformInfo();
  const isWindowActive = useWindowFocusState();
  const isWindowMaximized = useWindowMaximizedState();
  const [filter, setFilter] = useState<SidebarFilter>('all');
  const [isDonateModalOpen, setIsDonateModalOpen] = useState(false);
  const isUpdateModalOpen = useUpdateStore(state => state.isModalOpen);
  const handleOpenDonate = useCallback(() => setIsDonateModalOpen(true), []);
  const handleCloseDonate = useCallback(() => setIsDonateModalOpen(false), []);
  const [downloadTableSummary, setDownloadTableSummary] = useState<DownloadTableStatusSummary | null>(null);
  const [lifecycle, dispatchLifecycle] = useReducer(frontendLifecycle, { startup: 'pending', exitId: null });
  const coreReady = lifecycle.startup === 'ready';
  const exitPreparing = lifecycle.exitId !== null;
  const [pendingStartRunKey, setPendingStartRunKey] = useState<string | null>(null);
  const schedulerStartPending = pendingStartRunKey !== null;
  const [postActionPending, setPostActionPending] = useState(false);
  const [keychainConsentVersion, setKeychainConsentVersion] = useState('');

  useEffect(() => {
    const handleLanguageChanged = (language?: string) => {
      syncDocumentLocale(language ?? i18n.language);
    };

    handleLanguageChanged();
    i18n.on('languageChanged', handleLanguageChanged);
    return () => i18n.off('languageChanged', handleLanguageChanged);
  }, [i18n]);

  const [sidebarWidth, setSidebarWidth] = useState(() => readSidebarWidth());
  const sidebarResizeCleanupRef = useRef<(() => void) | null>(null);
  const sidebarRevealRef = useRef<HTMLButtonElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const restoreSidebarFocusRef = useRef(false);
  const restoreRevealFocusRef = useRef(false);

  const {
    theme,
    windowControlStyle: windowControlStylePreference,
    language: languagePreference,
    isSidebarVisible,
    sidebarPosition,
    toggleSidebar,
    activeView,
    fontFamily,
    appFontSize,
    listRowDensity,
    autoCheckUpdates,
    autoAddClipboardLinks,
    showNotifications,
    showDockBadge,
    dockBadgeSyncVersion,
    showMenuBarIcon,
    hideDockIconWhenClosed,
    macOsVisibilityMode,
    downloadCategories,
    startAtLogin,
    syncStartAtLogin,
    extensionPairingToken,
    showKeychainModal,
    schedulerEnabled,
    schedulerRunning,
    schedulerActiveDownloadIds,
    maxConcurrentDownloads,
    startAtLoginSyncState,
    preventsSleepWhileDownloading,
    preventsDisplaySleepWhileDownloading,
  } = useSettingsStore(
    useShallow((state) => ({
      theme: state.theme,
      windowControlStyle: state.windowControlStyle,
      language: state.language,
      isSidebarVisible: state.isSidebarVisible,
      sidebarPosition: state.sidebarPosition,
      toggleSidebar: state.toggleSidebar,
      activeView: state.activeView,
      fontFamily: state.fontFamily,
      appFontSize: state.appFontSize,
      listRowDensity: state.listRowDensity,
      autoCheckUpdates: state.autoCheckUpdates,
      autoAddClipboardLinks: state.autoAddClipboardLinks,
      showNotifications: state.showNotifications,
      showDockBadge: state.showDockBadge,
      dockBadgeSyncVersion: state.dockBadgeSyncVersion,
      showMenuBarIcon: state.showMenuBarIcon,
      hideDockIconWhenClosed: state.hideDockIconWhenClosed,
      macOsVisibilityMode: state.macOsVisibilityMode,
      downloadCategories: state.downloadCategories,
      startAtLogin: state.startAtLogin,
      syncStartAtLogin: state.syncStartAtLogin,
      extensionPairingToken: state.extensionPairingToken,
      showKeychainModal: state.showKeychainModal,
      schedulerEnabled: state.scheduler.enabled,
      schedulerRunning: state.schedulerRunning,
      schedulerActiveDownloadIds: state.schedulerActiveDownloadIds,
      maxConcurrentDownloads: state.maxConcurrentDownloads,
      startAtLoginSyncState: state.startAtLoginSyncState,
      preventsSleepWhileDownloading: state.preventsSleepWhileDownloading,
      preventsDisplaySleepWhileDownloading: state.preventsDisplaySleepWhileDownloading,
    }))
  );
  const {
    isAddModalOpen,
    isDeleteModalOpen,
    downloads,
    queues,
    removalJobs,
    submittingRemovalIds,
  } = useDownloadStore(
    useShallow((state) => ({
      isAddModalOpen: state.isAddModalOpen,
      isDeleteModalOpen: state.deleteModalState.isOpen,
      downloads: state.downloads,
      queues: state.queues,
      removalJobs: state.removalJobs,
      submittingRemovalIds: state.submittingRemovalIds,
    }))
  );
  const pageTransitionKey = activeView === 'downloads'
    ? `${activeView}:${filter}`
    : activeView;
  const [isPageTransitionActive, setIsPageTransitionActive] = useState(false);

  useLayoutEffect(() => {
    setIsPageTransitionActive(false);
    const frame = window.requestAnimationFrame(() => setIsPageTransitionActive(true));
    return () => window.cancelAnimationFrame(frame);
  }, [pageTransitionKey]);

  useEffect(() => {
    const locale = languagePreference === 'system'
      ? resolveAppLocale(typeof navigator === 'undefined' ? undefined : navigator.language)
      : languagePreference;
    // Even the currently displayed locale must supersede a pending change.
    void changeAppLocale(locale);
  }, [languagePreference]);

  useEffect(() => {
    const fallback = resolveFallbackFilter(
      filter,
      queues.map(queue => queue.id),
      queues.length > 0,
    );
    if (fallback !== filter) {
      setFilter(fallback as SidebarFilter);
    }
  }, [filter, queues]);
  const activeDownloadCount = downloads.filter(download => isTransferActiveStatus(download.status)).length;
  const handleDownloadTableSummaryChange = useCallback((summary: DownloadTableStatusSummary | null) => {
    setDownloadTableSummary(summary);
  }, []);
  const handleSidebarSelectFilter = useCallback((nextFilter: SidebarFilter) => {
    setFilter(nextFilter);
    useSettingsStore.getState().setActiveView('downloads');
  }, []);
  const pendingPostActionTimer = useRef<number | null>(null);
  const pendingPostActionToastId = useRef<string | null>(null);
  const pendingForceActionToastId = useRef<string | null>(null);
  const startupResumeStarted = useRef(false);
  const trayUnavailableNoticeShown = useRef(false);
  const pendingScheduledStopIds = useRef(new Set<string>());
  const activeSchedulerRunKeyRef = useRef<string | null>(null);
  const startupInputReady = useRef(false);
  const extensionProcessing = useRef(createSerialTaskQueue());
  const mediaDiscoveryProcessing = useRef(createSerialTaskQueue());
  const frontendReadyUpdate = useRef<Promise<void>>(Promise.resolve());
  const pendingStartupInputs = useRef<Array<
    | { type: 'extension'; payload: ExtensionDownloadRequest }
    | { type: 'extension-media-discovery'; payload: ExtensionMediaDiscoveryUpdate }
    | { type: 'deep-link'; payload: string }
    | { type: 'deep-link-context'; payload: import('./ipc').DeepLinkHandoffPayload }
  >>([]);
  const { addToast, removeToast } = useToast();
  const updateToast = useRef<string | null>(null);
  const availableUpdate = useUpdateStore(state => state.lastUpdate);
  useEffect(() => {
    if (updateToast.current && (isUpdateModalOpen || !availableUpdate)) {
      removeToast(updateToast.current);
      updateToast.current = null;
    }
  }, [availableUpdate, isUpdateModalOpen, removeToast]);
  const showTrayUnavailableNotice = useCallback(() => {
    if (trayUnavailableNoticeShown.current) return;
    trayUnavailableNoticeShown.current = true;
    addToast({
      message: t($ => $.app.trayUnavailable),
      variant: 'warning',
      isActionable: true
    });
  }, [addToast, t]);
  const isMacUserAgent = navigator.userAgent.includes('Mac');
  const usesCustomWindowControls = shouldUseCustomWindowControls(platform.os, navigator.userAgent);
  const windowControlStyle = resolveWindowControlStyle(windowControlStylePreference, platform.os, navigator.userAgent);
  const windowControlRevealOffset = getWindowControlRevealOffset(windowControlStyle);
  const isRtl = localeDirection(resolveAppLocale(i18n.language)) === 'rtl';
  const isSidebarOnRight = sidebarPosition === 'right' || (sidebarPosition === 'auto' && isRtl);
  // Keep dialogs out of the titlebar area while platform detection is still
  // resolving. The conservative fallback prevents a startup handoff from
  // briefly rendering underneath native or custom window controls.
  const hasWindowChrome = isMacUserAgent || ['macos', 'windows', 'linux', 'unknown'].includes(platform.os);

  useEffect(() => scheduleAfterFirstPaint(preloadPageChunks), []);

  useEffect(() => subscribeToSettingsPersistenceErrors(() => {
    addToast({
      message: t($ => $.app.settingsSaveFailed),
      variant: 'error',
      isActionable: true
    });
  }), [addToast, t]);

  useEffect(() => subscribeToAutoStartedDownloads(({ fileName }) => {
    addToast({
      message: t($ => $.app.downloadAutoStarted, { fileName }),
      variant: 'info'
    });
  }), [addToast, t]);

  useEffect(() => subscribeToAutoStartFailures(({ fileName, error }) => {
    addToast({
      message: error
        ? `${fileName}: ${error}`
        : t($ => $.addDownloads.backendRejectedStart),
      variant: 'error',
      isActionable: true
    });
  }), [addToast, t]);

  useEffect(() => {
    if (showKeychainModal) {
      invoke('show_main_window').catch(() => undefined);
    }
  }, [showKeychainModal]);

  const acknowledgePairingTokenChange = () => {
    invoke('acknowledge_pairing_token_change').catch(error => {
      console.error('Failed to acknowledge pairing token migration notice:', error);
    });
  };

  const clearPendingPostActionTimer = useCallback(() => {
    if (pendingPostActionTimer.current !== null) {
      window.clearTimeout(pendingPostActionTimer.current);
      pendingPostActionTimer.current = null;
    }
    if (pendingPostActionToastId.current !== null) {
      removeToast(pendingPostActionToastId.current);
      pendingPostActionToastId.current = null;
    }
    if (pendingForceActionToastId.current !== null) {
      removeToast(pendingForceActionToastId.current);
      pendingForceActionToastId.current = null;
    }
    setPostActionPending(false);
  }, [removeToast]);

  const queueFrontendReadyUpdate = useCallback((ready: boolean) => {
    const update = frontendReadyUpdate.current
      .catch(() => undefined)
      .then(() => invoke('set_extension_frontend_ready', { ready }));
    frontendReadyUpdate.current = update;
    return update;
  }, []);

  const acknowledgeExtensionDownload = useCallback(async (requestId?: string) => {
    if (!requestId) return;
    try {
      await invoke('ack_extension_download', { requestId });
    } catch (error) {
      console.error('Failed to acknowledge browser extension download:', error);
    }
  }, []);

  const processExtensionDownload = useCallback(async (payload: ExtensionDownloadRequest) => {
    const accepted = await useDownloadStore.getState().handleExtensionDownload(payload);
    if (accepted) {
      await acknowledgeExtensionDownload(payload.request_id);
    }
  }, [acknowledgeExtensionDownload]);

  const acknowledgeExtensionMediaDiscovery = useCallback(async (requestId?: string) => {
    if (!requestId) return;
    try {
      await invoke('ack_extension_media_discovery', { requestId });
    } catch (error) {
      console.error('Failed to acknowledge browser media discovery:', error);
    }
  }, []);

  const failExtensionMediaDiscovery = useCallback(async (requestId?: string) => {
    if (!requestId) return;
    try {
      await invoke('fail_extension_media_discovery', { requestId });
    } catch (error) {
      console.error('Failed to reject browser media discovery:', error);
    }
  }, []);

  const processExtensionMediaDiscovery = useCallback(async (payload: ExtensionMediaDiscoveryUpdate) => {
    let disposition = 'retryable';
    try {
      disposition = await useDownloadStore.getState().handleExtensionMediaDiscoveryUpdate(payload);
    } catch (error) {
      console.error('Could not apply browser media discovery:', error);
    }
    // A queued update is safe to acknowledge because the store now owns it;
    // stale updates are intentional no-ops. Only a rejected update stays
    // retryable at the native handoff boundary.
    if (disposition === 'retryable') {
      await failExtensionMediaDiscovery(payload.request_id);
    } else {
      await acknowledgeExtensionMediaDiscovery(payload.request_id);
    }
  }, [acknowledgeExtensionMediaDiscovery, failExtensionMediaDiscovery]);

  const enqueueAddInput = useCallback((task: () => void | Promise<void>) => {
    return extensionProcessing.current(task);
  }, []);

  const enqueueMediaDiscoveryInput = useCallback((task: () => void | Promise<void>) => {
    return mediaDiscoveryProcessing.current(task);
  }, []);

  const schedulePostQueueAction = useCallback((action: Exclude<PostQueueAction, 'none'>) => {
    clearPendingPostActionTimer();

    const actionLabel = t($ => $.scheduler.postActions[action]);
    let timerId: number | null = null;
    const showForceActionToast = () => {
      if (pendingForceActionToastId.current !== null) {
        removeToast(pendingForceActionToastId.current);
        pendingForceActionToastId.current = null;
      }
      const proceed = () => {
        if (pendingForceActionToastId.current !== null) {
          removeToast(pendingForceActionToastId.current);
          pendingForceActionToastId.current = null;
        }
        invoke('perform_system_action', { action, force: true }).catch(error => {
          console.error('Forced scheduled post action failed:', error);
          addToast({
            message: t($ => $.app.systemActionFailed, { detail: String(error) }),
            variant: 'error',
            isActionable: true
          });
        });
      };
      pendingForceActionToastId.current = addToast({
        variant: 'warning',
        isActionable: true,
        preventEviction: true,
        duration: 0,
        message: (
          <div className="flex items-center gap-3">
            <span>{t($ => $.app.systemActionCancelled)}</span>
            <button
              type="button"
              className="app-button px-2 py-1"
              onClick={proceed}
            >
              {t($ => $.app.systemActionProceedAnyway)}
            </button>
          </div>
        )
      });
    };
    const perform = (force: boolean) => {
      invoke('perform_system_action', { action, force }).catch(error => {
        const detail = String(error);
        if (!force && detail.includes('active or queued')) {
          showForceActionToast();
          return;
        }
        console.error('Scheduled post action failed:', error);
        addToast({
          message: t($ => $.app.systemActionFailed, { detail }),
          variant: 'error',
          isActionable: true
        });
      });
    };

    const hasActiveTransferOrRemoval = () => {
      const storeState = useDownloadStore.getState();
      return storeState.downloads.some(download => isActiveDownloadStatus(download.status))
        || Object.values(storeState.removalJobs).some(job => job.phase === 'pending' || job.phase === 'running')
        || storeState.submittingRemovalIds.size > 0;
    };

    if (hasActiveTransferOrRemoval()) {
      showForceActionToast();
      return;
    }

    const countdownMessage = t($ => $.app.systemActionCountdown, { action: actionLabel });
    const toastId: string = addToast({
      variant: 'warning',
      isActionable: true,
      preventEviction: true,
      duration: 0,
      onDismiss: () => {
        if (pendingPostActionToastId.current === toastId) clearPendingPostActionTimer();
      },
      message: (
        <div className="flex items-center gap-3">
          <span>{countdownMessage}</span>
          <button
            type="button"
            className="app-button px-2 py-1"
            onClick={clearPendingPostActionTimer}
          >
            {t($ => $.actions.cancel)}
          </button>
        </div>
      )
    });
    pendingPostActionToastId.current = toastId;

    // Reveal a hidden/minimized window so the user always sees the 10-second
    // Cancel countdown before Shutdown/Restart/Sleep executes.
    if (document.hidden) {
      invoke('show_main_window').catch(() => undefined);
      if (useSettingsStore.getState().showNotifications) {
        void isPermissionGranted()
          .then(granted => {
            if (granted) {
              sendNotification({ title: 'Firelink', body: countdownMessage });
            }
          })
          .catch(() => undefined);
      }
    }

    timerId = window.setTimeout(() => {
      if (pendingPostActionToastId.current === toastId) {
        removeToast(toastId);
        pendingPostActionToastId.current = null;
      }
      if (pendingPostActionTimer.current === timerId) {
        pendingPostActionTimer.current = null;
      }
      timerId = null;
      setPostActionPending(false);

      if (hasActiveTransferOrRemoval()) {
        showForceActionToast();
        return;
      }
      perform(false);
    }, 10_000);
    pendingPostActionTimer.current = timerId;
    setPostActionPending(true);
  }, [addToast, clearPendingPostActionTimer, removeToast, t]);

  const startSidebarResize = (event: React.PointerEvent<HTMLDivElement>) => {
    sidebarResizeCleanupRef.current?.();
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort; the session still listens on window.
    }
    const cleanup = createSidebarResizeSession({
      windowTarget: window,
      body: document.body,
      captureTarget: event.currentTarget,
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: sidebarWidth,
      isRight: isSidebarOnRight,
      onWidth: setSidebarWidth,
    });
    sidebarResizeCleanupRef.current = cleanup;
  };

  useEffect(() => () => {
    sidebarResizeCleanupRef.current?.();
  }, []);

  useEffect(() => {
    if (!isSidebarVisible) {
      if (restoreSidebarFocusRef.current) {
        restoreSidebarFocusRef.current = false;
        sidebarRevealRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    if (restoreRevealFocusRef.current) {
      restoreRevealFocusRef.current = false;
      sidebarToggleRef.current?.focus({ preventScroll: true });
    }
  }, [isSidebarVisible]);

  const handleSidebarToggle = useCallback(() => {
    const activeElement = document.activeElement;
    if (isSidebarVisible) {
      restoreSidebarFocusRef.current = shouldRestoreSidebarRevealFocus(
        activeElement,
        document.querySelector('.app-sidebar-shell'),
      );
      restoreRevealFocusRef.current = false;
    } else {
      restoreRevealFocusRef.current = shouldRestoreSidebarToggleFocus(
        activeElement,
        sidebarRevealRef.current,
      );
      restoreSidebarFocusRef.current = false;
    }
    toggleSidebar();
  }, [isSidebarVisible, toggleSidebar]);

  useEffect(() => {
    const unregister = registerPostActionCanceller(clearPendingPostActionTimer);
    return () => {
      unregister();
      clearPendingPostActionTimer();
    };
  }, [clearPendingPostActionTimer]);

  useEffect(() => {
    return registerSchedulerStartPendingCanceller(() => {
      setPendingStartRunKey(null);
    });
  }, []);

  useEffect(() => {
    if (!schedulerEnabled) {
      setPendingStartRunKey(null);
    }
  }, [schedulerEnabled]);

  const hasAnyActiveDownload = downloads.some(download => isActiveDownloadStatus(download.status))
    || Object.values(removalJobs).some(job => job.phase === 'pending' || job.phase === 'running')
    || submittingRemovalIds.size > 0;
  useEffect(() => {
    if (hasAnyActiveDownload && postActionPending && pendingPostActionTimer.current !== null) {
      clearPendingPostActionTimer();
    }
  }, [clearPendingPostActionTimer, hasAnyActiveDownload, postActionPending]);

  useEffect(() => {
    void initMediaDomains();
  }, []);

  useEffect(() => {
    saveSidebarWidth(sidebarWidth);
  }, [sidebarWidth]);

  useEffect(() => {
    let disposePersistence: (() => void) | null = null;
    let active = true;
    let activeExitRequestId: string | null = null;
    let exitRequested = false;
    let exiting = false;
    let settingsHydrated = useSettingsStore.persist.hasHydrated();
    let latestSizeBeforeHydration: MainWindowSize | null = null;
    const unlistenSettingsHydration = settingsHydrated
      ? null
      : useSettingsStore.persist.onFinishHydration(() => {
        settingsHydrated = true;
        const size = latestSizeBeforeHydration;
        latestSizeBeforeHydration = null;
        if (size && active && !exiting) {
          useSettingsStore.getState().setMainWindowSize(size);
        }
      });
    const mainWindowSizePersistence = createMainWindowSizePersistence({
      appWindow: getCurrentWindow(),
      // Stop admitting resize events on quit, but persist the last accepted
      // size even if its scale read or debounce finishes during the flush.
      acceptEvents: () => active && activeExitRequestId === null,
      onSize: size => {
        if (!active || exiting) return;
        if (!settingsHydrated) {
          latestSizeBeforeHydration = size;
          return;
        }
        useSettingsStore.getState().setMainWindowSize(size);
      }
    });
    const startupListeners = listenerScope();
    const exitListeners = listenerScope();
    let unlistenExitDownload: (() => void) | null = null;
    let bodyWasInertBeforeExit = false;
    let exitPersistenceDisposed = false;
    const deferredMediaRecovery = new MediaExitRecoveryQueue();
    const restoreExitAttempt = (requestId: string, showCancelledNotice: boolean) => {
      if (activeExitRequestId !== requestId) return;
      activeExitRequestId = null;
      exitRequested = false;
      exiting = false;
      frontendExitPreparing = false;
      reopenDownloadWorkAdmission();
      dispatchLifecycle({ type: 'cancel', requestId });
      document.body.inert = bodyWasInertBeforeExit;
      if (exitPersistenceDisposed) {
        disposePersistence = initializeDownloadPersistence('main');
        exitPersistenceDisposed = false;
      }
      if (showCancelledNotice) {
        addToast({
          message: t($ => $.app.exitFlushCancelled),
          variant: 'warning',
          isActionable: true
        });
      }
    };
    const exitListener = listen('app-exit-requested', async (event) => {
      // Never lock the UI unless cancellation and finalization can reach it.
      if (!exitListeners.ready || exitRequested || exiting) return;
      const isCurrentExit = () => active && activeExitRequestId === event.payload.requestId;
      activeExitRequestId = event.payload.requestId;
      exitRequested = true;
      frontendExitPreparing = true;
      closeDownloadWorkAdmission();
      dispatchLifecycle({ type: 'exit', requestId: event.payload.requestId });
      bodyWasInertBeforeExit = document.body.inert;
      document.body.inert = true;
      clearPendingPostActionTimer();
      try {
        await queueFrontendReadyUpdate(false);
        if (!isCurrentExit()) return;
        await mainWindowSizePersistence.flush();
        if (!isCurrentExit()) return;
        if (!unlistenExitDownload) {
          await retainExitListener(initDownloadListener(), isCurrentExit, release => {
            unlistenExitDownload = release;
          });
          if (!isCurrentExit()) return;
        }
        await initializeDownloadState();
        if (!isCurrentExit()) return;
        disposePersistence ??= initializeDownloadPersistence('main');
        if (event.payload.hasPendingTrayActions !== false) {
          await flushPendingTrayActionsForExit();
          if (!isCurrentExit()) return;
        }
        await Promise.race([
          waitForDownloadLifecycleWork(),
          new Promise<void>(resolve => setTimeout(resolve, 1500))
        ]);
        if (!isCurrentExit()) return;
        await Promise.all([
          flushSettingsPersistence({ allowReadOnlyExit: true }),
          flushDownloadPersistence()
        ]);
        if (!isCurrentExit()) return;
        // Keep persistence subscribed during Aria2 shutdown because the daemon
        // can emit its final completion state after this first flush. Native
        // asks for a final flush once the daemon process has stopped.
        exiting = true;
        latestSizeBeforeHydration = null;
        await invoke('ack_frontend_exit', { requestId: event.payload.requestId });
      } catch (error) {
        if (!isCurrentExit()) return;
        console.error('Failed to flush durable state before exit:', error);
        restoreExitAttempt(event.payload.requestId, false);
        addToast({
          message: t($ => $.app.exitFlushFailed, { detail: String(error) }),
          variant: 'error',
          isActionable: true
        });
        await invoke('reject_frontend_exit', { requestId: event.payload.requestId }).catch(rejectError => {
          console.error('Failed to reject frontend exit flush:', rejectError);
        });
      }
    });
    const resumeInterruptedMedia = (interruptedMediaIds: unknown) => {
      const ids = deferredMediaRecovery.collect(interruptedMediaIds, activeExitRequestId !== null);
      if (ids.length > 0) {
        void Promise.allSettled(ids.map(async id => {
          const item = useDownloadStore.getState().downloads.find(download => download.id === id);
          if (
            !item
            || !['downloading', 'processing', 'verifying', 'retrying'].includes(item.status)
          ) {
            return;
          }
          const resumed = await useDownloadStore.getState().resumeDownload(id);
          if (!resumed) {
            console.error(`Could not resume media download ${id} after exit was cancelled`);
          }
        }));
      }
    };
    const exitCancelledListener = listen('app-exit-cancelled', event => {
      if (!active || activeExitRequestId !== event.payload.requestId) return;
      restoreExitAttempt(event.payload.requestId, true);
      resumeInterruptedMedia(event.payload.interruptedMediaIds);
    });
    const exitMediaRecoveryListener = listen('app-exit-media-recovery-complete', event => {
      if (active) resumeInterruptedMedia(event.payload.interruptedMediaIds);
    });
    const exitFinalFlushListener = listen('app-exit-final-flush-requested', async event => {
      if (!active) return;
      if (activeExitRequestId !== event.payload.requestId || !exiting) {
        await invoke('ack_frontend_exit_finalization', {
          requestId: event.payload.requestId,
          succeeded: false
        }).catch(error => {
          console.error('Failed to reject a stale final exit flush:', error);
        });
        return;
      }
      let succeeded = false;
      const isCurrentExit = () => active && activeExitRequestId === event.payload.requestId;
      try {
        const lifecycleWork = waitForDownloadLifecycleWork();
        await Promise.race([
          lifecycleWork,
          new Promise<void>(resolve => setTimeout(resolve, event.payload.isUpdate ? 2000 : 1200))
        ]);
        if (!isCurrentExit()) return;
        await Promise.all([
          flushSettingsPersistence({ allowReadOnlyExit: true }),
          flushDownloadPersistence()
        ]);
        if (!isCurrentExit()) return;
        disposePersistence?.();
        disposePersistence = null;
        exitPersistenceDisposed = true;
        succeeded = true;
      } catch (error) {
        // The pre-shutdown snapshot is already durable. Keep persistence
        // active until process exit and retain that recovery snapshot.
        console.error('Failed to persist final downloader state before exit:', error);
      }
      if (!isCurrentExit()) return;
      try {
        await invoke('ack_frontend_exit_finalization', {
          requestId: event.payload.requestId,
          succeeded
        });
      } catch (error) {
        console.error('Failed to acknowledge the final exit flush:', error);
      }
    });
    void exitListeners.register([
      exitListener, exitCancelledListener, exitMediaRecoveryListener, exitFinalFlushListener
    ])
      .then(() => {
        if (active) return invoke('mark_frontend_exit_ready', {});
      })
      .catch(error => {
        if (active) console.error('Failed to initialize frontend exit listeners:', error);
      });
    const initialize = async () => {
      // Establish the consent barrier before registering listeners or loading
      // persisted downloads. Those later startup steps can cause user-facing
      // work to begin; the explanation must already be committed before any
      // path is allowed to reach the credential store.
      const [, currentAppVersion, currentPlatform] = await Promise.all([
        waitForSettingsHydration(),
        getVersion().catch(() => ''),
        getPlatformInfo().catch(() => null)
      ]);
      if (!active) return;
      const currentKeychainConsentVersion = getKeychainConsentVersion(currentAppVersion);
      setKeychainConsentVersion(currentKeychainConsentVersion);

      // Start loading persisted downloads in parallel with Keychain/pairing-token
      // hydration; extension/deep-link inputs remain gated on showKeychainModal.
      const downloadStateInitPromise = initializeDownloadState();
      void downloadStateInitPromise.catch(() => undefined);

      try {
        const settings = useSettingsStore.getState();
        const isStartupActive = () => active;
        const { deferKeychainHydration, showKeychainPrompt } = getKeychainStartupDecision({
          portable: currentPlatform?.portable === true,
          appVersion: currentKeychainConsentVersion,
          approvedVersion: settings.keychainAccessVersion,
          accessGranted: settings.keychainAccessGranted,
          promptDismissed: settings.keychainPromptDismissed
        });
        let changed = false;
        if (deferKeychainHydration) {
          settings.setKeychainAccessReady(false);
          if (showKeychainPrompt) settings.setShowKeychainModal(true);
          await settings.hydrateSessionPairingToken(isStartupActive);
          if (!active) return;
        } else {
          await invoke('authorize_keychain_access');
          if (!active) return;
          changed = await settings.hydratePairingToken(isStartupActive);
          if (!active) return;
          const currentSettings = useSettingsStore.getState();
          settings.setKeychainAccessReady(getKeychainAccessReady({
            portable: currentPlatform?.portable === true,
            accessGranted: currentSettings.keychainAccessGranted,
            persistent: currentSettings.isPairingTokenPersistent
          }));
        }
        if (changed) {
          addToast({
            variant: 'warning',
            isActionable: true,
            message: (
              <div className="flex flex-col gap-2">
                <p>{t($ => $.app.extensionDisconnected)}</p>
                <div className="flex gap-2 justify-end">
                  <button
                    type="button"
                    className="app-button px-2 py-1 bg-surface-raised border border-border-color rounded"
                    onClick={async () => {
                      const token = useSettingsStore.getState().extensionPairingToken;
                      try {
                        if (token) await writeClipboardSecret(token);
                        acknowledgePairingTokenChange();
                      } catch (error) {
                        addToast({
                          message: t($ => $.app.copyTokenFailed, { detail: String(error) }),
                          variant: 'error',
                          isActionable: true
                        });
                      }
                    }}
                  >
                    {t($ => $.app.copyToken)}
                  </button>
                  <button
                    type="button"
                    className="app-button px-2 py-1 bg-surface-raised border border-border-color rounded"
                    onClick={() => {
                      const settings = useSettingsStore.getState();
                      settings.setActiveSettingsTab('integrations');
                      settings.setActiveView('settings');
                      acknowledgePairingTokenChange();
                    }}
                  >
                    {t($ => $.app.integrations)}
                  </button>
                </div>
              </div>
            )
          });
        }
      } catch (error) {
        console.error('Failed to hydrate extension pairing token:', error);
        addToast({
          message: t($ => $.app.credentialPersistenceFailed, { detail: String(error) }),
          variant: 'error',
          isActionable: true
        });
      }

      try {
        await startupListeners.register([
          listen('tray-action-result', event => {
            const { action, failedCount, operationFailed, persistenceFailed } = event.payload;
            if (
              (action !== 'pause-all' && action !== 'resume-all' && action !== 'toggle-speed-limit')
              || !Number.isSafeInteger(failedCount)
              || failedCount < 0
              || typeof operationFailed !== 'boolean'
              || typeof persistenceFailed !== 'boolean'
            ) return;
            if (persistenceFailed) {
              addToast({
                message: t($ => $.app.trayPersistenceFailed),
                variant: 'error',
                isActionable: true
              });
              return;
            }
            if (failedCount === 0 && !operationFailed) return;
            addToast({
              message: action === 'pause-all' && failedCount > 0
                ? t($ => $.app.trayPausePartial, { count: failedCount })
                : action === 'resume-all' && failedCount > 0
                  ? t($ => $.app.trayResumePartial, { count: failedCount })
                  : t($ => $.app.trayActionFailed),
              variant: 'warning',
              isActionable: true
            });
          }),
          initDownloadListener(),
          listen('download-state', (event) => {
            if (event.payload.status !== 'completed' && event.payload.status !== 'failed') return;
            const settings = useSettingsStore.getState();
            if (event.payload.status === 'completed' && settings.playCompletionSound) {
              playCompletionChime().catch(error => {
                console.error('Completion sound failed:', error);
              });
            }
            if (!settings.showNotifications) return;

            const item = useDownloadStore.getState().downloads.find(d => d.id === event.payload.id);
            const fileName = item?.fileName || t($ => $.app.unknownFile);
            if (event.payload.status === 'completed') {
              try {
                sendNotification({
                  title: t($ => $.app.downloadCompleteTitle),
                  body: t($ => $.app.downloadCompleteBody, { fileName })
                });
              } catch (error) {
                console.error('Completion notification failed:', error);
              }
            } else {
              try {
                sendNotification({
                  title: t($ => $.app.downloadFailedTitle),
                  body: t($ => $.app.downloadFailedBody, { fileName }),
                });
              } catch (error) {
                console.error('Failure notification failed:', error);
              }
            }
          }),
          listen('extension-add-download', (event) => {
            if (startupListeners.disposed) return;
            if (
              !startupInputReady.current
              || useSettingsStore.getState().showKeychainModal
              || frontendExitPreparing
            ) {
              pendingStartupInputs.current.push({ type: 'extension', payload: event.payload });
              return;
            }
            enqueueAddInput(() => processExtensionDownload(event.payload)).catch(error => {
              console.error('Failed to handle browser extension download:', error);
            });
          }),
          listen('extension-media-discovery', (event) => {
            if (startupListeners.disposed) return;
            if (
              !startupInputReady.current
              || useSettingsStore.getState().showKeychainModal
              || frontendExitPreparing
            ) {
              pendingStartupInputs.current.push({ type: 'extension-media-discovery', payload: event.payload });
              return;
            }
            enqueueMediaDiscoveryInput(() => processExtensionMediaDiscovery(event.payload)).catch(error => {
              console.error('Failed to handle browser media discovery:', error);
            });
          }),
          listen('deep-link-add-download', (event) => {
            if (startupListeners.disposed) return;
            if (
              !startupInputReady.current
              || useSettingsStore.getState().showKeychainModal
              || frontendExitPreparing
            ) {
              pendingStartupInputs.current.push({ type: 'deep-link', payload: event.payload });
              return;
            }
            enqueueAddInput(() => useDownloadStore.getState().openAddModalWithUrls(event.payload));
          }),
          listen('deep-link-add-download-context', (event) => {
            if (startupListeners.disposed) return;
            if (
              !startupInputReady.current
              || useSettingsStore.getState().showKeychainModal
              || frontendExitPreparing
            ) {
              pendingStartupInputs.current.push({ type: 'deep-link-context', payload: event.payload });
              return;
            }
            enqueueAddInput(() => useDownloadStore.getState().handleStructuredDeepLink(event.payload));
          }),
        ]);

        if (!active) return;
      } catch (error) {
        if (!active) return;
        console.error('Failed to initialize Firelink listeners:', error);
        addToast({
          message: t($ => $.app.initializeDownloadsFailed, { detail: String(error) }),
          variant: 'error',
          isActionable: true
        });
        return;
      }

      try {
        await downloadStateInitPromise;
        if (!active) return;
        const trayStartup = await drainPendingTrayActionsAfterHydration();
        if (!active) return;
        if (
          trayStartup.startupPauseAllSeen
          || trayStartup.startupActionStateUnknown
          || trayStartup.pending?.action === 'pause-all'
        ) {
          // Do not auto-resume persisted rows while a queued startup pause
          // could not be completed and acknowledged, or the tray queue could
          // not be read safely.
          startupResumeStarted.current = true;
        }
        if (trayStartup.startupActionStateUnknown) {
          addToast({
            message: t($ => $.app.trayStartupPauseUnverified),
            variant: 'warning',
            isActionable: true
          });
        }
        if (!exitPersistenceDisposed) {
          disposePersistence ??= initializeDownloadPersistence(getCurrentWindow().label);
        }
      } catch (error) {
        startupListeners.dispose();
        if (!active) return;
        console.error('Failed to initialize Firelink state:', error);
        addToast({
          message: t($ => $.app.initializeDownloadsFailed, { detail: String(error) }),
          variant: 'error',
          isActionable: true
        });
        return;
      }

      dispatchLifecycle({ type: 'initialized' });
    };
    void initialize();
    return () => {
      active = false;
      startupInputReady.current = false;
      pendingStartupInputs.current = [];
      void queueFrontendReadyUpdate(false).catch(() => {});
      startupListeners.dispose();
      exitListeners.dispose();
      unlistenExitDownload?.();
      unlistenExitDownload = null;
      unlistenSettingsHydration?.();
      mainWindowSizePersistence.dispose();
      disposePersistence?.();
      disposePersistence = null;
    };
  }, [addToast, enqueueAddInput, enqueueMediaDiscoveryInput, processExtensionDownload, processExtensionMediaDiscovery, queueFrontendReadyUpdate]);

  useEffect(() => {
    if (!coreReady || showKeychainModal || exitPreparing || frontendExitPreparing) {
      startupInputReady.current = false;
      if (coreReady && !exitPreparing && !frontendExitPreparing) {
        // The backend must not emit extension/deep-link handoffs while the
        // explanatory Keychain dialog is active. Deep links are buffered by the
        // coordinator, and extension callers receive a retryable 503 instead.
        void queueFrontendReadyUpdate(false).catch(error => {
          console.error('Failed to update browser extension readiness:', error);
        });
      }
      return;
    }
    if (startupInputReady.current && pendingStartupInputs.current.length === 0) return;
    const startAtLoginSettled = startAtLoginSyncState === 'ready' || startAtLoginSyncState === 'error';
    const pendingInputs = takeSettledStartupInputs(
      pendingStartupInputs.current,
      startAtLoginSettled
    );
    // The native ready flag also opens the deep-link channel. Extension-only
    // inputs can drain early, but an empty buffer does not settle login sync.
    if (!pendingInputs || !startAtLoginSettled) {
      startupInputReady.current = false;
      void queueFrontendReadyUpdate(false).catch(error => {
        console.error('Failed to update browser extension readiness:', error);
      });
      if (!pendingInputs) return;
    } else {
      startupInputReady.current = true;
      void queueFrontendReadyUpdate(true).catch(error => {
        console.error('Failed to update browser extension readiness:', error);
      });
    }
    for (const input of pendingInputs) {
      if (input.type === 'extension') {
        enqueueAddInput(() => processExtensionDownload(input.payload)).catch(error => {
          console.error('Failed to handle queued browser extension download:', error);
        });
      } else if (input.type === 'extension-media-discovery') {
        enqueueMediaDiscoveryInput(() => processExtensionMediaDiscovery(input.payload)).catch(error => {
          console.error('Failed to handle queued browser media discovery:', error);
        });
      } else if (input.type === 'deep-link-context' && startAtLoginSettled) {
        enqueueAddInput(() => useDownloadStore.getState().handleStructuredDeepLink(input.payload));
      } else if (input.type === 'deep-link' && startAtLoginSettled) {
        enqueueAddInput(() => useDownloadStore.getState().openAddModalWithUrls(input.payload));
      }
    }
  }, [lifecycle, enqueueAddInput, enqueueMediaDiscoveryInput, processExtensionDownload, processExtensionMediaDiscovery, queueFrontendReadyUpdate, showKeychainModal, startAtLoginSyncState]);

  useEffect(() => {
    if (!coreReady || showKeychainModal || startupResumeStarted.current || exitPreparing || frontendExitPreparing) return;
    startupResumeStarted.current = true;
    useDownloadStore.getState().resumePendingDownloads().catch(error => {
      console.error('Failed to resume saved downloads after startup:', error);
      addToast({
        message: t($ => $.app.resumeDownloadsFailed, { detail: String(error) }),
        variant: 'error',
        isActionable: true
      });
    });
  }, [addToast, lifecycle, showKeychainModal]);

  useLayoutEffect(() => {
    return synchronizeDocumentAppearance(window, {
      theme,
      fontFamily,
      appFontSize,
      listRowDensity,
      locale: resolveAppLocale(i18n.language),
    });
  }, [appFontSize, fontFamily, i18n.language, listRowDensity, theme]);

  useEffect(() => {
    const checkForUpdate = () => {
      if (!useSettingsStore.getState().autoCheckUpdates || automaticUpdateCheckStarted) return;
      automaticUpdateCheckStarted = true;

      useUpdateStore.getState().checkForUpdates({
        untrustedReleaseUrl: t($ => $.settings.common.updateUntrustedReleaseUrl),
        unexpectedResponse: t($ => $.settings.common.updateUnexpectedResponse),
        checkFailed: detail => t($ => $.settings.common.updateFailed, { detail }),
        installFailed: detail => t($ => $.settings.common.updateInstallFailed, { detail }),
      }, true)
        .then(update => {
          if (!update) return;
          updateToast.current = addToast({
            variant: 'info',
            isActionable: true,
            message: (
              <div className="flex items-center gap-3">
                <span>{t($ => $.app.updateAvailable, { version: update.version })}</span>
                <button
                  type="button"
                  className="app-button app-button-primary px-2 py-1"
                  onClick={() => {
                    const state = useUpdateStore.getState();
                    if (state.lastUpdate === update) state.openModal();
                  }}
                >
                  {t($ => $.settings.about.reviewUpdate)}
                </button>
              </div>
            )
          });
        })
        .catch(error => {
          automaticUpdateCheckStarted = false;
          console.error('Automatic update check failed:', error);
        });
    };

    if (useSettingsStore.persist.hasHydrated()) {
      checkForUpdate();
      return;
    }
    return useSettingsStore.persist.onFinishHydration(checkForUpdate);
  }, [addToast, autoCheckUpdates, t]);

  useEffect(() => {
    const sync = () => {
      const limit = useSettingsStore.getState().maxConcurrentDownloads;
      concurrentLimitSync = concurrentLimitSync
        .catch(() => undefined)
        .then(() => invoke('set_concurrent_limit', { limit }))
        .catch(console.error);
    };

    if (useSettingsStore.persist.hasHydrated()) {
      sync();
      return;
    }
    return useSettingsStore.persist.onFinishHydration(sync);
  }, [maxConcurrentDownloads]);

  useEffect(() => {
    if (platform.os === 'macos') {
      const dockVisible = macOsVisibilityMode !== 'menuBar';
      updateDockBadge(dockVisible && showDockBadge ? activeDownloadCount : 0).catch(() => {});
    }
  }, [platform.os, macOsVisibilityMode, showDockBadge, dockBadgeSyncVersion, activeDownloadCount]);

  useEffect(() => {
    if (
      filter === 'all'
      || filter === 'active'
      || filter === 'completed'
      || filter === 'unfinished'
      || filter === 'settings'
      || filter.startsWith('queue:')
    ) {
      return;
    }
    if (!downloadCategories.some(rule => rule.id === filter)) {
      setFilter('all');
    }
  }, [downloadCategories, filter]);

  useEffect(() => {
    const synchronizeLogin = () => {
      void syncStartAtLogin().catch(error => {
        console.error('Failed to synchronize start-at-login state:', error);
      });
    };

    const sync = () => {
      if (document.visibilityState !== 'hidden') synchronizeLogin();
    };
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', sync);

    // An autostart window can stay hidden until a browser handoff arrives.
    let unsubscribeHydration: (() => void) | undefined;
    if (useSettingsStore.persist.hasHydrated()) {
      synchronizeLogin();
    } else {
      unsubscribeHydration = useSettingsStore.persist.onFinishHydration(synchronizeLogin);
    }

    return () => {
      window.removeEventListener('focus', sync);
      document.removeEventListener('visibilitychange', sync);
      unsubscribeHydration?.();
    };
  }, [syncStartAtLogin]);

  useEffect(() => {
    const sync = () => {
      powerPreferencesSync = powerPreferencesSync
        .catch(() => undefined)
        .then(() => invoke('set_power_preferences', {
          preventSystemSleep: preventsSleepWhileDownloading,
          preventDisplaySleep: preventsDisplaySleepWhileDownloading
        }))
        .catch(error => {
          console.error('Failed to update power prevention:', error);
          addToast({
            message: t($ => $.app.sleepPreventionFailed, { detail: String(error) }),
            variant: 'error',
            isActionable: true
          });
        });
    };

    if (useSettingsStore.persist.hasHydrated()) {
      sync();
      return;
    }
    return useSettingsStore.persist.onFinishHydration(sync);
  }, [
    addToast,
    preventsDisplaySleepWhileDownloading,
    preventsSleepWhileDownloading,
    t
  ]);

  const lastConfirmedMacOsVisibilityRef = useRef<{
    mode: typeof macOsVisibilityMode;
    hideDockIconWhenClosed: boolean;
  } | null>(null);
  const macOsInitialFallbackAttemptedRef = useRef(false);

  // macOS visibility sync is isolated from Start at Login so focus-triggered
  // login-item checks never re-run AppKit activation policy transitions, and
  // any IPC error rolls back atomically to the exact last-confirmed policy.
  useEffect(() => {
    if (!coreReady || platform.os !== 'macos') return;
    let active = true;
    const requestedHide = macOsVisibilityMode === 'both' ? hideDockIconWhenClosed : false;

    const syncMacOsVisibility = async () => {
      const confirmed = lastConfirmedMacOsVisibilityRef.current;
      if (
        confirmed
        && confirmed.mode === macOsVisibilityMode
        && confirmed.hideDockIconWhenClosed === requestedHide
      ) {
        return;
      }

      try {
        await invoke('set_macos_visibility_mode', {
          mode: macOsVisibilityMode,
          hideDockIconWhenClosed: requestedHide
        });
        lastConfirmedMacOsVisibilityRef.current = {
          mode: macOsVisibilityMode,
          hideDockIconWhenClosed: requestedHide
        };
        macOsInitialFallbackAttemptedRef.current = false;
      } catch (error) {
        console.warn('Could not apply macOS Dock/menu bar visibility mode:', error);
        if (active) {
          const store = useSettingsStore.getState();
          if (confirmed) {
            store.setMacOsVisibilityMode(confirmed.mode);
            if (store.hideDockIconWhenClosed !== confirmed.hideDockIconWhenClosed) {
              store.setHideDockIconWhenClosed(confirmed.hideDockIconWhenClosed);
            }
          } else if (!macOsInitialFallbackAttemptedRef.current) {
            macOsInitialFallbackAttemptedRef.current = true;
            if (macOsVisibilityMode === 'both' && hideDockIconWhenClosed) {
              store.setHideDockIconWhenClosed(false);
            } else if (macOsVisibilityMode !== 'dock') {
              store.setMacOsVisibilityMode('dock');
              if (store.hideDockIconWhenClosed) {
                store.setHideDockIconWhenClosed(false);
              }
            }
          }
          showTrayUnavailableNotice();
        }
        return;
      }

      try {
        const startupTrayUnavailable = await invoke('has_startup_tray_warning');
        if (active && startupTrayUnavailable) showTrayUnavailableNotice();
      } catch (error) {
        console.error('Could not read startup tray availability:', error);
      }
    };

    trayAndDockPolicySync = trayAndDockPolicySync
      .catch(() => undefined)
      .then(() => {
        if (!active) return;
        return syncMacOsVisibility();
      });
    return () => {
      active = false;
    };
  }, [
    coreReady,
    hideDockIconWhenClosed,
    macOsVisibilityMode,
    platform.os,
    showTrayUnavailableNotice
  ]);

  useEffect(() => {
    if (!coreReady || platform.os === 'unknown' || platform.os === 'macos') return;
    let active = true;

    const syncTrayAvailability = async () => {
      const trayRequested = showMenuBarIcon || startAtLogin;
      if (trayRequested) {
        try {
          await invoke('toggle_tray_icon', { show: true });
        } catch (error) {
          console.warn('System tray icon is unavailable:', error);
          if (active) showTrayUnavailableNotice();
          return;
        }
      } else {
        try {
          await invoke('toggle_tray_icon', { show: false });
        } catch (error) {
          console.warn('Could not synchronize the system tray preference:', error);
        }
      }

      try {
        const startupTrayUnavailable = await invoke('has_startup_tray_warning');
        if (active && startupTrayUnavailable) showTrayUnavailableNotice();
      } catch (error) {
        console.error('Could not read startup tray availability:', error);
      }
    };

    trayAndDockPolicySync = trayAndDockPolicySync
      .catch(() => undefined)
      .then(() => {
        if (!active) return;
        return syncTrayAvailability();
      });
    return () => {
      active = false;
    };
  }, [
    coreReady,
    platform.os,
    showMenuBarIcon,
    startAtLogin,
    startAtLoginSyncState,
    showTrayUnavailableNotice
  ]);

  useEffect(() => {
    if (!coreReady) return;
    invoke('mark_frontend_core_ready').catch(error => {
      console.error('Could not record frontend readiness:', error);
    });
  }, [coreReady]);

  useEffect(() => {
    if (activeView !== 'logs') {
      setLogStreamActive(false).catch(console.error);
    }
  }, [activeView]);

  useEffect(() => {
    if (!extensionPairingToken) return;
    invoke('set_extension_pairing_token', { token: extensionPairingToken }).catch(error => {
      console.error('Failed to configure browser extension pairing token:', error);
    });
  }, [extensionPairingToken]);

  useEffect(() => {
    if (!coreReady) return;
    // Scope duplicate suppression to this listener instance. A module-level
    // set can retain a key across a webview/listener restart while the old
    // async handler is still unwinding, causing the replacement listener to
    // drop the only retry for that scheduled action.
    const processingScheduleKeys = new Set<string>();
    const scheduleTriggerQueue = createSerialTaskQueue();
    const initialSchedulerState = useSettingsStore.getState();
    let acknowledgedStartKey = initialSchedulerState.schedulerLastStartKey;
    const initialPendingStartKey = initialSchedulerState.scheduler.enabled
      && initialSchedulerState.schedulerTriggeredStartKey
      && initialSchedulerState.schedulerTriggeredStartKey !== acknowledgedStartKey
      ? initialSchedulerState.schedulerTriggeredStartKey
      : null;
    setPendingStartRunKey(initialPendingStartKey);
    activeSchedulerRunKeyRef.current = initialSchedulerState.schedulerTriggeredStartKey
      || initialSchedulerState.schedulerLastStartKey
      || null;
    let latestSchedulerRunKey = activeSchedulerRunKeyRef.current;
    let latestSchedulerTriggerSeq = 0;
    let reportedStopFailureKey: string | null = null;
    let listenerActive = true;
    const clearPendingStartIfMatches = (runKey: string) => {
      setPendingStartRunKey(current => (current === runKey ? null : current));
    };
    const unlistenCleared = listen('schedule-trigger-cleared', (event) => {
      if (!listenerActive) return;
      clearPendingStartIfMatches(event.payload.runKey);
      if (activeSchedulerRunKeyRef.current === event.payload.runKey) {
        activeSchedulerRunKeyRef.current = null;
      }
    });
    const unlisten = listen('schedule-trigger', (event) => {
      if (!listenerActive || frontendExitPreparing) return;
      const payload = event.payload;
      const eventIdentity = `${payload.action}:${payload.runKey}:${payload.key}`;
      if (processingScheduleKeys.has(eventIdentity)) return;
      processingScheduleKeys.add(eventIdentity);
      void scheduleTriggerQueue(async () => {
        if (!listenerActive || frontendExitPreparing) {
          processingScheduleKeys.delete(eventIdentity);
          return;
        }
        const state = useSettingsStore.getState();
        try {
          if (payload.action === 'start') {
            if (!state.scheduler.enabled) {
              setPendingStartRunKey(null);
              return;
            }
            if (acknowledgedStartKey === payload.runKey) {
              clearPendingStartIfMatches(payload.runKey);
              return;
            }
            if (!shouldApplySchedulerTriggerToRun(
              'start',
              payload.key,
              payload.runKey,
              activeSchedulerRunKeyRef.current,
              latestSchedulerRunKey,
              payload.sequence,
              latestSchedulerTriggerSeq
            )) {
              // Never acknowledge a start trigger that the renderer refused to
              // execute; doing so would move schedulerLastStartKey and arm a
              // phantom stop for a run that never started. Clear pending state
              // only if this refused trigger matches the pending run key.
              clearPendingStartIfMatches(payload.runKey);
              return;
            }
            const retryingStart = activeSchedulerRunKeyRef.current === payload.runKey;
            setPendingStartRunKey(payload.runKey);
            activeSchedulerRunKeyRef.current = payload.runKey;
            latestSchedulerRunKey = payload.runKey;
            if (typeof payload.sequence === 'number' && payload.sequence > latestSchedulerTriggerSeq) {
              latestSchedulerTriggerSeq = payload.sequence;
            }
            reportedStopFailureKey = null;
            pendingScheduledStopIds.current.clear();
            clearPendingPostActionTimer();
            const scheduledQueueIds = getScheduledQueueIds(payload.queueIds);
            const generation = beginSchedulerControl(scheduledQueueIds);
            if (scheduledQueueIds.length === 0) {
              await state.persistSchedulerTracking([]);
              if (!listenerActive) return;
              addToast({
                message: t($ => $.app.schedulerNoQueues),
                variant: 'warning',
                isActionable: true
              });
              await invoke('ack_schedule_trigger', {
                action: 'start', key: payload.key, runKey: payload.runKey
              });
              acknowledgedStartKey = payload.runKey;
              clearPendingStartIfMatches(payload.runKey);
              return;
            }
            const previouslyTrackedIds = new Set(state.schedulerActiveDownloadIds);
            const startedResults = await Promise.allSettled(
              scheduledQueueIds.map(queueId => useDownloadStore.getState().startQueue(queueId))
            );
            const acceptedIds = startedResults.flatMap(result =>
              result.status === 'fulfilled' ? result.value : []
            );
            if (!isSchedulerControlCurrent(generation)) {
              const handoffIds = handoffSupersededSchedulerIds(
                acceptedIds,
                id => useDownloadStore.getState().downloads.find(download => download.id === id)?.queueId || MAIN_QUEUE_ID
              );
              await Promise.allSettled(
                acceptedIds
                  .filter(id => !handoffIds.has(id))
                  .map(id => useDownloadStore.getState().pauseDownload(id))
              );
              const currentSchedulerState = useSettingsStore.getState();
              await currentSchedulerState.persistSchedulerTracking(
                currentSchedulerState.schedulerActiveDownloadIds
              );
              if (!listenerActive) return;
              await invoke('ack_schedule_trigger', {
                action: 'start', key: payload.key, runKey: payload.runKey
              });
              acknowledgedStartKey = payload.runKey;
              clearPendingStartIfMatches(payload.runKey);
              return;
            }
            const scheduledQueueSet = new Set(scheduledQueueIds);
            const handoffIds = consumeSchedulerHandoffIds(generation);
            const trackedIds = useDownloadStore.getState().downloads
              .filter(download =>
                (retryingStart && previouslyTrackedIds.has(download.id)) ||
                ((previouslyTrackedIds.has(download.id) || handoffIds.has(download.id)) &&
                  scheduledQueueSet.has(download.queueId || MAIN_QUEUE_ID) &&
                  isActiveDownloadStatus(download.status))
              )
              .map(download => download.id);
            const activeIds = [...new Set([...acceptedIds, ...trackedIds])];
            await state.persistSchedulerTracking(activeIds);
            const failedStart = startedResults.find(result => result.status === 'rejected');
            if (failedStart) throw failedStart.reason;
            if (!listenerActive) return;
            await invoke('ack_schedule_trigger', {
              action: 'start', key: payload.key, runKey: payload.runKey
            });
            acknowledgedStartKey = payload.runKey;
            clearPendingStartIfMatches(payload.runKey);
          } else if (payload.action === 'stop') {
            if (!state.scheduler.enabled) return;
            if (!shouldApplySchedulerTriggerToRun(
              'stop', payload.key, payload.runKey, activeSchedulerRunKeyRef.current
            )) {
              await invoke('ack_schedule_trigger', {
                action: 'stop', key: payload.key, runKey: payload.runKey
              });
              return;
            }
            const generation = beginSchedulerControl();
            // A stop event can race with the completion effect's post-action
            // countdown after it has already cleared the tracked IDs. Always
            // cancel that pending action before applying the stop transition.
            clearPendingPostActionTimer();
            const scheduledQueueIds = new Set(getScheduledQueueIds(payload.queueIds));
            const pauseTargets = useDownloadStore.getState().prepareQueuePause(scheduledQueueIds, { includeStaged: false });
            const trackedIds = [...new Set([...state.schedulerActiveDownloadIds, ...pauseTargets])];
            pendingScheduledStopIds.current = new Set(trackedIds);
            const failedIds = new Set<string>();
            if (trackedIds.length > 0) {
              const pauseResults = await Promise.allSettled(
                trackedIds.map(id => useDownloadStore.getState().pauseDownload(id))
              );
              pauseResults.forEach((result, index) => {
                if (result.status === 'rejected') failedIds.add(trackedIds[index]);
              });
            }
            const schedulerState = useSettingsStore.getState();
            const activeIds = new Set(useDownloadStore.getState().downloads
              .filter(download => isActiveDownloadStatus(download.status))
              .map(download => download.id));
            const stopOutcome = resolveSchedulerStopOutcome({
              controlCurrent: isSchedulerControlCurrent(generation),
              attemptedIds: trackedIds,
              failedIds,
              activeIds,
              currentTrackedIds: schedulerState.schedulerActiveDownloadIds
            });
            // The tracking snapshot may belong to a newer start when this stop
            // was superseded. Only stop targets that still need a retry should
            // suppress normal completion reconciliation.
            pendingScheduledStopIds.current = new Set(stopOutcome.retryIds);
            await schedulerState.persistSchedulerTracking(stopOutcome.trackedIds);
            if (!stopOutcome.acknowledge) {
              if (reportedStopFailureKey !== eventIdentity) {
                reportedStopFailureKey = eventIdentity;
                addToast({
                  message: stopOutcome.trackedIds.length === 1
                    ? t($ => $.app.schedulerPauseOneFailed)
                    : t($ => $.app.schedulerPauseManyFailed, { count: stopOutcome.trackedIds.length }),
                  variant: 'error',
                  isActionable: true
                });
              }
              // Leave the native stop trigger unacknowledged while a failed
              // target remains active. The scheduler will redeliver it, and the
              // durable tracking snapshot narrows each retry to unfinished IDs.
              return;
            }
            if (!listenerActive) return;
            await invoke('ack_schedule_trigger', {
              action: 'stop', key: payload.key, runKey: payload.runKey
            });
            if (activeSchedulerRunKeyRef.current === payload.runKey) {
              activeSchedulerRunKeyRef.current = null;
            }
            clearPendingStartIfMatches(payload.runKey);
            if (reportedStopFailureKey === eventIdentity) reportedStopFailureKey = null;
          }
        } catch (error) {
          // A persistence failure must leave the native trigger unacknowledged so
          // it can be delivered again. The persistence listener reports the
          // user-visible error; log here to avoid an unhandled listener promise.
          if (payload.action === 'start' && !useSettingsStore.getState().scheduler.enabled) {
            setPendingStartRunKey(null);
          }
          console.error('Failed to process scheduler trigger:', error);
        } finally {
          processingScheduleKeys.delete(eventIdentity);
        }
      });
    });

    // Reconcile once after attaching `schedule-trigger-cleared` in case the
    // backend retired a stale startup `schedulerTriggeredStartKey` between
    // settings hydration and listener registration.
    if (initialPendingStartKey) {
      void Promise.all([unlisten, unlistenCleared])
        .then(() => invoke('db_load_settings'))
        .then((raw) => {
          if (!listenerActive || typeof raw !== 'string') return;
          const parsed = JSON.parse(raw) as { state?: { schedulerTriggeredStartKey?: unknown } };
          const currentPersisted = typeof parsed?.state?.schedulerTriggeredStartKey === 'string'
            ? parsed.state.schedulerTriggeredStartKey
            : '';
          if (currentPersisted !== initialPendingStartKey) {
            clearPendingStartIfMatches(initialPendingStartKey);
          }
        })
        .catch(() => undefined);
    }

    return () => {
      listenerActive = false;
      beginSchedulerControl();
      unlisten.then(f => f()).catch(console.error);
      unlistenCleared.then(f => f()).catch(console.error);
    };
  }, [addToast, clearPendingPostActionTimer, coreReady]);

  useEffect(() => {
    if (!coreReady || frontendExitPreparing) return;
    if (!schedulerRunning || schedulerStartPending) return;
    if (schedulerActiveDownloadIds.length === 0) return;
    clearPendingPostActionTimer();
    const settings = useSettingsStore.getState();
    if (schedulerActiveDownloadIds.some(id => pendingScheduledStopIds.current.has(id))) return;
    const completionState = schedulerCompletionState(downloads, schedulerActiveDownloadIds);
    if (completionState === 'active') return;

    settings.setSchedulerActiveDownloadIds([]);
    settings.setSchedulerRunning(false);
    activeSchedulerRunKeyRef.current = null;

    if (completionState !== 'completed') {
      addToast({
        message: t($ => $.app.scheduledIncomplete),
        variant: 'warning',
        isActionable: true
      });
    } else if (settings.scheduler.enabled && settings.scheduler.postQueueAction !== 'none') {
      schedulePostQueueAction(settings.scheduler.postQueueAction);
    }
  }, [
    addToast,
    clearPendingPostActionTimer,
    coreReady,
    downloads,
    schedulePostQueueAction,
    schedulerStartPending,
    schedulerRunning,
    schedulerActiveDownloadIds
  ]);

  useEffect(() => {
    if (!coreReady || frontendExitPreparing || schedulerRunning) return;
    if (schedulerActiveDownloadIds.length === 0) return;
    const activeIds = new Set(downloads
      .filter(download => isActiveDownloadStatus(download.status))
      .map(download => download.id));
    const remainingIds = schedulerActiveDownloadIds.filter(id => activeIds.has(id));
    if (remainingIds.length === schedulerActiveDownloadIds.length) return;
    void useSettingsStore.getState().persistSchedulerTracking(remainingIds, false).catch(error => {
      console.error('Failed to clear inactive scheduler tracking:', error);
    });
  }, [
    coreReady,
    downloads,
    frontendExitPreparing,
    schedulerActiveDownloadIds,
    schedulerRunning
  ]);

  useEffect(() => {
    const initNotifications = async () => {
      if (!useSettingsStore.getState().showNotifications) return;
      try {
        const permissionGranted = await isPermissionGranted();
        if (!permissionGranted) {
          const permission = await requestPermission();
          if (permission !== 'granted') {
            addToast({
              message: t($ => $.app.notificationsDisabled),
              variant: 'warning',
              isActionable: true
            });
          }
        }
      } catch (error) {
        addToast({
          message: t($ => $.app.notificationsFailed, { detail: String(error) }),
          variant: 'error',
          isActionable: true
        });
      }
    };

    if (useSettingsStore.persist.hasHydrated()) {
      void initNotifications();
      return;
    }
    return useSettingsStore.persist.onFinishHydration(() => {
      void initNotifications();
    });
  }, [addToast, showNotifications]);

  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      if (!coreReady || useSettingsStore.getState().showKeychainModal || useDownloadStore.getState().pendingAddModalBusy) return;
      if (
        document.querySelector('.app-modal-backdrop, .app-modal, dialog[open], [role="dialog"][aria-modal="true"]')
        && !useDownloadStore.getState().isAddModalOpen
      ) {
        return;
      }
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement ||
        (e.target as HTMLElement).isContentEditable
      ) {
        return;
      }
      const text = e.clipboardData?.getData('text/plain');
      if (text && text.trim().length > 0) {
        const urls = extractValidDownloadUrls(text);
        if (urls.length > 0) {
          useDownloadStore.getState().openAddModalWithUrls(urls.join('\n'));
        }
      }
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [coreReady, showKeychainModal]);

  useEffect(() => {
    if (!coreReady || showKeychainModal || exitPreparing) return;

    const handleGlobalShortcuts = (e: KeyboardEvent) => {
      if (frontendExitPreparing) return;
      if (document.querySelector('.app-modal-backdrop, .app-modal, dialog[open], [role="dialog"][aria-modal="true"]')) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const isInput = activeEl && (
        activeEl.tagName === 'INPUT'
        || activeEl.tagName === 'TEXTAREA'
        || activeEl.tagName === 'SELECT'
        || activeEl.isContentEditable
      );
      if (isInput || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;

      if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        useDownloadStore.getState().toggleAddModal(true);
        return;
      }
      if (e.key === ',') {
        e.preventDefault();
        useSettingsStore.getState().setActiveView('settings');
        return;
      }
      if (e.key === 'b' || e.key === 'B') {
        e.preventDefault();
        handleSidebarToggle();
      }
    };

    window.addEventListener('keydown', handleGlobalShortcuts);
    return () => {
      window.removeEventListener('keydown', handleGlobalShortcuts);
    };
  }, [coreReady, exitPreparing, handleSidebarToggle, showKeychainModal]);

  useEffect(() => {
    if (!coreReady || showKeychainModal || exitPreparing) return;

    const handleDragOver = (e: DragEvent) => {
      if (frontendExitPreparing || document.querySelector('.app-modal-backdrop, .app-modal, dialog[open], [role="dialog"][aria-modal="true"]')) return;
      const types = e.dataTransfer?.types ? Array.from(e.dataTransfer.types) : [];
      if (types.includes('text/uri-list') || types.includes('text/plain')) {
        e.preventDefault();
      }
    };

    const handleDrop = (e: DragEvent) => {
      if (frontendExitPreparing || document.querySelector('.app-modal-backdrop, .app-modal, dialog[open], [role="dialog"][aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      const uriList = (e.dataTransfer?.getData('text/uri-list') || '')
        .split(/\r?\n/)
        .filter(line => line.trim().length > 0 && !line.trimStart().startsWith('#'))
        .join('\n');
      const plainText = e.dataTransfer?.getData('text/plain') || '';
      const combined = [uriList, plainText].filter(Boolean).join('\n');
      if (!combined.trim()) return;
      const urls = extractValidDownloadUrls(combined);
      if (urls.length > 0 && !useDownloadStore.getState().pendingAddModalBusy) {
        e.preventDefault();
        void enqueueAddInput(() => useDownloadStore.getState().openAddModalWithUrls(urls.join('\n')));
      }
    };

    let unlistenDragDrop: (() => void) | null = null;
    let active = true;
    const currentWindow = getCurrentWindow();
    if (typeof currentWindow.onDragDropEvent === 'function') {
      void currentWindow.onDragDropEvent(event => {
        if (event.payload.type !== 'drop' || frontendExitPreparing) return;
        if (
          (document.querySelector('.app-modal-backdrop') || document.querySelector('.app-modal'))
          && !useDownloadStore.getState().isAddModalOpen
        ) {
          return;
        }
        const descriptorPaths = event.payload.paths.filter(path => {
          const lower = path.toLowerCase();
          return lower.endsWith('.torrent') || lower.endsWith('.nzb');
        });
        if (descriptorPaths.length > 0 && !useDownloadStore.getState().pendingAddModalBusy) {
          void enqueueAddInput(() => useDownloadStore.getState().openAddModalWithUrls(descriptorPaths.join('\n')));
        }
      }).then(unlisten => {
        if (active) unlistenDragDrop = unlisten;
        else unlisten();
      }).catch(() => undefined);
    }

    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('drop', handleDrop);
    return () => {
      active = false;
      unlistenDragDrop?.();
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('drop', handleDrop);
    };
  }, [coreReady, enqueueAddInput, exitPreparing, showKeychainModal]);

  useEffect(() => {
    if (!coreReady || showKeychainModal || !autoAddClipboardLinks) return;

    let active = true;
    let wasForeground = false;
    let readInFlight = false;
    let lastClipboardKey: string | null = null;

    const isForeground = () =>
      document.visibilityState === 'visible' &&
      (typeof document.hasFocus !== 'function' || document.hasFocus());

    const readClipboardOnForeground = async () => {
      if (!active || readInFlight || !isForeground()) return;

      const storeBeforeRead = useDownloadStore.getState();
      const requestVersionBeforeRead = storeBeforeRead.pendingAddRequestVersion;
      readInFlight = true;
      try {
        const clipboardUrls = await readClipboardDownloadUrls();
        if (!active) return;

        const currentSettings = useSettingsStore.getState();
        const currentStore = useDownloadStore.getState();
        // A user action or extension handoff won while the native clipboard
        // read was pending. Let that newer Add-modal request win unchanged.
        // Also avoid interrupting an already-open Add Downloads review session
        // or another modal (e.g., when focus returns after an OS folder picker).
        if (
          !currentSettings.autoAddClipboardLinks ||
          currentSettings.showKeychainModal ||
          currentStore.pendingAddModalBusy ||
          currentStore.isAddModalOpen ||
          Boolean(document.querySelector('.app-modal-backdrop, .app-modal, dialog[open], [role="dialog"][aria-modal="true"]')) ||
          currentStore.pendingAddRequestVersion !== requestVersionBeforeRead
        ) {
          return;
        }

        const clipboardKey = [...clipboardUrls].sort().join('\n');
        if (clipboardKey === lastClipboardKey) return;
        lastClipboardKey = clipboardKey;
        if (clipboardUrls.length === 0) return;

        const existingUrls = new Set(extractValidDownloadUrls(currentStore.pendingAddUrls));
        const newUrls = clipboardUrls.filter(url => !existingUrls.has(url));
        if (newUrls.length > 0) {
          currentStore.openAddModalWithUrls(newUrls.join('\n'));
        }
      } catch (error) {
        // Clipboard permissions are optional and this feature is explicitly
        // opt-in, so a read failure should not interrupt normal app use.
        console.warn('Automatic clipboard capture failed:', error);
      } finally {
        readInFlight = false;
      }
    };

    const handleForegroundChange = () => {
      const foreground = isForeground();
      if (!foreground) {
        wasForeground = false;
        return;
      }
      if (!wasForeground) {
        wasForeground = true;
        void readClipboardOnForeground();
      }
    };

    window.addEventListener('focus', handleForegroundChange);
    window.addEventListener('blur', handleForegroundChange);
    document.addEventListener('visibilitychange', handleForegroundChange);
    handleForegroundChange();

    return () => {
      active = false;
      window.removeEventListener('focus', handleForegroundChange);
      window.removeEventListener('blur', handleForegroundChange);
      document.removeEventListener('visibilitychange', handleForegroundChange);
    };
  }, [autoAddClipboardLinks, coreReady, showKeychainModal]);

  return (
    <div data-window-active={isWindowActive ? 'true' : 'false'} data-window-maximized={isWindowMaximized ? 'true' : 'false'} className={`app-shell flex h-screen w-screen overflow-hidden text-text-primary ${
      isSidebarOnRight ? 'app-shell--sidebar-right' : 'app-shell--sidebar-left'
    } ${
      hasWindowChrome ? 'app-shell--window-chrome' : ''
    }`}
      style={{ '--window-control-reveal-offset': `${windowControlRevealOffset}px` } as CSSProperties}
    >
      {usesCustomWindowControls && (
        <WindowControls
          side={isSidebarOnRight ? 'right' : 'left'}
          controlStyle={windowControlStyle}
        />
      )}
      <div
        className={`app-sidebar-shell relative z-20 shrink-0 transition-[width,margin-inline-start,margin-inline-end,opacity] duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)] ${
          isSidebarOnRight ? 'app-sidebar-shell--right' : 'app-sidebar-shell--left'
        } ${
          isSidebarVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        aria-hidden={!isSidebarVisible}
        inert={!isSidebarVisible}
        style={{ 
          width: sidebarWidth,
          marginInlineStart: isSidebarVisible || isSidebarOnRight ? 0 : -sidebarWidth,
          marginInlineEnd: isSidebarVisible || !isSidebarOnRight ? 0 : -sidebarWidth
        }}
      >
        <div
          className="app-sidebar-panel h-full w-full"
          dir={isSidebarOnRight ? undefined : 'ltr'}
        >
          <Sidebar
            selectedFilter={filter}
            toggleButtonRef={sidebarToggleRef}
            onToggleSidebar={handleSidebarToggle}
            onSelectFilter={handleSidebarSelectFilter}
          />
        </div>
        <div
          className="sidebar-resize-handle"
          onPointerDown={startSidebarResize}
          title={t($ => $.actions.resizeSidebar)}
        />
      </div>

      <div
        className={`app-workspace relative z-0 flex-1 flex flex-col h-full overflow-hidden ${
          isSidebarOnRight ? 'app-workspace--sidebar-right' : 'app-workspace--sidebar-left'
        } ${
          !isSidebarVisible ? 'app-workspace--sidebar-collapsed' : ''
        } ${usesCustomWindowControls ? 'app-workspace--custom-window-controls' : ''}`}
      >
        {!isSidebarVisible && (
          <button
            type="button"
            ref={sidebarRevealRef}
            data-tauri-drag-region="false"
            onPointerDown={event => event.stopPropagation()}
            onMouseDown={event => event.stopPropagation()}
            onClick={handleSidebarToggle}
            className="app-icon-button app-sidebar-reveal-button h-7 w-7"
            title={t($ => $.actions.showSidebar)}
            aria-label={t($ => $.actions.showSidebar)}
          >
            <PanelLeft size={16} strokeWidth={2} />
          </button>
        )}
        <div className="flex-1 flex flex-col overflow-hidden relative">
          <Suspense fallback={<PageLoadingFallback />}>
            <div className={`${isPageTransitionActive ? 'app-page-transition' : ''} flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden`}>
              {activeView === 'downloads' && (
                <DownloadTable
                  filter={filter}
                  onSummaryChange={handleDownloadTableSummaryChange}
                />
              )}
              {activeView === 'settings' && <SettingsView onOpenDonate={handleOpenDonate} />}
              {activeView === 'scheduler' && <SchedulerView />}
              {activeView === 'speedLimiter' && <SpeedLimiterView />}
              {activeView === 'logs' && <LogsView />}
            </div>
          </Suspense>
        </div>
        
        {/* Status Bar */}
        <StatusBar downloadTableSummary={downloadTableSummary} />
      </div>
      
      {isAddModalOpen && <AddDownloadsModal />}

      <PropertiesWindowBridgeHost />
      {isDeleteModalOpen && (
        <Suspense fallback={null}>
          <DeleteConfirmationModal />
        </Suspense>
      )}
      {isDonateModalOpen && (
        <Suspense fallback={null}>
          <DonateModal isOpen={isDonateModalOpen} onClose={handleCloseDonate} />
        </Suspense>
      )}
      {isUpdateModalOpen && (
        <Suspense fallback={null}>
          <UpdateModal />
        </Suspense>
      )}
      {showKeychainModal && <KeychainPermissionModal consentVersion={keychainConsentVersion} />}

    </div>
  );
}

export default App;
