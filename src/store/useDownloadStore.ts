import type { DownloadRemovalJob } from "../bindings/DownloadRemovalJob";
import { listenEvent } from "../ipc";
import type { DownloadGroup } from '../utils/downloadGroups';
import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import { info } from '../utils/logger';
import { invokeCommand as invoke } from '../ipc';

import type { DownloadCategory } from '../bindings/DownloadCategory';
import type { DownloadItem } from '../bindings/DownloadItem';
import type { DownloadErrorKind } from '../bindings/DownloadErrorKind';
import type { DownloadStatus } from '../bindings/DownloadStatus';
import type { DownloadAssetRemovalPolicy } from '../bindings/DownloadAssetRemovalPolicy';
import type { ExtensionDownload } from '../bindings/ExtensionDownload';
import type { ExtensionMediaDiscoveryUpdate } from '../bindings/ExtensionMediaDiscoveryUpdate';
import type { ExtensionCookieScope } from '../bindings/ExtensionCookieScope';
import type { MediaDecryptionConfig } from '../bindings/MediaDecryptionConfig';
import type { DeepLinkHandoffPayload } from '../ipc';
import type { Queue } from '../bindings/Queue';
import { useSettingsStore } from './useSettingsStore';
import { useDownloadProgressStore } from './downloadProgressStore';
import {
  beginDownloadWork,
  isDownloadWorkAdmissionClosed,
  waitForPendingDownloadWork
} from './downloadWorkBarrier';
import { isUsenetReference, canonicalizeDownloadFileName, categoryForDownload, categoryForFileName, fileNameFromUrl, hasCredentialBearingHeaders, headerNameHasCredentialMaterial, headersWithoutCredentialMaterial, isActiveDownloadStatus, isDirectMediaManifestUrl, isMediaUrl, isTransferActiveStatus, isValidTorrentExcludeTrackerList, isValidTorrentTrackerList, MAX_TORRENT_STOP_TIMEOUT, normalizeSpeedLimitForBackend, normalizeTorrentEncryptionPolicy, normalizeTorrentFileAllocation, normalizeTorrentPrioritizePiece, normalizeTorrentTrackerInterval, normalizeTorrentTrackerTimeout, redactDownloadForPersistence, resolveDownloadConnections } from '../utils/downloads';
import type { MediaMode } from '../utils/downloads';
import {
  resolveCategoryDestination,
  type DownloadLocationSettings
} from '../utils/downloadLocations';
import { canPauseDownload, canStartDownload } from '../utils/downloadActions';
import { updateDockBadge } from '../utils/dockBadge';
import { getPlatformInfo } from '../utils/platform';
import { createSerialTaskQueue } from '../utils/serialTaskQueue';
import { hostMatchesProxyBypass } from '../utils/speed';
import {
  executeAutoStartExtensionDownload,
  isEligibleForAutoStart
} from '../utils/autoStartDownload';
import {
  moveSelectedBlockToIndex,
  targetIndexForDesiredOrder
} from '../utils/queueOrdering';
import { cancelPendingPostAction } from '../utils/schedulerControl';
import i18n from '../i18n';

export type { DownloadCategory } from '../utils/downloads';

let removalListener: (() => void) | undefined;
const REMOVAL_PHASE_RANK: Record<DownloadRemovalJob['phase'], number> = {
  pending: 0,
  running: 1,
  failed: 2,
  completed: 3,
};
const shouldAcceptRemovalJob = (
  current: DownloadRemovalJob | undefined,
  incoming: DownloadRemovalJob
): boolean => {
  if (!current) return true;
  if (current.phase === 'completed') return false;
  if (current.revision > incoming.revision) return false;
  if (current.revision === incoming.revision) {
    if (incoming.revision > 0 && REMOVAL_PHASE_RANK[incoming.phase] < REMOVAL_PHASE_RANK[current.phase]) return false;
    if (
      current.phase === incoming.phase &&
      current.error === incoming.error &&
      current.deleteAssets === incoming.deleteAssets
    ) {
      return false;
    }
  }
  return true;
};
const backendDispatchPromises = new Map<string, Promise<boolean>>();
const downloadLifecycleGenerations = new Map<string, bigint>();
const queueReorderPromises = new Map<string, Promise<void>>();
const queueStartPromises = new Map<string, Promise<string[]>>();
const queuePausePromises = new Map<string, Promise<unknown>>();
const queueDeletePromises = new Map<string, Promise<void>>();
const queueControlGenerations = new Map<string, number>();
const deletingQueueIds = new Set<string>();
const trackQueuePausePromise = (queueIds: Iterable<string>, operation: Promise<unknown>): void => {
  for (const queueId of queueIds) {
    const previous = queuePausePromises.get(queueId);
    const combined: Promise<unknown> = previous
      ? Promise.allSettled([previous, operation]).then(() => undefined)
      : operation.then(() => undefined, () => undefined);
    const tracked = combined.finally(() => {
      if (queuePausePromises.get(queueId) === tracked) {
        queuePausePromises.delete(queueId);
      }
    });
    queuePausePromises.set(queueId, tracked);
  }
};
let queueConfigurationQueue: Promise<void> = Promise.resolve();
type DownloadLifecycleOperation = {
  kind: string;
  promise: Promise<unknown>;
};
const downloadLifecycleOperations = new Map<string, DownloadLifecycleOperation>();
const preemptDispatch = ['dispatch'] as const;
const preemptStartSelected = ['dispatch', 'start-selected'] as const;
let pendingStartupResume: Promise<void> | null = null;
type PendingAddHandoffWaiter = () => void;
const pendingAddHandoffWaiters = new Map<string, PendingAddHandoffWaiter[]>();
const MAX_CLAIMED_EXTENSION_REQUEST_IDS = 256;
const claimedExtensionRequestIds = new Set<string>();
const fallbackExtensionHandoffs = new WeakSet<ExtensionDownloadRequest>();
const fallbackExtensionRequestIds = new Set<string>();
let autoStartExtensionQueue = createSerialTaskQueue();
type AutoStartedDownloadListener = (event: { id: string; fileName: string }) => void;
const autoStartedDownloadListeners = new Set<AutoStartedDownloadListener>();
type AutoStartFailureListener = (event: { id: string; fileName: string; error?: string }) => void;
const autoStartFailureListeners = new Set<AutoStartFailureListener>();

export const subscribeToAutoStartedDownloads = (
  listener: AutoStartedDownloadListener
): (() => void) => {
  autoStartedDownloadListeners.add(listener);
  return () => {
    autoStartedDownloadListeners.delete(listener);
  };
};

export const subscribeToAutoStartFailures = (
  listener: AutoStartFailureListener
): (() => void) => {
  autoStartFailureListeners.add(listener);
  return () => {
    autoStartFailureListeners.delete(listener);
  };
};

const notifyAutoStartedDownload = (event: { id: string; fileName: string }): void => {
  for (const listener of autoStartedDownloadListeners) {
    try {
      listener(event);
    } catch (error) {
      console.error('Auto-started download listener failed:', error);
    }
  }
};

const notifyAutoStartFailure = (event: { id: string; fileName: string; error?: string }): void => {
  for (const listener of autoStartFailureListeners) {
    try {
      listener(event);
    } catch (error) {
      console.error('Auto-start failure listener failed:', error);
    }
  }
};

const claimExtensionRequestId = (requestId?: string | null): void => {
  const normalized = requestId?.trim();
  if (!normalized) return;
  claimedExtensionRequestIds.add(normalized);
  if (claimedExtensionRequestIds.size > MAX_CLAIMED_EXTENSION_REQUEST_IDS) {
    const oldest = claimedExtensionRequestIds.values().next().value;
    if (oldest) claimedExtensionRequestIds.delete(oldest);
  }
};

const waitForPendingAddHandoff = (requestId?: string): Promise<void> => {
  const key = requestId?.trim();
  if (!key) return Promise.resolve();
  return new Promise(resolve => {
    const waiters = pendingAddHandoffWaiters.get(key) || [];
    waiters.push(resolve);
    pendingAddHandoffWaiters.set(key, waiters);
  });
};

const resolvePendingAddHandoff = (requestId?: string): void => {
  const key = requestId?.trim();
  if (!key) return;
  const waiters = pendingAddHandoffWaiters.get(key);
  if (!waiters) return;
  pendingAddHandoffWaiters.delete(key);
  waiters.forEach(resolve => resolve());
};

type DownloadControlIntent = 'pause' | 'resume';
const downloadControlIntents = new Map<string, DownloadControlIntent>();

export interface ResumeDownloadOptions {
  preserveQueuePosition?: boolean;
  forceRequeue?: boolean;
}

// State events do not carry a lifecycle generation. Keep the intent that
// initiated a control transition long enough for the listener to discard an
// already-emitted event from the previous transition.
export const setDownloadControlIntent = (id: string, intent: DownloadControlIntent): void => {
  downloadControlIntents.set(id, intent);
};

export const clearDownloadControlIntent = (id: string, intent?: DownloadControlIntent): void => {
  if (intent === undefined || downloadControlIntents.get(id) === intent) {
    downloadControlIntents.delete(id);
  }
};

export const downloadControlIntentFor = (id: string): DownloadControlIntent | undefined =>
  downloadControlIntents.get(id);

export const clearDownloadControlIntents = (): void => {
  downloadControlIntents.clear();
};

const runDownloadLifecycleOperation = <T>(
  id: string,
  kind: string,
  operation: () => Promise<T>,
  coalesce = true,
  preemptKinds: readonly string[] = []
): Promise<T> => {
  if (kind !== 'background-remove' && useDownloadStore.getState().removalJobs[id]) {
    return Promise.reject(new Error(i18n.t($ => $.downloads.removal.pending)));
  }
  const current = downloadLifecycleOperations.get(id);
  if (coalesce && current?.kind === kind) {
    return current.promise as Promise<T>;
  }

  const guardedOperation = () => {
    if (kind !== 'background-remove' && useDownloadStore.getState().removalJobs[id]) {
      return Promise.reject(new Error(i18n.t($ => $.downloads.removal.pending)));
    }
    return operation();
  };
  const operationPromise = current && !preemptKinds.includes(current.kind)
    ? current.promise.catch(() => undefined).then(guardedOperation)
    : guardedOperation();
  const trackedOperation = operationPromise.finally(() => {
    if (downloadLifecycleOperations.get(id)?.promise === trackedOperation) {
      downloadLifecycleOperations.delete(id);
    }
  });
  downloadLifecycleOperations.set(id, { kind, promise: trackedOperation });
  return trackedOperation;
};

const runDownloadLifecycleOperations = <T>(
  ids: string[],
  kind: string,
  operation: () => Promise<T>
): Promise<T> => {
  const orderedIds = [...new Set(ids)].sort();
  const runNext = (index: number): Promise<T> => {
    if (index === orderedIds.length) return operation();
    return runDownloadLifecycleOperation(
      orderedIds[index],
      kind,
      () => runNext(index + 1),
      false,
      preemptDispatch
    );
  };
  return runNext(0);
};

const waitForPendingStartupResume = async (): Promise<void> => {
  const pending = pendingStartupResume;
  if (pending) await pending.catch(() => undefined);
};

// Package handoff leaves Firelink running. Refuse to launch while a pending
// start could turn an apparently idle row into a transfer during the flush.
export const hasPendingTransferOperations = (): boolean =>
  pendingStartupResume !== null || backendDispatchPromises.size > 0 ||
  downloadLifecycleOperations.size > 0 || queueStartPromises.size > 0 ||
  queuePausePromises.size > 0 || queueDeletePromises.size > 0;

export const waitForDownloadLifecycleWork = async (): Promise<void> => {
  // Add-window preflight can await destination inspection or Torrent metadata
  // before it creates a row, so it cannot be inferred from queue/lifecycle
  // maps. Exit closes Add-work admission first, then joins this tracker.
  await waitForPendingDownloadWork();
  while (true) {
    const pending = [
      ...(pendingStartupResume ? [pendingStartupResume] : []),
      ...backendDispatchPromises.values(),
      ...Array.from(downloadLifecycleOperations.values(), operation => operation.promise),
      ...queueReorderPromises.values(),
      ...queueStartPromises.values(),
      ...queuePausePromises.values(),
      ...queueDeletePromises.values(),
      queueConfigurationQueue
    ];
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
    await Promise.resolve();
    if (
      !pendingStartupResume
      && backendDispatchPromises.size === 0
      && downloadLifecycleOperations.size === 0
      && queueReorderPromises.size === 0
      && queueStartPromises.size === 0
      && queuePausePromises.size === 0
      && queueDeletePromises.size === 0
    ) {
      const configuration = queueConfigurationQueue;
      await configuration;
      if (
        configuration === queueConfigurationQueue
        && !pendingStartupResume
        && backendDispatchPromises.size === 0
        && downloadLifecycleOperations.size === 0
        && queueReorderPromises.size === 0
        && queueStartPromises.size === 0
        && queuePausePromises.size === 0
        && queueDeletePromises.size === 0
      ) return;
    }
  }
};

const hasCredentialMaterial = (value: string | null | undefined): boolean =>
  typeof value === 'string' && value.trim().length > 0;

const RECOVERABLE_MEDIA_COOKIE_SOURCES = new Set([
  'safari',
  'chrome',
  'chromium',
  'firefox',
  'edge',
  'brave',
  'opera',
  'vivaldi',
  'whale'
]);

const hasConfiguredMediaCookieSource = (
  item: Pick<DownloadItem, 'isMedia'>,
  settings: Pick<ReturnType<typeof useSettingsStore.getState>, 'mediaCookieSource' | 'mediaCookieFile'>
): boolean => item.isMedia === true
  && ((typeof settings.mediaCookieFile === 'string' && settings.mediaCookieFile.trim().length > 0)
    || (typeof settings.mediaCookieSource === 'string'
      && RECOVERABLE_MEDIA_COOKIE_SOURCES.has(settings.mediaCookieSource)));

const credentialsNeedRecovery = (
  item: Pick<DownloadItem, 'isTorrent' | 'isMedia' | 'credentialsRequired' | 'password' | 'cookies' | 'headers'>,
  settings: Pick<ReturnType<typeof useSettingsStore.getState>, 'mediaCookieSource' | 'mediaCookieFile'>,
  keychainPassword?: string | null
): boolean => item.isTorrent !== true
  && item.credentialsRequired === true
  && !hasCredentialMaterial(item.password)
  && !hasCredentialMaterial(item.cookies)
  && !hasCredentialBearingHeaders(item.headers)
  && !hasCredentialMaterial(keychainPassword)
  && !hasConfiguredMediaCookieSource(item, settings);

const credentiallessRetryUpdates = (
  item: Pick<DownloadItem, 'username' | 'password' | 'cookies' | 'headers'>,
) => ({
  username: undefined,
  password: undefined,
  cookies: undefined,
  headers: headersWithoutCredentialMaterial(item.headers),
  // Keep the recovery marker until the credentialless lifecycle is accepted.
  // If detach/enqueue fails, a later retry must not reuse a paused daemon
  // payload that may still contain the old credential material.
  credentialsRequired: true,
});

const prepareCredentiallessRetry = (id: string, item: DownloadItem): DownloadItem | undefined => {
  useDownloadStore.getState().updateDownload(id, credentiallessRetryUpdates(item));
  return useDownloadStore.getState().downloads.find(download => download.id === id);
};

const clearCredentialsRequired = (id: string): void => {
  useDownloadStore.getState().updateDownload(id, { credentialsRequired: false });
};

const currentQueueControlGeneration = (queueId: string): number =>
  queueControlGenerations.get(queueId) ?? 0;

const isShutdownRejectionError = (error: unknown): boolean =>
  errorMessage(error).toLowerCase().includes('firelink is preparing to exit');

const formatByteSize = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.max(0, Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
};

const advanceQueueControlGeneration = (queueId: string): number => {
  const nextGeneration = currentQueueControlGeneration(queueId) + 1;
  queueControlGenerations.set(queueId, nextGeneration);
  return nextGeneration;
};

const isCurrentQueueControlGeneration = (queueId: string, generation: number): boolean =>
  currentQueueControlGeneration(queueId) === generation;

type DispatchOptions = {
  withoutSavedCredentials?: boolean;
};

const comparableQueuePosition = (download: DownloadItem): number => {
  const position = download.queuePosition;
  return typeof position === 'number' && Number.isFinite(position) && position >= 0
    ? position
    : Number.MAX_SAFE_INTEGER;
};

const queuePositionComparator = (left: DownloadItem, right: DownloadItem): number =>
  comparableQueuePosition(left) - comparableQueuePosition(right) ||
  left.id.localeCompare(right.id);

const QUEUE_START_BATCH_HOLD_REFRESH_MS = 20_000;

const queueItemsForReordering = (downloads: DownloadItem[], queueId: string): DownloadItem[] =>
  downloads
    .filter(download =>
      (download.queueId || MAIN_QUEUE_ID) === queueId &&
      download.status !== 'completed' &&
      !(isActiveDownloadStatus(download.status) && download.status !== 'queued')
    )
    .sort(queuePositionComparator);

const activeQueueItems = (downloads: DownloadItem[], queueId: string): DownloadItem[] =>
  downloads
    .filter(download =>
      (download.queueId || MAIN_QUEUE_ID) === queueId &&
      download.status !== 'completed' &&
      isActiveDownloadStatus(download.status) &&
      download.status !== 'queued'
    )
    .sort(queuePositionComparator);

const applyQueueOrder = (
  downloads: DownloadItem[],
  queueId: string,
  pendingItems: DownloadItem[]
): DownloadItem[] => {
  const orderedItems = [...activeQueueItems(downloads, queueId), ...pendingItems];
  const positions = new Map(orderedItems.map((download, position) => [download.id, position]));
  return downloads.map(download => positions.has(download.id)
    ? { ...download, queuePosition: positions.get(download.id) }
    : download);
};

// Paused downloads remain part of the queue, but they must not be interleaved
// with the queue's non-paused rows. Keep the partition in the store so
// the table, persistence, and later queue operations all observe the same
// order instead of each deriving a different one.
const reorderQueueWithPausedAtEnd = (downloads: DownloadItem[], queueId: string): DownloadItem[] => {
  const queueItems = queueItemsForReordering(downloads, queueId);
  const nonPausedItems = queueItems.filter(download => download.status !== 'paused');
  const pausedItems = queueItems.filter(download => download.status === 'paused');
  return applyQueueOrder(downloads, queueId, [...nonPausedItems, ...pausedItems]);
};

export const advanceDownloadLifecycle = (id: string): bigint => {
  const nextGeneration = (downloadLifecycleGenerations.get(id) ?? 0n) + 1n;
  downloadLifecycleGenerations.set(id, nextGeneration);
  return nextGeneration;
};

const currentDownloadLifecycle = (id: string): bigint =>
  downloadLifecycleGenerations.get(id) ?? 0n;

export const currentDownloadLifecycleGeneration = (id: string): string =>
  currentDownloadLifecycle(id).toString();

type DispatchInvalidation = {
  generation: bigint;
  pendingDispatch?: Promise<boolean>;
};

const invalidateDispatch = async (
  id: string,
  resetRetainedProgress = false,
): Promise<DispatchInvalidation> => {
  const generation = currentDownloadLifecycle(id);
  const nextGeneration = advanceDownloadLifecycle(id);
  // A new lifecycle cannot inherit the previous native allocation phase. The
  // backend will emit a fresh marker for the new generation after admission.
  useDownloadStore.getState().clearAllocationPending(id);
  if (resetRetainedProgress) {
    useDownloadProgressStore
      .getState()
      .resetDownloadProgress(id, { preserveMonotonicFence: true });
  }
  try {
    await invoke('cancel_enqueue_generation', { id, generation: generation.toString() });
  } catch (error) {
    console.warn(`Failed to cancel stale backend enqueue for ${id}:`, error);
  }
  return { generation: nextGeneration, pendingDispatch: backendDispatchPromises.get(id) };
};

const invalidateAndWaitForDispatch = async (
  id: string,
  resetRetainedProgress = false,
): Promise<boolean> => {
  const { pendingDispatch } = await invalidateDispatch(id, resetRetainedProgress);
  if (!pendingDispatch) return false;
  await pendingDispatch;
  return true;
};

const isCurrentDownloadLifecycle = (id: string, generation: bigint): boolean =>
  currentDownloadLifecycle(id) === generation &&
  useDownloadStore.getState().downloads.some(download => download.id === id);

