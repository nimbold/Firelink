import type { UnlistenFn } from '@tauri-apps/api/event';
import type { DownloadStatus } from '../bindings/DownloadStatus';
import type { DownloadStateEvent } from '../bindings/DownloadStateEvent';
import type { DownloadErrorKind } from '../bindings/DownloadErrorKind';
import {
  invokeCommand,
  listenEvent as listen,
  type PendingTrayAction,
  type TrayActionExecution
} from '../ipc';
import type { DownloadItem } from '../bindings/DownloadItem';
import type { DownloadProgressEvent } from '../bindings/DownloadProgressEvent';
import { categoryForDownload, isDownloadStatus, isTransferActiveStatus, isUsenetReference } from '../utils/downloads';
import { canPauseDownload, canStartDownload } from '../utils/downloadActions';
import { readClipboardDownloadUrls } from '../utils/clipboard';
import { formatBytesPerSec, formatSpeedLimitBadge, parseSpeedToBytesPerSec } from '../utils/speed';
import { useSettingsStore } from './useSettingsStore';
import { useUpdateStore } from './useUpdateStore';
import { useDownloadProgressStore } from './downloadProgressStore';
import i18n from '../i18n';

import {
  clearDownloadControlIntent,
  commitDownloadState,
  currentDownloadLifecycleGeneration,
  downloadControlIntentFor,
  flushDownloadPersistence,
  hasStaleTemporaryMediaEstimate,
  invalidateDownloadProgressCheckpoint,
  useDownloadStore
} from './useDownloadStore';

export { useDownloadProgressStore } from './downloadProgressStore';

let unlistenProgress: UnlistenFn | null = null;
let unlistenProgressInvalidated: UnlistenFn | null = null;
let unlistenAllocation: UnlistenFn | null = null;
let unlistenState: UnlistenFn | null = null;
let unlistenMoveProgress: UnlistenFn | null = null;
let unlistenTray: UnlistenFn | null = null;
let listenerSetup: Promise<void> | null = null;
let listenerConsumers = 0;
type TrayActionDrainResult = {
  pending: PendingTrayAction | null;
  error?: unknown;
};
let trayActionDrain: Promise<TrayActionDrainResult> | null = null;
let trayActionDrainRequested = false;
let trayLocaleListenerRegistered = false;
let trayWindowFocusListenerRegistered = false;
let startupTrayActionWindowOpen = true;
let startupTrayPauseAllSeen = false;
let trayActionRetryTimer: ReturnType<typeof setTimeout> | null = null;
const attemptedTrayActions = new Map<string, TrayActionExecution>();

const handleTrayVisibilityDrain = () => {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    void drainPendingTrayActions();
  }
};

const clearTrayActionRetryTimer = () => {
  if (trayActionRetryTimer !== null) {
    clearTimeout(trayActionRetryTimer);
    trayActionRetryTimer = null;
  }
};

export const resetTrayActionDrainStateForTests = (): void => {
  clearTrayActionRetryTimer();
  trayActionDrain = null;
  trayActionDrainRequested = false;
  startupTrayActionWindowOpen = true;
  startupTrayPauseAllSeen = false;
  attemptedTrayActions.clear();
};

let liveSyncTimer: ReturnType<typeof setInterval> | null = null;
let lastExtensionStatusJson = '';
let lastTrayMenuLabelsJson = '';

const sanitizeStatusRate = (value: number): number => (
  Number.isFinite(value) && value > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.round(value))
    : 0
);

const sanitizeStatusFraction = (value: unknown): number => (
  typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : 0
);

const buildExtensionDesktopStatus = () => {
  const { downloads } = useDownloadStore.getState();
  const { progressMap } = useDownloadProgressStore.getState();
  const { globalSpeedLimit } = useSettingsStore.getState();
  let activeCount = 0;
  let queuedCount = 0;
  let completedCount = 0;
  let totalDownloadSpeedBps = 0;
  let totalUploadSpeedBps = 0;
  const activeTransfers = [];
  for (const download of downloads) {
    if (isTransferActiveStatus(download.status)) {
      activeCount += 1;
      const live = progressMap[download.id];
      const downBps = sanitizeStatusRate(parseSpeedToBytesPerSec(live?.speed ?? download.speed));
      const upBps = sanitizeStatusRate(parseSpeedToBytesPerSec(live?.upload_speed));
      totalDownloadSpeedBps = sanitizeStatusRate(totalDownloadSpeedBps + downBps);
      totalUploadSpeedBps = sanitizeStatusRate(totalUploadSpeedBps + upBps);
      if (activeTransfers.length < 5) {
        activeTransfers.push({
          id: download.id,
          fileName: download.fileName,
          status: download.status,
          fraction: sanitizeStatusFraction(live?.fraction ?? download.fraction ?? 0),
          speed: live?.speed ?? download.speed ?? '',
          eta: live?.eta ?? download.eta ?? '',
        });
      }
    } else if (download.status === 'queued' || download.status === 'staged') {
      queuedCount += 1;
    } else if (download.status === 'completed') {
      completedCount += 1;
    }
  }
  return {
    activeCount,
    queuedCount,
    completedCount,
    totalDownloadSpeedBps,
    totalUploadSpeedBps,
    speedLimit: formatSpeedLimitBadge(globalSpeedLimit),
    activeTransfers,
  };
};

const syncTrayMenuLabels = (snapshot?: ReturnType<typeof buildExtensionDesktopStatus>, force = false) => {
  const current = snapshot ?? buildExtensionDesktopStatus();
  // On Linux, libappindicator ignores set_tooltip, so include live aggregate
  // speed in the disabled status menu item (which is mutated in place). On
  // macOS and Windows keep the menu status coarse-grained and put speed in the
  // tooltip so rapid speed fluctuations never churn native menus.
  const isLinux = typeof navigator !== 'undefined'
    && /linux/i.test(`${navigator.platform || ''} ${navigator.userAgent || ''}`);
  const status = current.activeCount > 0
    ? (isLinux
        ? i18n.t($ => $.trayMenu.statusActive, {
            count: current.activeCount,
            speed: formatBytesPerSec(current.totalDownloadSpeedBps),
          })
        : i18n.t($ => $.status.active, { count: current.activeCount }))
    : null;
  const tooltip = current.activeCount > 0
    ? i18n.t($ => $.trayMenu.statusActive, {
        count: current.activeCount,
        speed: formatBytesPerSec(current.totalDownloadSpeedBps),
      })
    : null;
  const toggleSpeedLimit = current.speedLimit
    ? i18n.t($ => $.trayMenu.disableSpeedLimit, { limit: current.speedLimit })
    : i18n.t($ => $.trayMenu.enableSpeedLimit);
  const payload = {
    show: i18n.t($ => $.trayMenu.show),
    pauseAll: i18n.t($ => $.trayMenu.pauseAll),
    resumeAll: i18n.t($ => $.trayMenu.resumeAll),
    quit: i18n.t($ => $.trayMenu.quit),
    status,
    tooltip,
    addFromClipboard: i18n.t($ => $.trayMenu.addFromClipboard),
    toggleSpeedLimit,
  };
  const serialized = JSON.stringify(payload);
  if (!force && serialized === lastTrayMenuLabelsJson) {
    return;
  }
  lastTrayMenuLabelsJson = serialized;
  void invokeCommand('set_tray_menu_labels', payload).catch((error) => {
    lastTrayMenuLabelsJson = '';
    console.error('Failed to update tray menu language:', error);
  });
};