const removeStaleBackendDispatch = async (id: string, lifecycleGeneration: bigint): Promise<void> => {
  try {
    await invoke('remove_download', {
      id,
      deleteAssets: false,
      expectedLifecycleGeneration: lifecycleGeneration.toString()
    });
  } catch (error) {
    // The original remove request may already have won this race. Either way,
    // never allow a stale enqueue to make the deleted row live again.
    console.warn(`Failed to remove stale backend dispatch for ${id}:`, error);
  }
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class SystemProxyResolutionError extends Error {
  constructor(reason: string) {
    super(`System proxy configuration could not be read: ${reason}. Choose No Proxy or try again.`);
    this.name = 'SystemProxyResolutionError';
  }
}

const isSystemProxyConfigurationError = (error: unknown): boolean =>
  error instanceof SystemProxyResolutionError;

const DESTINATION_ACCESS_ERROR_MARKER = 'destination access retryable:';

const isRetryableDestinationAccessError = (error: unknown): boolean =>
  errorMessage(error).toLowerCase().includes(DESTINATION_ACCESS_ERROR_MARKER);

const destinationAccessErrorMessage = (message: string): string => {
  const markerIndex = message.toLowerCase().indexOf(DESTINATION_ACCESS_ERROR_MARKER);
  if (markerIndex === -1) return message;
  const detail = message.slice(markerIndex + DESTINATION_ACCESS_ERROR_MARKER.length).trim();
  return detail || message;
};

const stripSensitiveMediaHeaders = (value: string | null | undefined): string =>
  (value || '')
    .split(/\r?\n/)
    .filter(line => {
      const separator = line.indexOf(':');
      if (separator <= 0) return false;
      return !headerNameHasCredentialMaterial(line.slice(0, separator));
    })
    .join('\n')
    .trim();

const explicitSpeedLimitForDispatch = (itemSpeedLimit: string | undefined): string | null => {
  const explicitLimit = itemSpeedLimit?.trim();
  if (explicitLimit) {
    return normalizeSpeedLimitForBackend(explicitLimit) || (explicitLimit === '0' ? '0' : null);
  }
  return null;
};

const speedLimitForDispatch = (
  itemSpeedLimit: string | undefined,
  globalSpeedLimit: string,
  isMedia: boolean | undefined
): string | null => {
  // Older Add-window rows used "0" as the no-override sentinel. Media
  // downloads do not have aria2's daemon-wide cap, so preserve the intended
  // inherit-global behavior when dispatching those persisted rows.
  if (isMedia && itemSpeedLimit?.trim() === '0') {
    return normalizeSpeedLimitForBackend(globalSpeedLimit);
  }
  const explicitLimit = explicitSpeedLimitForDispatch(itemSpeedLimit);
  if (explicitLimit !== null || !isMedia) return explicitLimit;
  return normalizeSpeedLimitForBackend(globalSpeedLimit);
};

async function dispatchItemInternal(
  id: string,
  proxyOverride?: string | null,
  options: DispatchOptions = {}
): Promise<boolean> {
  await waitForPendingStartupResume();
  if (useDownloadStore.getState().removalJobs[id]) return false;
  if (backendDispatchPromises.has(id)) return backendDispatchPromises.get(id)!;

  const promise = (async () => {
    let lifecycleGeneration: bigint | null = null;
    let backendAccepted = false;
    let withoutSavedCredentials = options.withoutSavedCredentials === true;
    try {
      const state = useDownloadStore.getState();
      let item = state.downloads.find(d => d.id === id);
      if (!item) return false;
      if (state.backendRegisteredIds.has(id)) return true;
      if (!['ready', 'staged', 'failed', 'queued'].includes(item.status)) return false;
      lifecycleGeneration = currentDownloadLifecycle(id);

      const settings = useSettingsStore.getState();
      const destination = item.destination ||
        await resolveCategoryDestination(settings, item.category);
      if (!isCurrentDownloadLifecycle(id, lifecycleGeneration)) return false;

      const login = withoutSavedCredentials || item.isTorrent === true
        ? null
        : getSiteLogin(item.url, settings);
      if (
        login
        && !item.password
        && !settings.keychainAccessReady
        && !settings.keychainPromptDismissed
      ) {
        settings.setShowKeychainModal(true);
        return false;
      }
      let keychainPassword = null;
      if (login && !item.password && settings.keychainAccessReady) {
        try {
          keychainPassword = await invoke('get_keychain_password', { id: login.id });
        } catch (e) {
          console.warn("Failed to retrieve keychain password for dispatch:", e);
        }
      }
      if (!isCurrentDownloadLifecycle(id, lifecycleGeneration)) return false;

      if (!withoutSavedCredentials && credentialsNeedRecovery(item, settings, keychainPassword)) {
        // Persisted request credentials are intentionally redacted. Once the
        // marker tells us that they are unavailable, a fresh lifecycle is the
        // only honest resume path: retry with the safe request context and
        // let the server's actual response determine whether access is still
        // possible.
        withoutSavedCredentials = true;
      }
      if (withoutSavedCredentials) {
        const sanitizedItem = prepareCredentiallessRetry(id, item);
        if (!sanitizedItem) return false;
        item = sanitizedItem;
        await commitDownloadState();
      }

      const proxy = proxyOverride === undefined
        ? await getProxyArgs(settings, item.url)
        : hostMatchesProxyBypass(item.url, settings.proxyBypass)
          ? 'none'
          : proxyOverride;
      if (!isCurrentDownloadLifecycle(id, lifecycleGeneration)) return false;

      const enqueueItem = {
        id: item.id,
        queue_id: item.queueId || MAIN_QUEUE_ID,
        url: item.url,
        destination,
        filename: item.fileName,
        connections: item.isTorrent === true
          ? null
          : resolveDownloadConnections(item.connections, settings.perServerConnections),
        speed_limit: speedLimitForDispatch(item.speedLimit, settings.globalSpeedLimit, item.isMedia),
        username: withoutSavedCredentials || item.isTorrent === true
          ? null
          : item.username || (
              login && (hasCredentialMaterial(item.password) || hasCredentialMaterial(keychainPassword))
                ? login.username
                : null
            ),
        password: withoutSavedCredentials || item.isTorrent === true
          ? null
          : item.password || keychainPassword,
        sftp_host_key_md: item.isTorrent === true ? undefined : item.sftpHostKeyMd || undefined,
        headers: item.isTorrent === true
          ? null
          : withoutSavedCredentials
            ? headersWithoutCredentialMaterial(item.headers) || null
            : item.headers || null,
        checksum: item.checksum || null,
        cookies: withoutSavedCredentials || item.isTorrent === true
          ? null
          : item.cookies || null,
        mirrors: item.mirrors || null,
        user_agent: settings.customUserAgent.trim() || null,
        max_tries: settings.maxAutomaticRetries,
        minimum_normal_download_speed_kib: settings.minimumNormalDownloadSpeedKiB,
        retry_not_found_errors: settings.retryNotFoundErrors,
        adaptive_mirror_selection: settings.adaptiveMirrorSelection,
        proxy,
        format_selector: item.mediaFormatSelector || null,
        media_options: item.mediaOptions ?? undefined,
        is_live: item.isLive || undefined,
        decryption_config: ephemeralMediaDecryptionConfigs.get(id) ?? undefined,
        cookie_source: item.isMedia === true && hasConfiguredMediaCookieSource(item, settings)
          ? settings.mediaCookieSource
          : null,
        cookie_browser_profile: item.isMedia === true && settings.mediaCookieSource !== 'none'
          ? settings.mediaCookieBrowserProfiles?.[settings.mediaCookieSource]?.trim() || undefined
          : undefined,
        cookie_file: item.isMedia === true && settings.mediaCookieFile?.trim()
          ? settings.mediaCookieFile.trim()
          : undefined,
        is_media: item.isMedia || false,
        is_torrent: item.isTorrent || false,
        torrent_path: item.torrentPath || undefined,
        torrent_file_indices: item.torrentFileIndices || undefined,
        torrent_info_hash: item.torrentInfoHash || undefined,
        torrent_seed_time: item.torrentSeedTime,
        torrent_seed_ratio: item.torrentSeedRatio,
        torrent_seed_remaining: item.torrentSeedRemaining,
        torrent_web_seeds: item.torrentWebSeeds,
        torrent_upload_limit: item.torrentUploadLimit || undefined,
        torrent_max_peers: item.torrentMaxPeers,
        torrent_peer_speed_limit: item.torrentPeerSpeedLimit || undefined,
        torrent_check_integrity: item.torrentCheckIntegrity || item.torrentRelocationCheckPending,
        torrent_trackers: item.torrentTrackers || undefined,
        torrent_exclude_trackers: item.torrentExcludeTrackers || undefined,
        torrent_tracker_connect_timeout: item.torrentTrackerConnectTimeout,
        torrent_tracker_timeout: item.torrentTrackerTimeout,
        torrent_tracker_interval: item.torrentTrackerInterval,
        torrent_stop_timeout: item.torrentStopTimeout,
        torrent_prioritize_piece: item.torrentPrioritizePiece || undefined,
        torrent_remove_unselected_file: item.torrentRemoveUnselectedFile,
        torrent_encryption_policy: item.torrentEncryptionPolicy || undefined,
        torrent_file_allocation: item.torrentFileAllocation || undefined,
        torrent_verify_only: item.torrentVerifyOnly,
        torrent_verify_restore_status: item.torrentVerifyRestoreStatus,
        replace_existing_fingerprint: item.replaceExistingFingerprint || undefined,
        lifecycle_generation: lifecycleGeneration.toString(),
      };

      useDownloadStore.getState().updateDownload(id, {
        lastTry: new Date().toISOString()
      });
      await commitDownloadState();
      const admittedItem = useDownloadStore.getState().downloads.find(download => download.id === id);
      if (
        !admittedItem ||
        !isCurrentDownloadLifecycle(id, lifecycleGeneration) ||
        !['ready', 'staged', 'failed', 'queued'].includes(admittedItem.status)
      ) {
        return false;
      }
      const accepted = await invoke('enqueue_download', { item: enqueueItem });
      backendAccepted = true;
      if (!isCurrentDownloadLifecycle(id, lifecycleGeneration)) {
        await removeStaleBackendDispatch(id, lifecycleGeneration);
        return false;
      }

      const acceptedFilename = accepted?.filename || item.fileName;
      if (acceptedFilename !== item.fileName) {
        useDownloadStore.getState().updateDownload(id, {
          fileName: acceptedFilename,
          category: categoryForDownload(
            acceptedFilename,
            item.isTorrent === true,
            item.category,
            useSettingsStore.getState().downloadCategories
          )
        });
      }
      const targetQueueId = item.queueId || MAIN_QUEUE_ID;
      const order = await invoke('get_pending_order', { queueId: targetQueueId });
      if (!isCurrentDownloadLifecycle(id, lifecycleGeneration)) {
        await removeStaleBackendDispatch(id, lifecycleGeneration);
        return false;
      }

      const storeState = useDownloadStore.getState();
      const targetQueueIds = new Set(
        storeState.downloads
          .filter(download => (download.queueId || MAIN_QUEUE_ID) === targetQueueId)
          .map(download => download.id)
      );
      const otherQueuePending = storeState.pendingOrder.filter(pendingId => !targetQueueIds.has(pendingId));
      storeState.setPendingOrder([...new Set([...otherQueuePending, ...order])]);
      const postOrderItem = useDownloadStore.getState().downloads.find(download => download.id === id);
      if (!postOrderItem || postOrderItem.status === 'completed' || postOrderItem.status === 'failed') {
        return false;
      }
      useDownloadStore.getState().registerBackendIds([id]);
      useDownloadStore.getState().updateDownload(id, {
        lastError: undefined,
        lastErrorKind: undefined,
        ...((withoutSavedCredentials || item.credentialsRequired === true)
          ? { credentialsRequired: false }
          : {}),
        replaceExistingFingerprint: undefined
      });
      return true;
    } catch (e) {
      console.error(`Failed to dispatch ${id}:`, e);
      if (backendAccepted && lifecycleGeneration !== null) {
        await removeStaleBackendDispatch(id, lifecycleGeneration);
      }
      if (lifecycleGeneration !== null && isCurrentDownloadLifecycle(id, lifecycleGeneration)) {
        const shutdownBlocked = isShutdownRejectionError(e);
        const proxyBlocked = isSystemProxyConfigurationError(e);
        const destinationAccessBlocked = isRetryableDestinationAccessError(e);
        const message = errorMessage(e);
        if (destinationAccessBlocked) {
          useDownloadStore.getState().clearAllocationPending(id);
          useDownloadStore.setState(state => ({
            pendingOrder: state.pendingOrder.filter(value => value !== id)
          }));
        }
        useDownloadStore.getState().updateDownload(id, {
          status: shutdownBlocked || proxyBlocked
            ? 'queued'
            : destinationAccessBlocked
              ? 'ready'
              : 'failed',
          hasBeenDispatched: false,
          lastErrorKind: destinationAccessBlocked
            ? ('destinationAccess' as DownloadErrorKind)
            : undefined,
          lastError: shutdownBlocked
            ? undefined
            : destinationAccessBlocked
              ? destinationAccessErrorMessage(message)
              : message
        });
      }
      return false;
    } finally {
      backendDispatchPromises.delete(id);
    }
  })();

  backendDispatchPromises.set(id, promise);
  return promise;
}

export function dispatchItem(id: string, proxyOverride?: string | null): Promise<boolean> {
  const current = downloadLifecycleOperations.get(id);
  if (current && current.kind !== 'dispatch') {
    return current.promise.then(() => false, () => false);
  }
  return runDownloadLifecycleOperation(
    id,
    'dispatch',
    () => dispatchItemInternal(id, proxyOverride)
  );
}

export const normalizeCustomProxy = (host: string, port: number): string | null => {
  const trimmedHost = host.trim();
  const normalizedPort = Number.isFinite(port) ? Math.trunc(port) : NaN;
  if (!trimmedHost || !Number.isFinite(normalizedPort) || normalizedPort < 1 || normalizedPort > 65535) return null;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmedHost)) {
    try {
      const parsed = new URL(trimmedHost);
      if (!['http:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) return null;
      if (!parsed.hostname || parsed.port === '0' || !['', '/'].includes(parsed.pathname)
        || parsed.search || parsed.hash) return null;
      // URL removes the explicit default HTTP port. Preserve the chosen
      // endpoint when the host field already supplied it.
      const authority = trimmedHost.split('://', 2)[1].split(/[/?#]/, 1)[0];
      const explicitPort = /:\d+$/.test(authority.slice(authority.lastIndexOf('@') + 1));
      if (!parsed.port && !explicitPort) parsed.port = String(normalizedPort);
      return parsed.toString().replace(/\/$/, '');
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(`http://${trimmedHost}:${normalizedPort}`);
    if (
      !parsed.hostname
      || parsed.username
      || parsed.password
      || parsed.pathname !== '/'
      || parsed.search
      || parsed.hash
      || (parsed.port && Number(parsed.port) !== normalizedPort)
      || (!parsed.port && normalizedPort !== 80)
    ) {
      return null;
    }
    return `http://${trimmedHost}:${normalizedPort}`;
  } catch {
    return null;
  }
};

export const getProxyArgs = async (
  settings: ReturnType<typeof useSettingsStore.getState>,
  targetUrl?: string
) => {
  if (targetUrl && hostMatchesProxyBypass(targetUrl, settings.proxyBypass)) {
    return "none";
  }
  if (settings.proxyMode === 'system') {
    try {
      const sysProxy = await invoke('get_system_proxy');
      return typeof sysProxy === 'string' && sysProxy ? sysProxy : "none";
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      throw new SystemProxyResolutionError(reason);
    }
  }
  if (settings.proxyMode === 'custom') {
    const proxy = normalizeCustomProxy(settings.proxyHost, settings.proxyPort);
    if (!proxy) throw new Error(i18n.t($ => $.settings.network.invalidCustomProxy));
    return proxy;
  }
  if (settings.proxyMode === 'none') {
    return "none";
  }
  return null;
};

const escapeRegex = (value: string): string =>
  value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

const wildcardToRegex = (pattern: string): RegExp =>
  new RegExp(`^${escapeRegex(pattern).replace(/\*+/g, '.*')}$`);

const patternSpecificity = (pattern: string): number =>
  pattern.replace(/\*/g, '').length;

const hostPatternScore = (pattern: string, host: string): number | null => {
  if (pattern.startsWith('*.')) {
    const suffix = pattern.substring(2);
    return host === suffix || host.endsWith(`.${suffix}`)
      ? 1000 + patternSpecificity(pattern)
      : null;
  }

  if (pattern.includes('*')) {
    return wildcardToRegex(pattern).test(host)
      ? 1000 + patternSpecificity(pattern)
      : null;
  }

  return host === pattern ? 2000 + patternSpecificity(pattern) : null;
};

const urlPatternScore = (pattern: string, url: URL): number | null => {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pattern)) {
    const normalizedPattern = pattern.toLowerCase().replace(/\/+$/, '');
    const normalizedUrl = url.toString().toLowerCase().replace(/\/+$/, '');
    return wildcardToRegex(normalizedPattern).test(normalizedUrl)
      ? 4000 + patternSpecificity(normalizedPattern)
      : null;
  }

  if (pattern.includes('/')) {
    const normalizedPattern = pattern.toLowerCase().replace(/^\/+/, '');
    const normalizedTarget = `${url.hostname}${url.pathname}`.toLowerCase().replace(/\/+$/, '');
    return wildcardToRegex(normalizedPattern).test(normalizedTarget)
      ? 3000 + patternSpecificity(normalizedPattern)
      : null;
  }

  return hostPatternScore(pattern, url.hostname.toLowerCase());
};

export const getSiteLogin = (url: string, settings: ReturnType<typeof useSettingsStore.getState>) => {
  try {
    const urlObj = new URL(url);
    let bestMatch: { login: typeof settings.siteLogins[number]; score: number } | null = null;
    for (const login of settings.siteLogins) {
      const pattern = login.urlPattern.toLowerCase().trim();
      const score = pattern ? urlPatternScore(pattern, urlObj) : null;
      if (score !== null && (!bestMatch || score > bestMatch.score)) {
        bestMatch = { login, score };
      }
    }
    return bestMatch?.login ?? null;
  } catch (e) {}
  return null;
};

const syncSystemIntegrations = () => {
  const settings = useSettingsStore.getState();
  const activeCount = useDownloadStore.getState().downloads.filter(d => isTransferActiveStatus(d.status)).length;
  const dockVisible = settings.macOsVisibilityMode !== 'menuBar';
  updateDockBadge(dockVisible && settings.showDockBadge ? activeCount : 0).catch(() => {});
};

const effectiveDestinationForItem = async (
  item: Pick<DownloadItem, 'destination' | 'category'>,
  settings: ReturnType<typeof useSettingsStore.getState>
): Promise<string> =>
  item.destination || resolveCategoryDestination(settings, item.category);

const normalizeQueuePositions = (downloads: DownloadItem[]): DownloadItem[] => {
  const nextPosition = new Map<string, number>();
  const normalized: DownloadItem[] = downloads.map(download => {
    const queueId = download.queueId || MAIN_QUEUE_ID;
    const position = nextPosition.get(queueId) || 0;
    nextPosition.set(queueId, position + 1);
    const persistedPosition = download.queuePosition;
    const queuePosition = typeof persistedPosition === 'number' &&
      Number.isFinite(persistedPosition) && persistedPosition >= 0
      ? Math.trunc(persistedPosition)
      : position;
    return {
      ...download,
      queueId,
      queuePosition
    };
  });

  let ordered = normalized;
  for (const queueId of new Set(normalized.map(download => download.queueId || MAIN_QUEUE_ID))) {
    ordered = reorderQueueWithPausedAtEnd(ordered, queueId);
  }
  return ordered;
};

const TEMPORARY_MEDIA_ESTIMATE_MAX_BYTES = 1024;
const DISPLAYED_SIZE_UNIT_MULTIPLIERS: Record<string, number> = {
  B: 1,
  KB: 1024,
  KIB: 1024,
  MB: 1024 ** 2,
  MIB: 1024 ** 2,
  GB: 1024 ** 3,
  GIB: 1024 ** 3,
  TB: 1024 ** 4,
  TIB: 1024 ** 4
};

const displayedSizeBytes = (size: string | undefined): number | undefined => {
  const match = size?.trim().match(/^~\s*([0-9]+(?:\.[0-9]+)?)\s*(B|KB|KIB|MB|MIB|GB|GIB|TB|TIB)$/i);
  if (!match) return undefined;

  const bytes = Number(match[1]) * DISPLAYED_SIZE_UNIT_MULTIPLIERS[match[2].toUpperCase()];
  return Number.isFinite(bytes) ? bytes : undefined;
};

export const hasStaleTemporaryMediaEstimate = (
  download: Pick<DownloadItem, 'isMedia' | 'downloadedBytes' | 'totalBytes' | 'totalIsEstimate' | 'size'>
): boolean => {
  if (download.isMedia !== true) return false;

  const hasImpossibleNumericEstimate = download.totalIsEstimate === true &&
    typeof download.totalBytes === 'number' &&
    Number.isFinite(download.totalBytes) &&
    download.totalBytes > 0 &&
    download.totalBytes <= TEMPORARY_MEDIA_ESTIMATE_MAX_BYTES &&
    typeof download.downloadedBytes === 'number' &&
    Number.isFinite(download.downloadedBytes) &&
    download.downloadedBytes > download.totalBytes;
  const visibleEstimateBytes = displayedSizeBytes(download.size);
  const hasImpossibleVisibleEstimate = visibleEstimateBytes !== undefined &&
    visibleEstimateBytes <= TEMPORARY_MEDIA_ESTIMATE_MAX_BYTES &&
    typeof download.downloadedBytes === 'number' &&
    Number.isFinite(download.downloadedBytes) &&
    download.downloadedBytes > visibleEstimateBytes &&
    (download.totalBytes == null || download.totalBytes <= TEMPORARY_MEDIA_ESTIMATE_MAX_BYTES);

  return hasImpossibleNumericEstimate || hasImpossibleVisibleEstimate;
};

export const normalizePersistedDownloadProgress = (download: DownloadItem): DownloadItem => {
  const rawProgressCheckpointEpoch = download.progressCheckpointEpoch as unknown;
  const normalizedProgressCheckpointEpoch = typeof rawProgressCheckpointEpoch === 'string'
    && /^(0|[1-9][0-9]*)$/.test(rawProgressCheckpointEpoch)
    ? rawProgressCheckpointEpoch
    : undefined;
  const invalidMediaCheckpointEpoch = download.isMedia === true
    && rawProgressCheckpointEpoch !== undefined
    && normalizedProgressCheckpointEpoch === undefined;
  const rawFraction = download.fraction as unknown;
  const normalizedFraction = typeof rawFraction === 'number'
    && Number.isFinite(rawFraction)
    && rawFraction >= 0
    && rawFraction <= 1
    && !invalidMediaCheckpointEpoch
    ? rawFraction
    : undefined;
  const rawDownloadedBytes = download.downloadedBytes as unknown;
  const normalizedDownloadedBytes = typeof rawDownloadedBytes === 'number'
    && Number.isFinite(rawDownloadedBytes)
    && rawDownloadedBytes >= 0
    && !invalidMediaCheckpointEpoch
    ? rawDownloadedBytes
    : undefined;
  const rawTotalBytes = download.totalBytes as unknown;
  const normalizedTotalBytes = typeof rawTotalBytes === 'number'
    && Number.isFinite(rawTotalBytes)
    && rawTotalBytes >= 0
    && !invalidMediaCheckpointEpoch
    ? rawTotalBytes
    : undefined;
  const rawTotalIsEstimate = download.totalIsEstimate as unknown;
  const normalizedTotalIsEstimate = typeof rawTotalIsEstimate === 'boolean'
    && !invalidMediaCheckpointEpoch
    ? rawTotalIsEstimate
    : undefined;
  const rawSeedRemaining = download.torrentSeedRemaining as unknown;
  const normalizedConnections = download.isTorrent === true ? undefined : download.connections;
  const normalizedSeedRemaining = typeof rawSeedRemaining === 'number' &&
    Number.isFinite(rawSeedRemaining) &&
    rawSeedRemaining >= 0
    ? rawSeedRemaining
    : undefined;
  const rawUploadedBytes = download.torrentUploadedBytes as unknown;
  const normalizedUploadedBytes = typeof rawUploadedBytes === 'number'
    && Number.isSafeInteger(rawUploadedBytes)
    && rawUploadedBytes >= 0
    ? rawUploadedBytes
    : rawUploadedBytes === undefined ? undefined : 0;
  const rawSeededSeconds = download.torrentSeededSeconds as unknown;
  const normalizedSeededSeconds = typeof rawSeededSeconds === 'number'
    && Number.isSafeInteger(rawSeededSeconds)
    && rawSeededSeconds >= 0
    ? rawSeededSeconds
    : rawSeededSeconds === undefined ? undefined : 0;
  const rawMaxPeers = download.torrentMaxPeers as unknown;
  const normalizedMaxPeers = typeof rawMaxPeers === 'number' &&
    Number.isInteger(rawMaxPeers) &&
    rawMaxPeers >= 0 &&
    rawMaxPeers <= 1000
    ? rawMaxPeers
    : undefined;
  const rawWebSeeds = download.torrentWebSeeds as unknown;
  const normalizedWebSeeds = Array.isArray(rawWebSeeds)
    ? rawWebSeeds.filter((seed): seed is { fileIndex: number; uri: string } =>
      !!seed && typeof seed === 'object' &&
      typeof (seed as { fileIndex?: unknown }).fileIndex === 'number' &&
      Number.isInteger((seed as { fileIndex: number }).fileIndex) &&
      (seed as { fileIndex: number }).fileIndex >= 1 &&
      typeof (seed as { uri?: unknown }).uri === 'string' &&
      (seed as { uri: string }).uri.length <= 2048
    ).slice(0, 256)
    : undefined;
  const rawNativeWebSeeds = download.torrentWebSeedsNative as unknown;
  const normalizedNativeWebSeeds = Array.isArray(rawNativeWebSeeds)
    ? rawNativeWebSeeds.filter((seed): seed is { fileIndex: number; uri: string } =>
      !!seed && typeof seed === 'object' &&
      typeof (seed as { fileIndex?: unknown }).fileIndex === 'number' &&
      Number.isInteger((seed as { fileIndex: number }).fileIndex) &&
      (seed as { fileIndex: number }).fileIndex >= 1 &&
      typeof (seed as { uri?: unknown }).uri === 'string' &&
      (seed as { uri: string }).uri.length <= 2048
    ).slice(0, 256)
    : undefined;
  const rawPeerSpeedLimit = download.torrentPeerSpeedLimit as unknown;
  const normalizedPeerSpeedLimit = typeof rawPeerSpeedLimit === 'string'
    ? normalizeSpeedLimitForBackend(rawPeerSpeedLimit) || undefined
    : undefined;
  const rawCheckIntegrity = download.torrentCheckIntegrity as unknown;
  const normalizedCheckIntegrity = typeof rawCheckIntegrity === 'boolean'
    ? rawCheckIntegrity
    : undefined;
  const rawTrackers = download.torrentTrackers as unknown;
  const normalizedTrackers = typeof rawTrackers === 'string' && rawTrackers.trim() && isValidTorrentTrackerList(rawTrackers)
    ? rawTrackers.trim()
    : undefined;
  const rawExcludeTrackers = download.torrentExcludeTrackers as unknown;
  const normalizedExcludeTrackers = typeof rawExcludeTrackers === 'string' && rawExcludeTrackers.trim() && isValidTorrentExcludeTrackerList(rawExcludeTrackers)
    ? rawExcludeTrackers.trim()
    : undefined;
  const rawTrackerConnectTimeout = download.torrentTrackerConnectTimeout as unknown;
  const normalizedTrackerConnectTimeout = normalizeTorrentTrackerTimeout(rawTrackerConnectTimeout);
  const rawTrackerTimeout = download.torrentTrackerTimeout as unknown;
  const normalizedTrackerTimeout = normalizeTorrentTrackerTimeout(rawTrackerTimeout);
  const rawTrackerInterval = download.torrentTrackerInterval as unknown;
  const normalizedTrackerInterval = normalizeTorrentTrackerInterval(rawTrackerInterval);
  const rawStopTimeout = download.torrentStopTimeout as unknown;
  const normalizedStopTimeout = typeof rawStopTimeout === 'number' &&
    Number.isInteger(rawStopTimeout) &&
    rawStopTimeout >= 0 &&
    rawStopTimeout <= MAX_TORRENT_STOP_TIMEOUT
    ? rawStopTimeout
    : undefined;
  const rawPrioritizePiece = download.torrentPrioritizePiece as unknown;
  const normalizedPrioritizePiece = typeof rawPrioritizePiece === 'string'
    ? normalizeTorrentPrioritizePiece(rawPrioritizePiece) || undefined
    : undefined;
  const rawRemoveUnselectedFile = download.torrentRemoveUnselectedFile as unknown;
  const normalizedRemoveUnselectedFile = typeof rawRemoveUnselectedFile === 'boolean'
    ? rawRemoveUnselectedFile
    : undefined;
  const rawEncryptionPolicy = download.torrentEncryptionPolicy as unknown;
  const normalizedEncryptionPolicy = normalizeTorrentEncryptionPolicy(rawEncryptionPolicy);
  const rawFileAllocation = download.torrentFileAllocation as unknown;
  const normalizedFileAllocation = normalizeTorrentFileAllocation(rawFileAllocation);
  const rawVerifyOnly = download.torrentVerifyOnly as unknown;
  const normalizedVerifyOnly = rawVerifyOnly === true ? true : undefined;
  const rawRelocationCheckPending = download.torrentRelocationCheckPending as unknown;
  const normalizedRelocationCheckPending = rawRelocationCheckPending === true ? true : undefined;
  const rawMoveDestination = download.torrentMoveDestination as unknown;
  const normalizedMoveDestination = typeof rawMoveDestination === 'string'
    && rawMoveDestination.trim()
    ? rawMoveDestination
    : undefined;
  const rawMoveRestoreStatus = download.torrentMoveRestoreStatus as unknown;
  const normalizedMoveRestoreStatus: DownloadStatus | undefined = download.status === 'moving' && (
    rawMoveRestoreStatus === 'paused'
    || rawMoveRestoreStatus === 'completed'
    || rawMoveRestoreStatus === 'failed'
  )
    ? rawMoveRestoreStatus as DownloadStatus
    : undefined;
  const recoveredMoveStatus = download.status === 'moving'
    ? normalizedMoveRestoreStatus || 'failed'
    : download.status;
  const rawVerifyRestoreStatus = download.torrentVerifyRestoreStatus as unknown;
  const normalizedVerifyRestoreStatus = normalizedVerifyOnly === true
    && typeof rawVerifyRestoreStatus === 'string'
    && ['paused', 'failed', 'completed'].includes(rawVerifyRestoreStatus)
    ? rawVerifyRestoreStatus
    : undefined;
  const torrentCredentialStateChanged = download.isTorrent === true && (
    download.username !== undefined
    || download.password !== undefined
    || download.headers !== undefined
    || download.cookies !== undefined
    || download.credentialsRequired !== undefined
  );
  const normalizedOptions = rawSeedRemaining !== normalizedSeedRemaining ||
    rawFraction !== normalizedFraction ||
    rawDownloadedBytes !== normalizedDownloadedBytes ||
    rawTotalBytes !== normalizedTotalBytes ||
    rawTotalIsEstimate !== normalizedTotalIsEstimate ||
    rawProgressCheckpointEpoch !== normalizedProgressCheckpointEpoch ||
    download.connections !== normalizedConnections ||
    rawUploadedBytes !== normalizedUploadedBytes ||
    rawSeededSeconds !== normalizedSeededSeconds ||
    rawWebSeeds !== normalizedWebSeeds ||
    rawNativeWebSeeds !== normalizedNativeWebSeeds ||
    rawMaxPeers !== normalizedMaxPeers ||
    rawPeerSpeedLimit !== normalizedPeerSpeedLimit ||
    rawCheckIntegrity !== normalizedCheckIntegrity ||
    rawTrackers !== normalizedTrackers ||
    rawExcludeTrackers !== normalizedExcludeTrackers ||
    rawTrackerConnectTimeout !== normalizedTrackerConnectTimeout ||
    rawTrackerTimeout !== normalizedTrackerTimeout ||
    rawTrackerInterval !== normalizedTrackerInterval ||
    rawStopTimeout !== normalizedStopTimeout ||
    rawPrioritizePiece !== normalizedPrioritizePiece ||
    rawRemoveUnselectedFile !== normalizedRemoveUnselectedFile ||
    rawEncryptionPolicy !== normalizedEncryptionPolicy ||
    rawFileAllocation !== normalizedFileAllocation ||
    rawVerifyOnly !== normalizedVerifyOnly ||
    rawRelocationCheckPending !== normalizedRelocationCheckPending ||
    rawMoveDestination !== normalizedMoveDestination ||
    rawMoveRestoreStatus !== normalizedMoveRestoreStatus ||
    recoveredMoveStatus !== download.status ||
    rawVerifyRestoreStatus !== normalizedVerifyRestoreStatus ||
    torrentCredentialStateChanged
      ? {
        ...download,
        fraction: normalizedFraction,
        downloadedBytes: normalizedDownloadedBytes,
        totalBytes: normalizedTotalBytes,
        totalIsEstimate: normalizedTotalIsEstimate,
        progressCheckpointEpoch: normalizedProgressCheckpointEpoch,
        ...(invalidMediaCheckpointEpoch && rawTotalIsEstimate === true ? { size: undefined } : {}),
        connections: normalizedConnections,
        status: recoveredMoveStatus,
        torrentSeedRemaining: normalizedSeedRemaining,
        torrentUploadedBytes: normalizedUploadedBytes,
        torrentSeededSeconds: normalizedSeededSeconds,
        torrentWebSeeds: normalizedWebSeeds,
        torrentWebSeedsNative: normalizedNativeWebSeeds,
        torrentMaxPeers: normalizedMaxPeers,
        torrentPeerSpeedLimit: normalizedPeerSpeedLimit,
        torrentCheckIntegrity: normalizedCheckIntegrity,
        torrentTrackers: normalizedTrackers,
        torrentExcludeTrackers: normalizedExcludeTrackers,
        torrentTrackerConnectTimeout: normalizedTrackerConnectTimeout,
        torrentTrackerTimeout: normalizedTrackerTimeout,
        torrentTrackerInterval: normalizedTrackerInterval,
        torrentStopTimeout: normalizedStopTimeout,
        torrentPrioritizePiece: normalizedPrioritizePiece,
        torrentRemoveUnselectedFile: normalizedRemoveUnselectedFile,
        torrentEncryptionPolicy: normalizedEncryptionPolicy,
        torrentFileAllocation: normalizedFileAllocation,
        torrentVerifyOnly: normalizedVerifyOnly,
        torrentRelocationCheckPending: normalizedRelocationCheckPending,
        torrentMoveDestination: normalizedMoveDestination,
        torrentMoveRestoreStatus: normalizedMoveRestoreStatus,
        torrentVerifyRestoreStatus: normalizedVerifyRestoreStatus,
        ...(download.isTorrent === true
          ? {
              username: undefined,
              password: undefined,
              headers: undefined,
              cookies: undefined,
              credentialsRequired: undefined,
            }
          : {})
      }
    : recoveredMoveStatus !== download.status
      ? { ...download, status: recoveredMoveStatus, torrentMoveRestoreStatus: normalizedMoveRestoreStatus }
      : download;

  return hasStaleTemporaryMediaEstimate(normalizedOptions)
    ? {
        ...normalizedOptions,
        // The old lifecycle could persist yt-dlp's temporary HLS estimate as
        // both the numeric denominator and the visible size. Neither value is
        // recoverable after the fact, so remove the false claim on startup.
        size: undefined,
        totalBytes: undefined,
        totalIsEstimate: undefined
      }
    : normalizedOptions;
};

export type { DownloadStatus };
export const MAIN_QUEUE_ID = '00000000-0000-0000-0000-000000000001';
const DEFAULT_MAIN_QUEUE_NAME = 'Main Queue';
const MAX_QUEUE_CONCURRENT = 12;

const queueNameKey = (name: string): string => name.trim().toLowerCase();

const normalizeQueueConcurrency = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  return value >= 1 && value <= MAX_QUEUE_CONCURRENT ? value : undefined;
};

type PersistedQueue = Omit<Queue, 'maxConcurrent'> & {
  maxConcurrent?: number | null;
};

const queueWithNormalizedConcurrency = (queue: PersistedQueue): Queue => {
  const maxConcurrent = normalizeQueueConcurrency(queue.maxConcurrent);
  return maxConcurrent === undefined
    ? { id: queue.id, name: queue.name, isMain: queue.isMain }
    : { id: queue.id, name: queue.name, isMain: queue.isMain, maxConcurrent };
};

export const normalizePersistedQueueState = (queues: PersistedQueue[]) => {
  const validQueues = queues.filter(queue =>
    queue && typeof queue.id === 'string' && typeof queue.name === 'string'
  ).map(queueWithNormalizedConcurrency);
  const persistedMain = validQueues.find(queue => queue.id === MAIN_QUEUE_ID)
    || validQueues.find(queue => queue.isMain);
  const persistedMainId = persistedMain?.id.trim();
  const mainName = persistedMain?.name.trim() || DEFAULT_MAIN_QUEUE_NAME;
  const normalizedMain: Queue = { id: MAIN_QUEUE_ID, name: mainName, isMain: true };
  if (persistedMain?.maxConcurrent !== undefined) {
    normalizedMain.maxConcurrent = persistedMain.maxConcurrent;
  }
  const normalized: Queue[] = [normalizedMain];
  const seenIds = new Set([MAIN_QUEUE_ID]);
  const seenNames = new Set([queueNameKey(mainName)]);
  const queueIdRemap = new Map<string, string>();
  if (persistedMainId && persistedMainId !== MAIN_QUEUE_ID) {
    queueIdRemap.set(persistedMainId, MAIN_QUEUE_ID);
  }

  for (const queue of validQueues) {
    const id = queue.id.trim();
    if (!id || id === MAIN_QUEUE_ID || id === persistedMainId || seenIds.has(id)) continue;
    if (queue.isMain) {
      queueIdRemap.set(id, MAIN_QUEUE_ID);
      continue;
    }
    let name = queue.name.trim() || `Queue ${id.slice(0, 8)}`;
    const baseName = name;
    let suffix = 2;
    while (seenNames.has(queueNameKey(name))) {
      name = `${baseName} (${suffix})`;
      suffix += 1;
    }
    seenIds.add(id);
    seenNames.add(queueNameKey(name));
    const normalizedQueue = { id, name, isMain: false } as Queue;
    if (queue.maxConcurrent !== undefined) {
      const maxConcurrent = normalizeQueueConcurrency(queue.maxConcurrent);
      if (maxConcurrent !== undefined) normalizedQueue.maxConcurrent = maxConcurrent;
    }
    normalized.push(normalizedQueue);
  }

  return { queues: normalized, queueIdRemap };
};

export const normalizePersistedQueues = (queues: PersistedQueue[]): Queue[] =>
  normalizePersistedQueueState(queues).queues;

const synchronizeQueueConcurrencyLimits = async (queues: Queue[]): Promise<void> => {
  await invoke('set_queue_concurrency_limits', {
    limits: queues.map(queue => ({
      id: queue.id,
      maxConcurrent: queue.maxConcurrent ?? null
    }))
  });
};

const sameQueueConcurrencyConfig = (left: Queue[], right: Queue[]): boolean =>
  left.length === right.length && left.every((queue, index) => {
    const other = right[index];
    return other !== undefined
      && queue.id === other.id
      && (queue.maxConcurrent ?? null) === (other.maxConcurrent ?? null);
  });

/** Transient in-memory decryption keys per download ID; never persisted to SQLite. */
const ephemeralMediaDecryptionConfigs = new Map<string, MediaDecryptionConfig>();

export type { DownloadItem, Queue };
export type ExtensionDownloadRequest = ExtensionDownload;
export type AddDownloadAction =
  | { type: 'start-now' }
  | { type: 'add-to-queue'; queueId: string };
export type DownloadDraft = Omit<DownloadItem, 'status' | 'queueId' | 'hasBeenDispatched'> & {
  /** Numeric format estimate supplied by the media Add window. */
  sizeBytes?: number;
  /** Transient user-supplied decryption keys; stripped before store/DB persistence. */
  decryptionConfig?: MediaDecryptionConfig;
};
export type PendingAddRequestContext = {
  version: number;
  handoffId?: string;
  replacesUrl?: string;
  referer: string;
  filename: string;
  headers: string;
  cookies: string;
  cookieScopes?: ExtensionCookieScope[];
  media: boolean;
  /** Explicit media mode is present only for a user/extension media handoff. */
  mediaMode?: MediaMode;
  torrent?: boolean;
  torrentPath?: string;
  torrentCacheId?: string;
};

export type MediaDiscoveryDisposition = 'applied' | 'queued' | 'stale' | 'retryable';

const MAX_PENDING_ADD_MEDIA_DISCOVERY_UPDATES = 64;

export type DeleteModalState = {
  isOpen: boolean;
  downloadIds?: string[];
};

interface DownloadState {
  isInitialized: boolean;
  removalJobs: Record<string, DownloadRemovalJob>;
  submittingRemovalIds: Set<string>;
  requestRemovals: (ids: string[], deleteAssets: boolean) => Promise<void>;
  applyRemovalJob: (job: DownloadRemovalJob) => void;
  retryRemoval: (id: string) => Promise<void>;
  downloads: DownloadItem[];
  groups: DownloadGroup[];
  createGroup: (name: string, destination: string, ids?: string[]) => Promise<DownloadGroup>;
  changeGroupDestination: (id: string, destination: string) => Promise<void>;
  assignToGroup: (ids: string[], groupId: string | undefined) => Promise<void>;
  resolveGroupForAdd: (id: string, destination: string) => Promise<DownloadGroup>;
  queues: Queue[];
  pendingOrder: string[];
  setPendingOrder: (order: string[]) => void;
  backendRegisteredIds: Set<string>;
  allocationPendingIds: Set<string>;
  registerBackendIds: (ids: string[]) => void;
  unregisterBackendIds: (ids: string[]) => void;
  setAllocationPending: (id: string, pending: boolean, lifecycleGeneration: string) => void;
  clearAllocationPending: (id: string) => void;
  applyProperties: (id: string, updates: Partial<DownloadItem>) => Promise<void>;
  setTorrentFileSelection: (
    id: string,
    selectedIndices: number[] | null,
    assertCurrent?: () => Promise<void>
  ) => Promise<void>;
  verifyTorrentData: (
    id: string,
    assertCurrent?: () => Promise<void>
  ) => Promise<void>;
  startSeedingTorrent: (
    id: string,
    assertCurrent?: () => Promise<void>
  ) => Promise<boolean>;
  moveInQueue: (ids: string | string[], direction: 'up' | 'down') => Promise<void>;
  moveManyInQueueToPosition: (
    ids: string | string[],
    queueId: string,
    targetIndex: number,
    beforeId?: string | null,
    selectedOrder?: readonly string[]
  ) => Promise<void>;
  removeFromQueue: (id: string) => Promise<void>;
  isAddModalOpen: boolean;
  pendingAddUrls: string;
  pendingAddReferer: string;
  pendingAddFilename: string;
  pendingAddHeaders: string;
  pendingAddCookies: string;
  pendingAddMediaUrls: string[];
  pendingAddTorrentUrls: string[];
  pendingAddBatch: boolean;
  pendingAddBatchName: string;
  pendingAddRequestContexts: Record<string, PendingAddRequestContext>;
  pendingAddRequestVersion: number;
  /** Extension handoffs received while the Add window is mutating its rows. */
  pendingAddHandoffs: ExtensionDownloadRequest[];
  /** Accepted media-discovery updates waiting for the current Add mutation. */
  pendingAddMediaDiscoveryUpdates: ExtensionMediaDiscoveryUpdate[];
  pendingAddModalBusy: boolean;
  selectedPropertiesDownloadId: string | null;
  toggleAddModal: (isOpen: boolean) => void;
  setPendingAddModalBusy: (busy: boolean) => void;
  releasePendingAddHandoffs: () => {
    handoffs: ExtensionDownloadRequest[];
    mediaDiscoveryUpdates: ExtensionMediaDiscoveryUpdate[];
  };
  openAddModalWithUrls: (
    urls: string,
    referer?: string | null,
    filename?: string | null,
    headers?: string | null,
    cookies?: string | null,
    media?: boolean,
    cookieScopes?: ExtensionCookieScope[] | null,
    batch?: boolean,
    batchName?: string | null,
    torrent?: boolean,
    torrentPath?: string,
    torrentCacheId?: string,
    handoffId?: string
  ) => void;
  handleExtensionDownload: (request: ExtensionDownloadRequest) => Promise<boolean>;
  handleStructuredDeepLink: (payload: DeepLinkHandoffPayload) => void;
  handleExtensionMediaDiscoveryUpdate: (
    update: ExtensionMediaDiscoveryUpdate
  ) => Promise<MediaDiscoveryDisposition>;
  deleteModalState: DeleteModalState;
  openDeleteModal: (downloadIds?: string | string[]) => void;
  closeDeleteModal: () => void;
  setSelectedPropertiesDownloadId: (id: string | null) => void;
  addDownload: (item: DownloadDraft, action: AddDownloadAction) => Promise<boolean>;
  replaceDownload: (id: string, updates: Partial<DownloadItem>, action: AddDownloadAction) => Promise<boolean>;
  updateDownload: (id: string, updates: Partial<DownloadItem>) => void;
  reassignCategoriesToOther: (
    fromCategories: readonly DownloadCategory[],
    settingsSnapshot?: DownloadLocationSettings
  ) => Promise<number>;
  removeDownload: (
    id: string,
    deleteFile?: boolean,
    preserveResumable?: boolean,
    assetRemovalPolicy?: DownloadAssetRemovalPolicy,
    replacement?: { item: DownloadItem; generation: string }
  ) => Promise<void>;
  pauseDownload: (id: string) => Promise<void>;
  stopAndSaveLiveRecording: (id: string) => Promise<boolean>;
  redownload: (id: string) => Promise<void>;
  resumeDownload: (id: string, options?: ResumeDownloadOptions) => Promise<boolean>;
  startSelected: (ids: string[]) => Promise<number>;
  startQueue: (queueId: string) => Promise<string[]>;
  /** IDs accepted by the backend queue while starting every download queue. */
  startAllWithOutcomes: () => Promise<string[]>;
  prepareQueuePause: (queueIds: ReadonlySet<string>, options?: { includeStaged: boolean }) => string[];
  pauseQueue: (queueId: string) => Promise<number>;
  startAll: () => Promise<number>;
  pauseAll: () => Promise<number>;
  assignToQueue: (ids: string[], queueId: string) => Promise<void>;
  setDownloadSpeedLimit: (id: string, limit: string | null) => Promise<void>;
  setTorrentUploadLimit: (id: string, limit: string | null) => Promise<void>;
  setTorrentPeerOptions: (
    id: string,
    maxPeers: string | null,
    peerSpeedLimit: string | null
  ) => Promise<void>;
  setQueueConcurrency: (id: string, maxConcurrent: number | null) => Promise<void>;
  addQueue: (name: string) => boolean;
  renameQueue: (id: string, name: string) => boolean;
  removeQueue: (id: string) => Promise<void>;
  resumePendingDownloads: () => Promise<void>;
  initDB: () => Promise<void>;
  
}

export const useDownloadStore = create<DownloadState>()(
  subscribeWithSelector((set, get) => {
  let groupMutationTail: Promise<unknown> = Promise.resolve();
  const runGroupMutation = <T,>(mutate: () => Promise<T>): Promise<T> => {
    const release = beginDownloadWork();
    if (!release) return Promise.reject(new Error(i18n.t($ => $.addDownloads.groupDestinationFailed)));
    const operation = groupMutationTail.then(mutate);
    groupMutationTail = operation.catch(() => undefined);
    return operation.finally(release);
  };

  const persistGroupChange = async (
    groups: DownloadGroup[],
    ids: string[] = [],
    groupId?: string
  ) => {
    if (!downloadPersistenceReady) throw new Error(i18n.t($ => $.addDownloads.groupDestinationFailed));
    const state = get();
    const selected = new Set(ids);
    const previousMembership = new Map<string, string | undefined>();
    const downloads = ids.length ? state.downloads.map(download => {
      if (!selected.has(download.id) || state.removalJobs[download.id] || download.groupId === groupId) {
        return download;
      }
      previousMembership.set(download.id, download.groupId);
      return { ...download, groupId };
    }) : state.downloads;
    if (groups === state.groups && previousMembership.size === 0) return;
    set({ groups, downloads });
    try {
      await commitDownloadState();
    } catch (error) {
      // Group commands are serialized, but transfers can report progress or
      // finish while the DB write is pending. Revert only the fields we own.
      set(current => ({
        groups: state.groups,
        downloads: previousMembership.size === 0 ? current.downloads : current.downloads.map(download =>
          previousMembership.has(download.id)
            ? { ...download, groupId: previousMembership.get(download.id) }
            : download
        )
      }));
      // A transfer checkpoint may already have queued a snapshot of the
      // optimistic membership. Drain the corrective snapshot before returning
      // the failure so that checkpoint cannot be the last durable state.
      await commitDownloadState().catch(() => undefined);
      throw error;
    }
  };

  const applyPropertiesInternal = async (
    id: string,
    updates: Partial<DownloadItem>,
    replacementQueueId?: string,
  ): Promise<void> => {
    await waitForPendingStartupResume();
    const initialItem = get().downloads.find(download => download.id === id);
    if (!initialItem) return;
    // Reject immutable identity edits before invalidating a live queued
    // dispatch. Validation after invalidation would cancel a legitimate
    // enqueue even though no mutation was accepted.
    if ((updates.fileName !== undefined || updates.destination !== undefined)
      && (initialItem.isTorrent === true || !['ready', 'staged'].includes(initialItem.status))) {
      throw new Error(i18n.t($ => $.properties.identityReadOnly));
    }
    const wasDispatching = await invalidateAndWaitForDispatch(id);
    const state = get();
    const item = state.downloads.find(d => d.id === id);
    if (!item) return;
    const previousItem = item;
    const previousPendingOrder = [...state.pendingOrder];
    const wasBackendRegistered = state.backendRegisteredIds.has(id);
    const commitProperties = async (): Promise<void> => {
      try {
        await commitDownloadState();
      } catch (error) {
        // A queued item may already have been detached before persistence
        // failed. Restore both projections, then rebuild the backend lifecycle
        // when the previous row owned one; restoring only the React object
        // would leave a visible queued row that can never dispatch.
        set(current => ({
          downloads: current.downloads.map(download =>
            download.id === id ? { ...previousItem, groupId: download.groupId } : download
          ),
          pendingOrder: previousPendingOrder,
          backendRegisteredIds: new Set(
            [...current.backendRegisteredIds].filter(registeredId => registeredId !== id)
          ),
        }));
        if ((wasBackendRegistered || wasDispatching) && previousItem.status === 'queued') {
          const restored = await dispatchItemInternal(id);
          if (!restored) {
            set(current => ({
              downloads: current.downloads.map(download =>
                download.id === id
                  ? { ...previousItem, groupId: download.groupId, status: 'failed' as const, hasBeenDispatched: false, lastError: errorMessage(error) }
                  : download
              ),
              pendingOrder: current.pendingOrder.filter(value => value !== id),
              backendRegisteredIds: new Set(
                [...current.backendRegisteredIds].filter(registeredId => registeredId !== id)
              ),
            }));
          }
        }
        throw error;
      }
    };
    const credentialsUpdated = (['username', 'password', 'cookies', 'headers'] as const)
      .some(field => Object.prototype.hasOwnProperty.call(updates, field));
    const nextUsernameMaterial = hasCredentialMaterial(
      Object.prototype.hasOwnProperty.call(updates, 'username') ? updates.username : item.username,
    );
    const nextCredentialMaterial = (['password', 'cookies', 'headers'] as const)
      .some(field => field === 'headers'
        ? hasCredentialBearingHeaders(
          Object.prototype.hasOwnProperty.call(updates, field) ? updates[field] : item[field]
        )
        : hasCredentialMaterial(
          Object.prototype.hasOwnProperty.call(updates, field) ? updates[field] : item[field]
        ));
    const identityUpdated = updates.fileName !== undefined || updates.destination !== undefined;
    const normalizedUpdates = {
      ...(updates.fileName === undefined
        ? updates
        : { ...updates, fileName: canonicalizeDownloadFileName(updates.fileName) }),
      ...(credentialsUpdated && nextCredentialMaterial
        ? { credentialsRequired: false }
        : credentialsUpdated && (nextUsernameMaterial || item.credentialsRequired === true)
          ? { credentialsRequired: true }
          : {}),
      ...(item.isTorrent === true
        ? {
            username: undefined,
            password: undefined,
            headers: undefined,
            cookies: undefined,
            credentialsRequired: undefined,
          }
        : {}),
      // A replacement fingerprint authorizes one exact destination identity.
      // Editing either part of that identity invalidates the authorization so
      // it cannot be replayed against a different path after persistence.
      ...(identityUpdated ? { replaceExistingFingerprint: undefined } : {}),
    };
    const disablingTorrentRemoval = item.isTorrent === true
      && normalizedUpdates.torrentRemoveUnselectedFile === false
      && item.torrentRemoveUnselectedFile !== false;

    if ((normalizedUpdates.fileName !== undefined || normalizedUpdates.destination !== undefined)
      && (item.isTorrent === true || !['ready', 'staged'].includes(item.status))) {
      throw new Error(i18n.t($ => $.properties.identityReadOnly));
    }

    if (
      item.status === 'downloading'
      || item.status === 'processing'
      || item.status === 'verifying'
      || item.status === 'seeding'
      || item.status === 'waitingToSeed'
      || item.status === 'retrying'
      || item.status === 'moving'
    ) {
      throw new Error(i18n.t($ => $.downloadTable.transferActive));
    }

    // Detach once and commit the replacement and queue change under the
    // same lifecycle lock. A queued row must not restart in its old queue.
    if (replacementQueueId && item.status !== 'completed'
      && (item.queueId || MAIN_QUEUE_ID) !== replacementQueueId
      && state.queues.some(queue => queue.id === replacementQueueId)) {
      if (wasBackendRegistered || item.status === 'paused') {
        await invoke('detach_download_for_reconfigure', { id });
        state.unregisterBackendIds([id]);
      }
      const latest = get().downloads.find(row => row.id === id);
      if (!latest || latest.status === 'completed') return;
      set(current => {
        const queueId = current.queues.some(queue => queue.id === replacementQueueId)
          ? replacementQueueId : MAIN_QUEUE_ID;
        const queuePosition = current.downloads.reduce((max, row) =>
          row.id !== id && (row.queueId || MAIN_QUEUE_ID) === queueId
            ? Math.max(max, row.queuePosition ?? 0) : max, -1) + 1;
        const downloads = current.downloads.map(row => row.id === id ? {
          ...row, ...normalizedUpdates, queueId, queuePosition,
          status: item.status === 'paused' ? 'paused' as const : 'staged' as const,
          hasBeenDispatched: false,
        } : row);
        return {
          downloads: reorderQueueWithPausedAtEnd(downloads, queueId),
          pendingOrder: current.pendingOrder.filter(value => value !== id)
        };
      });
      await commitProperties();
      return;
    }

    if (item.status === 'ready' || item.status === 'staged' || item.status === 'completed' || item.status === 'failed') {
      if (disablingTorrentRemoval) {
        await invoke('clear_torrent_removal_paths', { id });
      }
      const sameQueueStagingUpdate = replacementQueueId
        && (item.status === 'ready' || item.status === 'failed')
        ? { status: 'staged' as const, hasBeenDispatched: false }
        : {};
      state.updateDownload(id, { ...normalizedUpdates, ...sameQueueStagingUpdate });
      await commitProperties();
      return;
    }

    // Queued or Paused
    const isRegistered = state.backendRegisteredIds.has(id);

    if (item.status === 'queued') {
      if (isRegistered) {
        await invoke('detach_download_for_reconfigure', { id });
        state.unregisterBackendIds([id]);
        set(current => ({ pendingOrder: current.pendingOrder.filter(value => value !== id) }));
      }
      if (disablingTorrentRemoval) {
        await invoke('clear_torrent_removal_paths', { id });
      }
      state.updateDownload(id, normalizedUpdates);
      await commitProperties();
      if (isRegistered || wasDispatching) {
        const dispatched = await dispatchItemInternal(id);
        if (dispatched) {
          state.updateDownload(id, { hasBeenDispatched: true });
        } else {
          state.removeFromQueue(id);
        }
      }
    } else if (item.status === 'paused') {
      // The frontend deliberately removes paused rows from
      // backendRegisteredIds, but the backend keeps a paused Aria2 GID and
      // its old payload alive for an in-place resume. Any property change,
      // especially Torrent selection/output changes, must retire that
      // lifecycle or resume will silently use stale daemon options.
      try {
        await invoke('detach_download_for_reconfigure', { id });
      } catch (e) {
        console.error("Failed to detach for reconfigure:", e);
        throw e; // Preserve old properties if detach fails
      }
      if (isRegistered) state.unregisterBackendIds([id]);
      if (disablingTorrentRemoval) {
        await invoke('clear_torrent_removal_paths', { id });
      }
      state.updateDownload(id, normalizedUpdates);
      await commitProperties();
    } else {
      throw new Error(i18n.t($ => $.downloadTable.transferActive));
    }
  };

  const pauseStaleDispatchedDownload = async (id: string) => {
    setDownloadControlIntent(id, 'pause');
    try {
      const pauseApplied = await invoke('pause_download', { id }).catch(() => false);
      if (pauseApplied !== true) return;
      const latest = get().downloads.find(download => download.id === id);
      if (latest && latest.status !== 'completed' && latest.status !== 'failed') {
        get().updateDownload(id, { status: 'paused', speed: '-', eta: '-' });
        useDownloadProgressStore.getState().clearDownloadProgress(id);
        await commitDownloadState().catch(() => undefined);
      }
    } finally {
      clearDownloadControlIntent(id, 'pause');
    }
  };

  const resumeDownloadInternal = async (
    id: string,
    options: ResumeDownloadOptions = {}
  ): Promise<boolean> => {
    cancelPendingPostAction();
    await waitForPendingStartupResume();
    let targetItem = get().downloads.find(d => d.id === id);
    if (!targetItem) return false;

    let withoutSavedCredentials = false;
    let forceRequeue = options.forceRequeue === true;
    let preserveQueuePosition = options.preserveQueuePosition === true;

    const settings = useSettingsStore.getState();
    if (targetItem.credentialsRequired === true && targetItem.isTorrent !== true) {
      const login = getSiteLogin(targetItem.url, settings);
      if (
        login
        && !targetItem.password
        && !settings.keychainAccessReady
        && !settings.keychainPromptDismissed
      ) {
        // Do not silently discard a configured site login while access to its
        // password is unavailable. The user can grant access and retry, or
        // explicitly dismiss the prompt to opt into the credentialless path.
        settings.setShowKeychainModal(true);
        return false;
      }
      let keychainPassword: string | null = null;
      if (login && !targetItem.password && settings.keychainAccessReady) {
        try {
          keychainPassword = await invoke('get_keychain_password', { id: login.id });
        } catch (error) {
          console.warn('Could not fetch keychain password for resume:', error);
        }
      }
      if (credentialsNeedRecovery(targetItem, settings, keychainPassword)) {
        withoutSavedCredentials = true;
      }
      // A recovery marker means the paused/queued daemon lifecycle may still
      // contain a credentialless or otherwise stale payload. Always replace
      // it through fresh admission so keychain, browser-cookie, or newly
      // entered request credentials reach the backend.
      forceRequeue = true;
      preserveQueuePosition = true;
    } else if (targetItem.isTorrent === true && targetItem.credentialsRequired === true) {
      clearCredentialsRequired(id);
    }

    if (withoutSavedCredentials) {
      // A credentialless retry must not reuse secrets retained by an
      // in-memory row or by a paused daemon lifecycle. Requeueing below
      // creates a fresh backend lifecycle with the redacted payload.
      targetItem = prepareCredentiallessRetry(id, targetItem);
      if (!targetItem) return false;
    }

    setDownloadControlIntent(id, 'resume');
    let previousStatus = targetItem.status;
    try {
      if (forceRequeue) {
        // Fence any older enqueue before replacing a paused backend lifecycle.
        // Otherwise a late addUri result can win the race and make this
        // selection start outside the requested order.
        const { pendingDispatch } = await invalidateDispatch(id, true);
        if (pendingDispatch) await pendingDispatch;
        targetItem = get().downloads.find(download => download.id === id);
        if (
          !targetItem
          || (!canStartDownload(targetItem.status)
            && !(forceRequeue && targetItem.status === 'queued'))
        ) {
          clearDownloadControlIntent(id, 'resume');
          return false;
        }
        previousStatus = targetItem.status;
      }

      const currentTargetItem = targetItem;
      const targetQueueId = currentTargetItem.queueId || MAIN_QUEUE_ID;
      const queueControlGeneration = currentQueueControlGeneration(targetQueueId);
      const resumeGeneration = currentDownloadLifecycle(id);

      if (
        forceRequeue &&
        get().backendRegisteredIds.has(id)
      ) {
        await invoke('detach_download_for_reconfigure', { id });
        get().unregisterBackendIds([id]);
      }

      if (forceRequeue) {
        set(state => ({
          pendingOrder: state.pendingOrder.filter(value => value !== id)
        }));
      }

      if (!isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)) {
        clearDownloadControlIntent(id, 'resume');
        return false;
      }

      if (currentTargetItem.status === 'ready' || currentTargetItem.status === 'staged') {
        get().updateDownload(id, { status: 'queued', hasBeenDispatched: true });
        try {
          await commitDownloadState();
        } catch (error) {
          get().updateDownload(id, {
            status: currentTargetItem.status,
            hasBeenDispatched: false,
            lastError: errorMessage(error)
          });
          clearDownloadControlIntent(id, 'resume');
          return false;
        }
        const queuedItem = get().downloads.find(download => download.id === id);
        if (
          !queuedItem
          || queuedItem.status !== 'queued'
          || !isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)
        ) {
          if (queuedItem?.status === 'queued' && currentDownloadLifecycle(id) === resumeGeneration) {
            get().updateDownload(id, {
              status: !isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)
                ? 'paused'
                : currentTargetItem.status,
              hasBeenDispatched: false
            });
          }
          clearDownloadControlIntent(id, 'resume');
          return false;
        }
        if (await dispatchItemInternal(
          id,
          undefined,
          withoutSavedCredentials ? { withoutSavedCredentials: true } : undefined
        )) {
          if (!isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)) {
            if (downloadLifecycleOperations.get(id)?.kind !== 'pause') {
              await pauseStaleDispatchedDownload(id);
            }
            clearDownloadControlIntent(id, 'resume');
            return false;
          }
          return true;
        }
        const latest = get().downloads.find(download => download.id === id);
        if (
          latest?.status === 'queued' &&
          !(latest.lastError && isSystemProxyConfigurationError(latest.lastError)) &&
          currentDownloadLifecycle(id) === resumeGeneration
        ) {
          get().updateDownload(id, { status: currentTargetItem.status, hasBeenDispatched: false });
        }
        clearDownloadControlIntent(id, 'resume');
        return false;
      }

      const prevStatus = currentTargetItem.status;
      const queueItems = get().downloads.filter(d =>
        (d.queueId || MAIN_QUEUE_ID) === targetQueueId
      );
      const maxPos = queueItems.reduce((max, d) => Math.max(max, d.queuePosition ?? 0), -1);
      const queuePosition = preserveQueuePosition
        ? currentTargetItem.queuePosition
        : maxPos + 1;

      get().updateDownload(id, {
        status: 'queued',
        speed: '-',
        eta: '-',
        ...(queuePosition === undefined ? {} : { queuePosition }),
        lastTry: new Date().toISOString()
      });

      try {
        await commitDownloadState();
      } catch (error) {
        get().updateDownload(id, {
          status: prevStatus,
          lastError: errorMessage(error)
        });
        clearDownloadControlIntent(id, 'resume');
        return false;
      }

      const queuedItem = get().downloads.find(download => download.id === id);
      if (
        !queuedItem
        || queuedItem.status !== 'queued'
        || !isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)
      ) {
        if (queuedItem?.status === 'queued' && currentDownloadLifecycle(id) === resumeGeneration) {
          get().updateDownload(id, {
            status: !isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)
              ? 'paused'
              : prevStatus
          });
        }
        clearDownloadControlIntent(id, 'resume');
        return false;
      }

      const resumedExisting = forceRequeue
        ? false
        : await invoke('resume_download', {
            id,
            queueId: targetQueueId,
            lifecycleGeneration: resumeGeneration.toString()
          });
      if (currentDownloadLifecycle(id) !== resumeGeneration) {
        clearDownloadControlIntent(id, 'resume');
        return false;
      }
      if (resumedExisting && !isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)) {
        if (downloadLifecycleOperations.get(id)?.kind !== 'pause') {
          await pauseStaleDispatchedDownload(id);
        }
        clearDownloadControlIntent(id, 'resume');
        return false;
      }
      if (resumedExisting) {
        get().registerBackendIds([id]);
        const order = await invoke('get_pending_order', { queueId: targetQueueId }).catch(() => null);
        if (Array.isArray(order) && currentDownloadLifecycle(id) === resumeGeneration) {
          const storeState = get();
          const targetQueueIds = new Set(
            storeState.downloads
              .filter(download => (download.queueId || MAIN_QUEUE_ID) === targetQueueId)
              .map(download => download.id)
          );
          const otherQueuePending = storeState.pendingOrder.filter(pendingId => !targetQueueIds.has(pendingId));
          storeState.setPendingOrder([...new Set([...otherQueuePending, ...order])]);
        }
      }

      let dispatchSucceeded = resumedExisting;
      let dispatchGeneration = resumeGeneration;
      if (!dispatchSucceeded) {
        if (!isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)) {
          const latest = get().downloads.find(download => download.id === id);
          if (latest?.status === 'queued' && currentDownloadLifecycle(id) === resumeGeneration) {
            get().updateDownload(id, { status: 'paused', speed: '-', eta: '-' });
          }
          clearDownloadControlIntent(id, 'resume');
          return false;
        }
        get().unregisterBackendIds([id]);
        // A terminal aria2 gid is intentionally re-enqueued as a new
        // lifecycle. Advance and cancel the old generation before dispatching
        // so QueueManager does not reject the legitimate user retry as stale.
        await invalidateAndWaitForDispatch(id, true);
        dispatchGeneration = currentDownloadLifecycle(id);
        dispatchSucceeded = await dispatchItemInternal(
          id,
          undefined,
          withoutSavedCredentials ? { withoutSavedCredentials: true } : undefined
        );
        if (dispatchSucceeded && !isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)) {
          if (downloadLifecycleOperations.get(id)?.kind !== 'pause') {
            await pauseStaleDispatchedDownload(id);
          }
          clearDownloadControlIntent(id, 'resume');
          return false;
        }
      }

      if (dispatchSucceeded) {
        get().updateDownload(id, { hasBeenDispatched: true });
        return true;
      } else {
        const latest = get().downloads.find(download => download.id === id);
        const dispatchError = latest?.lastError;
        console.error("Failed to re-enqueue for resume:", dispatchError || "backend rejected the enqueue request");
        if (
          latest?.status === 'queued' &&
          currentDownloadLifecycle(id) === dispatchGeneration &&
          !(latest.lastError && isSystemProxyConfigurationError(latest.lastError))
        ) {
          get().updateDownload(id, {
            status: prevStatus,
            ...(dispatchError ? { lastError: dispatchError } : {})
          });
        }
        clearDownloadControlIntent(id, 'resume');
        return false;
      }
    } catch (e) {
      console.error("Failed to resume download:", e);
      const current = get().downloads.find(download => download.id === id);
      if (current?.status === 'queued') {
        get().updateDownload(id, {
          status: previousStatus,
          lastError: errorMessage(e)
        });
      } else if (current?.status === previousStatus) {
        // Detach can fail before the paused row is re-queued. Keep the row
        // retryable and retain the actual failure for the next user action.
        get().updateDownload(id, { lastError: errorMessage(e) });
      }
      clearDownloadControlIntent(id, 'resume');
      return false;
    }
  };

  const prepareStartAllQueueIds = (): string[] => {
    set(state => ({
      downloads: state.downloads.map(item =>
        item.queueId ? item : { ...item, queueId: MAIN_QUEUE_ID }
      )
    }));
    return Array.from(new Set(
      get().downloads
        .filter(item => item.status === 'queued' || canStartDownload(item.status))
        .map(item => item.queueId || MAIN_QUEUE_ID)
    ));
  };

  return {
  isInitialized: false,
  downloads: [],
  groups: [],
  createGroup: (name, destination, ids = []) => runGroupMutation(async () => {
    const state = get();
    const selected = new Set(ids);
    if (selected.size && !state.downloads.some(download => selected.has(download.id) && !state.removalJobs[download.id])) {
      throw new Error(i18n.t($ => $.addDownloads.groupDestinationFailed));
    }
    const existing = state.groups.find(group => group.name === name && group.destination === destination);
    const group = existing ?? { id: crypto.randomUUID(), name, destination };
    await persistGroupChange(existing ? state.groups : [...state.groups, group], ids, group.id);
    return group;
  }),
  changeGroupDestination: (id, destination) => runGroupMutation(async () => {
    const groups = get().groups;
    const group = groups.find(group => group.id === id);
    if (!group) throw new Error(i18n.t($ => $.addDownloads.groupDestinationFailed));
    if (group.destination === destination) return;
    await persistGroupChange(groups.map(group => group.id === id ? { ...group, destination } : group));
  }),
  assignToGroup: (ids, groupId) => runGroupMutation(async () => {
    const groups = get().groups;
    if (groupId && !groups.some(group => group.id === groupId)) {
      throw new Error(i18n.t($ => $.addDownloads.groupDestinationFailed));
    }
    await persistGroupChange(groups, ids, groupId);
  }),
  resolveGroupForAdd: async (id, destination) => {
    await groupMutationTail;
    const group = get().groups.find(candidate => candidate.id === id);
    if (!group || group.destination !== destination) {
      throw new Error(i18n.t($ => $.addDownloads.groupDestinationFailed));
    }
    return group;
  },
  queues: [{ id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true }],
  pendingOrder: [],
  setPendingOrder: (order) => set({ pendingOrder: order }),
  moveInQueue: (idOrIds, direction) => {
    const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
    if (ids.length === 0) return Promise.resolve();

    // Queue moves must be serialized per queue. Otherwise two optimistic
    // moves can calculate from the same order and the last RPC silently wins.
    const firstItem = get().downloads.find(download => ids.includes(download.id));
    if (!firstItem) return Promise.resolve();
    const queueId = firstItem.queueId || MAIN_QUEUE_ID;
    const previousOperation = queueReorderPromises.get(queueId) ?? Promise.resolve();
    const operation = previousOperation.catch(() => undefined).then(async () => {
      const allDownloads = get().downloads;
      const queueItems = queueItemsForReordering(allDownloads, queueId);

      const selectedItems = queueItems.filter(item => ids.includes(item.id));
      if (selectedItems.length === 0) return;

      const previousPositions = new Map([
        ...activeQueueItems(allDownloads, queueId),
        ...queueItems
      ].map(item => [item.id, item.queuePosition]));
      const unselectedItems = queueItems.filter(item => !ids.includes(item.id));
      const selectedIndices = selectedItems.map(item => queueItems.findIndex(d => d.id === item.id));
      const firstSelectedIndex = Math.min(...selectedIndices);

      let insertIndex = 0;
      if (direction === 'up') {
        insertIndex = Math.max(0, firstSelectedIndex - 1);
      } else {
        insertIndex = Math.min(unselectedItems.length, firstSelectedIndex + 1);
      }

      const rawReordered = [
        ...unselectedItems.slice(0, insertIndex),
        ...selectedItems,
        ...unselectedItems.slice(insertIndex)
      ];
      // Preserve the queue's paused-at-end partition so manual moves never
      // snap back when a later status update or restart normalizes the queue.
      const reordered = [
        ...rawReordered.filter(item => item.status !== 'paused'),
        ...rawReordered.filter(item => item.status === 'paused')
      ];
      if (reordered.every((item, index) => item.id === queueItems[index]?.id)) return;
      set(state => ({ downloads: applyQueueOrder(state.downloads, queueId, reordered) }));

      const pendingList = get().pendingOrder;
      const targetSet = pendingList.length > 0 ? new Set(pendingList) : get().backendRegisteredIds;
      const registeredIdsToMove = selectedItems
        .filter(item => targetSet.has(item.id))
        .map(item => item.id);
      if (registeredIdsToMove.length === 0) return;

      const registeredItems = queueItems.filter(item => targetSet.has(item.id));
      const registeredSelectedIds = new Set(registeredIdsToMove);
      const registeredDesiredOrder = reordered.filter(item => targetSet.has(item.id));
      const backendTargetIndex = targetIndexForDesiredOrder(
        registeredItems,
        registeredSelectedIds,
        registeredDesiredOrder
      );

      try {
        const order = await invoke('move_many_in_queue', {
          ids: registeredIdsToMove,
          queueId,
          direction: 'up',
          targetIndex: backendTargetIndex
        }) as string[];
        if (Array.isArray(order)) {
          const globalOrder = await invoke('get_pending_order', { queueId: null })
            .catch(() => null) as string[] | null;
          set(state => ({
            pendingOrder: Array.isArray(globalOrder)
              ? globalOrder
              : [
                  ...state.pendingOrder.filter(id => !order.includes(id)),
                  ...order
                ]
          }));
        }
      } catch (error) {
        console.error("Failed to move in queue backend:", error);
        // The backend operation is atomic. Restore only queue positions so a
        // progress/state event received while the RPC was in flight survives.
        set(state => ({
          downloads: state.downloads.map(download => previousPositions.has(download.id)
            ? { ...download, queuePosition: previousPositions.get(download.id) }
            : download)
        }));
        throw error;
      }
    });
    const trackedOperation = operation.finally(() => {
      if (queueReorderPromises.get(queueId) === trackedOperation) {
        queueReorderPromises.delete(queueId);
      }
    });
    queueReorderPromises.set(queueId, trackedOperation);
    return trackedOperation;
  },
  moveManyInQueueToPosition: (idOrIds, queueId, targetIndex, beforeId, selectedOrder) => {
    const requestedIds = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
    const ids = [...new Set(requestedIds)];
    const normalizedSelectedOrder = selectedOrder
      ? [...new Set(selectedOrder)].filter(id => ids.includes(id))
      : undefined;
    if (ids.length === 0) return Promise.resolve();

    // Dragging must be one serialized, atomic queue operation. This prevents
    // a second drag or a keyboard move from calculating against stale order
    // while the backend is still applying the first drop.
    const previousOperation = queueReorderPromises.get(queueId) ?? Promise.resolve();
    const operation = previousOperation.catch(() => undefined).then(async () => {
      const allDownloads = get().downloads;
      const queueItems = queueItemsForReordering(allDownloads, queueId);
      const selectedItems = normalizedSelectedOrder
        ? normalizedSelectedOrder
          .map(id => queueItems.find(item => item.id === id))
          .filter((item): item is DownloadItem => Boolean(item))
        : queueItems.filter(item => ids.includes(item.id));
      if (selectedItems.length === 0) return;

      const selectedIds = new Set(selectedItems.map(item => item.id));
      const previousPositions = new Map([
        ...activeQueueItems(allDownloads, queueId),
        ...queueItems
      ].map(item => [item.id, item.queuePosition]));
      const unselectedItems = queueItems.filter(item => !selectedIds.has(item.id));
      const anchoredTargetIndex = beforeId
        ? unselectedItems.findIndex(item => item.id === beforeId)
        : -1;
      const resolvedTargetIndex = anchoredTargetIndex >= 0
        ? anchoredTargetIndex
        : Math.max(0, Math.min(targetIndex, unselectedItems.length));
      const rawReordered = normalizedSelectedOrder
        ? [
            ...unselectedItems.slice(0, resolvedTargetIndex),
            ...selectedItems,
            ...unselectedItems.slice(resolvedTargetIndex)
          ]
        : moveSelectedBlockToIndex(queueItems, selectedIds, resolvedTargetIndex);
      // Preserve the queue's paused-at-end partition so manual drops never
      // snap back when a later status update or restart normalizes the queue.
      const reordered = [
        ...rawReordered.filter(item => item.status !== 'paused'),
        ...rawReordered.filter(item => item.status === 'paused')
      ];
      if (reordered.every((item, index) => item.id === queueItems[index]?.id)) return;
      set(state => ({ downloads: applyQueueOrder(state.downloads, queueId, reordered) }));

      const pendingList = get().pendingOrder;
      const targetSet = pendingList.length > 0 ? new Set(pendingList) : get().backendRegisteredIds;
      const registeredIdsToMove = selectedItems
        .filter(item => targetSet.has(item.id))
        .map(item => item.id);
      if (registeredIdsToMove.length === 0) return;

      const registeredItems = queueItems.filter(item => targetSet.has(item.id));
      const registeredSelectedIds = new Set(registeredIdsToMove);
      const registeredDesiredOrder = reordered.filter(item => targetSet.has(item.id));
      const backendTargetIndex = targetIndexForDesiredOrder(
        registeredItems,
        registeredSelectedIds,
        registeredDesiredOrder
      );

      try {
        const order = await invoke('move_many_in_queue', {
          ids: registeredIdsToMove,
          queueId,
          direction: 'up',
          targetIndex: backendTargetIndex
        }) as string[];
        if (Array.isArray(order)) {
          const globalOrder = await invoke('get_pending_order', { queueId: null })
            .catch(() => null) as string[] | null;
          set(state => ({
            pendingOrder: Array.isArray(globalOrder)
              ? globalOrder
              : [
                  ...state.pendingOrder.filter(id => !order.includes(id)),
                  ...order
                ]
          }));
        }
      } catch (error) {
        console.error("Failed to move queue block to position:", error);
        // The backend operation is atomic. Restore only queue positions so a
        // progress/state event received while the RPC was in flight survives.
        set(state => ({
          downloads: state.downloads.map(download => previousPositions.has(download.id)
            ? { ...download, queuePosition: previousPositions.get(download.id) }
            : download)
        }));
        throw error;
      }
    });
    const trackedOperation = operation.finally(() => {
      if (queueReorderPromises.get(queueId) === trackedOperation) {
        queueReorderPromises.delete(queueId);
      }
    });
    queueReorderPromises.set(queueId, trackedOperation);
    return trackedOperation;
  },
  removeFromQueue: async (id) => {
    try {
      await invoke('remove_from_queue', { id });
      set((state) => ({
        pendingOrder: state.pendingOrder.filter(x => x !== id)
      }));
    } catch (e) {
      console.error("Failed to remove item from queue:", e);
    }
  },
  removalJobs: {},
  submittingRemovalIds: new Set(),
  applyRemovalJob: (job) => {
    if (!job || typeof job.id !== 'string' || !Number.isSafeInteger(job.revision)
      || job.revision < 0 || !['pending', 'running', 'failed', 'completed'].includes(job.phase)) return;
    const currentJob = get().removalJobs[job.id];
    if (!shouldAcceptRemovalJob(currentJob, job)) return;
    set(state => {
      const hasDownload = state.downloads.some(item => item.id === job.id);
      const nextDownloads = job.phase === 'completed'
        ? (hasDownload ? state.downloads.filter(item => item.id !== job.id) : state.downloads)
        : job.phase === 'failed' && job.revision > 0
          ? (hasDownload ? state.downloads.map(item => item.id === job.id ? { ...item, status: 'failed' as const, speed: '-', eta: '-' } : item) : state.downloads)
          : state.downloads;
      const hasPending = state.pendingOrder.includes(job.id);
      const nextPendingOrder = hasPending ? state.pendingOrder.filter(id => id !== job.id) : state.pendingOrder;
      const hasAllocation = state.allocationPendingIds.has(job.id);
      const nextAllocationPendingIds = hasAllocation
        ? new Set([...state.allocationPendingIds].filter(id => id !== job.id))
        : state.allocationPendingIds;
      const hasRegistered = job.phase === 'completed' && state.backendRegisteredIds.has(job.id);
      const nextBackendRegisteredIds = hasRegistered
        ? new Set([...state.backendRegisteredIds].filter(id => id !== job.id))
        : state.backendRegisteredIds;

      return {
        removalJobs: { ...state.removalJobs, [job.id]: job },
        downloads: nextDownloads,
        pendingOrder: nextPendingOrder,
        allocationPendingIds: nextAllocationPendingIds,
        backendRegisteredIds: nextBackendRegisteredIds,
      };
    });
    if (job.phase === 'completed') useDownloadProgressStore.getState().resetDownloadProgress(job.id);
    syncSystemIntegrations();
  },
  requestRemovals: async (ids, deleteAssets) => {
    const selected = [...new Set(ids)].filter(id => {
      if (get().submittingRemovalIds.has(id)) return false;
      const existing = get().removalJobs[id];
      return !existing || existing.phase === 'failed';
    });
    // Close before any persistence, RPC, or filesystem work is awaited.
    get().closeDeleteModal();
    if (selected.length === 0) return;

    set(state => {
      const nextSubmitting = new Set(state.submittingRemovalIds);
      for (const id of selected) nextSubmitting.add(id);
      return { submittingRemovalIds: nextSubmitting };
    });

    for (const id of selected) {
      const existing = get().removalJobs[id];
      if (!existing || existing.revision === 0) {
        get().applyRemovalJob({ id, revision: 0, deleteAssets, phase: 'pending', error: null });
      }
    }

    await Promise.all(selected.map(id => runDownloadLifecycleOperation(id, 'background-remove', async () => {
      try {
        await waitForPendingStartupResume();
        await invalidateAndWaitForDispatch(id);
        await flushDownloadPersistence();
        const current = get().removalJobs[id];
        if (current && current.revision > 0 && current.phase !== 'failed') return;
        const jobs = await invoke('submit_download_removals', { ids: [id], deleteAssets });
        if (Array.isArray(jobs)) {
          for (const job of jobs) get().applyRemovalJob(job);
        }
      } catch {
        const current = get().removalJobs[id];
        if (current && current.revision > 0 && current.phase !== 'failed') return;
        get().applyRemovalJob({
          id,
          revision: current?.revision ?? 0,
          deleteAssets: current && current.revision > 0 ? current.deleteAssets : deleteAssets,
          phase: 'failed',
          error: (current && current.revision > 0 && current.error)
            ? current.error
            : i18n.t($ => $.downloads.removal.failed),
        });
      } finally {
        set(state => {
          if (!state.submittingRemovalIds.has(id)) return state;
          const nextSubmitting = new Set(state.submittingRemovalIds);
          nextSubmitting.delete(id);
          return { submittingRemovalIds: nextSubmitting };
        });
      }
    }, false)));
  },
  retryRemoval: async (id) => {
    const job = get().removalJobs[id];
    if (!job || job.phase !== 'failed' || get().submittingRemovalIds.has(id)) return;
    set(state => {
      const nextSubmitting = new Set(state.submittingRemovalIds);
      nextSubmitting.add(id);
      return { submittingRemovalIds: nextSubmitting };
    });
    await runDownloadLifecycleOperation(id, 'background-remove', async () => {
      try {
        const durable = await invoke('list_download_removals');
        const current = durable.find(entry => entry.id === id);
        if (current) {
          get().applyRemovalJob(current);
          if (current.phase === 'failed') {
            const updated = await invoke('retry_download_removal', { id });
            if (updated) get().applyRemovalJob(updated);
          } else if (current.phase !== 'completed') {
            await invoke('resume_download_removals');
          }
        } else {
          await waitForPendingStartupResume();
          await invalidateAndWaitForDispatch(id);
          await flushDownloadPersistence();
          const jobs = await invoke('submit_download_removals', { ids: [id], deleteAssets: job.deleteAssets });
          if (Array.isArray(jobs)) {
            for (const updated of jobs) get().applyRemovalJob(updated);
          }
        }
      } catch {
        const latest = get().removalJobs[id] ?? job;
        if (latest.revision > 0 && latest.phase !== 'failed') return;
        get().applyRemovalJob({
          ...latest,
          phase: 'failed',
          error: (latest.revision > 0 && latest.error)
            ? latest.error
            : i18n.t($ => $.downloads.removal.failed),
        });
      } finally {
        set(state => {
          if (!state.submittingRemovalIds.has(id)) return state;
          const nextSubmitting = new Set(state.submittingRemovalIds);
          nextSubmitting.delete(id);
          return { submittingRemovalIds: nextSubmitting };
        });
      }
    }, false);
  },
  backendRegisteredIds: new Set(),
  allocationPendingIds: new Set(),
  registerBackendIds: (ids) => set((state) => {
    const nextSet = new Set(state.backendRegisteredIds);
    for (const id of ids) nextSet.add(id);
    return { backendRegisteredIds: nextSet };
  }),
  unregisterBackendIds: (ids) => set((state) => {
    const nextSet = new Set(state.backendRegisteredIds);
    for (const id of ids) nextSet.delete(id);
    return { backendRegisteredIds: nextSet };
  }),
  setAllocationPending: (id, pending, lifecycleGeneration) => set((state) => {
    // Native allocation events can arrive while persisted rows are still
    // hydrating. Validate against the frontend lifecycle counter even when no
    // row exists yet, then retain the marker until that row is projected.
    if (lifecycleGeneration !== currentDownloadLifecycleGeneration(id)) return state;
    const nextSet = new Set(state.allocationPendingIds);
    if (pending) nextSet.add(id);
    else nextSet.delete(id);
    return { allocationPendingIds: nextSet };
  }),
  clearAllocationPending: (id) => set((state) => {
    if (!state.allocationPendingIds.has(id)) return state;
    const nextSet = new Set(state.allocationPendingIds);
    nextSet.delete(id);
    return { allocationPendingIds: nextSet };
  }),
  isAddModalOpen: false,
  pendingAddUrls: '',
  pendingAddReferer: '',
  pendingAddFilename: '',
  pendingAddHeaders: '',
  pendingAddCookies: '',
  pendingAddMediaUrls: [],
  pendingAddTorrentUrls: [],
  pendingAddBatch: false,
  pendingAddBatchName: '',
  pendingAddRequestContexts: {},
  pendingAddRequestVersion: 0,
  pendingAddHandoffs: [],
  pendingAddMediaDiscoveryUpdates: [],
  pendingAddModalBusy: false,
  selectedPropertiesDownloadId: null,
  deleteModalState: { isOpen: false },
  openDeleteModal: (downloadIds) => set((state) => {
    if (downloadIds === undefined) {
      return { deleteModalState: { isOpen: true, downloadIds: undefined } };
    }
    const rawIds = Array.isArray(downloadIds) ? downloadIds : [downloadIds];
    const filteredIds = [...new Set(rawIds)].filter(id => {
      if (state.submittingRemovalIds.has(id)) return false;
      const job = state.removalJobs[id];
      return !job || job.phase === 'failed';
    });
    if (filteredIds.length === 0) return state;
    return {
      deleteModalState: {
        isOpen: true,
        downloadIds: filteredIds,
      }
    };
  }),
  closeDeleteModal: () => set({ deleteModalState: { isOpen: false } }),
  toggleAddModal: (isOpen) => set((state) => ({
    isAddModalOpen: isOpen,
    pendingAddUrls: '',
    pendingAddReferer: '',
    pendingAddFilename: '',
    pendingAddHeaders: '',
    pendingAddCookies: '',
    pendingAddMediaUrls: [],
    pendingAddTorrentUrls: [],
    pendingAddBatch: false,
    pendingAddBatchName: '',
    pendingAddRequestContexts: {},
    pendingAddMediaDiscoveryUpdates: [],
    pendingAddModalBusy: isOpen ? state.pendingAddModalBusy : false,
    // Invalidate any in-flight Add-modal handoff even when the modal is
    // opened or closed without URLs.
    pendingAddRequestVersion: state.pendingAddRequestVersion + 1
  })),
  setPendingAddModalBusy: (busy) => set({ pendingAddModalBusy: busy }),
  releasePendingAddHandoffs: () => {
    let handoffs: ExtensionDownloadRequest[] = [];
    let mediaDiscoveryUpdates: ExtensionMediaDiscoveryUpdate[] = [];
    set(state => {
      handoffs = state.pendingAddHandoffs;
      mediaDiscoveryUpdates = state.pendingAddMediaDiscoveryUpdates;
      return {
        pendingAddHandoffs: [],
        pendingAddMediaDiscoveryUpdates: [],
        pendingAddModalBusy: false
      };
    });
    return { handoffs, mediaDiscoveryUpdates };
  },
  openAddModalWithUrls: (
    urls,
    referer,
    filename,
    headers,
    cookies,
    media = false,
    cookieScopes,
    batch = false,
    batchName,
    torrent = false,
    torrentPath,
    torrentCacheId,
    handoffId
  ) => set((state) => {
    const isAppending = state.isAddModalOpen && Boolean(state.pendingAddUrls);
    const existingUrls = isAppending ? state.pendingAddUrls : '';
    const mergedUrlLines: string[] = [];
    const seenMergedUrls = new Set<string>();
    for (const rawLine of [existingUrls, urls].filter(Boolean).join('\n').split('\n')) {
      const trimmedLine = rawLine.trim();
      if (!trimmedLine) continue;
      let normalizedLine = trimmedLine;
      const isLocalPath = trimmedLine.startsWith('/')
        || /^[a-z]:[\\/]/i.test(trimmedLine)
        || /^\\\\[^\\]+\\[^\\]+/.test(trimmedLine);
      if (!isLocalPath) {
        try {
          normalizedLine = new URL(trimmedLine).href;
        } catch {
          // Keep malformed inputs distinct by trimmed text.
        }
      }
      if (seenMergedUrls.has(normalizedLine)) continue;
      seenMergedUrls.add(normalizedLine);
      mergedUrlLines.push(trimmedLine);
    }
    const mergedUrls = mergedUrlLines.join('\n');
    const cleanReferer = referer?.trim() || '';
    const cleanFilename = filename?.trim() || '';
    const isExplicitMedia = media === true;
    const cleanHeaders = isExplicitMedia
      ? stripSensitiveMediaHeaders(headers)
      : (headers?.trim() || '');
    const cleanCookies = isExplicitMedia ? '' : (cookies?.trim() || '');
    // Keep the first modal request's grouping decision stable while later
    // handoffs append URLs. This avoids moving an already-visible destination
    // when a second request races with the user's Add-window setup.
    const nextBatch = isAppending ? state.pendingAddBatch : batch;
    const nextBatchName = nextBatch
      ? (isAppending ? state.pendingAddBatchName : batchName?.trim() || '')
      : '';
    const cleanCookieScopes = isExplicitMedia
      ? undefined
      : cookieScopes
          ?.map(scope => ({
            url: scope.url.trim(),
            cookies: scope.cookies.trim()
          }))
          .filter(scope => scope.url && scope.cookies);
    const requestVersion = state.pendingAddRequestVersion + 1;
    const pendingAddRequestContexts = isAppending
      ? { ...state.pendingAddRequestContexts }
      : {};
    const requestUrls = urls.split('\n').map(url => url.trim()).filter(Boolean);
    const allRequestUrlsMedia = requestUrls.length > 0 && requestUrls.every(url => {
      try {
        const normalizedUrl = new URL(url).href;
        const context = pendingAddRequestContexts[normalizedUrl];
        return isMediaUrl(normalizedUrl) || isDirectMediaManifestUrl(normalizedUrl) || context?.media === true;
      } catch {
        return false;
      }
    });
    // Every handoff gets a versioned row context, including an intentionally
    // empty one. Otherwise a later request for the same URL cannot clear stale
    // cookies/headers from an earlier capture, and batched React renders can
    // lose all but the most recent appended URL.
    for (const rawUrl of urls.split('\n')) {
      const trimmedUrl = rawUrl.trim();
      if (!trimmedUrl) continue;
      let key = trimmedUrl;
      const isLocalPath = trimmedUrl.startsWith('/')
        || /^[a-z]:[\\/]/i.test(trimmedUrl)
        || /^\\\\[^\\]+\\[^\\]+/.test(trimmedUrl);
      if (!isLocalPath) {
        try {
          key = new URL(trimmedUrl).href;
        } catch {
          // The Add modal will mark malformed input invalid; retain its original key here.
        }
      }
      const isAutomaticMedia = isMediaUrl(trimmedUrl) || isDirectMediaManifestUrl(trimmedUrl);
      const isItemMedia = isExplicitMedia || isAutomaticMedia;
      pendingAddRequestContexts[key] = {
        version: requestVersion,
        ...(handoffId ? { handoffId } : {}),
        referer: cleanReferer,
        filename: cleanFilename,
        headers: isItemMedia ? stripSensitiveMediaHeaders(cleanHeaders) : cleanHeaders,
        cookies: isItemMedia ? '' : cleanCookies,
        ...(cleanCookieScopes?.length && !isItemMedia ? { cookieScopes: cleanCookieScopes } : {}),
        media: isItemMedia,
        ...(isExplicitMedia ? { mediaMode: 'media' } : {}),
        ...(torrent ? { torrent: true } : {}),
        ...(torrentPath ? { torrentPath } : {}),
        ...(torrentCacheId ? { torrentCacheId } : {})
      };
    }
    const pendingAddMediaUrls = Object.entries(pendingAddRequestContexts)
      .filter(([, context]) => context.mediaMode === 'media')
      .map(([url]) => url);
    const pendingAddTorrentUrls = Object.entries(pendingAddRequestContexts)
      .filter(([, context]) => context.torrent)
      .map(([url]) => url);
    return {
      isAddModalOpen: true,
      pendingAddUrls: mergedUrls,
      pendingAddReferer: cleanReferer,
      pendingAddFilename: cleanFilename,
      pendingAddHeaders: allRequestUrlsMedia ? stripSensitiveMediaHeaders(cleanHeaders) : cleanHeaders,
      pendingAddCookies: isExplicitMedia || allRequestUrlsMedia ? '' : cleanCookies,
      pendingAddMediaUrls,
      pendingAddTorrentUrls,
      pendingAddBatch: nextBatch,
      pendingAddBatchName: nextBatchName,
      pendingAddRequestContexts,
      pendingAddRequestVersion: requestVersion
    };
  }),
  handleExtensionDownload: async (request) => {
    const urls = [...new Set(request.urls.map(url => url.trim()).filter(Boolean))];
    if (urls.length === 0) return true;

    const requestId = request.request_id?.trim();
    const isFallbackHandoff = fallbackExtensionHandoffs.has(request)
      || Boolean(requestId && fallbackExtensionRequestIds.has(requestId));
    if (requestId && !isFallbackHandoff && claimedExtensionRequestIds.has(requestId)) {
      resolvePendingAddHandoff(request.request_id);
      return true;
    }

    const openInAddModal = (targetRequest: ExtensionDownloadRequest, targetUrls: string[], surfaceWindow: boolean) => {
      // Explicit media authentication belongs to yt-dlp's configured browser
      // cookie source. Keep this frontend guard for events from older desktop or
      // extension builds; ordinary captured downloads retain their cookies.
      const cookies = targetRequest.media === true || targetUrls.length > 1 ? null : targetRequest.cookies;
      const headers = targetRequest.media === true || targetUrls.length > 1
        ? stripSensitiveMediaHeaders(targetRequest.headers) || null
        : targetRequest.headers;

      get().openAddModalWithUrls(
        targetUrls.join('\n'),
        targetRequest.referer,
        targetUrls.length === 1 ? targetRequest.filename : null,
        headers,
        cookies,
        targetRequest.media === true,
        targetRequest.media === true ? undefined : targetRequest.cookie_scopes,
        targetRequest.batch === true && targetUrls.length >= 2,
        targetRequest.batch_name,
        targetRequest.torrent === true,
        targetRequest.torrent_path || undefined,
        targetRequest.request_id || undefined,
        targetRequest.handoff_id || undefined
      );
      if (surfaceWindow) {
        invoke('show_main_window').catch(error => {
          console.warn('Failed to restore main window for Add Downloads modal:', error);
        });
      }
    };

    const queueFallbackInAddModal = (targetRequest: ExtensionDownloadRequest, targetUrls: string[]) => {
      if (isDownloadWorkAdmissionClosed()) {
        return;
      }
      if (get().pendingAddModalBusy) {
        const fallbackRequest: ExtensionDownloadRequest = {
          ...targetRequest,
          silent: false
        };
        fallbackExtensionHandoffs.add(fallbackRequest);
        const fallbackRequestId = fallbackRequest.request_id?.trim();
        if (fallbackRequestId) {
          fallbackExtensionRequestIds.add(fallbackRequestId);
        }
        set(state => ({
          pendingAddHandoffs: [
            ...state.pendingAddHandoffs,
            fallbackRequest
          ]
        }));
        invoke('show_main_window').catch(() => undefined);
        return;
      }
      openInAddModal(targetRequest, targetUrls, true);
    };

    const normalizedRequest: ExtensionDownloadRequest = { ...request, urls };
    if (isFallbackHandoff) {
      fallbackExtensionHandoffs.add(normalizedRequest);
    }

    // Add-window submission and duplicate resolution are asynchronous. Keep
    // incoming captures behind that short busy critical section instead of
    // racing with modal disk target checks or appending to snapshotted rows.
    if (get().pendingAddModalBusy) {
      const delivery = waitForPendingAddHandoff(request.request_id);
      set(state => {
        if (requestId && state.pendingAddHandoffs.some(item => item.request_id === requestId)) {
          return state;
        }
        return {
          pendingAddHandoffs: [
            ...state.pendingAddHandoffs,
            normalizedRequest
          ]
        };
      });
      await delivery;
      return true;
    }

    const settings = useSettingsStore.getState();
    if (!isFallbackHandoff && isEligibleForAutoStart(normalizedRequest, settings)) {
      const releaseWork = beginDownloadWork();
      if (!releaseWork) {
        // App exit has already closed download admission; do not claim or
        // acknowledge the handoff so the browser extension preserves its file.
        return false;
      }
      claimExtensionRequestId(requestId);
      // Acknowledge the browser extension immediately upon claiming ownership
      // so slow remote metadata probes never exceed EXTENSION_ACK_TIMEOUT (2s).
      // The download work barrier ensures app shutdown waits for admission.
      resolvePendingAddHandoff(request.request_id);

      void autoStartExtensionQueue(async () => {
        try {
          const outcome = await executeAutoStartExtensionDownload(normalizedRequest, {
            getSettings: () => useSettingsStore.getState(),
            getDownloads: () => get().downloads,
            isShuttingDown: isDownloadWorkAdmissionClosed,
            getPlatformOs: async () => (await getPlatformInfo()).os,
            getProxyArgs,
            getSiteLogin,
            getKeychainPassword: (loginId) => invoke('get_keychain_password', { id: loginId }),
            fetchMetadata: (args) => invoke('fetch_metadata', args),
            inspectTorrent: (args) => invoke('inspect_torrent', args),
            copyTorrentMetadata: (args) => invoke('copy_torrent_metadata', args),
            removeTorrentMetadata: (cacheId) => invoke('remove_torrent_metadata', { id: cacheId }),
            inspectDownloadTarget: (path) => invoke('inspect_download_target', { path }),
            addDownload: (draft) => get().addDownload(draft, { type: 'start-now' })
          });

          const persistAcknowledgedRequestOnShutdown = async () => {
            const targetUrl = urls[0];
            if (!targetUrl) return;
            const isTorrent = normalizedRequest.torrent === true
              || Boolean(normalizedRequest.torrent_path)
              || targetUrl.toLowerCase().startsWith('magnet:')
              || targetUrl.toLowerCase().split(/[?#]/)[0].endsWith('.torrent');
            const alreadySaved = get().downloads.some(download => download.url === targetUrl);
            if (alreadySaved) return;
            const fallbackName = canonicalizeDownloadFileName(
              normalizedRequest.filename?.trim() || fileNameFromUrl(targetUrl)
            );
            const refererHeader = normalizedRequest.referer?.trim()
              ? `Referer: ${normalizedRequest.referer.trim().replace(/[\r\n]/g, '')}`
              : '';
            const combinedHeaders = [refererHeader, normalizedRequest.headers?.trim() || '']
              .filter(Boolean)
              .join('\n');
            await get().addDownload({
              id: crypto.randomUUID(),
              url: targetUrl,
              fileName: fallbackName,
              category: categoryForFileName(
                fallbackName,
                isTorrent,
                useSettingsStore.getState().downloadCategories
              ),
              dateAdded: new Date().toISOString(),
              connections: isTorrent ? undefined : useSettingsStore.getState().perServerConnections,
              headers: isTorrent ? undefined : combinedHeaders || undefined,
              cookies: isTorrent ? undefined : normalizedRequest.cookies?.trim() || undefined,
              isMedia: false,
              isTorrent,
              torrentPath: normalizedRequest.torrent_path || undefined
            }, { type: 'add-to-queue', queueId: MAIN_QUEUE_ID }).catch(error => {
              console.error('Failed to stage acknowledged extension download during shutdown:', error);
            });
          };

          if (outcome.outcome === 'shutdown-aborted') {
            await persistAcknowledgedRequestOnShutdown();
            return;
          }
          if (outcome.outcome === 'started') {
            notifyAutoStartedDownload({ id: outcome.id, fileName: outcome.fileName });
            return;
          }
          if (outcome.outcome === 'persisted-not-started') {
            if (isDownloadWorkAdmissionClosed()) return;
            // The browser already handed off and cancelled its native download;
            // never leave a failed or blocked auto-start hidden in the tray.
            invoke('show_main_window').catch(() => undefined);
            if (!useSettingsStore.getState().showKeychainModal) {
              const row = get().downloads.find(download => download.id === outcome.id);
              notifyAutoStartFailure({
                id: outcome.id,
                fileName: outcome.fileName,
                error: row?.lastError
              });
            }
            return;
          }

          if (isDownloadWorkAdmissionClosed()) {
            await persistAcknowledgedRequestOnShutdown();
            return;
          }
          queueFallbackInAddModal(normalizedRequest, urls);
        } catch (error) {
          console.error('Unexpected error during auto-start download; falling back to Add window:', error);
          if (isDownloadWorkAdmissionClosed()) {
            const targetUrl = urls[0];
            if (targetUrl && !get().downloads.some(download => download.url === targetUrl)) {
              const isTorrent = normalizedRequest.torrent === true
                || Boolean(normalizedRequest.torrent_path)
                || targetUrl.toLowerCase().startsWith('magnet:')
                || targetUrl.toLowerCase().split(/[?#]/)[0].endsWith('.torrent');
              const fallbackName = canonicalizeDownloadFileName(
                normalizedRequest.filename?.trim() || fileNameFromUrl(targetUrl)
              );
              const refererHeader = normalizedRequest.referer?.trim()
                ? `Referer: ${normalizedRequest.referer.trim().replace(/[\r\n]/g, '')}`
                : '';
              const combinedHeaders = [refererHeader, normalizedRequest.headers?.trim() || '']
                .filter(Boolean)
                .join('\n');
              await get().addDownload({
                id: crypto.randomUUID(),
                url: targetUrl,
                fileName: fallbackName,
                category: categoryForFileName(
                fallbackName,
                isTorrent,
                useSettingsStore.getState().downloadCategories
              ),
                dateAdded: new Date().toISOString(),
                connections: isTorrent ? undefined : useSettingsStore.getState().perServerConnections,
                headers: isTorrent ? undefined : combinedHeaders || undefined,
                cookies: isTorrent ? undefined : normalizedRequest.cookies?.trim() || undefined,
                isMedia: false,
                isTorrent,
                torrentPath: normalizedRequest.torrent_path || undefined
              }, { type: 'add-to-queue', queueId: MAIN_QUEUE_ID }).catch(() => undefined);
            }
          } else {
            queueFallbackInAddModal(normalizedRequest, urls);
          }
        } finally {
          releaseWork();
        }
      });
      return true;
    }

    const mayHaveSkippedRestore = typeof normalizedRequest.window_restored === 'boolean'
      ? !normalizedRequest.window_restored
      : (
          settings.autoStartDownloads
          && !settings.askWhereToSaveEachFile
          && normalizedRequest.silent === true
          && normalizedRequest.media !== true
          && normalizedRequest.batch !== true
          && urls.length === 1
        );

    if (requestId) {
      fallbackExtensionRequestIds.delete(requestId);
    }
    claimExtensionRequestId(requestId);
    openInAddModal(normalizedRequest, urls, isFallbackHandoff || mayHaveSkippedRestore);
    // App-level acknowledgement is intentionally delayed until a queued
    // handoff has reached the reviewable Add window. A process exit or stalled
    // duplicate-resolution flow therefore leaves the extension request
    // ambiguous instead of acknowledging an item that only existed in memory.
    resolvePendingAddHandoff(request.request_id);
    return true;
  },
  handleStructuredDeepLink: (payload) => {
    const joinedUrls = Array.isArray(payload.urls) ? payload.urls.filter(Boolean).join('\n') : '';
    if (!joinedUrls) return;
    const isMedia = payload.mediaMode === 'media';
    const safeHeaders = payload.headers ? stripSensitiveMediaHeaders(payload.headers) : null;
    get().openAddModalWithUrls(
      joinedUrls,
      payload.referer ?? null,
      payload.filename ?? null,
      safeHeaders,
      null,
      isMedia
    );
  },
  handleExtensionMediaDiscoveryUpdate: async (update) => {
    const handoffId = update.handoff_id?.trim();
    const discoveredUrl = update.urls?.length === 1 ? update.urls[0]?.trim() : '';
    if (!handoffId || update.phase !== 'discovered' || !discoveredUrl) return 'retryable';

    const comparable = (url: string) => {
      try { return new URL(url).href; } catch { return url; }
    };
    const sameQueuedUpdate = (queued: ExtensionMediaDiscoveryUpdate) =>
      queued.handoff_id?.trim() === handoffId
      && queued.phase === update.phase
      && queued.urls?.length === 1
      && comparable(queued.urls[0]?.trim() || '') === comparable(discoveredUrl)
      && (queued.referer?.trim() || '') === (update.referer?.trim() || '')
      && (stripSensitiveMediaHeaders(queued.headers) || '')
        === (stripSensitiveMediaHeaders(update.headers) || '');

    let disposition: MediaDiscoveryDisposition = 'stale';

    set(state => {
      if (state.pendingAddModalBusy) {
        const queuedForHandoff = state.pendingAddMediaDiscoveryUpdates.find(
          candidate => candidate.handoff_id?.trim() === handoffId
        );
        if (queuedForHandoff) {
          disposition = sameQueuedUpdate(queuedForHandoff) ? 'queued' : 'retryable';
          return state;
        }
        if (state.pendingAddMediaDiscoveryUpdates.length >= MAX_PENDING_ADD_MEDIA_DISCOVERY_UPDATES) {
          disposition = 'retryable';
          return state;
        }
        disposition = 'queued';
        return {
          pendingAddMediaDiscoveryUpdates: [
            ...state.pendingAddMediaDiscoveryUpdates,
            update
          ]
        };
      }
      if (!state.isAddModalOpen) return state;
      const matchingEntry = Object.entries(state.pendingAddRequestContexts)
        .find(([, context]) => context.handoffId === handoffId && context.media === true);
      if (!matchingEntry) return state;

      const [currentUrl, currentContext] = matchingEntry;
      const nextUrl = discoveredUrl;
      const currentComparable = comparable(currentUrl);
      const nextComparable = comparable(nextUrl);
      // Native yt-dlp media sites (YouTube, Vimeo, Twitch, Reddit, etc.) already
      // expose full format/audio/subtitle trees through dedicated extractors. Do
      // not clobber them with a delayed raw manifest sniff.
      if (isMediaUrl(currentComparable)) {
        return state;
      }
      // Backend retries are idempotent, so a duplicate delivery of the same
      // discovered target must not create a new request version or restart
      // metadata work for an already-upgraded row.
      if (currentComparable === nextComparable) {
        disposition = 'applied';
        return state;
      }
      const existingDifferentContext = Object.entries(state.pendingAddRequestContexts)
        .some(([url, context]) => url !== currentUrl
          && context.handoffId !== handoffId
          && (() => {
            try { return new URL(url).href === nextComparable; } catch { return url === nextUrl; }
          })());
      if (existingDifferentContext) return state;

      const nextVersion = state.pendingAddRequestVersion + 1;
      const nextContexts = { ...state.pendingAddRequestContexts };
      delete nextContexts[currentUrl];
      nextContexts[nextComparable] = {
        ...currentContext,
        version: nextVersion,
        replacesUrl: currentComparable,
        referer: update.referer?.trim() || currentContext.referer,
        headers: stripSensitiveMediaHeaders(update.headers) || currentContext.headers,
        cookies: '',
        media: true,
        mediaMode: 'media',
        handoffId
      };
      const pendingAddUrls = state.pendingAddUrls
        .split('\n')
        .map(url => url.trim())
        .filter(Boolean)
        .map(url => {
          try {
            return new URL(url).href === currentComparable ? nextUrl : url;
          } catch {
            return url === currentUrl ? nextUrl : url;
          }
        })
        .filter((url, index, urls) => urls.findIndex(candidate => {
          try { return new URL(candidate).href === new URL(url).href; } catch { return candidate === url; }
        }) === index)
        .join('\n');
      const pendingAddMediaUrls = Object.entries(nextContexts)
        .filter(([, context]) => context.mediaMode === 'media')
        .map(([url]) => url);
      disposition = 'applied';
      return {
        pendingAddUrls,
        pendingAddReferer: nextContexts[nextComparable]?.referer || state.pendingAddReferer,
        pendingAddHeaders: nextContexts[nextComparable]?.headers || state.pendingAddHeaders,
        pendingAddCookies: '',
        pendingAddMediaUrls,
        pendingAddRequestContexts: nextContexts,
        pendingAddRequestVersion: nextVersion
      };
    });
    return disposition;
  },
  setSelectedPropertiesDownloadId: (id) => set({ selectedPropertiesDownloadId: id }),
  addDownload: async (item, action) => {
    cancelPendingPostAction();
    if (
      action.type === 'add-to-queue'
      && (deletingQueueIds.has(action.queueId) || !get().queues.some(queue => queue.id === action.queueId))
    ) {
      throw new Error('Queue no longer exists.');
    }
    const settings = useSettingsStore.getState();
    const canonicalFileName = canonicalizeDownloadFileName(item.fileName);
    const normalizedItem = {
      ...item,
      ...(item.isTorrent === true
        ? {
            username: undefined,
            password: undefined,
            headers: undefined,
            cookies: undefined,
            credentialsRequired: undefined,
          }
        : {}),
      fileName: canonicalFileName,
      category: categoryForFileName(
        canonicalFileName,
        item.isTorrent === true,
        settings.downloadCategories
      )
    };
    const destPath = await effectiveDestinationForItem(normalizedItem, settings);
    if (
      action.type === 'add-to-queue'
      && (deletingQueueIds.has(action.queueId) || !get().queues.some(queue => queue.id === action.queueId))
    ) {
      // The Add window can outlive a queue deletion in another view. Never
      // persist an orphaned staged row under a queue ID that no longer exists.
      throw new Error('Queue no longer exists.');
    }
    const queueId = action.type === 'add-to-queue' ? action.queueId : MAIN_QUEUE_ID;
    const queueItems = get().downloads.filter(download =>
      (download.queueId || MAIN_QUEUE_ID) === queueId
    );
    const maxPos = queueItems.reduce((max, d) => Math.max(max, d.queuePosition ?? 0), -1);
    const queuePosition = maxPos + 1;
    const { sizeBytes, decryptionConfig, ...downloadDraft } = normalizedItem;
    if (decryptionConfig && (decryptionConfig.cencKeys.length > 0 || decryptionConfig.hlsKey)) {
      ephemeralMediaDecryptionConfigs.set(normalizedItem.id, decryptionConfig);
    } else {
      ephemeralMediaDecryptionConfigs.delete(normalizedItem.id);
    }
    const ownedItem: DownloadItem = {
      ...downloadDraft,
      totalBytes: normalizedItem.totalBytes ?? sizeBytes,
      totalIsEstimate: normalizedItem.totalIsEstimate ?? (
        normalizedItem.isMedia === true && normalizedItem.size?.trim().startsWith('~')
      ),
      connections: normalizedItem.isTorrent === true
        ? undefined
        : resolveDownloadConnections(normalizedItem.connections, settings.perServerConnections),
      destination: destPath,
      status: action.type === 'add-to-queue' ? 'staged' : action.type === 'start-now' ? 'queued' : 'ready',
      queueId,
      queuePosition,
      hasBeenDispatched: false
    };
    advanceDownloadLifecycle(item.id);
    get().clearAllocationPending(item.id);
    useDownloadProgressStore.getState().resetDownloadProgress(item.id);
    set((state) => ({
      downloads: reorderQueueWithPausedAtEnd([...state.downloads, ownedItem], queueId)
    }));

    try {
      // Admission must not reach Aria2 or yt-dlp before the row and its queue
      // position are committed. If the process dies after this point, startup
      // recovery still has an authoritative row to resume.
      await commitDownloadState();
    } catch (error) {
      const message = errorMessage(error);
      console.error(`Failed to persist download ${item.id} before admission:`, error);
      get().updateDownload(item.id, { status: 'failed', lastError: message });
      return false;
    }

    if (action.type === 'add-to-queue') {
      info(`Download ${item.id} added to queue ${action.queueId}`);
      return true;
    } else if (action.type === 'start-now') {
      if (await dispatchItem(item.id)) {
        get().updateDownload(item.id, { hasBeenDispatched: true });
        info(`Download ${item.id} started`);
        return true;
      }
      const current = get().downloads.find(download => download.id === item.id);
      if (current && current.status === 'queued' && !current.hasBeenDispatched) {
        get().updateDownload(item.id, { status: 'ready' });
      }
      return false;
    }
    return false;
  },
  replaceDownload: (id, updates, action) => runDownloadLifecycleOperation(
    id,
    'replace',
    async () => {
      ephemeralMediaDecryptionConfigs.delete(id);
      cancelPendingPostAction();
      const replaceable = () => get().downloads.some(row => row.id === id && row.status !== 'completed');
      if (!replaceable()) return false;
      await applyPropertiesInternal(id, updates, action.type === 'add-to-queue' ? action.queueId : undefined);
      if (!replaceable()) return false;
      if (action.type === 'start-now') {
        const resumed = await resumeDownloadInternal(id);
        if (resumed) get().updateDownload(id, { hasBeenDispatched: true });
        return resumed;
      }
      return true;
    },
    false,
    preemptDispatch
  ),
  applyProperties: (id, updates) => runDownloadLifecycleOperation(
    id,
    'properties',
    () => applyPropertiesInternal(id, updates),
    false,
    preemptDispatch
  ),
  setTorrentFileSelection: (id, selectedIndices, assertCurrent) => runDownloadLifecycleOperation(
    id,
    'properties',
    async () => {
      if (assertCurrent) await assertCurrent();
      const current = get().downloads.find(download => download.id === id);
      if (!current || current.isTorrent !== true) {
        throw new Error('Torrent file selection is unavailable for this download');
      }
      const selection = await invoke('set_torrent_file_selection', {
        id,
        selected_indices: selectedIndices,
      });
      const selectedFiles = selection.files.filter(file => file.selected);
      const selected = selectedFiles.map(file => file.index);
      const allSelected = selection.files.length > 0 && selected.length === selection.files.length;
      const nextTorrentFileIndices = allSelected ? undefined : selected;
      const prevIndices = current.torrentFileIndices;
      const selectionChanged = (prevIndices === undefined) !== (nextTorrentFileIndices === undefined)
        || (prevIndices !== undefined
          && nextTorrentFileIndices !== undefined
          && (prevIndices.length !== nextTorrentFileIndices.length
            || prevIndices.some((index, pos) => index !== nextTorrentFileIndices[pos])));
      const selectedTotalBytes = selectedFiles.reduce(
        (sum, file) => sum + (Number.isFinite(file.length) && file.length > 0 ? file.length : 0),
        0
      );
      const hasCompletedBytes = selectedFiles.some(
        file => typeof file.completedLength === 'number' && Number.isFinite(file.completedLength)
      );
      const selectedCompletedBytes = hasCompletedBytes
        ? selectedFiles.reduce(
            (sum, file) => sum + (typeof file.completedLength === 'number'
              && Number.isFinite(file.completedLength)
              && file.completedLength > 0
              ? file.completedLength
              : 0),
            0
          )
        : undefined;
      const nextTotalBytes = selectedTotalBytes > 0 ? selectedTotalBytes : undefined;
      const nextDownloadedBytes = selectedCompletedBytes !== undefined
        ? Math.min(selectedCompletedBytes, nextTotalBytes ?? selectedCompletedBytes)
        : current.downloadedBytes !== undefined
          ? (nextTotalBytes !== undefined
              ? Math.min(current.downloadedBytes, nextTotalBytes)
              : current.downloadedBytes)
          : undefined;
      const nextFraction = nextTotalBytes && nextDownloadedBytes !== undefined
        ? Math.max(0, Math.min(1, nextDownloadedBytes / nextTotalBytes))
        : (selectionChanged ? undefined : current.fraction);
      if (selectionChanged || hasCompletedBytes) {
        // Clear cached live progress while keeping the monotonic fence so newly
        // selected undownloaded files do not remain clamped to 100%.
        useDownloadProgressStore
          .getState()
          .resetDownloadProgress(id, { preserveMonotonicFence: true });
      }
      // Native selection has committed. Closing Properties cannot cancel
      // the update to the main store or its durable snapshot.
      get().updateDownload(id, {
        torrentFileIndices: nextTorrentFileIndices,
        ...(nextTotalBytes !== undefined
          ? { totalBytes: nextTotalBytes, size: formatByteSize(nextTotalBytes) }
          : {}),
        ...(selectionChanged || hasCompletedBytes
          ? { downloadedBytes: nextDownloadedBytes, fraction: nextFraction }
          : {}),
      });
      await commitDownloadState();
    },
    false,
    preemptDispatch
  ),
  verifyTorrentData: (id, assertCurrent) => runDownloadLifecycleOperation(
    id,
    'resume',
    async () => {
      cancelPendingPostAction();
      if (assertCurrent) await assertCurrent();
      const item = get().downloads.find(download => download.id === id);
      if (!item || item.isTorrent !== true || !['paused', 'completed', 'failed'].includes(item.status)) {
        throw new Error('Pause the Torrent before verifying its data');
      }
      const previousVerifyOnly = item.torrentVerifyOnly;
      const previousRestoreStatus = item.torrentVerifyRestoreStatus;
      get().updateDownload(id, {
        torrentVerifyOnly: true,
        torrentVerifyRestoreStatus: item.status,
      });
      try {
        await invoke('verify_torrent_data', { id });
      } catch (verifyError) {
        const current = get().downloads.find(download => download.id === id);
        if (current?.status === item.status
          && current.torrentVerifyOnly === true
          && current.torrentVerifyRestoreStatus === item.status) {
          get().updateDownload(id, {
            torrentVerifyOnly: previousVerifyOnly,
            torrentVerifyRestoreStatus: previousRestoreStatus,
          });
          await commitDownloadState();
        }
        throw verifyError;
      }
    },
    false,
    preemptDispatch
  ),
  startSeedingTorrent: (id, assertCurrent) => runDownloadLifecycleOperation(
    id,
    'resume',
    async () => {
      cancelPendingPostAction();
      if (assertCurrent) await assertCurrent();
      const item = get().downloads.find(download => download.id === id);
      if (!item || item.isTorrent !== true || item.status !== 'completed') {
        throw new Error('Only completed Torrent downloads can start seeding');
      }
      const hasSeedTime = typeof item.torrentSeedTime === 'number' && Number.isFinite(item.torrentSeedTime) && item.torrentSeedTime > 0;
      const hasSeedRatio = typeof item.torrentSeedRatio === 'number' && Number.isFinite(item.torrentSeedRatio) && item.torrentSeedRatio > 0;
      const nextSeedTime = hasSeedTime ? item.torrentSeedTime : (hasSeedRatio ? undefined : 60);
      const nextSeedRatio = hasSeedRatio ? item.torrentSeedRatio : (hasSeedTime ? undefined : 1.0);
      const nextSeedRemaining = nextSeedTime;
      const previous = {
        status: item.status,
        hasBeenDispatched: item.hasBeenDispatched,
        lastError: item.lastError,
        lastErrorKind: item.lastErrorKind,
        torrentSeedTime: item.torrentSeedTime,
        torrentSeedRatio: item.torrentSeedRatio,
        torrentSeedRemaining: item.torrentSeedRemaining,
        torrentSeededSeconds: item.torrentSeededSeconds,
        torrentVerifyOnly: item.torrentVerifyOnly,
        torrentVerifyRestoreStatus: item.torrentVerifyRestoreStatus,
      };
      const lifecycleGeneration = advanceDownloadLifecycle(id);
      get().updateDownload(id, {
        status: 'ready',
        lastError: undefined,
        lastErrorKind: undefined,
        torrentSeedTime: nextSeedTime,
        torrentSeedRatio: nextSeedRatio,
        torrentSeedRemaining: nextSeedRemaining,
        torrentSeededSeconds: 0,
        torrentVerifyOnly: undefined,
        torrentVerifyRestoreStatus: undefined,
      });
      await commitDownloadState();
      try {
        const accepted = await dispatchItemInternal(id);
        if (!accepted) {
          const current = get().downloads.find(download => download.id === id);
          const dispatchError = current?.lastError;
          if (
            current
            && ['ready', 'failed'].includes(current.status)
            && isCurrentDownloadLifecycle(id, lifecycleGeneration)
          ) {
            get().updateDownload(id, previous);
            await commitDownloadState();
          }
          if (dispatchError) {
            throw new Error(dispatchError);
          }
          return false;
        }
        if (isCurrentDownloadLifecycle(id, lifecycleGeneration)) {
          get().updateDownload(id, { hasBeenDispatched: true });
        }
        return true;
      } catch (error) {
        const current = get().downloads.find(download => download.id === id);
        if (
          current
          && ['ready', 'failed'].includes(current.status)
          && isCurrentDownloadLifecycle(id, lifecycleGeneration)
        ) {
          get().updateDownload(id, previous);
          await commitDownloadState();
        }
        throw error;
      }
    },
    true,
    preemptDispatch
  ),
  reassignCategoriesToOther: async (fromCategories, settingsSnapshot) => {
    const targetSet = new Set(fromCategories.filter(cat => cat && cat !== 'Other'));
    if (targetSet.size === 0) return 0;
    const effectiveSettings = settingsSnapshot ?? useSettingsStore.getState();
    const materializedDestinations = new Map<string, string>();
    const previousState = new Map<
      string,
      { category: DownloadCategory; destination: string | undefined; materialized: string | undefined }
    >();

    // Materialize implicit automatic destinations before changing category to
    // 'Other' so existing files on disk remain openable, revealable, and
    // removable after the custom category rule is deleted. Re-check after
    // awaiting in case a concurrent download entered targetSet mid-resolution.
    for (let pass = 0; pass < 3; pass += 1) {
      const currentState = get();
      const unmaterialized = currentState.downloads.filter(
        download =>
          targetSet.has(download.category)
          && !currentState.removalJobs[download.id]
          && !download.destination?.trim()
          && !materializedDestinations.has(download.id)
      );
      if (unmaterialized.length === 0) break;
      await Promise.all(
        unmaterialized.map(async download => {
          const resolved = await resolveCategoryDestination(effectiveSettings, download.category);
          if (resolved) materializedDestinations.set(download.id, resolved);
        })
      );
    }

    set((state) => {
      let changed = false;
      const downloads = state.downloads.map((download) => {
        if (!targetSet.has(download.category) || state.removalJobs[download.id]) return download;
        const materialized = !download.destination?.trim()
          ? materializedDestinations.get(download.id)
          : undefined;
        changed = true;
        previousState.set(download.id, {
          category: download.category,
          destination: download.destination,
          materialized,
        });
        return materialized
          ? { ...download, category: 'Other', destination: materialized }
          : { ...download, category: 'Other' };
      });
      return changed ? { downloads } : { downloads: state.downloads };
    });

    if (previousState.size === 0) return 0;
    try {
      await commitDownloadState();
      return previousState.size;
    } catch (error) {
      // Revert only the exact mutations we made so concurrent updates (such as
      // move_torrent_data or Properties edits) are never clobbered.
      set(current => ({
        downloads: current.downloads.map(download => {
          const prev = previousState.get(download.id);
          if (!prev) return download;
          const nextCategory = download.category === 'Other' ? prev.category : download.category;
          const nextDestination = prev.materialized !== undefined
            && download.destination === prev.materialized
            ? prev.destination
            : download.destination;
          return { ...download, category: nextCategory, destination: nextDestination };
        })
      }));
      await commitDownloadState().catch(() => undefined);
      throw error;
    }
  },
  updateDownload: (id, updates) => {
    if (get().removalJobs[id] && updates.status !== 'completed') return;
    set((state) => {
      const current = state.downloads.find(download => download.id === id);
      if (!current) return { downloads: state.downloads };

      const downloads = state.downloads.map(d => d.id === id
        ? {
            ...d,
            ...updates,
            fraction: Object.prototype.hasOwnProperty.call(updates, 'fraction')
              ? updates.fraction
              : d.fraction
          }
        : d
      );
      const shouldNormalizeQueue = updates.status === 'paused' ||
        updates.status === 'queued' ||
        updates.status === 'staged';
      const updated = downloads.find(download => download.id === id) ?? current;

      return {
        downloads: shouldNormalizeQueue
          ? reorderQueueWithPausedAtEnd(downloads, updated.queueId || MAIN_QUEUE_ID)
          : downloads,
        ...(updates.status === 'paused'
          ? { pendingOrder: state.pendingOrder.filter(value => value !== id) }
          : {}),
        ...(updates.status && ['completed', 'failed', 'paused'].includes(updates.status)
          ? {
              allocationPendingIds: new Set(
                [...state.allocationPendingIds].filter(pendingId => pendingId !== id)
              )
            }
          : {})
      };
    });
    
    if (updates.status && ['completed', 'failed', 'paused'].includes(updates.status)) {
      if (updates.status === 'completed') {
        ephemeralMediaDecryptionConfigs.delete(id);
      }
      info(`Download ${id} status changed to ${updates.status}`);
      syncSystemIntegrations();
    } else if (updates.status === 'downloading' || updates.status === 'seeding') {
      info(`Download ${id} status changed to ${updates.status}`);
      syncSystemIntegrations();
    }
  },
  removeDownload: (id, deleteFile = false, preserveResumable = false, assetRemovalPolicy, replacement) => runDownloadLifecycleOperation(
    id,
    replacement ? 'remove-for-replacement' : `remove:${deleteFile}:${preserveResumable}:${assetRemovalPolicy ?? 'default'}`,
    async () => {
    await waitForPendingStartupResume();
    const assertReplacementCurrent = (generation: string) => {
      if (!replacement) return;
      const expected = replacement.item;
      const row = get().downloads.find(candidate => candidate.id === id);
      if (!row || row.id !== expected.id || generation !== currentDownloadLifecycleGeneration(id)
        || row.url !== expected.url || row.status !== expected.status
        || row.destination !== expected.destination || row.fileName !== expected.fileName
        || row.dateAdded !== expected.dateAdded || row.groupId !== expected.groupId
        || row.torrentInfoHash !== expected.torrentInfoHash || row.isMedia !== expected.isMedia) {
        throw new Error(i18n.t($ => $.addDownloads.cannotReplace, { file: expected.fileName }));
      }
    };
    if (replacement) assertReplacementCurrent(replacement.generation);
    clearDownloadControlIntent(id);
    const { generation, pendingDispatch } = await invalidateDispatch(id);
    if (pendingDispatch) {
      await pendingDispatch;
    }
    assertReplacementCurrent(generation.toString());
    // The native command classifies PermanentIfUnfinished from the durable
    // row. Flush the current UI snapshot only after invalidating and joining
    // any pending dispatch, so a status transition from that dispatch cannot
    // leave SQLite behind the state used for native removal.
    if (deleteFile && !preserveResumable && assetRemovalPolicy === 'permanentIfUnfinished') {
      await flushDownloadPersistence();
    }
    const item = get().downloads.find(d => d.id === id);

    if (
      deleteFile
      && !preserveResumable
      && item?.isMedia === true
      && item.status !== 'completed'
    ) {
      // Persist checkpoint invalidation before native deletion can remove
      // yt-dlp resume assets. If cleanup fails, losing the displayed estimate
      // is conservative; restoring progress for deleted bytes after a crash is
      // not. A failed commit must stop cleanup, just like failed admission.
      invalidateDownloadProgressCheckpoint(id);
      useDownloadProgressStore.getState().resetDownloadProgress(id);
      get().updateDownload(id, {
        fraction: undefined,
        downloadedBytes: undefined,
        totalBytes: undefined,
        totalIsEstimate: undefined,
        ...(item.totalIsEstimate === true ? { size: undefined } : {})
      });
      await commitDownloadState();
    }

    if (item) {
      assertReplacementCurrent(generation.toString());
      await invoke('remove_download', {
        id,
        deleteAssets: deleteFile,
        preserveResumable,
        ...(assetRemovalPolicy ? { assetRemovalPolicy } : {})
      });
    }

    set((state) => ({
      downloads: state.downloads.filter(d => d.id !== id),
      pendingOrder: state.pendingOrder.filter(x => x !== id),
      backendRegisteredIds: new Set(
        Array.from(state.backendRegisteredIds).filter(registeredId => registeredId !== id)
      ),
      allocationPendingIds: new Set(
        Array.from(state.allocationPendingIds).filter(pendingId => pendingId !== id)
      )
    }));
    try {
      await commitDownloadState();
    } catch (error) {
      const message = errorMessage(error);
      console.error(`Failed to persist removal of ${id}:`, error);
      if (item) {
        set(state => state.downloads.some(download => download.id === id)
          ? {}
          : {
              downloads: [...state.downloads, {
                ...item,
                status: 'failed' as const,
                lastError: message,
                hasBeenDispatched: false
              }]
            });
      }
      throw error;
    }
    ephemeralMediaDecryptionConfigs.delete(id);
    useDownloadProgressStore.getState().resetDownloadProgress(id);
    info(`Download ${id} removed`);
    syncSystemIntegrations();
    },
    !replacement,
    preemptDispatch
  ),
  pauseDownload: (id) => runDownloadLifecycleOperation(id, 'pause', async () => {
    if (!get().downloads.some(download => download.id === id)) return;
    setDownloadControlIntent(id, 'pause');
    const { generation, pendingDispatch } = await invalidateDispatch(id);
    try {
      // Fence startup's queued batch before joining it. If enqueue_many has
      // already crossed the IPC boundary, recovery will cancel its stale
      // lifecycle before this pause reaches the backend.
      await waitForPendingStartupResume();
      if (!get().downloads.some(download => download.id === id)) return;

      if (pendingDispatch) {
        await pendingDispatch;
      }

      const pauseApplied = await invoke('pause_download', { id });

      if (!isCurrentDownloadLifecycle(id, generation)) return;
      // Completion can win after the UI snapshots an active row but before
      // Aria2 processes forcePause. The native command reconciles that
      // terminal state and reports false so a stale frontend snapshot cannot
      // overwrite Completed with Paused in memory or durable storage. A row
      // that is still queued/staged but has no native ownership is different:
      // it never reached the backend queue, so preserve the user's pause
      // locally instead of leaving an unstartable-looking row staged.
      if (pauseApplied === false) {
        const current = get().downloads.find(download => download.id === id);
        const hasNativeOwnership = get().backendRegisteredIds.has(id) ||
          get().pendingOrder.includes(id);
        if (
          current &&
          (current.status === 'queued' || current.status === 'staged') &&
          !hasNativeOwnership
        ) {
          get().updateDownload(id, { status: 'paused', speed: '-', eta: '-' });
          useDownloadProgressStore.getState().clearDownloadProgress(id);
          await commitDownloadState();
        }
        return;
      }
      const current = get().downloads.find(download => download.id === id);
      if (current && current.status !== 'completed' && current.status !== 'failed') {
        get().updateDownload(id, { status: 'paused', speed: '-', eta: '-' });
        useDownloadProgressStore.getState().clearDownloadProgress(id);
        await commitDownloadState();
      }
    } finally {
      clearDownloadControlIntent(id, 'pause');
    }
  }, true, preemptStartSelected),
  stopAndSaveLiveRecording: async (id) => {
    const item = get().downloads.find(download => download.id === id);
    if (!item || item.isMedia !== true || item.status !== 'downloading') {
      return false;
    }
    info(`Requesting graceful live recording finalization for ${id}`);
    return invoke('stop_and_save_live_recording', { id });
  },
  redownload: (id) => runDownloadLifecycleOperation(id, 'redownload', async () => {
    cancelPendingPostAction();
    await waitForPendingStartupResume();
    const targetItem = get().downloads.find(d => d.id === id);
    if (!targetItem) {
      throw new Error(i18n.t($ => $.downloadTable.redownloadNotFound));
    }

    if (!['completed', 'failed', 'paused'].includes(targetItem.status)) {
      throw new Error(i18n.t($ => $.downloadTable.redownloadActive, {
        status: i18n.t($ => $.downloads.status[targetItem.status])
      }));
    }

    const url = targetItem.url?.trim();
    if (!url) throw new Error(i18n.t($ => $.downloadTable.originalUrlMissing));

    const targetQueueId = targetItem.queueId || MAIN_QUEUE_ID;
    const queueControlGeneration = currentQueueControlGeneration(targetQueueId);
    setDownloadControlIntent(id, 'resume');
    await invalidateAndWaitForDispatch(id);

    // Remove from backend to clear its state and delete the existing file so we can overwrite
    try {
      await invoke('remove_download', {
        id,
        deleteAssets: true,
        ...(targetItem.isTorrent || isUsenetReference(url) ? { redownload: true } : {}),
      });
      get().unregisterBackendIds([id]);
    } catch (e) {
      console.warn("Could not remove old download from backend", e);
      clearDownloadControlIntent(id, 'resume');
      throw e;
    }

    if (!isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)) {
      get().updateDownload(id, {
        status: 'paused',
        fraction: 0,
        speed: '-',
        eta: '-',
        downloadedBytes: undefined,
        totalBytes: undefined,
        totalIsEstimate: undefined,
        hasBeenDispatched: false
      });
      useDownloadProgressStore
        .getState()
        .resetDownloadProgress(id, { preserveMonotonicFence: true });
      await commitDownloadState().catch(() => undefined);
      clearDownloadControlIntent(id, 'resume');
      return;
    }

    get().updateDownload(id, {
      status: 'queued',
      fraction: 0,
      speed: '-',
      eta: '-',
      downloadedBytes: undefined,
      totalBytes: undefined,
      totalIsEstimate: undefined,
      hasBeenDispatched: false,
      dateAdded: new Date().toISOString()
    });
    useDownloadProgressStore
      .getState()
      .resetDownloadProgress(id, { preserveMonotonicFence: true });

    await commitDownloadState();

    if (!isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)) {
      get().updateDownload(id, { status: 'paused', speed: '-', eta: '-' });
      await commitDownloadState().catch(() => undefined);
      clearDownloadControlIntent(id, 'resume');
      return;
    }

    const redownloadGeneration = currentDownloadLifecycle(id);
    if (!await dispatchItemInternal(id)) {
      console.error("Failed to enqueue redownload");
      const latest = get().downloads.find(download => download.id === id);
      if (
        latest?.status === 'queued' &&
        currentDownloadLifecycle(id) === redownloadGeneration &&
        !(latest.lastError && isSystemProxyConfigurationError(latest.lastError))
      ) {
        get().updateDownload(id, { status: 'failed' });
      }
      clearDownloadControlIntent(id, 'resume');
    } else if (!isCurrentQueueControlGeneration(targetQueueId, queueControlGeneration)) {
      if (downloadLifecycleOperations.get(id)?.kind !== 'pause') {
        await pauseStaleDispatchedDownload(id);
      }
      clearDownloadControlIntent(id, 'resume');
    } else {
      get().updateDownload(id, { hasBeenDispatched: true });
      info(`Download ${id} redownloaded (queued)`);
    }
  }, true, preemptDispatch),
  resumeDownload: (id, options) => runDownloadLifecycleOperation(
    id,
    'resume',
    () => resumeDownloadInternal(id, options),
    true,
    preemptDispatch
  ),
  startSelected: (ids) => {
    cancelPendingPostAction();
    const orderedIds = [...new Set(ids)].filter(id => !get().removalJobs[id]);
    if (orderedIds.length === 0) return Promise.resolve(0);

    return runDownloadLifecycleOperations(orderedIds, 'start-selected', async () => {
      await waitForPendingStartupResume();
      const selectedByQueue = new Map<string, string[]>();
      for (const id of orderedIds) {
        const item = get().downloads.find(download => download.id === id);
        if (!item || !canStartDownload(item.status)) continue;
        const queueId = item.queueId || MAIN_QUEUE_ID;
        if (deletingQueueIds.has(queueId)) continue;
        const queueIds = selectedByQueue.get(queueId) || [];
        queueIds.push(id);
        selectedByQueue.set(queueId, queueIds);
      }

      // Observe (do not advance) each queue's control generation so starting a
      // selection does not abort an unrelated in-flight startQueue, while a
      // later pauseQueue still preempts both.
      const selectedQueueGenerations = new Map(
        Array.from(selectedByQueue.keys(), queueId => [
          queueId,
          currentQueueControlGeneration(queueId)
        ] as const)
      );

      const dispatchHolds = new Map<string, string>();
      const expiredDispatchHolds = new Set<string>();
      let dispatchHoldRefresh: ReturnType<typeof setInterval> | undefined;

      const ensureDispatchHold = async (queueId: string): Promise<void> => {
        const token = dispatchHolds.get(queueId);
        if (!token || expiredDispatchHolds.has(queueId)) {
          throw new Error('Selected queue start lost its dispatch-order lease');
        }
        const renewed = await invoke('renew_queue_dispatch_hold', { queueId, token }) as boolean;
        if (!renewed) {
          expiredDispatchHolds.add(queueId);
          throw new Error('Selected queue start lost its dispatch-order lease');
        }
      };

      try {
        // Hold each affected queue before changing or re-enqueueing any
        // selected row. The backend lease is queue-scoped, so unrelated
        // queues remain eligible while this selection is assembled.
        for (const queueId of selectedByQueue.keys()) {
          const token = await invoke('begin_queue_dispatch_hold', { queueId }) as string;
          if (!token) throw new Error('Could not reserve selected queue order');
          dispatchHolds.set(queueId, token);
        }

        dispatchHoldRefresh = setInterval(() => {
          for (const [queueId, token] of dispatchHolds) {
            void invoke('renew_queue_dispatch_hold', { queueId, token })
              .then(active => {
                if (!active) expiredDispatchHolds.add(queueId);
              })
              .catch(error => {
                console.warn('Could not refresh selected queue dispatch lease:', error);
              });
          }
        }, QUEUE_START_BATCH_HOLD_REFRESH_MS);

        let startedCount = 0;
        const startedByQueue = new Map<string, string[]>();
        for (const id of orderedIds) {
          const current = get().downloads.find(download => download.id === id);
          if (!current || !canStartDownload(current.status)) continue;
          const queueId = current.queueId || MAIN_QUEUE_ID;
          const generation = selectedQueueGenerations.get(queueId);
          if (generation === undefined || !isCurrentQueueControlGeneration(queueId, generation)) {
            continue;
          }
          await ensureDispatchHold(queueId);
          const resumed = await resumeDownloadInternal(id, {
            preserveQueuePosition: true,
            forceRequeue: true
          });
          if (resumed && !isCurrentQueueControlGeneration(queueId, generation)) {
            // A queue pause can win while this item's requeue is in flight. The
            // pause action is allowed to preempt this bulk-start operation so
            // this item cannot remain running after the user's pause request.
            await get().pauseDownload(id);
            continue;
          }
          if (resumed) {
            startedCount += 1;
            const startedIds = startedByQueue.get(queueId) || [];
            startedIds.push(id);
            startedByQueue.set(queueId, startedIds);

            // The queue hold prevents a newly enqueued item or older pending
            // work from consuming capacity before this block is fully ordered.
            if (isCurrentQueueControlGeneration(queueId, generation)) {
              await get().moveManyInQueueToPosition(
                startedIds,
                queueId,
                0,
                null,
                startedIds
              );
            }
          }
        }

        // Newly dispatched rows are now visible to the backend pending list.
        // Reapply only the rows that actually started so unstarted rows are
        // never dragged ahead of queued work.
        for (const [queueId, startedIds] of startedByQueue) {
          const generation = selectedQueueGenerations.get(queueId);
          if (
            startedIds.length === 0
            || generation === undefined
            || !isCurrentQueueControlGeneration(queueId, generation)
          ) {
            continue;
          }
          await get().moveManyInQueueToPosition(startedIds, queueId, 0, null, startedIds);
        }
        return startedCount;
      } finally {
        if (dispatchHoldRefresh !== undefined) clearInterval(dispatchHoldRefresh);
        await Promise.all(Array.from(dispatchHolds, async ([queueId, token]) => {
          try {
            await invoke('end_queue_dispatch_hold', { queueId, token });
          } catch (error) {
            console.error('Failed to release selected queue dispatch lease:', error);
          }
        }));
      }
    });
  },
  startQueue: (queueId) => {
    cancelPendingPostAction();
    if (deletingQueueIds.has(queueId)) return Promise.resolve([]);
    const requestedGeneration = currentQueueControlGeneration(queueId);
    const previousStart = queueStartPromises.get(queueId) ?? Promise.resolve([]);
    const previousPause = queuePausePromises.get(queueId);
    const operation = previousStart
      .catch(() => [])
      .then(() => previousPause?.catch(() => 0))
      .then(async () => {
      await waitForPendingStartupResume();
      if (deletingQueueIds.has(queueId)) return [];
      const runnable = get().downloads
        .filter(item =>
          !get().removalJobs[item.id] && (item.queueId || MAIN_QUEUE_ID) === queueId &&
          (item.status === 'queued' || canStartDownload(item.status))
        )
        .sort(queuePositionComparator);

      if (runnable.length === 0 || !isCurrentQueueControlGeneration(queueId, requestedGeneration)) return [];

      const runnableIds = new Set(runnable.map(item => item.id));

      const dispatchCandidates = runnable.filter(item => {
        const currentItem = get().downloads.find(download => download.id === item.id);
        if (!currentItem) return false;
        // Paused rows must go through resumeDownload. This includes rows that
        // were paused before their first dispatch, for which dispatchItem
        // would reject the paused status before reaching the backend.
        if (currentItem.status === 'paused') return false;
        const backendRegistered = get().backendRegisteredIds.has(item.id);
        const backendPending = get().pendingOrder.includes(item.id);
        if (currentItem.status === 'queued' && backendRegistered && !backendPending) {
          return false;
        }
        return currentItem.status === 'ready' ||
          currentItem.status === 'staged' ||
          currentItem.status === 'failed' ||
          !currentItem.hasBeenDispatched ||
          !backendRegistered;
      });
      const dispatchCandidateIds = new Set(dispatchCandidates.map(item => item.id));
      const dispatchLifecycleGenerations = new Map(
        dispatchCandidates.map(item => [item.id, currentDownloadLifecycleGeneration(item.id)])
      );
      let queueProxy: string | null | undefined;
      let queueProxyError: string | null = null;
      const queueProxySettings = useSettingsStore.getState();
      if (dispatchCandidates.length > 0) {
        try {
          queueProxy = await getProxyArgs(queueProxySettings);
        } catch (error) {
          const message = errorMessage(error);
          queueProxyError = message;
          console.error(`Could not safely resolve the proxy for queue ${queueId}:`, error);
          if (!isCurrentQueueControlGeneration(queueId, requestedGeneration)) return [];
          const hasBypassedCandidate = dispatchCandidates.some(item =>
            hostMatchesProxyBypass(item.url, queueProxySettings.proxyBypass)
          );
          set(state => ({
            downloads: state.downloads.map(item => {
              const lifecycleGeneration = dispatchLifecycleGenerations.get(item.id);
              const stillEligible = dispatchCandidateIds.has(item.id)
                && !hostMatchesProxyBypass(item.url, queueProxySettings.proxyBypass)
                && lifecycleGeneration === currentDownloadLifecycleGeneration(item.id)
                && !state.removalJobs[item.id]
                && (item.queueId || MAIN_QUEUE_ID) === queueId
                && item.status !== 'paused'
                && (item.status === 'queued' || canStartDownload(item.status));
              return stillEligible ? { ...item, lastError: message } : item;
            })
          }));
          if (!hasBypassedCandidate) return [];
        }
      }

      const acceptedIds: string[] = [];
      const processedIds = new Set<string>();
      const holdToken = await invoke('begin_queue_dispatch_hold', { queueId })
        .catch(() => null);
      let holdRefreshTimer: ReturnType<typeof setInterval> | undefined;
      if (holdToken) {
        holdRefreshTimer = setInterval(() => {
          void invoke('renew_queue_dispatch_hold', { queueId, token: holdToken }).catch(() => undefined);
        }, QUEUE_START_BATCH_HOLD_REFRESH_MS);
      }
      try {
        while (processedIds.size < runnableIds.size) {
          if (!isCurrentQueueControlGeneration(queueId, requestedGeneration)) break;

          // Queue rows can be rearranged while a previous dispatch is awaiting
          // native admission. Re-read their order before selecting each next
          // row so the in-flight Start Queue operation follows the latest
          // user-visible order instead of dispatching its stale initial
          // snapshot.
          const item = get().downloads
            .filter(download =>
              runnableIds.has(download.id) &&
              !processedIds.has(download.id) &&
              !get().removalJobs[download.id] &&
              (download.queueId || MAIN_QUEUE_ID) === queueId &&
              (download.status === 'queued' || canStartDownload(download.status))
            )
            .sort(queuePositionComparator)[0];
          if (!item) break;
          processedIds.add(item.id);

          const currentItem = get().downloads.find(download => download.id === item.id);
          if (!currentItem || currentItem.status === 'completed') continue;
          const backendRegistered = get().backendRegisteredIds.has(item.id);
          const backendPending = get().pendingOrder.includes(item.id);

          if (currentItem.status === 'paused'
            || (currentItem.status === 'queued' && backendRegistered && !backendPending)) {
            const resumed = await get().resumeDownload(item.id, {
              preserveQueuePosition: true
            });
            if (!resumed) continue;
            if (!isCurrentQueueControlGeneration(queueId, requestedGeneration)) {
              const afterResume = get().downloads.find(download => download.id === item.id);
              if (
                backendDispatchPromises.has(item.id) ||
                get().backendRegisteredIds.has(item.id) ||
                (afterResume && canPauseDownload(afterResume.status))
              ) {
                await get().pauseDownload(item.id);
              }
              continue;
            }
            acceptedIds.push(item.id);
            continue;
          }

          if (
            currentItem.status === 'ready' ||
            currentItem.status === 'staged' ||
            currentItem.status === 'failed' ||
            !currentItem.hasBeenDispatched ||
            !backendRegistered
          ) {
            const itemBypassed = hostMatchesProxyBypass(currentItem.url, queueProxySettings.proxyBypass);
            if (queueProxyError && !itemBypassed) {
              continue;
            }
            const preDispatchGeneration = currentDownloadLifecycle(item.id);
            const started = await dispatchItem(item.id, itemBypassed ? 'none' : queueProxy);
            if (started) {
              if (!isCurrentQueueControlGeneration(queueId, requestedGeneration)) {
                const afterDispatch = get().downloads.find(download => download.id === item.id);
                if (
                  backendDispatchPromises.has(item.id) ||
                  get().backendRegisteredIds.has(item.id) ||
                  (afterDispatch && canPauseDownload(afterDispatch.status))
                ) {
                  await get().pauseDownload(item.id);
                }
                continue;
              }
              const current = get().downloads.find(download => download.id === item.id);
              const stillLive = current
                && current.status !== 'completed'
                && current.status !== 'failed'
                && currentDownloadLifecycle(item.id) === preDispatchGeneration
                && get().backendRegisteredIds.has(item.id);
              if (!stillLive) continue;
              get().updateDownload(item.id, {
                hasBeenDispatched: true,
                ...(current.status === item.status ? { status: 'queued' as const } : {})
              });
              acceptedIds.push(item.id);
            }
          } else if (currentItem.status === 'queued') {
            // If it's queued but already dispatched, it might be waiting.
            acceptedIds.push(item.id);
          }
        }

        if (isCurrentQueueControlGeneration(queueId, requestedGeneration) && acceptedIds.length > 0) {
          const previousOperation = queueReorderPromises.get(queueId) ?? Promise.resolve();
          const reorder = previousOperation.catch(() => undefined).then(async () => {
            if (!isCurrentQueueControlGeneration(queueId, requestedGeneration)) return;
            const { downloads, pendingOrder } = get();
            const pending = new Set(pendingOrder);
            const ids = downloads
              .filter(row => (row.queueId || MAIN_QUEUE_ID) === queueId && pending.has(row.id))
              .sort(queuePositionComparator)
              .map(row => row.id);
            if (ids.length < 2) return;
            const order = await invoke('move_many_in_queue', {
              ids, queueId, direction: 'up', targetIndex: 0
            });
            if (!Array.isArray(order) || !isCurrentQueueControlGeneration(queueId, requestedGeneration)) return;
            // The RPC returns this queue only. Preserve other queues and
            // ignore replies overtaken by a native pending-order event.
            set(current => {
              if (current.pendingOrder !== pendingOrder) return current;
              const queueIds = new Set(current.downloads
                .filter(row => (row.queueId || MAIN_QUEUE_ID) === queueId)
                .map(row => row.id));
              return { pendingOrder: [...pendingOrder.filter(id => !queueIds.has(id)), ...order] };
            });
          }).catch(error => console.warn('Could not synchronize queue order:', error));
          const tracked = reorder.finally(() => {
            if (queueReorderPromises.get(queueId) === tracked) queueReorderPromises.delete(queueId);
          });
          queueReorderPromises.set(queueId, tracked);
          await tracked;
        }
      } finally {
        if (holdRefreshTimer !== undefined) {
          clearInterval(holdRefreshTimer);
        }
        if (holdToken) {
          await invoke('end_queue_dispatch_hold', { queueId, token: holdToken }).catch(() => undefined);
        }
      }

      info(`Queue ${queueId} started, ${acceptedIds.length} items dispatched/resumed`);
      return acceptedIds;
    });
    const trackedOperation = operation.finally(() => {
      if (queueStartPromises.get(queueId) === trackedOperation) {
        queueStartPromises.delete(queueId);
      }
    });
    queueStartPromises.set(queueId, trackedOperation);
    return trackedOperation;
  },
  prepareQueuePause: (queueIds, { includeStaged } = { includeStaged: true }) => {
    // Fence in-flight queue starts before taking the snapshot, including starts
    // that are still waiting on metadata or native admission.
    for (const queueId of queueIds) advanceQueueControlGeneration(queueId);
    return get().downloads
      .filter(item =>
        !get().removalJobs[item.id] && queueIds.has(item.queueId || MAIN_QUEUE_ID) &&
        ((canPauseDownload(item.status) && (includeStaged || item.status !== 'staged'))
          || backendDispatchPromises.has(item.id))
      )
      .map(item => item.id);
  },
  pauseQueue: (queueId) => {
    const inFlightStart = queueStartPromises.get(queueId);
    const activeIds = get().prepareQueuePause(new Set([queueId]));

    const operation = (async () => {
      const pauseBatch = async (ids: string[]) => {
        if (ids.length === 0) return [];
        const results = await Promise.allSettled(ids.map(id => get().pauseDownload(id)));
        return results.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
      };

      const rejected = await pauseBatch(activeIds);
      const seenIds = new Set(activeIds);
      if (inFlightStart) {
        await inFlightStart.catch(() => undefined);
        const lateActiveIds = get().downloads
          .filter(item =>
            !seenIds.has(item.id)
            && !get().removalJobs[item.id]
            && (item.queueId || MAIN_QUEUE_ID) === queueId
            && (canPauseDownload(item.status) || backendDispatchPromises.has(item.id))
          )
          .map(item => item.id);
        for (const id of lateActiveIds) seenIds.add(id);
        rejected.push(...await pauseBatch(lateActiveIds));
      }
      const allTargetIds = Array.from(seenIds);
      if (allTargetIds.length === 0) return 0;
      const pausedCount = allTargetIds.filter(id =>
        get().downloads.some(download => download.id === id && download.status === 'paused')
      ).length;
      if (rejected.length > 0) {
        console.error(`Failed to pause ${rejected.length} downloads in queue ${queueId}`);
        syncSystemIntegrations();
        throw new Error(errorMessage(rejected[0].reason));
      }
      info(`Queue ${queueId} paused, ${pausedCount} items paused`);
      syncSystemIntegrations();
      return pausedCount;
    })();
    trackQueuePausePromise([queueId], operation);
    return operation;
  },
  startAllWithOutcomes: async () => {
    cancelPendingPostAction();
    const queueIds = prepareStartAllQueueIds();
    const results = await Promise.allSettled(queueIds.map(queueId => get().startQueue(queueId)));
    return results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  },
  startAll: async () => {
    cancelPendingPostAction();
    const queueIds = prepareStartAllQueueIds();
    const results = await Promise.all(queueIds.map(queueId => get().startQueue(queueId)));
    return results.reduce((total, ids) => total + ids.length, 0);
  },
  pauseAll: () => {
    const queueIds = new Set(
      get().downloads.map(item => item.queueId || MAIN_QUEUE_ID)
    );
    for (const queueId of queueStartPromises.keys()) {
      queueIds.add(queueId);
    }
    const inFlightStarts = Array.from(queueStartPromises.values());
    // Fence every queue before pauseDownload joins an in-flight startup batch.
    for (const queueId of queueIds) {
      advanceQueueControlGeneration(queueId);
    }
    const activeIds = get().downloads
      .filter(item =>
        !get().removalJobs[item.id]
        && (canPauseDownload(item.status) || backendDispatchPromises.has(item.id))
      )
      .map(item => item.id);
    const operation = (async () => {
      const pauseBatch = async (ids: string[]) => {
        if (ids.length === 0) return [];
        const results = await Promise.allSettled(ids.map(id => get().pauseDownload(id)));
        return results.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
      };

      const rejected = await pauseBatch(activeIds);
      const seenIds = new Set(activeIds);
      if (inFlightStarts.length > 0) {
        await Promise.allSettled(inFlightStarts);
        const lateActiveIds = get().downloads
          .filter(item =>
            !seenIds.has(item.id)
            && !get().removalJobs[item.id]
            && (canPauseDownload(item.status) || backendDispatchPromises.has(item.id))
          )
          .map(item => item.id);
        for (const id of lateActiveIds) seenIds.add(id);
        rejected.push(...await pauseBatch(lateActiveIds));
      }
      const allTargetIds = Array.from(seenIds);
      if (allTargetIds.length === 0) return 0;

      const pausedCount = allTargetIds.filter(id =>
        get().downloads.some(download => download.id === id && download.status === 'paused')
      ).length;
      syncSystemIntegrations();
      if (rejected.length > 0) {
        throw new Error(errorMessage(rejected[0].reason));
      }
      return pausedCount;
    })();
    trackQueuePausePromise(queueIds, operation);
    return operation;
  },
  assignToQueue: async (ids, queueId) => {
    await waitForPendingStartupResume();
    if (deletingQueueIds.has(queueId) || !get().queues.some(queue => queue.id === queueId)) {
      throw new Error('Queue no longer exists.');
    }
    const lockedIds = [...new Set(ids)].filter(id => {
      if (get().removalJobs[id]) return false;
      const item = get().downloads.find(download => download.id === id);
      return Boolean(item && (item.queueId || MAIN_QUEUE_ID) !== queueId);
    });
    if (lockedIds.length === 0) return;
    return runDownloadLifecycleOperations(lockedIds, 'assign-to-queue', async () => {
      if (deletingQueueIds.has(queueId) || !get().queues.some(queue => queue.id === queueId)) {
        throw new Error('Queue no longer exists.');
      }
      const selectedIds = new Set(lockedIds);
      const selected = get().downloads.filter(item =>
        selectedIds.has(item.id) && (item.queueId || MAIN_QUEUE_ID) !== queueId
      );
      const locked = selected.find(item => isActiveDownloadStatus(item.status) && item.status !== 'queued');
      if (locked) {
        throw new Error(i18n.t($ => $.downloadTable.pauseBeforeMove, { file: locked.fileName }));
      }

      const movableSelected = selected.filter(item => item.status !== 'completed');
      if (movableSelected.length === 0) return;
      const movableIds = new Set(movableSelected.map(item => item.id));
      const sourceQueueIds = [...new Set(movableSelected.map(item => item.queueId || MAIN_QUEUE_ID))];
      const sourceQueuesWithQueuedItems = new Set(
        movableSelected
          .filter(item => item.status === 'queued' || get().backendRegisteredIds.has(item.id))
          .map(item => item.queueId || MAIN_QUEUE_ID)
      );
      const holds = new Map<string, string>();
      const detachedIds = new Set<string>();
      try {
        // Hold source queues so the Rust dispatcher cannot promote a queued
        // item to downloading while we validate and detach the batch.
        for (const sourceQueueId of sourceQueueIds) {
          let token: string | null = null;
          try {
            const response = await invoke('begin_queue_dispatch_hold', { queueId: sourceQueueId });
            token = typeof response === 'string' && response.length > 0 ? response : null;
          } catch (error) {
            if (sourceQueuesWithQueuedItems.has(sourceQueueId)) {
              throw error;
            }
          }
          if (token) {
            holds.set(sourceQueueId, token);
          }
        }

        // Wait for any in-flight dispatches to settle BEFORE bumping lifecycle
        // generations so an item that already became active is not zombified
        // when the move aborts with `pauseBeforeMove`.
        await Promise.all(
          movableSelected.map(item => backendDispatchPromises.get(item.id)?.catch(() => undefined))
        );

        const currentMovable = get().downloads.filter(
          item => movableIds.has(item.id) && item.status !== 'completed'
        );
        const becameActive = currentMovable.find(
          item => isActiveDownloadStatus(item.status) && item.status !== 'queued'
        );
        if (becameActive) {
          throw new Error(i18n.t($ => $.downloadTable.pauseBeforeMove, { file: becameActive.fileName }));
        }

        for (const item of currentMovable) {
          const latest = get().downloads.find(download => download.id === item.id);
          if (!latest || latest.status === 'completed') continue;
          if (isActiveDownloadStatus(latest.status) && latest.status !== 'queued') {
            throw new Error(i18n.t($ => $.downloadTable.pauseBeforeMove, { file: latest.fileName }));
          }
          if (get().backendRegisteredIds.has(latest.id)) {
            // The UI can still say queued while a dispatch has already reached
            // Aria2/media. Detach through the backend lifecycle owner BEFORE
            // bumping the lifecycle generation so a rejected detach leaves an
            // active transfer intact.
            await invoke('detach_download_for_reconfigure', { id: latest.id });
            await invalidateAndWaitForDispatch(latest.id);
            get().unregisterBackendIds([latest.id]);
            detachedIds.add(latest.id);
            set(state => ({
              pendingOrder: state.pendingOrder.filter(value => value !== latest.id),
              downloads: state.downloads.map(download =>
                download.id === latest.id && download.status === 'queued'
                  ? { ...download, status: 'staged' as const, hasBeenDispatched: false }
                  : download
              )
            }));
          } else {
            await invalidateAndWaitForDispatch(latest.id);
          }
        }

        if (deletingQueueIds.has(queueId) || !get().queues.some(queue => queue.id === queueId)) {
          throw new Error('Queue no longer exists.');
        }

        const lateActive = get().downloads.find(
          item => movableIds.has(item.id) && isActiveDownloadStatus(item.status) && item.status !== 'queued'
        );
        if (lateActive) {
          throw new Error(i18n.t($ => $.downloadTable.pauseBeforeMove, { file: lateActive.fileName }));
        }

        const queueItems = get().downloads.filter(item =>
          !movableIds.has(item.id) &&
          (item.queueId || MAIN_QUEUE_ID) === queueId
        );
        const maxPos = queueItems.reduce((max, d) => Math.max(max, d.queuePosition ?? 0), -1);
        const nextPosition = maxPos + 1;
        const previousFieldsById = new Map<
          string,
          Pick<DownloadItem, 'queueId' | 'queuePosition' | 'status' | 'hasBeenDispatched'>
        >();
        set(state => {
          const downloads = state.downloads.map(item => {
            if (
              movableIds.has(item.id)
              && item.status !== 'completed'
              && (!isActiveDownloadStatus(item.status) || item.status === 'queued')
            ) {
              previousFieldsById.set(item.id, {
                queueId: item.queueId,
                queuePosition: item.queuePosition,
                status: item.status,
                hasBeenDispatched: item.hasBeenDispatched
              });
              return {
                ...item,
                queueId,
                queuePosition: nextPosition + movableSelected.findIndex(selectedItem => selectedItem.id === item.id),
                status: item.status === 'paused' ? 'paused' as const : 'staged' as const,
                hasBeenDispatched: false
              };
            }
            return item;
          });
          // Track any target-queue position adjustments made by reorderQueueWithPausedAtEnd.
          for (const item of state.downloads) {
            if (!previousFieldsById.has(item.id) && (item.queueId || MAIN_QUEUE_ID) === queueId) {
              previousFieldsById.set(item.id, {
                queueId: item.queueId,
                queuePosition: item.queuePosition,
                status: item.status,
                hasBeenDispatched: item.hasBeenDispatched
              });
            }
          }
          return { downloads: reorderQueueWithPausedAtEnd(downloads, queueId) };
        });
        try {
          await commitDownloadState();
        } catch (error) {
          set(state => ({
            downloads: state.downloads.map(item => {
              const previous = previousFieldsById.get(item.id);
              if (!previous) return item;
              return {
                ...item,
                queueId: previous.queueId,
                queuePosition: previous.queuePosition,
                status: previous.status,
                hasBeenDispatched: previous.hasBeenDispatched
              };
            })
          }));
          throw error;
        }
      } catch (error) {
        if (detachedIds.size > 0) {
          await commitDownloadState().catch(() => undefined);
        }
        throw error;
      } finally {
        await Promise.all(Array.from(holds, async ([sourceQueueId, token]) => {
          await invoke('end_queue_dispatch_hold', { queueId: sourceQueueId, token }).catch(() => undefined);
        }));
      }
    });
  },
  setDownloadSpeedLimit: (id, limit) => runDownloadLifecycleOperation(
    id,
    'speed-limit',
    async () => {
      await waitForPendingStartupResume();
      const item = get().downloads.find(download => download.id === id);
      if (!item) throw new Error('Download no longer exists.');
      if (item.isMedia) {
        throw new Error('Live speed control is unavailable for media downloads.');
      }
      if (!['downloading', 'retrying'].includes(item.status)) {
        throw new Error('Live speed control requires an active download.');
      }

      const trimmed = limit?.trim() || '';
      const normalizedLimit = trimmed
        ? normalizeSpeedLimitForBackend(trimmed)
        : null;
      if (trimmed && normalizedLimit === null) {
        throw new Error('Enter a valid speed limit.');
      }

      await invoke('set_download_speed_limit', {
        id,
        limit: normalizedLimit
      });
      if (get().downloads.some(download => download.id === id)) {
        get().updateDownload(id, { speedLimit: normalizedLimit ?? undefined });
      }
    },
    true,
    preemptDispatch
  ),
  setTorrentUploadLimit: (id, limit) => runDownloadLifecycleOperation(
    id,
    'torrent-upload-limit',
    async () => {
      await waitForPendingStartupResume();
      const item = get().downloads.find(download => download.id === id);
      if (!item) throw new Error('Download no longer exists.');
      if (!item.isTorrent) {
        throw new Error('Live upload control is available only for Torrent downloads.');
      }
      if (!['downloading', 'seeding', 'retrying'].includes(item.status)) {
        throw new Error('Live upload control requires an active Torrent.');
      }

      const trimmed = limit?.trim() || '';
      const normalizedLimit = trimmed
        ? normalizeSpeedLimitForBackend(trimmed)
        : null;
      if (trimmed && normalizedLimit === null) {
        throw new Error('Enter a valid Torrent upload limit.');
      }

      await invoke('set_torrent_upload_limit', {
        id,
        limit: normalizedLimit
      });
      if (get().downloads.some(download => download.id === id)) {
        get().updateDownload(id, { torrentUploadLimit: normalizedLimit ?? undefined });
      }
    },
    true,
    preemptDispatch
  ),
  setTorrentPeerOptions: (id, maxPeers, peerSpeedLimit) => runDownloadLifecycleOperation(
    id,
    'torrent-peer-options',
    async () => {
      await waitForPendingStartupResume();
      const item = get().downloads.find(download => download.id === id);
      if (!item) throw new Error('Download no longer exists.');
      if (!item.isTorrent) {
        throw new Error('Live peer control is available only for Torrent downloads.');
      }
      if (!['downloading', 'seeding', 'retrying'].includes(item.status)) {
        throw new Error('Live peer control requires an active Torrent.');
      }

      const trimmedMaxPeers = maxPeers?.trim() || '';
      const parsedMaxPeers = trimmedMaxPeers ? Number(trimmedMaxPeers) : null;
      if (
        parsedMaxPeers !== null
        && (!Number.isInteger(parsedMaxPeers) || parsedMaxPeers < 0 || parsedMaxPeers > 1000)
      ) {
        throw new Error('Torrent maximum peers must be an integer between 0 and 1000.');
      }
      const normalizedPeerSpeedLimit = peerSpeedLimit?.trim()
        ? normalizeSpeedLimitForBackend(peerSpeedLimit)
        : null;
      if (peerSpeedLimit?.trim() && normalizedPeerSpeedLimit === null) {
        throw new Error('Enter a valid Torrent peer speed limit.');
      }

      await invoke('set_torrent_peer_options', {
        id,
        max_peers: parsedMaxPeers,
        peer_speed_limit: normalizedPeerSpeedLimit
      });
      if (get().downloads.some(download => download.id === id)) {
        get().updateDownload(id, {
          torrentMaxPeers: parsedMaxPeers === null ? undefined : parsedMaxPeers,
          torrentPeerSpeedLimit: normalizedPeerSpeedLimit ?? undefined
        });
      }
    },
    true,
    preemptDispatch
  ),
  setQueueConcurrency: (id, maxConcurrent) => {
    const operation = queueConfigurationQueue.then(async () => {
      if (
        maxConcurrent !== null
        && (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > MAX_QUEUE_CONCURRENT)
      ) {
        throw new Error('Queue concurrency must be between 1 and 12.');
      }
      const currentQueues = get().queues;
      if (!currentQueues.some(queue => queue.id === id)) {
        throw new Error('Queue no longer exists.');
      }
      const nextQueues = currentQueues.map(queue =>
        queue.id === id
          ? maxConcurrent === null
            ? { id: queue.id, name: queue.name, isMain: queue.isMain }
            : { ...queue, maxConcurrent }
          : queue
      );
      await synchronizeQueueConcurrencyLimits(nextQueues);
      const latestQueues = get().queues;
      if (!latestQueues.some(queue => queue.id === id)) {
        await synchronizeQueueConcurrencyLimits(latestQueues);
        throw new Error('Queue no longer exists.');
      }
      const rebasedQueues = latestQueues.map(queue =>
        queue.id === id
          ? maxConcurrent === null
            ? { id: queue.id, name: queue.name, isMain: queue.isMain }
            : { ...queue, maxConcurrent }
          : queue
      );
      if (!sameQueueConcurrencyConfig(nextQueues, rebasedQueues)) {
        await synchronizeQueueConcurrencyLimits(rebasedQueues);
      }
      set({ queues: rebasedQueues });
    });
    queueConfigurationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  },
  addQueue: (name) => {
    const normalizedName = name.trim();
    if (!normalizedName) return false;
    const duplicate = get().queues.some(queue =>
      queueNameKey(queue.name) === queueNameKey(normalizedName)
    );
    if (duplicate) return false;
    const id = crypto.randomUUID();
    const q = { id, name: normalizedName, isMain: false };
    set((state) => ({
      queues: [...state.queues, q]
    }));
    return true;
  },
  renameQueue: (id, name) => {
    const normalizedName = name.trim();
    if (!normalizedName) return false;
    const duplicate = get().queues.some(queue =>
      queue.id !== id
      && queueNameKey(queue.name) === queueNameKey(normalizedName)
    );
    if (duplicate || !get().queues.some(queue => queue.id === id)) return false;
    set((state) => ({
      queues: state.queues.map(q => {
        if (q.id === id) {
          const newQ = { ...q, name: normalizedName };
          return newQ;
        }
        return q;
      })
    }));
    return true;
  },
  removeQueue: (id) => {
    if (id === MAIN_QUEUE_ID) return Promise.resolve();
    const existing = queueDeletePromises.get(id);
    if (existing) return existing;
    deletingQueueIds.add(id);
    let operation!: Promise<void>;
    operation = (async () => {
      try {
        await waitForPendingStartupResume();
        advanceQueueControlGeneration(id);
        const pendingOperations: Promise<unknown>[] = [
          queueStartPromises.get(id),
          queuePausePromises.get(id),
          queueReorderPromises.get(id),
        ].filter((promise): promise is NonNullable<typeof promise> => promise !== undefined);
        if (pendingOperations.length > 0) {
          await Promise.allSettled(pendingOperations);
        }
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const unfinishedIds = get().downloads
            .filter(download =>
              !get().removalJobs[download.id]
              && download.queueId === id
              && download.status !== 'completed'
            )
            .map(download => download.id);
          if (unfinishedIds.length === 0) break;
          await get().assignToQueue(unfinishedIds, MAIN_QUEUE_ID);
        }
        const stranded = get().downloads.find(
          download =>
            !get().removalJobs[download.id]
            && download.queueId === id
            && download.status !== 'completed'
        );
        if (stranded) {
          throw new Error(i18n.t($ => $.downloadTable.pauseBeforeMove, { file: stranded.fileName }));
        }
        const removedQueueIndex = get().queues.findIndex(q => q.id === id);
        const removedQueue = removedQueueIndex >= 0 ? get().queues[removedQueueIndex] : undefined;
        const reassignedIds = new Set<string>();
        const settings = useSettingsStore.getState();
        const previousScheduler = settings.scheduler;
        const schedulerChanged = previousScheduler.selectedQueueIds.includes(id);
        set((state) => ({
          queues: state.queues.filter(q => q.id !== id),
          downloads: state.downloads.map(d => {
            if (d.queueId === id) {
              reassignedIds.add(d.id);
              return { ...d, queueId: MAIN_QUEUE_ID };
            }
            return d;
          })
        }));
        if (schedulerChanged) {
          const selectedQueueIds = previousScheduler.selectedQueueIds.filter(queueId => queueId !== id);
          settings.setScheduler({
            ...previousScheduler,
            enabled: selectedQueueIds.length > 0 ? previousScheduler.enabled : false,
            selectedQueueIds
          });
        }
        try {
          await commitDownloadState();
        } catch (error) {
          set(state => {
            const restoredQueues = removedQueue && !state.queues.some(q => q.id === removedQueue.id)
              ? [
                  ...state.queues.slice(0, Math.min(removedQueueIndex, state.queues.length)),
                  removedQueue,
                  ...state.queues.slice(Math.min(removedQueueIndex, state.queues.length))
                ]
              : state.queues;
            return {
              queues: restoredQueues,
              downloads: state.downloads.map(d =>
                reassignedIds.has(d.id) && d.queueId === MAIN_QUEUE_ID
                  ? { ...d, queueId: id }
                  : d
              )
            };
          });
          if (schedulerChanged) {
            useSettingsStore.getState().setScheduler(previousScheduler);
          }
          throw error;
        }
        const syncLimits = queueConfigurationQueue.then(() =>
          synchronizeQueueConcurrencyLimits(get().queues).catch(() => undefined)
        );
        queueConfigurationQueue = syncLimits.then(() => undefined, () => undefined);
        await syncLimits;
      } finally {
        deletingQueueIds.delete(id);
        if (queueDeletePromises.get(id) === operation) {
          queueDeletePromises.delete(id);
        }
      }
    })();
    queueDeletePromises.set(id, operation);
    return operation;
  },
  resumePendingDownloads: () => {
    if (pendingStartupResume) return pendingStartupResume;

    const operation = (async () => {
      // WaitingToSeed is a paused Aria2 GID owned by the previous process;
      // that GID cannot survive an app restart. Reconstruct the row as a
      // queued Torrent using its persisted remaining seed budget, then let
      // the normal backend admission path assign a fresh lifecycle/GID.
      const waitingToSeedIds = get().downloads
        .filter(download => !get().removalJobs[download.id] && download.status === 'waitingToSeed')
        .map(download => download.id);
      if (waitingToSeedIds.length > 0) {
        set(state => ({
          downloads: state.downloads.map(download => waitingToSeedIds.includes(download.id)
            ? { ...download, status: 'queued' }
            : download)
        }));
      }
      // Startup converts interrupted active lifecycles into queued rows before
      // rebuilding backend ownership. Commit that recovery state first so a
      // crash during enqueue_many cannot lose the restartable row.
      await commitDownloadState();
      const active = get().downloads
        .filter(d => !get().removalJobs[d.id] && d.status === 'queued')
        .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
      if (active.length === 0) return;

      try {
        const settings = useSettingsStore.getState();
        const preparedCandidates: Array<{
          id: string;
          lifecycleGeneration: bigint;
          login: ReturnType<typeof getSiteLogin>;
          keychainPassword: string | null;
          withoutSavedCredentials: boolean;
        }> = [];

        // Normalize each restartable row before any global prerequisite such
        // as proxy resolution. A row whose request credentials were redacted
        // is converted to a safe credentialless lifecycle here, so a proxy
        // failure cannot restore the old credential-gated UI state.
        for (const pendingItem of active) {
          let item = get().downloads.find(download => download.id === pendingItem.id);
          if (!item || item.status !== 'queued' || get().backendRegisteredIds.has(item.id)) continue;
          const lifecycleGeneration = currentDownloadLifecycle(item.id);

          let login = item.isTorrent === true ? null : getSiteLogin(item.url, settings);
          let keychainPassword: string | null = null;
          if (
            login
            && !item.password
            && !settings.keychainAccessReady
            && !settings.keychainPromptDismissed
          ) {
            // App startup normally holds this operation behind the keychain
            // consent modal. Keep this lower-level path safe as well: a
            // configured login must never be reduced to a username-only or
            // anonymous request while its password is still inaccessible.
            continue;
          }
          if (login && !item.password && settings.keychainAccessReady) {
            try {
              keychainPassword = await invoke('get_keychain_password', { id: login.id });
            } catch (e) {
              console.warn("Could not fetch keychain password for login:", e);
            }
          }
          if (currentDownloadLifecycle(item.id) !== lifecycleGeneration) continue;
          let latestItem = get().downloads.find(download => download.id === item.id);
          if (!latestItem || latestItem.status !== 'queued' || get().backendRegisteredIds.has(item.id)) continue;
          const withoutSavedCredentials = credentialsNeedRecovery(latestItem, settings, keychainPassword);
          if (withoutSavedCredentials) {
            latestItem = prepareCredentiallessRetry(latestItem.id, latestItem);
            if (!latestItem) continue;
            // A site-login username is still a credential. Do not let the
            // startup batch reintroduce it after the row was sanitized.
            login = null;
            keychainPassword = null;
          }
          preparedCandidates.push({
            id: latestItem.id,
            lifecycleGeneration,
            login,
            keychainPassword,
            withoutSavedCredentials,
          });
        }
        await commitDownloadState();
        if (preparedCandidates.length === 0) return;

        let proxy: string | null = null;
        let startupProxyError: string | null = null;
        try {
          proxy = await getProxyArgs(settings);
        } catch (error) {
          const message = errorMessage(error);
          startupProxyError = message;
          console.error('Could not safely resolve the proxy during startup resume:', error);
          const activeIds = new Set(active.map(item => item.id));
          const hasBypassedActive = active.some(item =>
            hostMatchesProxyBypass(item.url, settings.proxyBypass)
          );
          set(state => ({
            downloads: state.downloads.map(item =>
              activeIds.has(item.id)
              && item.status === 'queued'
              && !hostMatchesProxyBypass(item.url, settings.proxyBypass)
                ? { ...item, lastError: message }
                : item
            )
          }));
          await commitDownloadState();
          if (!hasBypassedActive) return;
        }
        const preparedById = new Map(preparedCandidates.map(candidate => [candidate.id, candidate]));
        const itemsToEnqueue = [];
        for (const pendingItem of active) {
          let item = get().downloads.find(download => download.id === pendingItem.id);
          const prepared = preparedById.get(pendingItem.id);
          if (
            !item
            || !prepared
            || item.status !== 'queued'
            || get().backendRegisteredIds.has(item.id)
            || currentDownloadLifecycle(item.id) !== prepared.lifecycleGeneration
            || (startupProxyError && !hostMatchesProxyBypass(item.url, settings.proxyBypass))
          ) continue;
          let withoutSavedCredentials = prepared.withoutSavedCredentials;
          const hasNewCredentialMaterial = hasCredentialMaterial(item.username)
            || hasCredentialMaterial(item.password)
            || hasCredentialMaterial(item.cookies)
            || hasCredentialBearingHeaders(item.headers);
          if (withoutSavedCredentials && hasNewCredentialMaterial) {
            // A user may have supplied fresh credentials while the startup
            // prerequisite was resolving. Honor that new input.
            withoutSavedCredentials = false;
          }
          if (!withoutSavedCredentials && credentialsNeedRecovery(item, settings, prepared.keychainPassword)) {
            withoutSavedCredentials = true;
          }
          prepared.withoutSavedCredentials = withoutSavedCredentials;
          if (withoutSavedCredentials) {
            const sanitizedItem = prepareCredentiallessRetry(item.id, item);
            if (!sanitizedItem) continue;
            item = sanitizedItem;
            prepared.login = null;
            prepared.keychainPassword = null;
          }
          const destPath = item.destination ||
            await resolveCategoryDestination(settings, item.category);
          if (
            currentDownloadLifecycle(item.id) !== prepared.lifecycleGeneration
            || !get().downloads.some(download => download.id === item.id && download.status === 'queued')
          ) continue;
          itemsToEnqueue.push({
            id: item.id,
            queue_id: item.queueId || MAIN_QUEUE_ID,
            url: item.url,
            destination: destPath,
            filename: item.fileName,
            connections: item.isTorrent === true
              ? null
              : resolveDownloadConnections(item.connections, settings.perServerConnections),
            speed_limit: speedLimitForDispatch(item.speedLimit, settings.globalSpeedLimit, item.isMedia),
            username: item.isTorrent === true || withoutSavedCredentials
              ? null
              : item.username || (
                  prepared.login && (
                    hasCredentialMaterial(item.password)
                    || hasCredentialMaterial(prepared.keychainPassword)
                  )
                    ? prepared.login.username
                    : null
                ),
            password: item.isTorrent === true || withoutSavedCredentials
              ? null
              : item.password || prepared.keychainPassword,
            sftp_host_key_md: item.isTorrent === true ? undefined : item.sftpHostKeyMd || undefined,
            headers: item.isTorrent === true
              ? null
              : withoutSavedCredentials
                ? headersWithoutCredentialMaterial(item.headers) || null
                : item.headers || null,
            checksum: item.checksum || null,
            cookies: item.isTorrent === true || withoutSavedCredentials ? null : item.cookies || null,
            mirrors: item.mirrors || null,
            user_agent: settings.customUserAgent.trim() || null,
            max_tries: settings.maxAutomaticRetries,
            minimum_normal_download_speed_kib: settings.minimumNormalDownloadSpeedKiB,
            retry_not_found_errors: settings.retryNotFoundErrors,
            adaptive_mirror_selection: settings.adaptiveMirrorSelection,
            proxy: hostMatchesProxyBypass(item.url, settings.proxyBypass) ? 'none' : proxy,
            format_selector: item.mediaFormatSelector || null,
            media_options: item.mediaOptions ?? undefined,
            cookie_source: item.isMedia === true && hasConfiguredMediaCookieSource(item, settings)
              ? settings.mediaCookieSource
              : null,
            cookie_browser_profile: item.isMedia === true && settings.mediaCookieSource !== 'none'
              ? settings.mediaCookieBrowserProfiles?.[settings.mediaCookieSource]?.trim() || undefined
              : undefined,
            cookie_file: item.isMedia === true && settings.mediaCookieFile?.trim()
              ? settings.mediaCookieFile.trim()
              : undefined,
            is_media: item.isMedia || false,
            is_torrent: item.isTorrent || false,
            torrent_path: item.torrentPath || undefined,
            torrent_file_indices: item.torrentFileIndices || undefined,
            torrent_info_hash: item.torrentInfoHash || undefined,
            torrent_seed_time: item.torrentSeedTime,
            torrent_seed_ratio: item.torrentSeedRatio,
            torrent_seed_remaining: item.torrentSeedRemaining,
            torrent_web_seeds: item.torrentWebSeeds,
            torrent_upload_limit: item.torrentUploadLimit || undefined,
            torrent_max_peers: item.torrentMaxPeers,
            torrent_peer_speed_limit: item.torrentPeerSpeedLimit || undefined,
            torrent_check_integrity: item.torrentCheckIntegrity || item.torrentRelocationCheckPending,
            torrent_trackers: item.torrentTrackers || undefined,
            torrent_exclude_trackers: item.torrentExcludeTrackers || undefined,
            torrent_tracker_connect_timeout: item.torrentTrackerConnectTimeout,
            torrent_tracker_timeout: item.torrentTrackerTimeout,
            torrent_tracker_interval: item.torrentTrackerInterval,
            torrent_stop_timeout: item.torrentStopTimeout,
            torrent_prioritize_piece: item.torrentPrioritizePiece || undefined,
            torrent_remove_unselected_file: item.torrentRemoveUnselectedFile,
            torrent_encryption_policy: item.torrentEncryptionPolicy || undefined,
            torrent_file_allocation: item.torrentFileAllocation || undefined,
            torrent_verify_only: item.torrentVerifyOnly,
            torrent_verify_restore_status: item.torrentVerifyRestoreStatus,
            replace_existing_fingerprint: item.replaceExistingFingerprint || undefined,
            lifecycle_generation: prepared.lifecycleGeneration.toString(),
          });
        }

        await commitDownloadState();

        const currentItems = new Map(get().downloads.map(item => [item.id, item]));
        let dispatchableItems = itemsToEnqueue.filter(item => {
          const current = currentItems.get(item.id);
          return current &&
            !get().removalJobs[item.id] &&
            current.status === 'queued' &&
            !get().backendRegisteredIds.has(item.id) &&
            !backendDispatchPromises.has(item.id) &&
            currentDownloadLifecycle(item.id).toString() === item.lifecycle_generation;
        });
        if (dispatchableItems.length === 0) {
          await commitDownloadState();
          return;
        }

        await commitDownloadState();
        const latestItems = new Map(get().downloads.map(item => [item.id, item]));
        dispatchableItems = dispatchableItems.filter(item => {
          const current = latestItems.get(item.id);
          return current &&
            !get().removalJobs[item.id] &&
            current.status === 'queued' &&
            !get().backendRegisteredIds.has(item.id) &&
            !backendDispatchPromises.has(item.id) &&
            currentDownloadLifecycle(item.id).toString() === item.lifecycle_generation;
        });
        if (dispatchableItems.length === 0) return;
        const results = await invoke('enqueue_many', { items: dispatchableItems });
        const registeredIds = results.filter(result => result.success).map(result => result.id);
        const failedResults = new Map(
          results
            .filter(result => !result.success)
            .map(result => {
              const message = result.error || 'Backend rejected the queued download.';
              const shutdownBlocked = isShutdownRejectionError(message);
              const destinationAccess = isRetryableDestinationAccessError(message);
              return [result.id, {
                message: shutdownBlocked
                  ? undefined
                  : destinationAccess
                    ? destinationAccessErrorMessage(message)
                    : message,
                status: shutdownBlocked
                  ? 'queued' as const
                  : destinationAccess
                    ? 'ready' as const
                    : 'failed' as const,
                errorKind: destinationAccess
                  ? ('destinationAccess' as DownloadErrorKind)
                  : undefined
              }];
            })
        );
        const acceptedFilenames = new Map(
          results
            .filter(result => result.success && Boolean(result.filename))
            .map(result => [result.id, result.filename!])
        );
        const acceptedIdSet = new Set(registeredIds);
        const generationById = new Map(dispatchableItems.map(item => [item.id, item.lifecycle_generation]));
        const recoveryMarkerIdSet = new Set(
          dispatchableItems
            .filter(item => currentItems.get(item.id)?.credentialsRequired === true)
            .map(item => item.id)
        );

        // Commit backend ownership as soon as enqueue_many accepts an item.
        // The order query is a separate best-effort view read; if it fails,
        // forgetting these registrations would let a later queue start
        // enqueue the same backend lifecycle a second time.
        set(state => {
          // A very fast backend transfer can emit a terminal event before
          // this batch result is merged. Preserve that event's ownership
          // cleanup instead of re-registering an already-terminal ID.
          const liveAcceptedIds = new Set(
            state.downloads
              .filter(download =>
                acceptedIdSet.has(download.id) &&
                download.status !== 'completed' &&
                download.status !== 'failed' &&
                currentDownloadLifecycle(download.id).toString() === generationById.get(download.id)
              )
              .map(download => download.id)
          );
          return {
            backendRegisteredIds: new Set([
              ...state.backendRegisteredIds,
              ...liveAcceptedIds
            ]),
            pendingOrder: state.pendingOrder.filter(id => !failedResults.has(id)),
            downloads: state.downloads.map(download =>
              failedResults.has(download.id) &&
              currentDownloadLifecycle(download.id).toString() === generationById.get(download.id)
                ? {
                    ...download,
                    status: failedResults.get(download.id)!.status,
                    hasBeenDispatched: false,
                    lastError: failedResults.get(download.id)!.message,
                    lastErrorKind: failedResults.get(download.id)!.errorKind
                  }
                : liveAcceptedIds.has(download.id)
                  ? {
                      ...download,
                      ...(acceptedFilenames.has(download.id)
                        ? {
                            fileName: acceptedFilenames.get(download.id),
                            category: categoryForDownload(
                              acceptedFilenames.get(download.id)!,
                              download.isTorrent === true,
                              download.category,
                              useSettingsStore.getState().downloadCategories
                            )
                          }
                        : {}),
                      hasBeenDispatched: true,
                      ...(recoveryMarkerIdSet.has(download.id)
                        ? { credentialsRequired: false }
                        : {}),
                      lastError: undefined,
                      replaceExistingFingerprint: undefined
                    }
                  : download
            )
          };
        });

        // A cancellation can race with the batch RPC. Use the lifecycle-aware
        // cancellation command for any accepted generation that is no longer
        // current; never remove by ID because a newer lifecycle could already
        // own that same download row.
        await Promise.all(registeredIds
          .filter(id => !get().backendRegisteredIds.has(id))
          .map(id => {
            const generation = generationById.get(id);
            if (generation === undefined) return Promise.resolve();
            return invoke('cancel_enqueue_generation', {
              id,
              generation
            }).catch(error => {
              console.warn(`Failed to cancel stale startup enqueue for ${id}:`, error);
            });
          }));

        try {
          const order = await invoke('get_pending_order', { queueId: null });
          set({ pendingOrder: order });
        } catch (e) {
          console.error("Failed to refresh pending order after auto-resume:", e);
        }
      } catch (e) {
        console.error("Failed to auto-resume active downloads:", e);
        throw e;
      }
    })();
    const trackedOperation = operation.finally(() => {
      if (pendingStartupResume === trackedOperation) pendingStartupResume = null;
    });
    pendingStartupResume = trackedOperation;
    return trackedOperation;
  },
  initDB: async () => {
    try {
      downloadPersistenceReady = false;
      set({ isInitialized: false });
      // Register before recovery starts; no worker runs until snapshots hydrate.
      if (!removalListener) removalListener = await listenEvent('download-removal', event => get().applyRemovalJob(event.payload));
      const [removalJobs, rawPersistedQueues, rawGroups, rawDownloads] = await Promise.all([
        invoke('list_download_removals'),
        invoke('db_get_all_queues'),
        invoke('db_get_download_groups'),
        invoke('db_get_all_downloads'),
      ]);
      set(state => {
        const merged: Record<string, DownloadRemovalJob> = { ...state.removalJobs };
        for (const job of removalJobs) {
          const existing = merged[job.id];
          if (shouldAcceptRemovalJob(existing, job)) {
            merged[job.id] = job;
          }
        }
        return { removalJobs: merged };
      });
      const persistedQueues = rawPersistedQueues.flatMap(value => {
        try {
          return [JSON.parse(value) as PersistedQueue];
        } catch {
          console.warn('Skipping malformed persisted queue record during startup');
          return [];
        }
      });
      const normalizedQueueState = normalizePersistedQueueState(persistedQueues);
      const queues = normalizedQueueState.queues;
      const knownQueueIds = new Set(queues.map(queue => queue.id));
      const groups = rawGroups ?? [];
      const downloads = rawDownloads.flatMap(value => {
        try {
          const parsed: unknown = JSON.parse(value);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('persisted download is not an object');
          }
          return [parsed as DownloadItem];
        } catch {
          console.warn('Skipping malformed persisted download record during startup');
          return [];
        }
      }).map(download => {
        const persistedQueueId = download.queueId || MAIN_QUEUE_ID;
        const queueId = normalizedQueueState.queueIdRemap.get(persistedQueueId)
          || (knownQueueIds.has(persistedQueueId) ? persistedQueueId : MAIN_QUEUE_ID);
        return normalizePersistedDownloadProgress({ ...download, queueId });
      });

      set(state => ({
        queues,
        groups,
        downloads: normalizeQueuePositions(downloads.filter(download =>
          state.removalJobs[download.id]?.phase !== 'completed'
        ).map(download => state.removalJobs[download.id]?.phase === 'failed'
          ? { ...download, status: 'failed' as const, speed: '-', eta: '-' }
          : download))
      }));

      await invoke('resume_download_removals');
      await Promise.all([
        invoke('reconcile_torrent_removal_reservations').catch(error => {
          console.warn('Could not reconcile Torrent removal reservations during startup:', error);
        }),
        synchronizeQueueConcurrencyLimits(queues),
      ]);

      // Reset interrupted active downloads to queued.
      set((state) => ({
        downloads: normalizeQueuePositions(state.downloads.map(d =>
          !state.removalJobs[d.id] && isActiveDownloadStatus(d.status) && d.status !== 'queued'
            ? { ...d, status: 'queued' as const }
            : d
        ))
      }));
      hydrateDurableProgressCheckpoints(get().downloads);
      // Only skip the initial write for an exact match. Normalization,
      // redaction or removal events during startup can all change the rows.
      const hydrated = persistenceSnapshotForState(get());
      if (hydrated.downloadsData === `[${rawDownloads.join(',')}]`
        && hydrated.queuesData === `[${rawPersistedQueues.join(',')}]`
        && JSON.stringify(hydrated.groups) === JSON.stringify(rawGroups)) {
        lastCommittedPersistenceKey = hydrated.key;
      }
      if (downloadPersistenceUnsubscribe) {
        downloadPersistenceReady = true;
      }
    } catch (e) {
      console.error("Failed to init DB", e);
      throw e;
    }
  }
  };
  })
);

type PersistenceSnapshot = {
  key: string;
  downloadsData: string;
  queuesData: string;
  groups: DownloadGroup[];
  revision: number;
};

type PersistenceWaiter = {
  revision: number;
  resolve: () => void;
  reject: (error: unknown) => void;
};

let persistenceRevision = 0;
let committedPersistenceRevision = 0;
let lastRequestedPersistenceKey: string | null = null;
let lastCommittedPersistenceKey: string | null = null;
let nextPersistenceSnapshot: PersistenceSnapshot | null = null;
let persistenceSaveInFlight = false;
let persistenceWaiters: PersistenceWaiter[] = [];
let downloadPersistenceReady = false;
const PROGRESS_CHECKPOINT_INTERVAL_MS = 2000;
type DurableProgressCheckpoint = Pick<DownloadItem, 'fraction' | 'downloadedBytes' | 'totalBytes' | 'totalIsEstimate'>;
type ProgressCheckpointEntry = {
  persisted: DurableProgressCheckpoint;
  pending: DurableProgressCheckpoint | null;
  lastPersistedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
};
const durableProgressCheckpoints = new Map<string, ProgressCheckpointEntry>();

const progressCheckpointForDownload = (download: DownloadItem): DurableProgressCheckpoint | null => {
  const checkpoint: DurableProgressCheckpoint = {};
  if (typeof download.fraction === 'number' && Number.isFinite(download.fraction)
    && download.fraction >= 0 && download.fraction <= 1) {
    checkpoint.fraction = download.fraction;
  }
  if (typeof download.downloadedBytes === 'number' && Number.isFinite(download.downloadedBytes)
    && download.downloadedBytes >= 0) {
    checkpoint.downloadedBytes = download.downloadedBytes;
  }
  if (typeof download.totalBytes === 'number' && Number.isFinite(download.totalBytes)
    && download.totalBytes >= 0) {
    checkpoint.totalBytes = download.totalBytes;
  }
  if (typeof download.totalIsEstimate === 'boolean') {
    checkpoint.totalIsEstimate = download.totalIsEstimate;
  }
  return Object.keys(checkpoint).length > 0 ? checkpoint : null;
};