const syncLiveExtensionAndTrayStatus = () => {
  const snapshot = buildExtensionDesktopStatus();
  const serialized = JSON.stringify(snapshot);
  if (serialized !== lastExtensionStatusJson) {
    lastExtensionStatusJson = serialized;
    void invokeCommand('update_extension_status_snapshot', { status: snapshot }).catch(() => undefined);
  }
  syncTrayMenuLabels(snapshot);
};

const handleLocaleChangedForTray = () => {
  syncTrayMenuLabels(undefined, true);
};

const hasActiveBlockingModal = (): boolean => (
  useDownloadStore.getState().deleteModalState.isOpen
  || useUpdateStore.getState().isModalOpen
);

const performPendingTrayAction = async (pending: PendingTrayAction): Promise<TrayActionExecution> => {
  if (pending.action === 'add-from-clipboard') {
    const initialStore = useDownloadStore.getState();
    const initialRequestVersion = initialStore.pendingAddRequestVersion;
    if (
      initialStore.isAddModalOpen
      || initialStore.pendingAddModalBusy
      || useSettingsStore.getState().showKeychainModal
      || hasActiveBlockingModal()
    ) {
      return { failedCount: 0, operationFailed: false, persistenceFailed: false };
    }
    const canStillOpenAddModal = () => {
      const latestStore = useDownloadStore.getState();
      return !latestStore.isAddModalOpen
        && !latestStore.pendingAddModalBusy
        && latestStore.pendingAddRequestVersion === initialRequestVersion
        && !useSettingsStore.getState().showKeychainModal
        && !hasActiveBlockingModal();
    };
    try {
      const urls = await readClipboardDownloadUrls();
      if (!canStillOpenAddModal()) {
        return { failedCount: 0, operationFailed: false, persistenceFailed: false };
      }
      if (urls.length > 0) {
        useDownloadStore.getState().openAddModalWithUrls(urls.join('\n'));
      } else {
        useDownloadStore.getState().toggleAddModal(true);
      }
      return { failedCount: 0, operationFailed: false, persistenceFailed: false };
    } catch {
      if (canStillOpenAddModal()) {
        useDownloadStore.getState().toggleAddModal(true);
      }
      return { failedCount: 0, operationFailed: false, persistenceFailed: false };
    }
  }
  if (pending.action === 'toggle-speed-limit') {
    try {
      await useSettingsStore.getState().toggleQuickSpeedLimit();
      syncLiveExtensionAndTrayStatus();
      return { failedCount: 0, operationFailed: false, persistenceFailed: false };
    } catch {
      return { failedCount: 0, operationFailed: true, persistenceFailed: false };
    }
  }
  const initial = useDownloadStore.getState();
  const targetIds = initial.downloads
    .filter(download => pending.action === 'pause-all'
      ? canPauseDownload(download.status)
    : download.status === 'queued' || canStartDownload(download.status))
    .map(download => download.id);

  let operationFailed = false;
  let acceptedIds = new Set<string>();
  if (pending.action === 'pause-all') {
    try {
      await initial.pauseAll();
    } catch {
      operationFailed = true;
    }
  } else {
    try {
      acceptedIds = new Set(await initial.startAllWithOutcomes());
    } catch {
      operationFailed = true;
    }
  }

  const latest = useDownloadStore.getState();
  const failedCount = targetIds.filter(id => {
    const download = latest.downloads.find(item => item.id === id);
    if (!download || download.status === 'completed') return false;
    return pending.action === 'pause-all'
      ? canPauseDownload(download.status)
      : !acceptedIds.has(id);
  }).length;
  syncLiveExtensionAndTrayStatus();
  return { failedCount, operationFailed, persistenceFailed: false };
};