const sameProgressCheckpoint = (
  left: DurableProgressCheckpoint | null,
  right: DurableProgressCheckpoint | null
): boolean => left === right || (
  left !== null && right !== null
  && left.fraction === right.fraction
  && left.downloadedBytes === right.downloadedBytes
  && left.totalBytes === right.totalBytes
  && left.totalIsEstimate === right.totalIsEstimate
);

const clearProgressCheckpointTimer = (entry: ProgressCheckpointEntry): void => {
  if (entry.timer !== null) clearTimeout(entry.timer);
  entry.timer = null;
};

const setPersistedProgressCheckpoint = (
  id: string,
  checkpoint: DurableProgressCheckpoint | null,
  persistedAt = Date.now()
): void => {
  const previous = durableProgressCheckpoints.get(id);
  if (previous) clearProgressCheckpointTimer(previous);
  if (!checkpoint) {
    durableProgressCheckpoints.delete(id);
    return;
  }
  durableProgressCheckpoints.set(id, {
    persisted: checkpoint,
    pending: null,
    lastPersistedAt: persistedAt,
    timer: null
  });
};

const promotePendingProgressCheckpoint = (id: string): boolean => {
  const entry = durableProgressCheckpoints.get(id);
  if (!entry?.pending) return false;
  entry.persisted = entry.pending;
  entry.pending = null;
  entry.lastPersistedAt = Date.now();
  clearProgressCheckpointTimer(entry);
  return true;
};

const stageProgressCheckpoint = (
  id: string,
  checkpoint: DurableProgressCheckpoint | null
): boolean => {
  const now = Date.now();
  let entry = durableProgressCheckpoints.get(id);
  if (!entry) {
    if (!checkpoint) return false;
    setPersistedProgressCheckpoint(id, checkpoint, now);
    return true;
  }
  if (!checkpoint) {
    clearProgressCheckpointTimer(entry);
    durableProgressCheckpoints.delete(id);
    return true;
  }
  if (sameProgressCheckpoint(entry.pending, checkpoint)
    || (!entry.pending && sameProgressCheckpoint(entry.persisted, checkpoint))) {
    return false;
  }
  entry.pending = checkpoint;
  const remaining = PROGRESS_CHECKPOINT_INTERVAL_MS - (now - entry.lastPersistedAt);
  if (remaining <= 0) return promotePendingProgressCheckpoint(id);
  if (entry.timer === null) {
    entry.timer = setTimeout(() => {
      const current = durableProgressCheckpoints.get(id);
      if (!current?.pending) return;
      promotePendingProgressCheckpoint(id);
      if (downloadPersistenceReady) {
        void queuePersistenceSnapshot(persistenceSnapshotForState(useDownloadStore.getState())).catch(error => {
          console.error('Failed to persist download progress checkpoint:', error);
        });
      }
    }, remaining);
  }
  return false;
};