const drainPendingTrayActions = (): Promise<TrayActionDrainResult> => {
  trayActionDrainRequested = true;
  clearTrayActionRetryTimer();
  if (!useDownloadStore.getState().isInitialized) {
    return Promise.resolve({ pending: null });
  }
  if (trayActionDrain) return trayActionDrain;

  const draining = (async (): Promise<TrayActionDrainResult> => {
    let error: unknown;
    do {
      trayActionDrainRequested = false;
      error = undefined;
      while (true) {
        try {
          const pending = await invokeCommand('take_pending_tray_action');
          if (!pending) break;

          if (startupTrayActionWindowOpen && pending.action === 'pause-all') {
            // Startup must not auto-resume persisted rows after a tray pause
            // was accepted, even when this background drain wins the race
            // with App's explicit post-hydration drain.
            startupTrayPauseAllSeen = true;
          }
          const claim = await invokeCommand('claim_pending_tray_action', { id: pending.id });
          let execution = claim.execution ?? attemptedTrayActions.get(pending.id);
          if (!execution && claim.shouldExecute) {
            execution = await performPendingTrayAction(pending);
            attemptedTrayActions.set(pending.id, execution);
            if (pending.action === 'pause-all' || pending.action === 'resume-all') {
              try {
                await flushDownloadPersistence();
              } catch {
                // The bulk action has already run. Record and consume it with a
                // persistence failure so a renderer reload cannot replay stale
                // intent and reverse a later manual control.
                execution = { ...execution, persistenceFailed: true };
                attemptedTrayActions.set(pending.id, execution);
                error ??= new Error('Tray action state could not be persisted');
              }
            }
          } else if (!execution) {
            // A prior renderer claimed the action but disappeared before
            // recording its result. Its side effects are unknown, so report an
            // uncertain attempt and consume it rather than applying it twice.
            execution = {
              failedCount: 0,
              operationFailed: true,
              persistenceFailed: false
            };
          }

          // Claim ownership and the completed result live in the native queue.
          // If ACK delivery is lost, a reloaded renderer reads this result and
          // acknowledges it without re-running the bulk action.
          if (!claim.execution) {
            await invokeCommand('record_tray_action_result', {
              id: pending.id,
              ...execution
            });
          }
          await invokeCommand('acknowledge_tray_action', {
            id: pending.id,
            ...execution
          });
          attemptedTrayActions.delete(pending.id);
        } catch (cause) {
          error = cause;
          console.error('Failed to handle a queued tray action:', cause);
          // Re-check once after a brief backoff on any transient IPC failure
          // so a single glitch never leaves a claimed tray action wedged at the
          // front of PendingTrayActionQueue waiting for a second click.
          if (trayActionRetryTimer === null) {
            trayActionDrainRequested = false;
            trayActionRetryTimer = setTimeout(() => {
              trayActionRetryTimer = null;
              if (useDownloadStore.getState().isInitialized && !trayActionDrain) {
                void drainPendingTrayActions();
              }
            }, 500);
          }
          break;
        }
      }
    } while (trayActionDrainRequested && useDownloadStore.getState().isInitialized);

    let pending: PendingTrayAction | null = null;
    try {
      pending = await invokeCommand('take_pending_tray_action');
    } catch (cause) {
      error ??= cause;
    }
    return { pending, ...(error === undefined ? {} : { error }) };
  })();

  const tracked: Promise<TrayActionDrainResult> = draining
    .catch((error) => {
      console.error('Failed to read a queued tray action:', error);
      return { pending: null, error };
    })
    .finally(() => {
      if (trayActionDrain === tracked) {
        trayActionDrain = null;
        // An availability event can race the last empty read. Honor that
        // wakeup after clearing the single-flight promise.
        if (trayActionDrainRequested && useDownloadStore.getState().isInitialized) {
          void drainPendingTrayActions();
        }
      }
    });
  trayActionDrain = tracked;
  return tracked;
};

export const drainPendingTrayActionsAfterHydration = async (): Promise<{
  pending: PendingTrayAction | null;
  startupPauseAllSeen: boolean;
  startupActionStateUnknown: boolean;
}> => {
  if (!useDownloadStore.getState().isInitialized) {
    throw new Error('Download state must be hydrated before handling tray actions');
  }
  const result = await drainPendingTrayActions();
  const startupPauseWasSeen = startupTrayPauseAllSeen;
  const startupActionStateUnknown = result.error !== undefined;
  startupTrayPauseAllSeen = false;
  startupTrayActionWindowOpen = false;
  return {
    pending: result.pending,
    startupPauseAllSeen: startupPauseWasSeen,
    startupActionStateUnknown
  };
};

export const flushPendingTrayActionsForExit = async (): Promise<void> => {
  while (!useDownloadStore.getState().isInitialized) {
    await new Promise<void>(resolve => {
      let settled = false;
      const finish = (unsubscribe?: () => void) => {
        if (settled) return;
        settled = true;
        unsubscribe?.();
        resolve();
      };
      const unsubscribe = useDownloadStore.subscribe(
        state => state.isInitialized,
        (isInitialized) => {
          if (isInitialized) finish(unsubscribe);
        }
      );
      if (useDownloadStore.getState().isInitialized) {
        finish(unsubscribe);
      }
    });
  }
  while (true) {
    const result = await drainPendingTrayActions();
    if (result.error) throw result.error;

    // Native tray admission is closed before app-exit-requested is emitted.
    // Join any follow-up drain that raced the previous drain's final empty
    // read, then make a final peek to prove the retained queue is empty.
    const activeDrain = trayActionDrain;
    if (activeDrain) {
      const followup = await activeDrain;
      if (followup.error) throw followup.error;
      if (followup.pending) continue;
      continue;
    }
    if (trayActionDrainRequested) continue;

    const pending = await invokeCommand('take_pending_tray_action');
    if (!pending && !trayActionDrain && !trayActionDrainRequested) return;
  }
};

useDownloadStore.subscribe(
  state => state.isInitialized,
  (isInitialized, previousIsInitialized) => {
    if (isInitialized && !previousIsInitialized) {
      void drainPendingTrayActions();
    }
  }
);

type ProgressFields = {
  fraction?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  totalIsEstimate?: boolean;
};

const finiteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isDownloadErrorKind = (value: unknown): value is DownloadErrorKind =>
  value === 'nameResolution' || value === 'destinationAccess';

const isLifecycleGeneration = (value: unknown): value is string =>
  typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);

type SanitizedDownloadStateEvent = Omit<DownloadStateEvent, 'status'> & {
  status: DownloadStatus;
};

const sanitizeStatePayload = (value: unknown): SanitizedDownloadStateEvent | null => {
  if (!isRecord(value) || typeof value.id !== 'string' || !isDownloadStatus(value.status)) {
    return null;
  }

  const lifecycleGeneration = isLifecycleGeneration(value.lifecycleGeneration)
    ? value.lifecycleGeneration
    : undefined;
  const controlEpoch = isLifecycleGeneration(value.controlEpoch)
    ? value.controlEpoch
    : undefined;
  const ownerRevision = isLifecycleGeneration(value.ownerRevision)
    ? value.ownerRevision
    : undefined;
  const gid = typeof value.gid === 'string' && value.gid.trim().length > 0
    ? value.gid
    : undefined;

  return {
    id: value.id,
    status: value.status,
    error: typeof value.error === 'string' ? value.error : null,
    ...(isDownloadErrorKind(value.errorKind) ? { errorKind: value.errorKind } : {}),
    ...(typeof value.resolverFallback === 'boolean'
      ? { resolverFallback: value.resolverFallback }
      : {}),
    ...(typeof value.fileName === 'string' ? { fileName: value.fileName } : {}),
    ...(typeof value.destination === 'string' ? { destination: value.destination } : {}),
    ...(finiteNonNegative(value.torrentSeedRemaining)
      ? { torrentSeedRemaining: value.torrentSeedRemaining }
      : {}),
    ...(value.progress !== undefined ? { progress: value.progress as DownloadStateEvent['progress'] } : {}),
    ...(lifecycleGeneration !== undefined ? { lifecycleGeneration } : {}),
    ...(controlEpoch !== undefined ? { controlEpoch } : {}),
    ...(ownerRevision !== undefined ? { ownerRevision } : {}),
    ...(gid !== undefined ? { gid } : {})
  };
};