const observeDownloadProgressForPersistence = (
  state: Pick<DownloadState, 'downloads'>,
  previousState: Pick<DownloadState, 'downloads'>
): boolean => {
  const previousById = new Map(previousState.downloads.map(download => [download.id, download]));
  const currentIds = new Set(state.downloads.map(download => download.id));
  let checkpointChanged = false;
  for (const id of durableProgressCheckpoints.keys()) {
    if (!currentIds.has(id)) {
      const entry = durableProgressCheckpoints.get(id);
      if (entry) clearProgressCheckpointTimer(entry);
      durableProgressCheckpoints.delete(id);
    }
  }
  for (const download of state.downloads) {
    const previous = previousById.get(download.id);
    if ((download.isMedia === true || isUsenetReference(download.url)) && download.status === 'processing') {
      continue;
    }
    if ((download.status as string) === 'verifying') {
      continue;
    }
    const currentCheckpoint = progressCheckpointForDownload(download);
    const previousCheckpoint = previous ? progressCheckpointForDownload(previous) : null;
    const isTicking = download.status === 'downloading'
      || download.status === 'seeding';
    const wasTicking = previous?.status === 'downloading'
      || previous?.status === 'seeding';
    if (sameProgressCheckpoint(currentCheckpoint, previousCheckpoint)
      && durableProgressCheckpoints.has(download.id)) {
      if (wasTicking && !isTicking && durableProgressCheckpoints.get(download.id)?.pending) {
        setPersistedProgressCheckpoint(download.id, currentCheckpoint);
        checkpointChanged = true;
      }
      continue;
    }
    if (isTicking) {
      checkpointChanged = stageProgressCheckpoint(download.id, currentCheckpoint) || checkpointChanged;
    } else {
      setPersistedProgressCheckpoint(download.id, currentCheckpoint);
      checkpointChanged = true;
    }
  }
  return checkpointChanged;
};

export const invalidateDownloadProgressCheckpoint = (id: string): void => {
  const entry = durableProgressCheckpoints.get(id);
  if (entry) clearProgressCheckpointTimer(entry);
  durableProgressCheckpoints.delete(id);
};

const flushPendingProgressCheckpoints = (): void => {
  for (const id of durableProgressCheckpoints.keys()) promotePendingProgressCheckpoint(id);
};

const persistenceSnapshotForState = (state: Pick<DownloadState, 'downloads' | 'queues' | 'groups'>): Omit<PersistenceSnapshot, 'revision'> => {
  // Strip secret fields (password/cookies/headers) and live progress before
  // writing to disk. Paused media fractions are retained as the engine's last
  // progress checkpoint; secrets remain in memory for the active session.
  const downloadsData = JSON.stringify(state.downloads.map(download => {
    const persisted = redactDownloadForPersistence(download);
    const checkpoint = durableProgressCheckpoints.get(download.id)?.persisted;
    if (checkpoint && download.status !== 'completed') {
      Object.assign(persisted, checkpoint);
    }
    return persisted;
  }));
  const queuesData = JSON.stringify(state.queues);
  return {
    key: JSON.stringify([downloadsData, queuesData, state.groups]),
    downloadsData,
    queuesData,
    groups: state.groups
  };
};