const sanitizeProgressPayload = (
  value: unknown,
): DownloadProgressEvent | null => {
  if (!isRecord(value)
    || typeof value.id !== 'string'
    || typeof value.speed !== 'string'
    || typeof value.eta !== 'string'
    || (value.size !== undefined && value.size !== null && typeof value.size !== 'string')
    || typeof value.size_is_final !== 'boolean') {
    return null;
  }
  const payload = { ...value, size: value.size ?? null } as unknown as DownloadProgressEvent;
  if (typeof payload.fraction !== 'number'
    || !Number.isFinite(payload.fraction)
    || payload.fraction < 0
    || payload.fraction > 1) {
    return null;
  }

  const sanitized = { ...payload };
  const numericFields: Array<keyof DownloadProgressEvent> = [
    'downloaded_bytes',
    'total_bytes',
    'active_connections',
    'requested_connections',
    'effective_connections',
    'uploaded_bytes',
    'num_seeders',
    'torrent_seeded_seconds',
  ];
  for (const field of numericFields) {
    if (sanitized[field] !== undefined && !finiteNonNegative(sanitized[field])) {
      delete sanitized[field];
    }
  }
  if (sanitized.total_is_estimate !== undefined
    && typeof sanitized.total_is_estimate !== 'boolean') {
    delete sanitized.total_is_estimate;
  }
  if (sanitized.upload_speed !== undefined && typeof sanitized.upload_speed !== 'string') {
    delete sanitized.upload_speed;
  }
  if (sanitized.progress_checkpoint_epoch !== undefined
    && !isLifecycleGeneration(sanitized.progress_checkpoint_epoch)) {
    delete sanitized.progress_checkpoint_epoch;
  }
  if (sanitized.lifecycle_generation !== undefined
    && !isLifecycleGeneration(sanitized.lifecycle_generation)) {
    delete sanitized.lifecycle_generation;
  }
  if (sanitized.control_epoch !== undefined
    && !isLifecycleGeneration(sanitized.control_epoch)) {
    delete sanitized.control_epoch;
  }
  if (sanitized.owner_revision !== undefined
    && !isLifecycleGeneration(sanitized.owner_revision)) {
    delete sanitized.owner_revision;
  }
  if (sanitized.gid !== undefined
    && (typeof sanitized.gid !== 'string' || sanitized.gid.trim().length === 0)) {
    delete sanitized.gid;
  }
  return sanitized;
};

const progressFields = (source: unknown): ProgressFields => {
  if (!source || typeof source !== 'object') return {};
  const value = source as Record<string, unknown>;
  const downloadedBytes = value.downloadedBytes ?? value.downloaded_bytes;
  const totalBytes = value.totalBytes ?? value.total_bytes;
  const totalIsEstimate = value.totalIsEstimate ?? value.total_is_estimate;
  return {
    ...(finiteNonNegative(value.fraction) ? { fraction: value.fraction } : {}),
    ...(finiteNonNegative(downloadedBytes) ? { downloadedBytes } : {}),
    ...(finiteNonNegative(totalBytes) ? { totalBytes } : {}),
    ...(typeof totalIsEstimate === 'boolean' ? { totalIsEstimate } : {})
  };
};

const mergeTerminalProgress = (
  current: DownloadItem,
  status: DownloadStatus,
  nativeSnapshot: unknown,
  retainedSnapshot: unknown,
  liveSnapshot: unknown
): ProgressFields => {
  const ordered = [nativeSnapshot, retainedSnapshot, liveSnapshot]
    .map(progressFields);
  const row = progressFields({
    fraction: current.fraction,
    downloadedBytes: current.downloadedBytes,
    totalBytes: current.totalBytes,
    totalIsEstimate: current.totalIsEstimate
  });
  const all = [...ordered, row];
  const downloadedCandidates = all
    .map(snapshot => snapshot.downloadedBytes)
    .filter((value): value is number => finiteNonNegative(value));
  const downloadedBytes = downloadedCandidates.length > 0
    ? Math.max(...downloadedCandidates)
    : undefined;

  const exactTotals = all
    .filter(snapshot => snapshot.totalIsEstimate === false && finiteNonNegative(snapshot.totalBytes))
    .map(snapshot => snapshot.totalBytes!);
  const anyTotals = all
    .map(snapshot => snapshot.totalBytes)
    .filter((value): value is number => finiteNonNegative(value));
  const totalBytes = exactTotals[0] ?? anyTotals[0];
  const fractions = all
    .map(snapshot => snapshot.fraction)
    .filter((value): value is number => finiteNonNegative(value));
  const resolvedIsEstimate = exactTotals.length > 0
    ? false
    : ordered.find(snapshot => snapshot.totalIsEstimate !== undefined)?.totalIsEstimate;
  if (
    resolvedIsEstimate !== true
    && !(current.status === 'processing' && status !== 'completed')
    && downloadedBytes !== undefined
    && totalBytes !== undefined
    && totalBytes > 0
  ) {
    fractions.push(Math.min(downloadedBytes, totalBytes) / totalBytes);
  }
  if (status === 'completed') fractions.push(1);
  const fraction = fractions.length > 0
    ? Math.min(1, Math.max(0, Math.max(...fractions)))
    : undefined;
  return {
    ...(fraction !== undefined ? { fraction } : {}),
    ...(downloadedBytes !== undefined ? { downloadedBytes } : {}),
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    ...(exactTotals.length > 0
      ? { totalIsEstimate: false }
      : ordered.find(snapshot => snapshot.totalIsEstimate !== undefined)?.totalIsEstimate !== undefined
        ? { totalIsEstimate: ordered.find(snapshot => snapshot.totalIsEstimate !== undefined)!.totalIsEstimate }
        : {})
  };
};

const disposeDownloadListeners = () => {
  clearTrayActionRetryTimer();
  unlistenProgress?.();
  unlistenProgress = null;
  unlistenProgressInvalidated?.();
  unlistenProgressInvalidated = null;
  unlistenAllocation?.();
  unlistenAllocation = null;
  unlistenState?.();
  unlistenState = null;
  unlistenMoveProgress?.();
  unlistenMoveProgress = null;
  unlistenTray?.();
  unlistenTray = null;
  if (trayLocaleListenerRegistered) {
    i18n.off('languageChanged', handleLocaleChangedForTray);
    trayLocaleListenerRegistered = false;
  }
  if (typeof window !== 'undefined' && trayWindowFocusListenerRegistered) {
    window.removeEventListener('focus', handleTrayVisibilityDrain);
    document.removeEventListener('visibilitychange', handleTrayVisibilityDrain);
    trayWindowFocusListenerRegistered = false;
  }
  if (liveSyncTimer !== null) {
    clearInterval(liveSyncTimer);
    liveSyncTimer = null;
  }
  lastExtensionStatusJson = '';
  listenerSetup = null;
};

const startDownloadListeners = async () => {
  const registrations = await Promise.allSettled([
    listen('download-progress', (event) => {
      const payload = sanitizeProgressPayload(event.payload);
      if (!payload) return;
      const mainStore = useDownloadStore.getState();
      const current = mainStore.downloads.find(d => d.id === payload.id);
      if (!current) {
        // A removed row can still have one queued sidecar event in flight.
        // Do not let that event recreate an orphaned progress entry.
        useDownloadProgressStore.getState().resetDownloadProgress(payload.id);
        return;
      }
      // A sidecar can flush one last progress chunk after a pause, failure,
      // completion, or lifecycle reset. Do not let that stale chunk repopulate
      // the live progress map or overwrite a later lifecycle's first frame.
      if (!['downloading', 'processing', 'verifying', 'seeding'].includes(current.status)) {
        useDownloadProgressStore.getState().clearDownloadProgress(payload.id);
        return;
      }
      if (current.isMedia === true || isUsenetReference(current.url)) {
        const currentGeneration = currentDownloadLifecycleGeneration(payload.id);
        const currentCheckpointEpoch = isLifecycleGeneration(current.progressCheckpointEpoch)
          ? current.progressCheckpointEpoch
          : '0';
        // Current native media producers always attach both fences. A frame
        // without them cannot prove that it belongs to this transfer attempt.
        // Ignore stale frames without clearing the newer lifecycle's display.
        if (payload.lifecycle_generation === undefined
          || payload.progress_checkpoint_epoch === undefined
          || payload.lifecycle_generation !== currentGeneration
          || BigInt(payload.progress_checkpoint_epoch) < BigInt(currentCheckpointEpoch)) {
          return;
        }
      } else {
        const owner = useDownloadProgressStore.getState().aria2ProgressOwnerMap[payload.id];
        const expectedLifecycleGeneration = useDownloadProgressStore.getState()
          .aria2LifecycleGenerationMap[payload.id];
        if (!owner
          || payload.gid === undefined
          || payload.control_epoch === undefined
          || payload.owner_revision === undefined
          || payload.lifecycle_generation === undefined
          || payload.gid !== owner.gid
          || payload.control_epoch !== owner.controlEpoch
          || payload.owner_revision !== owner.ownerRevision
          || payload.lifecycle_generation !== owner.lifecycleGeneration
          || (expectedLifecycleGeneration !== undefined
            && payload.lifecycle_generation !== expectedLifecycleGeneration)) {
          return;
        }
      }
      const sanitizedPayload = payload;
      const speedNormalized = sanitizedPayload.speed.trim().toLowerCase();
      const isInitialEmptyPoll =
        (
          (sanitizedPayload.total_bytes === null || sanitizedPayload.total_bytes === undefined)
          || speedNormalized === '0 b/s'
          || speedNormalized === ''
          || speedNormalized === '-'
          || speedNormalized === 'unknown'
          || speedNormalized === 'unknown b/s'
          || speedNormalized === 'n/a'
        )
        && (sanitizedPayload.downloaded_bytes ?? 0) === 0
        && sanitizedPayload.fraction === 0
        && ((current.fraction ?? 0) > 0 || (current.downloadedBytes ?? 0) > 0);
      if (!isInitialEmptyPoll) {
        useDownloadProgressStore.getState().updateDownloadProgress(payload.id, sanitizedPayload);
      }
      const shouldUpdateSize = Boolean(sanitizedPayload.size && (!current.isMedia || sanitizedPayload.size_is_final));
      const updates: Partial<DownloadItem> = {};
      if (current.status === 'downloading' || current.status === 'processing' || current.status === 'verifying' || current.status === 'seeding') {
        if (!isInitialEmptyPoll && current.status !== 'verifying') {
          updates.fraction = sanitizedPayload.fraction;
        }
        updates.speed = current.status === 'seeding'
          ? sanitizedPayload.upload_speed ?? '-'
          : sanitizedPayload.speed;
        updates.eta = current.status === 'seeding' ? '-' : sanitizedPayload.eta;
      }
      if (shouldUpdateSize && current.size !== sanitizedPayload.size) {
        updates.size = sanitizedPayload.size!;
      }
      if (!isInitialEmptyPoll
        && current.status !== 'verifying'
        && sanitizedPayload.downloaded_bytes !== null
        && sanitizedPayload.downloaded_bytes !== undefined) {
        updates.downloadedBytes = sanitizedPayload.downloaded_bytes;
      }
      if (sanitizedPayload.total_bytes !== null && sanitizedPayload.total_bytes !== undefined) {
        updates.totalBytes = sanitizedPayload.total_bytes;
      }
      if (sanitizedPayload.total_is_estimate !== null && sanitizedPayload.total_is_estimate !== undefined) {
        updates.totalIsEstimate = sanitizedPayload.total_is_estimate;
      }
      if ((current.isMedia === true || isUsenetReference(current.url))
        && sanitizedPayload.lifecycle_generation === currentDownloadLifecycleGeneration(payload.id)
        && isLifecycleGeneration(sanitizedPayload.progress_checkpoint_epoch)
        && BigInt(sanitizedPayload.progress_checkpoint_epoch)
          > BigInt(isLifecycleGeneration(current.progressCheckpointEpoch) ? current.progressCheckpointEpoch : '0')) {
        updates.progressCheckpointEpoch = sanitizedPayload.progress_checkpoint_epoch;
      }
      if (current.isTorrent) {
        if (sanitizedPayload.uploaded_bytes !== null
            && sanitizedPayload.uploaded_bytes !== undefined
            && Number.isSafeInteger(sanitizedPayload.uploaded_bytes)
            && sanitizedPayload.uploaded_bytes >= 0) {
          updates.torrentUploadedBytes = sanitizedPayload.uploaded_bytes;
        }
        if (sanitizedPayload.torrent_seeded_seconds !== null
            && sanitizedPayload.torrent_seeded_seconds !== undefined
            && Number.isSafeInteger(sanitizedPayload.torrent_seeded_seconds)
            && sanitizedPayload.torrent_seeded_seconds >= 0) {
          updates.torrentSeededSeconds = sanitizedPayload.torrent_seeded_seconds;
        }
      }
      const observedDownloadedBytes = Math.max(
        current.downloadedBytes ?? 0,
        sanitizedPayload.downloaded_bytes ?? 0
      );
      // Older lifecycles may have persisted yt-dlp's temporary fragmented
      // estimate (often 1 KiB). Once actual bytes exceed it and the current
      // progress frame has no reliable total, discard that stale denominator
      // so it cannot survive a pause, queue transition, or app restart.
      if (sanitizedPayload.total_bytes == null && hasStaleTemporaryMediaEstimate({
        isMedia: current.isMedia,
        downloadedBytes: observedDownloadedBytes,
        totalBytes: current.totalBytes,
        totalIsEstimate: current.totalIsEstimate,
        size: current.size
      })) {
        updates.size = undefined;
        updates.totalBytes = undefined;
        updates.totalIsEstimate = undefined;
      }
      if (Object.keys(updates).length > 0) {
        mainStore.updateDownload(payload.id, updates);
      }
    }),
    listen('download-progress-invalidated', (event) => {
      const payload = event.payload;
      if (!isRecord(payload)
        || typeof payload.id !== 'string'
        || !isLifecycleGeneration(payload.lifecycleGeneration)
        || !isLifecycleGeneration(payload.progressCheckpointEpoch)) {
        return;
      }
      const current = useDownloadStore.getState().downloads.find(download => download.id === payload.id);
      const currentGeneration = currentDownloadLifecycleGeneration(payload.id);
      const currentCheckpointEpoch = isLifecycleGeneration(current?.progressCheckpointEpoch)
        ? current.progressCheckpointEpoch
        : '0';
      const isPriorPauseLifecycle = (current?.status === 'paused'
        || downloadControlIntentFor(payload.id) === 'pause')
        && currentGeneration !== '0'
        && payload.lifecycleGeneration === (BigInt(currentGeneration) - 1n).toString();
      if (!current
        || current.isMedia !== true
        || current.status === 'completed'
        || BigInt(payload.progressCheckpointEpoch) < BigInt(currentCheckpointEpoch)
        || (payload.lifecycleGeneration !== currentGeneration && !isPriorPauseLifecycle)) return;

      // A pause advances the renderer control epoch before native cancellation,
      // while the media worker remains registered to its old generation. Its
      // invalidation can arrive before the pause IPC returns, so accept the
      // exact prior generation while that pause is pending and after it has
      // completed. Any later lifecycle still rejects the delayed event.
      // Native cleanup durably clears the checkpoint before deleting an exact
      // yt-dlp resume asset. Clear local snapshots too so a retry cannot
      // resurrect progress for bytes that no longer exist.
      invalidateDownloadProgressCheckpoint(payload.id);
      useDownloadProgressStore.getState().resetDownloadProgress(payload.id);
      useDownloadStore.getState().updateDownload(payload.id, {
        progressCheckpointEpoch: payload.progressCheckpointEpoch,
        fraction: undefined,
        downloadedBytes: undefined,
        totalBytes: undefined,
        totalIsEstimate: undefined,
        ...(current.totalIsEstimate === true ? { size: undefined } : {})
      });
    }),
    listen('download-allocation', (event) => {
      const payload = event.payload;
      if (!isRecord(payload)
        || typeof payload.id !== 'string'
        || typeof payload.pending !== 'boolean'
        || !isLifecycleGeneration(payload.lifecycleGeneration)) {
        return;
      }
      const mainStore = useDownloadStore.getState();
      const current = mainStore.downloads.find(download => download.id === payload.id);
      if (!current) {
        // Keep a validated native marker until persisted startup state or a
        // just-admitted row is projected. Dropping it here makes allocation
        // invisible when the event wins the hydration race.
        mainStore.setAllocationPending(
          payload.id,
          payload.pending,
          payload.lifecycleGeneration
        );
        return;
      }
      // Allocation events are native lifecycle markers. A late marker from an
      // older GID/queue lifecycle must never hide the current lifecycle's
      // phase or clear its pending state.
      if (payload.lifecycleGeneration !== currentDownloadLifecycleGeneration(payload.id)) {
        return;
      }
      mainStore.setAllocationPending(
        payload.id,
        payload.pending,
        payload.lifecycleGeneration
      );
    }),
    listen('download-state', async (event) => {
      const payload = sanitizeStatePayload(event.payload);
      if (!payload) return;
      const mainStore = useDownloadStore.getState();
      const current = mainStore.downloads.find(d => d.id === payload.id);
      if (!current) {
        useDownloadProgressStore.getState().resetDownloadProgress(payload.id);
        return;
      }
      const status = payload.status;
      // A move terminal event carries its authoritative destination. Older
      // lifecycle events do not, so they must not overwrite an active move or
      // clear its progress while the native relocation still owns the row.
      if (current.status === 'moving' && status !== 'moving' && payload.destination == null) {
        return;
      }
      // resume_download queues the row before the backend can emit its new
      // active state. Paused events already emitted by the old lifecycle may
      // arrive in that gap, and more than one can be queued before the new
      // lifecycle reports its state. Do not let any of them overwrite the
      // queued transition; otherwise a duplicate stale event can leave the
      // row visibly paused and make dispatch reject it before IPC.
      if (status === 'paused' &&
          current.status === 'queued' &&
          downloadControlIntentFor(payload.id) === 'resume' &&
          !payload.error) {
        // Keep the resume intent until an active or terminal event proves
        // that the new lifecycle has taken over. An explicit pause replaces
        // this intent in pauseDownload, so a genuine user pause is still
        // applied while the transition is in flight.
        return;
      }
      // Prevent stale lifecycle events from moving a paused row back into an
      // active state. A pause request can finish before one already-emitted
      // worker event reaches the frontend. Resume paths set the row to queued
      // before asking the backend to resume, so an active event arriving while
      // the row is still paused cannot represent a new lifecycle.
      if ((current.status === 'completed' || current.status === 'failed') &&
          status !== current.status && status !== 'moving') {
        return;
      }
      if (current.status === 'paused' &&
          status !== 'paused' &&
          status !== 'completed' &&
          status !== 'failed' &&
          status !== 'moving') {
        return;
      }
      if (current.status === 'seeding' &&
          status !== 'seeding' &&
          status !== 'waitingToSeed' &&
          status !== 'verifying' &&
          status !== 'paused' &&
          status !== 'completed' &&
          status !== 'failed' &&
          status !== 'moving') {
        return;
      }

      const progressState = useDownloadProgressStore.getState();
      if (current.isMedia === true || isUsenetReference(current.url)) {
        const mediaLifecycleStatuses = [
          'queued', 'downloading', 'processing', 'retrying', 'completed', 'failed', 'paused'
        ];
        if (mediaLifecycleStatuses.includes(status)) {
          const lifecycleGeneration = payload.lifecycleGeneration;
          if (lifecycleGeneration === undefined) return;

          const currentGeneration = currentDownloadLifecycleGeneration(payload.id);
          if (lifecycleGeneration !== currentGeneration) {
            const pauseTransitionPending = current.status === 'paused'
              || downloadControlIntentFor(payload.id) === 'pause';
            const isPriorPauseLifecycle = currentGeneration !== '0'
              && lifecycleGeneration === (BigInt(currentGeneration) - 1n).toString()
              && pauseTransitionPending
              && (status === 'paused' || status === 'completed' || status === 'failed');
            if (!isPriorPauseLifecycle) return;
          }
        }
        if (payload.lifecycleGeneration !== undefined
          && !progressState.setAria2LifecycleGeneration(
            payload.id,
            payload.lifecycleGeneration,
          )) {
          return;
        }
      } else {
        if (payload.lifecycleGeneration !== undefined) {
          const currentGeneration = currentDownloadLifecycleGeneration(payload.id);
          if (BigInt(payload.lifecycleGeneration) < BigInt(currentGeneration)) {
            const pauseTransitionPending = current.status === 'paused'
              || downloadControlIntentFor(payload.id) === 'pause';
            const isPriorPauseLifecycle = currentGeneration !== '0'
              && payload.lifecycleGeneration === (BigInt(currentGeneration) - 1n).toString()
              && pauseTransitionPending
              && (status === 'paused' || status === 'completed' || status === 'failed');
            if (!isPriorPauseLifecycle) return;
          }
          if (!progressState.setAria2LifecycleGeneration(
            payload.id,
            payload.lifecycleGeneration,
          )) {
            return;
          }
        }
        const owner = payload.gid !== undefined
          && payload.lifecycleGeneration !== undefined
          && payload.controlEpoch !== undefined
          && payload.ownerRevision !== undefined
          ? {
              gid: payload.gid,
              lifecycleGeneration: payload.lifecycleGeneration,
              controlEpoch: payload.controlEpoch,
              ownerRevision: payload.ownerRevision
            }
          : null;
        if (['downloading', 'processing', 'verifying', 'seeding'].includes(status) && !owner) {
          return;
        }
        if (owner) {
          if (!progressState.acceptAria2ProgressOwner(payload.id, owner)) {
            return;
          }
        } else {
          const currentOwner = progressState.aria2ProgressOwnerMap[payload.id];
          const ownerWatermark = progressState.aria2ProgressOwnerWatermarkMap[payload.id];
          const isRetryingPause = status === 'paused'
            && current.status === 'retrying'
            && payload.lifecycleGeneration !== undefined
            && (ownerWatermark === undefined
              || payload.lifecycleGeneration === ownerWatermark.lifecycleGeneration);
          if (!isRetryingPause
            && (status === 'paused' || status === 'retrying')
            && (currentOwner !== undefined
              || (ownerWatermark !== undefined
                && (payload.lifecycleGeneration === undefined
                  || payload.lifecycleGeneration === ownerWatermark.lifecycleGeneration)))) {
            return;
          }
          progressState.clearAria2ProgressOwner(payload.id);
        }
      }
      if (status !== 'moving') {
        useDownloadProgressStore.getState().clearMoveProgress(payload.id);
      }
      if (status === 'downloading' || status === 'processing' || status === 'moving' ||
          status === 'verifying' || status === 'seeding' || status === 'waitingToSeed' ||
          status === 'completed' || status === 'failed') {
        clearDownloadControlIntent(payload.id, 'resume');
      }
      if (status === 'paused') {
        clearDownloadControlIntent(payload.id, 'pause');
        if (payload.error) clearDownloadControlIntent(payload.id, 'resume');
      }
      const liveProgress = progressState.progressMap[payload.id];
      const retainedProgress = progressState.retainedProgressMap[payload.id];
      const isTerminalOrPaused = ['completed', 'failed', 'paused', 'retrying', 'waitingToSeed'].includes(status);
      const terminalProgress = isTerminalOrPaused
        ? mergeTerminalProgress(
            current,
            status,
            payload.progress,
            retainedProgress,
            liveProgress
          )
        : undefined;
      if (status === 'queued') {
        // A queued event can represent either a genuinely new admission or a
        // same-GID resume of a paused Aria2 transfer. Lifecycle-changing
        // callers reset the retained snapshot before admission; this event
        // only ends the old live frame so a same-GID resume keeps its bytes.
        useDownloadProgressStore.getState().clearDownloadProgress(payload.id);
      } else if (['retrying', 'completed', 'failed', 'paused', 'waitingToSeed'].includes(status)) {
        useDownloadProgressStore.getState().clearDownloadProgress(payload.id);
      }
      const moveRestoreStatus = status === 'moving'
        ? current.status === 'paused' || current.status === 'completed' || current.status === 'failed'
          ? current.status
          : current.torrentMoveRestoreStatus
        : undefined;
      const updates: Partial<DownloadItem> = {
        status,
        torrentMoveRestoreStatus: moveRestoreStatus,
        ...(terminalProgress ? {
          ...(terminalProgress.fraction !== undefined
            ? { fraction: terminalProgress.fraction }
            : {}),
          ...(terminalProgress.downloadedBytes !== undefined
            ? { downloadedBytes: terminalProgress.downloadedBytes }
            : {}),
          ...(terminalProgress.totalBytes !== undefined
            ? { totalBytes: terminalProgress.totalBytes }
            : {}),
          ...(terminalProgress.totalIsEstimate !== undefined
            ? { totalIsEstimate: terminalProgress.totalIsEstimate }
            : {})
        } : {}),
        ...(payload.error ? {
          lastError: payload.error,
          lastErrorKind: payload.errorKind,
          lastResolverFallback: payload.resolverFallback,
        } : {}),
        ...((status === 'downloading' || status === 'verifying' || status === 'retrying')
          ? { lastTry: new Date().toISOString() }
          : {})
      };
      if (payload.torrentSeedRemaining != null) {
        updates.torrentSeedRemaining = payload.torrentSeedRemaining;
      } else if (status === 'completed' || status === 'failed') {
        updates.torrentSeedRemaining = undefined;
      }
      if (!payload.error && status !== 'failed' && status !== 'retrying') {
        updates.lastError = undefined;
        updates.lastErrorKind = undefined;
        updates.lastResolverFallback = undefined;
      }
      if (payload.fileName && payload.fileName !== current.fileName) {
        updates.fileName = payload.fileName;
        updates.category = categoryForDownload(
          payload.fileName,
          current.isTorrent === true,
          current.category,
          useSettingsStore.getState().downloadCategories
        );
        updates.replaceExistingFingerprint = undefined;
      }
      if (payload.destination && payload.destination !== current.destination) {
        updates.destination = payload.destination;
        updates.replaceExistingFingerprint = undefined;
      }
      if (status !== 'downloading' && status !== 'verifying') {
        updates.speed = '-';
        updates.eta = '-';
      }
      const verificationRestoreStatus = current.torrentVerifyRestoreStatus;
      const verificationNeedsAcknowledgement = current.torrentVerifyOnly === true &&
        typeof verificationRestoreStatus === 'string' &&
        ['ready', 'staged', 'paused', 'completed', 'failed'].includes(status);
      mainStore.updateDownload(payload.id, updates);

      if (status === 'queued') {
        useDownloadStore.setState(state => state.pendingOrder.includes(payload.id)
          ? {}
          : { pendingOrder: [...state.pendingOrder, payload.id] });
      } else {
        useDownloadStore.setState(state => ({
          pendingOrder: state.pendingOrder.filter(id => id !== payload.id)
        }));
      }

      if (status === 'queued' || status === 'downloading' || status === 'processing' || status === 'verifying' || status === 'seeding' || status === 'waitingToSeed' || status === 'retrying') {
        mainStore.registerBackendIds([payload.id]);
      } else if (status === 'completed' || status === 'failed') {
        mainStore.unregisterBackendIds([payload.id]);
      }

      if (verificationNeedsAcknowledgement) {
        try {
          // The native persistence marker is intentionally acknowledged in a
          // separate durable snapshot before the renderer clears its copy.
          // Coalescing both updates into one snapshot would let the native
          // marker protect an already-finished verification forever.
          await commitDownloadState();
          const acknowledged = useDownloadStore.getState().downloads.find(
            download => download.id === payload.id
          );
          if (
            !acknowledged ||
            acknowledged.status !== status ||
            acknowledged.torrentVerifyOnly !== true ||
            acknowledged.torrentVerifyRestoreStatus !== verificationRestoreStatus
          ) {
            return;
          }
          mainStore.updateDownload(payload.id, {
            torrentVerifyOnly: undefined,
            torrentVerifyRestoreStatus: undefined
          });
          await commitDownloadState();
        } catch (error) {
          // Keep the marker in the durable/native path when the acknowledgement
          // cannot be committed. Restarting verification is safer than losing
          // the integrity-maintenance lifecycle.
          console.error('Failed to acknowledge Torrent verification:', error);
        }
      }
    }),
    listen('torrent-move-progress', (event) => {
      const payload = event.payload;
      if (!isRecord(payload) || typeof payload.id !== 'string') return;
      const current = useDownloadStore.getState().downloads.find(d => d.id === payload.id);
      if (!current || current.status !== 'moving') {
        useDownloadProgressStore.getState().clearMoveProgress(payload.id);
        return;
      }
      if (Number.isFinite(payload.fraction) && payload.fraction >= 0 && payload.fraction <= 1) {
        useDownloadProgressStore.getState().setMoveProgress(payload.id, payload.fraction);
      }
    }),
    listen('tray-action-available', () => {
      void drainPendingTrayActions();
    }),
  ]);

  const failedRegistration = registrations.find(
    (registration): registration is PromiseRejectedResult => registration.status === 'rejected'
  );
  if (failedRegistration) {
    for (const registration of registrations) {
      if (registration.status === 'fulfilled') registration.value();
    }
    throw failedRegistration.reason;
  }

  const [progress, progressInvalidated, allocation, state, moveProgress, tray] = registrations as [
    PromiseFulfilledResult<UnlistenFn>,
    PromiseFulfilledResult<UnlistenFn>,
    PromiseFulfilledResult<UnlistenFn>,
    PromiseFulfilledResult<UnlistenFn>,
    PromiseFulfilledResult<UnlistenFn>,
    PromiseFulfilledResult<UnlistenFn>,
  ];
  unlistenProgress = progress.value;
  unlistenProgressInvalidated = progressInvalidated.value;
  unlistenAllocation = allocation.value;
  unlistenState = state.value;
  unlistenMoveProgress = moveProgress.value;
  unlistenTray = tray.value;
  i18n.on('languageChanged', handleLocaleChangedForTray);
  trayLocaleListenerRegistered = true;
  if (typeof window !== 'undefined' && !trayWindowFocusListenerRegistered) {
    window.addEventListener('focus', handleTrayVisibilityDrain);
    document.addEventListener('visibilitychange', handleTrayVisibilityDrain);
    trayWindowFocusListenerRegistered = true;
  }
  syncLiveExtensionAndTrayStatus();
  if (liveSyncTimer === null) {
    liveSyncTimer = setInterval(syncLiveExtensionAndTrayStatus, 1500);
  }
  // Native tray items are available before webview hydration. Drain retained
  // actions after the listener registration race has been closed.
  void drainPendingTrayActions();
};

export async function initDownloadListener(): Promise<() => void> {
  listenerConsumers += 1;
  if (!listenerSetup) {
    listenerSetup = startDownloadListeners().catch(error => {
      disposeDownloadListeners();
      throw error;
    });
  }

  try {
    await listenerSetup;
  } catch (error) {
    listenerConsumers -= 1;
    throw error;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    listenerConsumers -= 1;
    if (listenerConsumers === 0) disposeDownloadListeners();
  };
}