const waitForPersistenceRevision = (revision: number): Promise<void> => {
  if (revision <= committedPersistenceRevision) return Promise.resolve();
  return new Promise((resolve, reject) => {
    persistenceWaiters.push({ revision, resolve, reject });
  });
};

const settlePersistenceWaiters = (revision: number, error?: unknown): void => {
  const remaining: PersistenceWaiter[] = [];
  for (const waiter of persistenceWaiters) {
    if (waiter.revision > revision) {
      remaining.push(waiter);
      continue;
    }
    if (error === undefined) waiter.resolve();
    else waiter.reject(error);
  }
  persistenceWaiters = remaining;
};

const queuePersistenceSnapshot = (snapshot: Omit<PersistenceSnapshot, 'revision'>): Promise<void> => {
  const hasUncommittedPersistence = persistenceSaveInFlight || nextPersistenceSnapshot !== null;
  if (snapshot.key === lastCommittedPersistenceKey && !hasUncommittedPersistence) {
    return Promise.resolve();
  }

  const existingRevision = snapshot.key === lastRequestedPersistenceKey
    ? persistenceRevision
    : null;
  if (existingRevision !== null) return waitForPersistenceRevision(existingRevision);

  const revision = ++persistenceRevision;
  lastRequestedPersistenceKey = snapshot.key;
  nextPersistenceSnapshot = { ...snapshot, revision };
  const completion = waitForPersistenceRevision(revision);
  void processPersistenceSave();
  return completion;
};

async function processPersistenceSave(): Promise<void> {
  if (persistenceSaveInFlight) return;
  persistenceSaveInFlight = true;
  try {
    while (nextPersistenceSnapshot) {
      const snapshot = nextPersistenceSnapshot;
      nextPersistenceSnapshot = null;
      try {
        await invoke('db_commit_download_state', {
          downloadsData: snapshot.downloadsData,
          queuesData: snapshot.queuesData,
          groups: snapshot.groups
        });
        lastCommittedPersistenceKey = snapshot.key;
        committedPersistenceRevision = snapshot.revision;
        settlePersistenceWaiters(snapshot.revision);
      } catch (error) {
        if (lastRequestedPersistenceKey === snapshot.key) {
          lastRequestedPersistenceKey = null;
        }
        settlePersistenceWaiters(snapshot.revision, error);
        console.error('Failed to persist download state:', error);
      }
    }
  } finally {
    persistenceSaveInFlight = false;
    if (nextPersistenceSnapshot) void processPersistenceSave();
  }
}

export const commitDownloadState = async (): Promise<void> => {
  if (!downloadPersistenceReady) return;
  flushPendingProgressCheckpoints();
  while (true) {
    const snapshot = persistenceSnapshotForState(useDownloadStore.getState());
    await queuePersistenceSnapshot(snapshot);
    const current = persistenceSnapshotForState(useDownloadStore.getState());
    if (
      current.key === snapshot.key &&
      current.key === lastCommittedPersistenceKey &&
      !persistenceSaveInFlight &&
      nextPersistenceSnapshot === null
    ) {
      return;
    }
  }
};

export const flushDownloadPersistence = async (): Promise<void> => {
  if (!downloadPersistenceReady) return;
  flushPendingProgressCheckpoints();
  while (true) {
    const snapshot = persistenceSnapshotForState(useDownloadStore.getState());
    await queuePersistenceSnapshot(snapshot);
    const current = persistenceSnapshotForState(useDownloadStore.getState());
    if (
      current.key === snapshot.key &&
      current.key === lastCommittedPersistenceKey &&
      !persistenceSaveInFlight &&
      nextPersistenceSnapshot === null
    ) {
      return;
    }
  }
};

let downloadPersistenceUnsubscribe: (() => void) | null = null;
let downloadPersistenceDisposer: (() => void) | null = null;

export const resetDownloadStoreModuleStateForTests = (): void => {
  removalListener?.();
  removalListener = undefined;
  useDownloadStore.setState({ removalJobs: {}, submittingRemovalIds: new Set() });
  downloadPersistenceUnsubscribe?.();
  downloadPersistenceUnsubscribe = null;
  downloadPersistenceDisposer = null;
  backendDispatchPromises.clear();
  downloadLifecycleGenerations.clear();
  queueReorderPromises.clear();
  queueStartPromises.clear();
  queuePausePromises.clear();
  queueDeletePromises.clear();
  queueControlGenerations.clear();
  deletingQueueIds.clear();
  queueConfigurationQueue = Promise.resolve();
  downloadLifecycleOperations.clear();
  pendingStartupResume = null;
  pendingAddHandoffWaiters.clear();
  claimedExtensionRequestIds.clear();
  autoStartExtensionQueue = createSerialTaskQueue();
  autoStartedDownloadListeners.clear();
  autoStartFailureListeners.clear();
  downloadControlIntents.clear();
  persistenceRevision = 0;
  committedPersistenceRevision = 0;
  lastRequestedPersistenceKey = null;
  lastCommittedPersistenceKey = null;
  nextPersistenceSnapshot = null;
  persistenceSaveInFlight = false;
  persistenceWaiters = [];
  downloadPersistenceReady = false;
  for (const checkpoint of durableProgressCheckpoints.values()) {
    clearProgressCheckpointTimer(checkpoint);
  }
  durableProgressCheckpoints.clear();
};

const VOLATILE_PROGRESS_FIELDS = new Set<keyof DownloadItem>([
  'fraction',
  'speed',
  'eta',
  'downloadedBytes',
  'totalBytes',
  'totalIsEstimate',
]);

const hasDurableDownloadChange = (
  current: DownloadItem[],
  previous: DownloadItem[]
): boolean => {
  if (current.length !== previous.length) return true;
  for (let i = 0; i < current.length; i += 1) {
    const next = current[i];
    const prev = previous[i];
    if (next === prev) continue;
    if (next.id !== prev.id) return true;
    const keys = new Set([
      ...Object.keys(next),
      ...Object.keys(prev),
    ]) as Set<keyof DownloadItem>;
    for (const key of keys) {
      if (VOLATILE_PROGRESS_FIELDS.has(key)) continue;
      if (next[key] !== prev[key]) return true;
    }
  }
  return false;
};

const hydrateDurableProgressCheckpoints = (downloads: DownloadItem[]): void => {
  for (const checkpoint of durableProgressCheckpoints.values()) {
    clearProgressCheckpointTimer(checkpoint);
  }
  durableProgressCheckpoints.clear();
  for (const download of downloads) {
    setPersistedProgressCheckpoint(
      download.id,
      (download.isMedia === true || isUsenetReference(download.url)) && download.status === 'processing'
        ? null
        : progressCheckpointForDownload(download)
    );
  }
};

/**
 * Persistence is a main-webview service. Properties windows import the
 * download types and bridge helpers but must never install this subscription
 * or write whole-store snapshots from a child webview.
 */
export const initializeDownloadPersistence = (windowLabel: string): (() => void) => {
  if (windowLabel !== 'main') return () => undefined;
  if (downloadPersistenceUnsubscribe) return downloadPersistenceDisposer ?? (() => undefined);

  hydrateDurableProgressCheckpoints(useDownloadStore.getState().downloads);

  downloadPersistenceUnsubscribe = useDownloadStore.subscribe((state, prevState) => {
    if (!downloadPersistenceReady) return;
    const checkpointChanged = state.downloads !== prevState.downloads
      ? observeDownloadProgressForPersistence(state, prevState)
      : false;
    const durableDownloadsChanged = state.downloads !== prevState.downloads
      && hasDurableDownloadChange(state.downloads, prevState.downloads);
    if (state.queues !== prevState.queues || state.groups !== prevState.groups || checkpointChanged || durableDownloadsChanged) {
      void queuePersistenceSnapshot(persistenceSnapshotForState(state)).catch(error => {
        console.error('Failed to persist download state:', error);
      });
    }
  });
  downloadPersistenceReady = true;

  useDownloadStore.setState({ isInitialized: true });
  const dispose = () => {
    downloadPersistenceUnsubscribe?.();
    downloadPersistenceUnsubscribe = null;
    downloadPersistenceDisposer = null;
    downloadPersistenceReady = false;
    useDownloadStore.setState({ isInitialized: false });
  };
  downloadPersistenceDisposer = dispose;
  return dispose;
};
